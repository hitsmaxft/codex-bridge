import assert from "node:assert/strict";
import test from "node:test";
import { mergePendingSnapshot, restorePendingDraft } from "../src/pending-state.js";

test("queue refresh retains local attachment data until withdrawal", () => {
  const attachments = [
    { type: "image", url: "data:image/png;base64,AAAA" },
    { type: "file", id: "uploaded-id", name: "archive.bin" },
  ];
  const local = [
    {
      id: "send-1",
      thread_id: "thread-1",
      draft_text: "inspect",
      attachments,
      local_submission: true,
    },
  ];
  const remote = [
    {
      id: "send-1",
      thread_id: "thread-1",
      text: "inspect\n[Image attachment]\n[File attachment]",
      status: "queued",
    },
  ];
  const [merged] = mergePendingSnapshot(remote, local, new Set());
  assert.equal(merged.draft_text, "inspect");
  assert.deepEqual(merged.attachments, attachments);
});

test("withdrawal keeps the current draft and restores image and file attachments", () => {
  const image = { type: "image", url: "data:image/png;base64,AAAA" };
  const file = { type: "file", id: "uploaded-id", name: "archive.bin" };
  const restored = restorePendingDraft("new draft", [], "queued draft", [image, file], 6);
  assert.equal(restored.text, "new draft\n\nqueued draft");
  assert.deepEqual(restored.attachments, [image, file]);
  assert.equal(restorePendingDraft("", [image, file], "queued", [image, file], 3), null);
});
