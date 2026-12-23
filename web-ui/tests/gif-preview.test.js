import assert from "node:assert/strict";
import test from "node:test";
import { GifWriter } from "omggif";
import { playGif } from "../src/gif-preview.js";

test("GIF frames composite, loop, pause when hidden, and stop on close", (t) => {
  const bytes = new Uint8Array(512);
  const writer = new GifWriter(bytes, 2, 1, { palette: [0, 0xff0000, 0x00ff00, 0x0000ff] });
  writer.addFrame(0, 0, 2, 1, [1, 1], { delay: 3 });
  writer.addFrame(0, 0, 1, 1, [2], { delay: 4, disposal: 3 });
  writer.addFrame(1, 0, 1, 1, [3], { delay: 5, disposal: 2, transparent: 0 });
  writer.addFrame(0, 0, 1, 1, [2], { delay: 6 });

  const document = new EventTarget();
  const oldDocument = globalThis.document;
  globalThis.document = document;
  t.after(() => {
    if (oldDocument === undefined) delete globalThis.document;
    else globalThis.document = oldDocument;
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const frames = [];
  const canvas = {
    getContext: () => ({
      createImageData: () => ({ data: new Uint8ClampedArray(8) }),
      putImageData: ({ data }) => frames.push(Array.from(data)),
    }),
  };
  const player = playGif(bytes.subarray(0, writer.end()), canvas, assert.fail, true);
  t.mock.timers.tick(100);
  assert.equal(frames.length, 1);
  player.setPaused(false);
  for (const ms of [30, 40, 50, 60]) t.mock.timers.tick(ms);
  const red = [255, 0, 0, 255],
    green = [0, 255, 0, 255],
    blue = [0, 0, 255, 255];
  assert.deepEqual(frames, [
    [...red, ...red],
    [...green, ...red],
    [...red, ...blue],
    [...green, 0, 0, 0, 0],
    [...red, ...red],
  ]);
  document.hidden = true;
  document.dispatchEvent(new Event("visibilitychange"));
  t.mock.timers.tick(1000);
  assert.equal(frames.length, 5);
  document.hidden = false;
  document.dispatchEvent(new Event("visibilitychange"));
  t.mock.timers.tick(30);
  assert.equal(frames.length, 6);
  player.stop();
  document.dispatchEvent(new Event("visibilitychange"));
  t.mock.timers.tick(1000);
  assert.equal(frames.length, 6);
});
