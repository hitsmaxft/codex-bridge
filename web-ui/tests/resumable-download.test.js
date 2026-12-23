import assert from "node:assert/strict";
import test from "node:test";
import { downloadResumable } from "../src/resumable-download.js";

test("interrupted stream resumes at the received byte and assembles one file", async () => {
  const originalFetch = globalThis.fetch;
  const originalFile = globalThis.File;
  const calls = [];
  globalThis.File = class extends Blob {
    constructor(parts, name, options) {
      super(parts, options);
      this.name = name;
    }
  };
  globalThis.fetch = async (_url, options) => {
    calls.push(options.headers);
    if (calls.length === 1) {
      let reads = 0;
      return {
        ok: true,
        status: 200,
        headers: new Headers({ etag: '"v1"' }),
        body: {
          getReader: () => ({
            read: async () => {
              if (reads++ === 0) return { done: false, value: new TextEncoder().encode("hello ") };
              throw new TypeError("connection lost");
            },
          }),
        },
      };
    }
    return {
      ok: true,
      status: 206,
      headers: new Headers({ etag: '"v1"', "content-range": "bytes 6-10/11" }),
      body: {
        getReader: () => {
          let read = false;
          return {
            read: async () =>
              read
                ? { done: true }
                : ((read = true), { done: false, value: new TextEncoder().encode("world") }),
          };
        },
      },
    };
  };
  try {
    const file = await downloadResumable(
      { name: "test.txt", mime_type: "text/plain", size: 11, download_url: "/api/file" },
      { key: null, signal: new AbortController().signal, onProgress: () => {} },
    );
    assert.equal(await file.text(), "hello world");
    assert.equal(calls[1].Range, "bytes=6-");
    assert.equal(calls[1]["If-Range"], '"v1"');
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.File = originalFile;
  }
});

test("a changed file or inconsistent range cannot be saved as a successful download", async (t) => {
  const preview = { name: "part.bin", size: 3, download_url: "/api/file" };
  const options = { signal: new AbortController().signal, onProgress() {} };
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("abcd"));
  await assert.rejects(downloadResumable(preview, options), /file changed/);
  fetch.mock.mockImplementation(async () => new Response("abc", {
    status: 206, headers: { "content-range": "bytes 1-3/4" },
  }));
  await assert.rejects(downloadResumable(preview, options), /invalid response range/);
  assert.equal(fetch.mock.callCount(), 2);
});

test("cache quota failure keeps the entire download in memory", async (t) => {
  const old = globalThis.indexedDB;
  t.after(() => { if (old) globalThis.indexedDB = old; else delete globalThis.indexedDB; });
  const respond = (request, name) => {
    queueMicrotask(() => request[name]());
    return request;
  };
  globalThis.indexedDB = {
    open: () => respond({ result: {
      close() {},
      transaction(_stores, mode) {
        if (mode === "readwrite") throw new Error("quota exceeded");
        return respond({ objectStore: () => ({ get: () => ({ result: null }) }) }, "oncomplete");
      },
    } }, "onsuccess"),
  };
  t.mock.method(globalThis, "fetch", async () => new Response("abc"));
  const file = await downloadResumable({ name: "part.bin", size: 3, download_url: "/api/file" },
    { key: "test", signal: new AbortController().signal, onProgress() {} });
  assert.equal(await file.text(), "abc");
});
