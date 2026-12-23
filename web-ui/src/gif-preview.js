import { GifReader } from "omggif";

// Keep one composited frame and, only for "restore previous", a single backup.
export function playGif(bytes, canvas, onFailure, initiallyPaused = false) {
  const reader = new GifReader(bytes);
  const count = reader.numFrames();
  const { width, height } = reader;
  if (count < 2 || !width || !height || width * height > 4096 * 4096) return null;
  for (let i = 0; i < count; ++i) {
    const frame = reader.frameInfo(i);
    if (
      !frame.width ||
      !frame.height ||
      frame.x + frame.width > width ||
      frame.y + frame.height > height
    )
      return null;
  }
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) return null;
  const pixels = context.createImageData(width, height);
  const background = bytes[11];
  const palette = 13 + 3 * background;
  const opaqueBackground = bytes[10] & 128 && background < 2 ** ((bytes[10] & 7) + 1);
  const backdrop = opaqueBackground
    ? new Uint8Array([bytes[palette], bytes[palette + 1], bytes[palette + 2], 255])
    : new Uint8Array(4);
  const backdropPixel = new Uint32Array(backdrop.buffer)[0];
  const colors = new Uint32Array(pixels.data.buffer);
  let index = 0,
    previous,
    backup,
    timer;
  let paused = initiallyPaused;

  function draw() {
    const frame = reader.frameInfo(index);
    if (index === 0) {
      colors.fill(frame.transparent_index === null ? backdropPixel : 0);
    } else if (previous.disposal === 2) {
      const fill = previous.transparent_index === null ? backdropPixel : 0;
      for (let y = previous.y; y < previous.y + previous.height; ++y) {
        const start = y * width + previous.x;
        colors.fill(fill, start, start + previous.width);
      }
    } else if (previous.disposal === 3) {
      pixels.data.set(backup);
    }
    if (frame.disposal === 3) {
      backup ??= new Uint8ClampedArray(pixels.data.length);
      backup.set(pixels.data);
    }
    reader.decodeAndBlitFrameRGBA(index, pixels.data);
    context.putImageData(pixels, 0, 0);
    previous = frame;
    index = (index + 1) % count;
  }
  function schedule() {
    clearTimeout(timer);
    if (paused || document.hidden) return;
    timer = setTimeout(
      () => {
        try {
          draw();
          schedule();
        } catch (error) {
          stop();
          onFailure(error);
        }
      },
      previous.delay < 2 ? 100 : previous.delay * 10,
    );
  }
  function stop() {
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", schedule);
  }
  draw();
  document.addEventListener("visibilitychange", schedule);
  schedule();
  return {
    stop,
    setPaused(value) {
      paused = value;
      schedule();
    },
  };
}
