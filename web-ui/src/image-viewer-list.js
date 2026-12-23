export function toolImageGalleryItemKey(tool) {
  if (tool.activity_key) return `activity:${tool.activity_key}`;
  if (tool.call_id || tool.id) return `call:${tool.call_id || tool.id}`;
  if (tool.image_path) return `file:${tool.image_path}`;
  return `index:${tool.message_index}:${tool.tool_index}`;
}

export function imageViewerItemsForTrigger(trigger, source, alt) {
  const gallery = trigger?.closest?.(".tool-image-preview-list");
  if (gallery) {
    const buttons = [...gallery.querySelectorAll(".tool-image-thumbnails button")];
    if (buttons.length) {
      const items = buttons
        .map((button) => ({
          source: button.dataset?.fullSource || button.querySelector("img")?.src || null,
          alt: button.getAttribute("aria-label") || alt,
          ...(button.loadFullImage ? { load: button.loadFullImage } : {}),
        }))
        .filter((item) => item.source || item.load);
      const selected = buttons.findIndex(
        (button) => button.getAttribute("aria-pressed") === "true",
      );
      return { items, index: Math.max(0, selected) };
    }
  }

  const group = trigger?.closest?.(".tool-group, .message-body, #asyncNoticeText, .file-preview-dialog");
  const images = group
    ? [...group.querySelectorAll("img.inspectable-image")].filter(
        (image) => image.getClientRects().length,
      )
    : [];
  const seen = new Set();
  const items = images
    .map((image) => ({
      source: image.dataset?.fullSrc || image.currentSrc || image.src,
      alt: image.alt,
    }))
    .filter((item) => item.source && !seen.has(item.source) && seen.add(item.source));
  const index = items.findIndex((item) => item.source === source);
  if (index >= 0) return { items, index };
  return { items: [{ source, alt }], index: 0 };
}
