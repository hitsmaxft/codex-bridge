export const isComposerImage = (file) =>
  ["image/jpeg", "image/png", "image/webp", "image/gif"].includes(file.type);

export const UPLOAD_CHUNK_BYTES = 512 * 1024;

function readCheckpoint(response, id, size) {
  const encoded = response.headers.get("X-Upload-Receipt");
  if (encoded) {
    const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
    const receipt = JSON.parse(new TextDecoder().decode(bytes));
    if (receipt.id === id && receipt.size === size && typeof receipt.name === "string"
        && Number.isSafeInteger(receipt.offset) && receipt.offset >= 0 && receipt.offset <= size
        && (receipt.offset === size || receipt.offset % UPLOAD_CHUNK_BYTES === 0)) return receipt;
  }
  throw new Error("Invalid attachment upload receipt");
}

export async function uploadInChunks(file, {
  id, resume, request, onProgress,
  delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const headers = {
    "X-Attachment-Name": btoa(String.fromCharCode(...new TextEncoder().encode(file.name))),
    "X-Upload-Id": id,
    ...(isComposerImage(file) && { "X-Upload-Kind": "image" }),
    "X-Upload-Size": String(file.size),
  };
  let offset = 0;
  let probe = resume;
  let failures = 0;
  while (true) {
    const end = Math.min(file.size, offset + UPLOAD_CHUNK_BYTES);
    try {
      const response = await request("/api/attachment-upload", {
        method: probe ? "HEAD" : "PUT",
        credentials: "same-origin",
        cache: "no-store",
        headers: probe ? headers : {
          ...headers, "Content-Type": "application/octet-stream", "X-Upload-Offset": String(offset),
        },
        body: probe ? undefined : file.slice(offset, end),
      }, probe ? 10_000 : 120_000);
      if (!response.ok) {
        throw Object.assign(new Error(`Attachment upload failed (HTTP ${response.status})`), {
          status: response.status,
        });
      }
      const receipt = readCheckpoint(response, id, file.size);
      if (!probe && receipt.offset < end) throw new Error("Chunk was not acknowledged");
      if (receipt.offset > offset) failures = 0;
      offset = receipt.offset;
      onProgress(Math.floor(100 * offset / file.size));
      if (offset === file.size) return { id, name: receipt.name, size: file.size };
      probe = false;
    } catch (error) {
      if (error.status && error.status < 500 && ![408, 429].includes(error.status)) throw error;
      if (++failures > 3) throw error;
      await delay(500 * 2 ** (failures - 1));
      probe = true;
    }
  }
}
