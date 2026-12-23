import assert from "node:assert/strict";
import test from "node:test";

import { uploadInChunks, UPLOAD_CHUNK_BYTES as step } from "../src/file-upload.js";

const id = "a".repeat(32);
const data = new File([new Uint8Array(2 * step + 7)], "资料.zip");
function reply(offset, extra = {}) {
  const receipt = { id, size: data.size, name: data.name, offset, ...extra };
  return new Response(null, {
    headers: { "X-Upload-Receipt": Buffer.from(JSON.stringify(receipt)).toString("base64") },
  });
}
const options = { id, delay: async () => {}, onProgress() {} };

test("each 512 KiB awaits its receipt and the short final chunk completes the file", async () => {
  const progress = [], sizes = [];
  let release;
  const done = uploadInChunks(data, { ...options, onProgress: p => progress.push(p),
    async request(url, { method, body, headers }) {
      assert.equal(method, "PUT");
      assert.equal(url, "/api/attachment-upload");
      assert.equal(headers["X-Upload-Size"], String(data.size));
      assert.equal(Number(headers["X-Upload-Offset"]), sizes.length * step);
      sizes.push(body.size);
      if (sizes.length === 1) await new Promise(resolve => { release = resolve; });
      return reply(Math.min(sizes.length * step, data.size));
    },
  });
  assert.deepEqual(sizes, [step]);
  assert.deepEqual(progress, []);
  release();
  assert.deepEqual(await done, { id, name: data.name, size: data.size });
  assert.deepEqual(sizes, [step, step, 7]);
  assert.deepEqual(progress, [49, 99, 100]);
});

for (const committed of [true, false]) {
  test(`disconnect with second chunk committed = ${committed} resumes at server offset`, async () => {
    let stored = 0, disconnected = false;
    const writes = [], checks = [];
    await uploadInChunks(data, { ...options,
      async request(_, { method, headers, body }) {
        if (method === "HEAD") { checks.push(stored); return reply(stored); }
        const offset = Number(headers["X-Upload-Offset"]);
        writes.push(offset);
        assert.equal(offset, stored);
        if (offset === step && !disconnected) {
          disconnected = true;
          if (committed) stored += body.size;
          throw new TypeError("connection lost");
        }
        stored += body.size;
        return reply(stored);
      },
    });
    assert.deepEqual(checks, [committed ? 2 * step : step]);
    assert.deepEqual(writes, committed ? [0, step, 2 * step] : [0, step, step, 2 * step]);
  });
}

test("manual retry recovers completed receipt and permanent rejection stops immediately", async () => {
  const result = await uploadInChunks(data, { ...options, resume: true, async request(_, { method }) {
    assert.equal(method, "HEAD");
    return reply(data.size);
  } });
  assert.equal(result.size, data.size);
  await assert.rejects(uploadInChunks(data, { ...options,
    request: async () => new Response(null, { status: 413 }),
    delay: () => assert.fail("permanent rejection should not retry"),
  }), { status: 413 });
});

test("bad receipts cannot advance progress or cause endless retries", async () => {
  let checks = 0;
  await assert.rejects(uploadInChunks(data, { ...options, onProgress: () => assert.fail(),
    request: async () => { checks++; return reply(data.size, { id: "wrong" }); },
  }), /receipt/);
  assert.equal(checks, 4);
});

test("retry completes the attachment in a shallow-copied composer draft", async () => {
  const { readFile } = await import("node:fs/promises");
  const { runInNewContext } = await import("node:vm");
  const source = await readFile(new URL("../src/main.js", import.meta.url), "utf8");
  const handler = source.slice(source.indexOf("async function uploadAttachment("), source.indexOf("let addingComposerFiles"));
  const pending = { type: "uploading", name: "archive.zip" };
  const state = { composerAttachments: [pending] };
  let attempts = 0;
  const upload = runInNewContext(handler + "\nuploadAttachment", {
    state, renderComposerAttachments() {},
    async uploadComposerFile(file, onProgress) {
      state.composerAttachments = [...state.composerAttachments];
      onProgress(100);
      if (!attempts++) throw Error("no receipt");
      return { id: "server-id", name: file.name, size: 100 };
    },
  });
  await assert.rejects(upload({ name: pending.name }, pending), /no receipt/);
  await pending.retry();
  assert.deepEqual(state.composerAttachments, [{ type: "file", name: "archive.zip", id: "server-id", size: 100 }]);
});

test("image chunks and resume probes use temporary storage", async () => {
  const picture = new File([data], "screen.png", { type: "image/png" });
  const methods = [];
  await uploadInChunks(picture, { ...options, resume: true, async request(_, { method, headers }) {
    methods.push(method);
    assert.equal(headers["X-Upload-Kind"], "image");
    return reply(method === "HEAD" ? 2 * step : picture.size, { name: picture.name });
  }});
  assert.deepEqual(methods, ["HEAD", "PUT"]);
});

test("retrying an image retains the File but only serializes its receipt", async () => {
  const { readFile } = await import("node:fs/promises");
  const { runInNewContext } = await import("node:vm");
  const source = await readFile(new URL("../src/main.js", import.meta.url), "utf8");
  const handler = source.slice(source.indexOf("async function uploadAttachment("), source.indexOf("let addingComposerFiles"));
  const file = new File(["image"], "test.png", {type: "image/png"});
  const card = {type: "uploading", name: file.name, progress: 0};
  let attempts = 0;
  const upload = runInNewContext(handler + "\nuploadAttachment", {
    state: {composerAttachments: [card]}, renderComposerAttachments() {}, demoMode: false,
    async uploadComposerFile(value) {
      assert.equal(file, value);
      if (!attempts++) throw Error("offline");
      return {id, name: file.name, size: file.size};
    },
  });
  await assert.rejects(upload(file, card, true), /offline/);
  await card.retry();
  assert.deepEqual(card, {type: "uploaded_image", id});
});
