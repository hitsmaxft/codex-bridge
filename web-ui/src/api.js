import { createAuthenticationGate } from "./auth-gate.js";
import { createEventSequenceTracker } from "./event-sequence.js";
import { uploadInChunks } from "./file-upload.js";
import { monitoredJson, monitoredText, trafficMonitor } from "./traffic-monitor.js";

export const $ = (id) => document.getElementById(id);

const demoMode = import.meta.env.VITE_CODEX_BRIDGE_DEMO === "1";
let demoClient;
let eventSocket;
let eventRetryTimer;
let eventRetryDelay = 500;
const eventListeners = new Set();
const eventSequence = createEventSequenceTracker();
const performanceBuckets = new Map();
let performanceFlush = null;
let performanceFlushTimer = null;
function schedulePerformanceFlush() {
  if (
    performanceFlushTimer !== null ||
    !performanceBuckets.size ||
    typeof document === "undefined" ||
    document.hidden
  )
    return;
  performanceFlushTimer = window.setTimeout(() => {
    performanceFlushTimer = null;
    void flushPerformance();
  }, 15_000);
}
// A retry of this File uses the original transaction, including after an
// ambiguous transport failure. File objects can be collected with the draft.
const fileUploadIds = new WeakMap();
export async function uploadComposerFile(file, onProgress = () => {}) {
  if (demoMode) return { id: crypto.randomUUID(), name: file.name, size: file.size };
  await authenticate();
  const previous = fileUploadIds.get(file);
  const id = previous || Array.from(crypto.getRandomValues(new Uint8Array(16)),
    (byte) => byte.toString(16).padStart(2, "0")).join("");
  fileUploadIds.set(file, id);
  try {
    return await uploadInChunks(file, {
      id, resume: Boolean(previous), onProgress,
      request: async (url, options, timeout) => {
        const response = await fetchWithTimeout(url, options, timeout);
        trafficMonitor.record("attachment-upload", Number(response.headers.get("Content-Length")) || 0, response.status);
        return response;
      },
    });
  } catch (error) {
    if (error.status === 401) {
      const expired = new Error("authentication expired; reload the page to sign in again");
      authentication.block(expired);
      throw expired;
    }
    throw error;
  }
}
async function fetchWithTimeout(url, options, timeoutMs) {
  if (!timeoutMs) return fetch(url, options);
  const controller = new AbortController(),
    timer = window.setTimeout(() => controller.abort(), timeoutMs);
  const signal = options.signal;
  const cancel = () => controller.abort();
  if (signal?.aborted) cancel();
  else signal?.addEventListener("abort", cancel, { once: true });
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (!signal?.aborted && controller.signal.aborted) throw new Error(`request timed out after ${timeoutMs} ms`);
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancel);
    window.clearTimeout(timer);
  }
}
const authentication = createAuthenticationGate(async () => {
  if (demoMode) return;
  const response = await fetchWithTimeout(
    "/api/auth",
    {
      credentials: "same-origin",
      cache: "no-store",
    },
    15_000,
  );
  if (!response.ok) {
    if (trafficMonitor.enabled) await monitoredText(response, "auth");
    throw new Error(`authentication failed (${response.status})`);
  }
  if (trafficMonitor.enabled) trafficMonitor.record("auth", 0, response.status);
});

export const authenticate = () => authentication.wait();

export async function createFileDownloadTicket(threadId, path) {
  await authenticate();
  const response = await fetchWithTimeout(
    "/api/file-ticket",
    {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ thread_id: threadId, path }),
    },
    30_000,
  );
  if (response.status === 401) {
    if (trafficMonitor.enabled) await monitoredText(response, "file-ticket");
    const error = new Error("authentication expired; reload the page to sign in again");
    authentication.block(error);
    throw error;
  }
  if (!response.ok)
    throw new Error(
      (await monitoredText(response, "file-ticket")) || `download failed (${response.status})`,
    );
  return monitoredJson(response, "file-ticket");
}

export async function requestFilePreview(threadId, path, toolReference = null, signal) {
  await authenticate();
  const response = await fetchWithTimeout(
    "/api/file-preview",
    {
      signal,
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ thread_id: threadId, path, ...(toolReference || {}) }),
    },
    30_000,
  );
  if (response.status === 401) {
    if (trafficMonitor.enabled) await monitoredText(response, "file-preview");
    const error = new Error("authentication expired; reload the page to sign in again");
    authentication.block(error);
    throw error;
  }
  if (!response.ok)
    throw new Error(
      (await monitoredText(response, "file-preview")) || `preview failed (${response.status})`,
    );
  return monitoredJson(response, "file-preview");
}

async function sendCommand(request) {
  await authenticate();
  if (demoMode) {
    demoClient ||= import("./demo-client.js");
    const client = await demoClient;
    return client.demoCommand(request);
  }
  const timeoutMs = ["send", "steer", "temporary_turn_start", "messages"].includes(request.command)
      ? 30_000
      : ["pending_messages", "thread_activity", "thread_watch", "thread_fork_start", "thread_fork_status"].includes(request.command)
        ? 15_000
        : 0,
    controller = timeoutMs ? new AbortController() : null,
    timer = controller ? window.setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const response = await fetch("/api/command", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (response.status === 401) {
      if (trafficMonitor.enabled) await monitoredText(response, request.command || "command");
      const error = new Error("authentication expired; reload the page to sign in again");
      authentication.block(error);
      throw error;
    }
    return await monitoredJson(response, request.command || "command");
  } catch (error) {
    if (controller?.signal.aborted)
      throw Object.assign(new Error(`request timed out after ${timeoutMs} ms`), { transport: true });
    if (error instanceof TypeError || error instanceof SyntaxError) error.transport = true;
    throw error;
  } finally {
    if (timer !== null) window.clearTimeout(timer);
  }
}

export function recordPerformance(metric, durationMs, { count = 1, bytes = 0 } = {}) {
  if (!Number.isFinite(durationMs) || durationMs < 0 || !Number.isSafeInteger(count) || count < 1)
    return;
  const bucket = performanceBuckets.get(metric) || {
    metric,
    count: 0,
    total_ms: 0,
    max_ms: 0,
    total_bytes: 0,
  };
  const rounded = Math.ceil(durationMs);
  bucket.count += count;
  bucket.total_ms += rounded;
  bucket.max_ms = Math.max(bucket.max_ms, rounded);
  bucket.total_bytes += Number.isFinite(bytes) && bytes > 0 ? Math.ceil(bytes) : 0;
  performanceBuckets.set(metric, bucket);
  schedulePerformanceFlush();
}

export async function flushPerformance() {
  if (performanceFlushTimer !== null) {
    window.clearTimeout(performanceFlushTimer);
    performanceFlushTimer = null;
  }
  if (performanceFlush || !performanceBuckets.size) return performanceFlush;
  const samples = [...performanceBuckets.values()];
  performanceBuckets.clear();
  performanceFlush = command({ command: "client_performance", samples }, false)
    .catch(() => {
      for (const sample of samples) {
        const current = performanceBuckets.get(sample.metric);
        if (!current) performanceBuckets.set(sample.metric, sample);
        else {
          current.count += sample.count;
          current.total_ms += sample.total_ms;
          current.max_ms = Math.max(current.max_ms, sample.max_ms);
          current.total_bytes += sample.total_bytes;
        }
      }
    })
    .finally(() => {
      performanceFlush = null;
      schedulePerformanceFlush();
    });
  return performanceFlush;
}

if (typeof window !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) void flushPerformance();
    else schedulePerformanceFlush();
  });
}

export async function command(request, showResult = true) {
  const data = await sendCommand(request);
  if (showResult) {
    $("result").removeAttribute("data-i18n");
    $("result").textContent = JSON.stringify(data, null, 2);
  }
  if (!data.ok) {
    throw new Error(`${data.error?.code || "error"}: ${data.error?.message || "request failed"}`);
  }
  return data.result;
}

export function notify(text, bad = false, kind = null) {
  const element = $("toast");
  element.textContent = text;
  if (kind) element.dataset.kind = kind;
  else delete element.dataset.kind;
  element.style.borderColor = bad ? "var(--danger)" : "";
  element.classList.add("show");
  clearTimeout(notify.timer);
  notify.timer = setTimeout(
    () => element.classList.remove("show"),
    kind === "completion" ? 5200 : 2600,
  );
}

export async function run(action) {
  try {
    return await action();
  } catch (error) {
    notify(error.message, true);
    throw error;
  }
}

export function timeText(milliseconds, locale) {
  return milliseconds ? new Date(milliseconds).toLocaleString(locale) : "";
}

export function watchPending(threadId) {
  if (eventSocket?.readyState === WebSocket.OPEN)
    eventSocket.send(JSON.stringify({ type: "watch_pending", thread_id: threadId }));
}

function emitEvent(event) {
  for (const listener of eventListeners) listener(event);
}

async function connectEventStream() {
  if (
    demoMode ||
    eventSocket?.readyState === WebSocket.OPEN ||
    eventSocket?.readyState === WebSocket.CONNECTING
  )
    return;
  clearTimeout(eventRetryTimer);
  try {
    await authenticate();
  } catch {
    eventRetryTimer = setTimeout(connectEventStream, eventRetryDelay);
    eventRetryDelay = Math.min(eventRetryDelay * 2, 10_000);
    return;
  }
  if (
    eventSocket?.readyState === WebSocket.OPEN ||
    eventSocket?.readyState === WebSocket.CONNECTING
  )
    return;
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  eventSocket = new WebSocket(`${protocol}//${window.location.host}/api/events`);
  eventSocket.onopen = () => {
    eventRetryDelay = 500;
  };
  eventSocket.onmessage = (message) => {
    if (trafficMonitor.enabled && typeof message.data === "string")
      trafficMonitor.record("events", new TextEncoder().encode(message.data).byteLength);
    try {
      const event = JSON.parse(message.data);
      const observation = eventSequence.observe(event);
      if (!observation.accept) return;
      emitEvent(event);
      if (observation.gap) emitEvent(observation.gap);
    } catch {
      // Ignore malformed event frames; the polling path remains available for recovery.
    }
  };
  eventSocket.onclose = () => {
    eventSocket = null;
    emitEvent({ type: "bridge_event_stream", status: "disconnected" });
    eventRetryTimer = setTimeout(connectEventStream, eventRetryDelay);
    eventRetryDelay = Math.min(eventRetryDelay * 2, 10_000);
  };
  eventSocket.onerror = () => eventSocket?.close();
}

export function subscribeEvents(listener) {
  eventListeners.add(listener);
  connectEventStream();
  return () => eventListeners.delete(listener);
}

export { demoMode };
