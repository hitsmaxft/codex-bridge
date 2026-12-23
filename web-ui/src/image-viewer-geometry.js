export function imageNeedsVerticalScroll(imageWidth, imageHeight, viewportWidth, viewportHeight) {
  return (
    imageWidth > 0 &&
    imageHeight > 0 &&
    viewportWidth > 0 &&
    viewportHeight > 0 &&
    (imageHeight / imageWidth) * viewportWidth > viewportHeight
  );
}

export function scrollAfterScale(scroll, focus, ratio) {
  return Math.max(0, (scroll + focus) * ratio - focus);
}
