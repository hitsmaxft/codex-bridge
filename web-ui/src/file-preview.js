import { EditorState } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import { playGif } from "./gif-preview.js";
import MarkdownIt from "markdown-it";
import {
  cachedDownloadSize,
  clearDownloadCache,
  downloadResumable,
  pruneDownloadCache,
} from "./resumable-download.js";

const tableParser = new MarkdownIt({ html: false });

export function createFilePreviewController({
  root,
  title,
  meta,
  body,
  closeButton,
  downloadButton,
  shareButton,
  transfer,
  progress,
  progressText,
  modeButton,
  translate,
  onError,
  renderMarkdown,
  inspectImage,
  closeGifInspection,
}) {
  let editor = null;
  let current = null;
  let currentPath = null;
  let currentPosition = null;
  let sourceMode = false;
  // Never carry execution permission across previews or source-mode switches.
  let scripts = false;
  const scriptButton = document.createElement("button");
  scriptButton.type = "button";
  scriptButton.id = "filePreviewScripts";
  scriptButton.hidden = true;
  modeButton.before(scriptButton);
  let transferController = null;
  let transferPromise = null;
  let downloadedFile = null;
  let gifLifetime = null;
  let gifPlayer = null;
  let gifUrl = null;
  let gifPaused = false;
  let resumeKey = null;
  let refreshDownload = null;
  pruneDownloadCache().catch(() => {});
  const ios =
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const nativeShare = ios && typeof navigator.share === "function";

  const isGif = (preview) => ios && preview?.download_url &&
    (preview.mime_type === "image/gif" || /\.gif$/i.test(preview.name));

  function clearGif() {
    if (gifLifetime) {
      closeGifInspection?.();
      body.replaceChildren();
      gifLifetime.abort();
    }
    gifLifetime = null;
    gifPlayer?.stop();
    gifPlayer = null;
    if (gifUrl) URL.revokeObjectURL(gifUrl);
    gifUrl = null;
  }

  async function displayGif(file, signal) {
    if (signal.aborted) return;
    const blob = file.type === "image/gif" ? file : file.slice(0, file.size, "image/gif");
    gifUrl = URL.createObjectURL(blob);
    const name = file.name;
    function nativePreview() {
      if (signal.aborted) return;
      closeGifInspection?.();
      gifPlayer = null;
      modeButton.hidden = true;
      const image = document.createElement("img");
      image.className = "file-preview-image";
      image.src = gifUrl;
      image.alt = name;
      image.onclick = () => inspectImage(image.src, name, image);
      body.replaceChildren(image);
    }
    // Oversized images can use the browser's native decoder without a second file buffer.
    if (file.size > 32 * 1024 * 1024) return nativePreview();
    try {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (signal.aborted || !gifUrl) return;
      const canvas = document.createElement("canvas");
      gifPaused = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      gifPlayer = playGif(bytes, canvas, nativePreview, gifPaused);
      if (!gifPlayer) return nativePreview();
      canvas.className = "file-preview-image";
      canvas.setAttribute("role", "img");
      canvas.setAttribute("aria-label", name);
      canvas.onclick = () => {
        if (body.contains(canvas)) inspectImage(gifUrl, name, canvas);
      };
      modeButton.textContent = translate(gifPaused ? "playGif" : "pauseGif");
      modeButton.hidden = false;
      body.replaceChildren(canvas);
    } catch {
      nativePreview();
    }
  }

  const updateProgress = (loaded, total) => {
    transfer.hidden = false;
    if (total > 0) {
      const percent = Math.min(100, Math.round((loaded / total) * 100));
      progress.value = percent;
      progressText.textContent = `${percent}% · ${formatBytes(loaded)} / ${formatBytes(total)}`;
    } else {
      progress.removeAttribute("value");
      progressText.textContent = `${translate("downloadingFile")} ${formatBytes(loaded)}`;
    }
  };
  const loadFile = () => {
    if (downloadedFile) return Promise.resolve(downloadedFile);
    if (transferPromise) return transferPromise;
    if (!current?.download_url)
      return Promise.reject(new Error(translate("filePreviewUnsupported")));
    const preview = current;
    const controller = new AbortController();
    transferController = controller;
    shareButton.disabled = true;
    downloadButton.disabled = true;
    updateProgress(0, preview.size);
    transferPromise = (async () => {
      const file = await downloadResumable(preview, {
        key: resumeKey,
        signal: controller.signal,
        onProgress: (loaded, total) => {
          if (!controller.signal.aborted) updateProgress(loaded, total);
        },
        refresh: refreshDownload,
      });
      if (current === preview && !controller.signal.aborted) {
        downloadedFile = file;
        if (isGif(preview)) void displayGif(file, gifLifetime.signal);
        transfer.hidden = true;
        shareButton.disabled = false;
        if (preview.kind === "video") shareButton.textContent = translate("shareOrSaveVideo");
        if (nativeShare && navigator.canShare && !navigator.canShare({ files: [file] })) {
          shareButton.hidden = true;
          downloadButton.hidden = false;
        }
      }
      return file;
    })().finally(() => {
      if (transferController === controller) {
        transferController = null;
        transferPromise = null;
        downloadButton.disabled = false;
        if (!downloadedFile) shareButton.disabled = false;
      }
    });
    return transferPromise;
  };

  const destroyEditor = () => {
    editor?.destroy();
    editor = null;
  };
  const renderText = (content) => {
    destroyEditor();
    const mount = document.createElement("div");
    mount.className = "file-preview-editor";
    body.replaceChildren(mount);
    const extensions = [
        lineNumbers(),
        EditorState.readOnly.of(true),
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({
          "aria-label": translate("filePreviewText"),
          spellcheck: "false",
        }),
      ],
      editorState = EditorState.create({ doc: content, extensions });
    let scrollTo;
    if (currentPosition?.line) {
      const line = editorState.doc.line(
          Math.min(Math.max(1, currentPosition.line), editorState.doc.lines),
        ),
        column = Math.min(Math.max(0, (currentPosition.column || 1) - 1), line.length),
        anchor = line.from + column;
      scrollTo = EditorView.scrollIntoView(anchor, { y: "center" });
    }
    editor = new EditorView({
      parent: mount,
      state: editorState,
      scrollTo,
    });
  };
  const renderCurrent = () => {
    if (!current) return;
    const renderableSource = current.kind === "markdown" || current.kind === "html";
    scriptButton.hidden = current.kind !== "html" || sourceMode;
    scriptButton.textContent = translate(scripts ? "stopPreviewJs" : "runPreviewJs");
    scriptButton.setAttribute("aria-pressed", String(scripts));
    modeButton.hidden = !renderableSource;
    modeButton.textContent = translate(sourceMode ? "renderMarkdown" : "showMarkdownSource");
    if (current.kind === "markdown" && !sourceMode) {
      destroyEditor();
      const rendered = renderMarkdown(current.content || "", currentPath, tableParser);
      rendered.classList.add("file-preview-markdown");
      body.replaceChildren(rendered);
      return;
    }
    if (current.kind === "html" && !sourceMode) {
      destroyEditor();
      const frame = document.createElement("iframe");
      frame.className = "file-preview-html";
      frame.title = current.name;
      if (scripts) frame.setAttribute("sandbox", "allow-scripts");
      else frame.setAttribute("sandbox", "");
      frame.referrerPolicy = "no-referrer";
      frame.srcdoc = secureHtmlPreviewDocument(current.content || "", scripts);
      body.replaceChildren(frame);
      return;
    }
    if (["text", "markdown", "html"].includes(current.kind)) {
      renderText(current.content || "");
      return;
    }
    destroyEditor();
    if (isGif(current)) {
      body.replaceChildren();
      return;
    }
    if (current.kind === "image" && current.preview_url) {
      const image = document.createElement("img");
      image.className = "file-preview-image";
      image.src = current.preview_url;
      image.alt = current.name;
      image.onclick = () => inspectImage(image.src, image.alt, image);
      body.replaceChildren(image);
      return;
    }
    if (current.kind === "video" && current.preview_url) {
      const preview = current;
      const video = document.createElement("video");
      video.className = "file-preview-video";
      video.src = current.preview_url;
      video.controls = true;
      video.playsInline = true;
      video.preload = "metadata";
      video.setAttribute("webkit-playsinline", "");
      let refreshing = false;
      video.addEventListener("error", async () => {
        if (refreshing || !refreshDownload || current !== preview) return;
        refreshing = true;
        const time = video.currentTime;
        const wasPlaying = !video.paused;
        try {
          const renewed = await refreshDownload();
          if (current !== preview || !renewed?.preview_url) return;
          video.src = renewed.preview_url;
          video.addEventListener("loadedmetadata", () => {
            if (Number.isFinite(time) && time > 0) video.currentTime = time;
            if (wasPlaying) video.play().catch(() => {});
          }, { once: true });
        } catch (error) {
          if (current === preview) onError(error);
        }
      });
      body.replaceChildren(video);
      return;
    }
    const unsupported = document.createElement("div");
    unsupported.className = "file-preview-unsupported";
    unsupported.textContent = translate("filePreviewUnsupported");
    body.replaceChildren(unsupported);
  };
  const close = () => {
    clearGif();
    body.querySelector("video")?.pause();
    transferController?.abort();
    transferController = null;
    transferPromise = null;
    downloadedFile = null;
    destroyEditor();
    if (current?.kind === "html") body.replaceChildren();
    scripts = false;
    scriptButton.hidden = true;
    current = null;
    currentPath = null;
    currentPosition = null;
    root.hidden = true;
    document.body.classList.remove("file-preview-open");
  };
  const open = (preview, position = null, options = {}) => {
    clearGif();
    body.querySelector("video")?.pause();
    transferController?.abort();
    transferController = null;
    transferPromise = null;
    downloadedFile = null;
    transfer.hidden = true;
    progress.value = 0;
    scripts = false;
    current = preview;
    if (isGif(preview)) gifLifetime = new AbortController();
    currentPath = options.path || null;
    resumeKey = options.key || null;
    refreshDownload = options.refresh || null;
    currentPosition = position;
    sourceMode = false;
    title.textContent = preview.name;
    meta.textContent = `${preview.mime_type} · ${formatBytes(preview.size)}`;
    downloadButton.hidden = !preview.download_url || (nativeShare && preview.kind !== "video");
    downloadButton.disabled = false;
    shareButton.hidden = !preview.download_url || !nativeShare;
    shareButton.disabled = nativeShare && preview.kind !== "video";
    shareButton.textContent = translate(preview.kind === "video" ? "prepareVideoShare" : "shareFile");
    shareButton.title = preview.kind === "video" ? translate("saveVideoHint") : "";
    root.hidden = false;
    document.body.classList.add("file-preview-open");
    renderCurrent();
    closeButton.focus();
    if (resumeKey && !nativeShare) {
      cachedDownloadSize(resumeKey, preview.size)
        .then((loaded) => {
          if (current === preview && !downloadedFile && !transferPromise && loaded > 0 && loaded < preview.size)
            updateProgress(loaded, preview.size);
        })
        .catch(() => {});
    }
    if (isGif(preview) || (nativeShare && preview.download_url && preview.kind !== "video")) {
      loadFile().catch((error) => {
        if (error.name !== "AbortError" && current === preview) onError(error);
      });
    }
  };

  scriptButton.onclick = () => {
    if (current?.kind !== "html" || sourceMode) return;
    if (!scripts && !window.confirm(translate("confirmPreviewJs"))) return;
    scripts = !scripts;
    renderCurrent();
  };
  modeButton.onclick = () => {
    scripts = false;
    if (gifPlayer) {
      gifPaused = !gifPaused;
      gifPlayer.setPaused(gifPaused);
      modeButton.textContent = translate(gifPaused ? "playGif" : "pauseGif");
      return;
    }
    sourceMode = !sourceMode;
    renderCurrent();
  };
  downloadButton.onclick = async () => {
    try {
      const file = await loadFile();
      const url = URL.createObjectURL(file);
      const link = document.createElement("a");
      link.href = url;
      link.download = file.name;
      link.click();
      if (resumeKey) await clearDownloadCache(resumeKey).catch(() => {});
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (error) {
      if (error.name !== "AbortError") onError(error);
    }
  };
  shareButton.onclick = async () => {
    if (!downloadedFile) {
      loadFile().catch((error) => {
        if (error.name !== "AbortError") onError(error);
      });
      return;
    }
    try {
      await navigator.share({ files: [downloadedFile] });
      if (resumeKey) await clearDownloadCache(resumeKey).catch(() => {});
    } catch (error) {
      if (error.name !== "AbortError") onError(error);
    }
  };

  return { open, close, isOpen: () => !root.hidden };
}

function secureHtmlPreviewDocument(source, scripts = false) {
  const policy = [
    "default-src 'none'",
    scripts ? "script-src 'unsafe-inline'" : "script-src 'none'",
    "worker-src 'none'",
    "frame-src 'none'",
    "style-src 'unsafe-inline'",
    "img-src data: blob:",
    "media-src data: blob:",
    "font-src data:",
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ");
  return `<meta http-equiv="Content-Security-Policy" content="${policy}">${source}`;
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MiB`;
}
