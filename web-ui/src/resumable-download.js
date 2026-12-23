const DB_NAME = "codex-downloads";
const STORE = "chunks";
const MAX_AGE = 24 * 60 * 60 * 1000;
const BLOCK_SIZE = 1024 * 1024;

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE, { keyPath: "key" });
      request.result.createObjectStore("parts", { keyPath: "key" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transaction(db, mode, operation, storeName = STORE) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const request = operation(tx.objectStore(storeName));
    tx.oncomplete = () => resolve(request.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function removeRecord(db, key, count) {
  for (let i = 0; i < count; i++)
    await transaction(db, "readwrite", (store) => store.delete(`${key}:${i}`), "parts");
  await transaction(db, "readwrite", (store) => store.delete(key));
}

async function readCache(db, key) {
  return transaction(db, "readonly", (store) => store.get(key));
}

function cachePart(db, record, part) {
  // A resume offset is valid only when the corresponding bytes were committed.
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE, "parts"], "readwrite");
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    tx.objectStore("parts").put({ key: `${record.key}:${record.count - 1}`, data: part });
    tx.objectStore(STORE).put(record);
  });
}

function invalidDownload(message) {
  return Object.assign(new Error("download: " + message), { retryable: false });
}

export async function pruneDownloadCache() {
  if (!globalThis.indexedDB) return;
  const db = await openDatabase();
  try {
    const records = await transaction(db, "readonly", (store) => store.getAll());
    for (const record of records) {
      if (Date.now() - record.updated > MAX_AGE)
        await removeRecord(db, record.key, record.count || 0);
    }
  } finally {
    db.close();
  }
}

export async function clearDownloadCache(key) {
  if (!globalThis.indexedDB || !key) return;
  const db = await openDatabase();
  try {
    const record = await readCache(db, key);
    await removeRecord(db, key, record?.count || 0);
  } finally {
    db.close();
  }
}

export async function cachedDownloadSize(key, size) {
  if (!globalThis.indexedDB || !key) return 0;
  const db = await openDatabase();
  try {
    const record = await readCache(db, key);
    if (!record || record.size !== size || Date.now() - record.updated > MAX_AGE) return 0;
    return record.loaded;
  } finally {
    db.close();
  }
}

export async function downloadResumable(preview, { key, signal, onProgress, refresh }) {
  let db = globalThis.indexedDB && key ? await openDatabase().catch(() => null) : null;
  let record = db ? await readCache(db, key) : null;
  if (record && (record.size !== preview.size || Date.now() - record.updated > MAX_AGE)) {
    await removeRecord(db, key, record.count || 0);
    record = null;
  }
  let parts = [];
  for (let i = 0; i < (record?.count || 0); i++) {
    const part = await transaction(db, "readonly", (store) => store.get(`${key}:${i}`), "parts");
    if (!part) break;
    parts.push(part.data);
  }
  let loaded = parts.reduce((sum, part) => sum + part.size, 0);
  if (loaded > preview.size) {
    if (record) await removeRecord(db, key, record.count || 0);
    parts = [];
    loaded = 0;
    record = null;
  }
  let version = record?.version || null;
  if (loaded && !version) {
    if (db && record) await removeRecord(db, key, record.count || 0);
    parts = [];
    loaded = 0;
  }
  let url = preview.download_url;
  let retries = 0;
  let pending = [];
  let pendingSize = 0;
  const persist = async () => {
    if (!pendingSize) return;
    const part = new Blob(pending);
    pending = [];
    pendingSize = 0;
    parts.push(part);
    if (!db) return;
    const next = {
      key, size: preview.size, version, count: parts.length, loaded, updated: Date.now(),
    };
    try {
      await cachePart(db, next, part);
      record = next;
    } catch {
      // Quota and private browsing restrictions must not drop received data.
      db.close();
      db = null;
    }
  };
  try {
    onProgress(loaded, preview.size);
    if (loaded === preview.size && loaded > 0 && version) {
      const response = await fetch(url, {
        credentials: "same-origin",
        headers: { Range: `bytes=${loaded - 1}-`, "If-Range": version },
        signal,
      });
      if (response.status !== 206 || response.headers.get("etag") !== version) {
        if (db && record) await removeRecord(db, key, record.count || 0);
        parts = [];
        loaded = 0;
        version = null;
        onProgress(0, preview.size);
      } else {
        return new File(parts, preview.name, {
          type: preview.mime_type?.split(";")[0] || "application/octet-stream",
        });
      }
    }
    while (loaded < preview.size || (!preview.size && !retries)) {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      try {
        const headers = loaded
          ? { Range: `bytes=${loaded}-`, ...(version ? { "If-Range": version } : {}) }
          : {};
        const response = await fetch(url, { credentials: "same-origin", headers, signal });
        if (response.status === 404 && refresh) {
          if (retries >= 3) throw invalidDownload("ticket unavailable");
          url = (await refresh()).download_url;
          retries++;
          continue;
        }
        if (!response.ok) {
          const error = new Error(`download: HTTP ${response.status}`);
          error.retryable = response.status >= 500;
          throw error;
        }
        const responseVersion = response.headers.get("etag");
        if (response.status === 206 &&
            response.headers.get("content-range") !== `bytes ${loaded}-${preview.size - 1}/${preview.size}`)
          throw invalidDownload("invalid response range");
        if (loaded && response.status !== 206) {
          if (db && record) await removeRecord(db, key, record.count || 0);
          parts = [];
          loaded = 0;
          record = null;
          version = responseVersion;
        } else if (loaded && version && responseVersion !== version) {
          throw invalidDownload("file changed during transfer");
        } else {
          version = responseVersion || version;
        }
        const reader = response.body?.getReader();
        if (reader) {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (loaded + value.byteLength > preview.size) {
              await reader.cancel().catch(() => {});
              throw invalidDownload("file changed during transfer");
            }
            pending.push(value);
            pendingSize += value.byteLength;
            loaded += value.byteLength;
            onProgress(loaded, preview.size);
            if (pendingSize >= BLOCK_SIZE) await persist();
          }
        } else {
          const value = await response.arrayBuffer();
          if (loaded + value.byteLength > preview.size)
            throw invalidDownload("file changed during transfer");
          pending.push(value);
          pendingSize += value.byteLength;
          loaded += value.byteLength;
          onProgress(loaded, preview.size);
        }
        await persist();
        if (loaded !== preview.size) throw new Error("download: incomplete file");
      } catch (error) {
        await persist();
        if (signal.aborted || error.name === "AbortError" || error.retryable === false) throw error;
        retries++;
        await new Promise((resolve, reject) => {
          const abort = () => {
            clearTimeout(timer);
            reject(new DOMException("Aborted", "AbortError"));
          };
          const timer = setTimeout(() => {
            signal.removeEventListener("abort", abort);
            resolve();
          }, Math.min(30_000, 1000 * 2 ** Math.min(retries, 5)));
          signal.addEventListener("abort", abort, { once: true });
        });
        if (refresh && retries > 1) {
          try {
            url = (await refresh()).download_url;
          } catch {
            /* Retry while the window stays open. */
          }
        }
      }
    }
    if (loaded !== preview.size) throw invalidDownload("incomplete file");
    return new File(parts, preview.name, {
      type: preview.mime_type?.split(";")[0] || "application/octet-stream",
    });
  } finally {
    db?.close();
  }
}
