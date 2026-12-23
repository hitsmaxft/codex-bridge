import { editPins, pinContents, projectPinMenu } from "./pin-layout.js";
import { isComposerImage } from "./file-upload.js";
import "./styles.css";
import {
  $,
  authenticate,
  command,
  demoMode,
  notify,
  recordPerformance,
  requestFilePreview,
  uploadComposerFile,
  run,
  subscribeEvents,
  watchPending,
  timeText,
} from "./api.js";
import { renderSubagentPrompts, subagentProgress, subagentProgressNode } from "./subagent-progress.js";
import { goalToggleState } from "./goal-state.js";
import { modelStatusLabel } from "./model-transition.js";
import { asyncQuestionReplyMode } from "./async-question-state.js";
import { questionPanelKey, snapshotIsCurrent } from "./floating-panel-state.js";
import { commandPickerTrigger } from "./command-picker.js";
import { diffLineKind } from "./diff-lines.js";
import {
  imageFileFromSource,
  pastedFiles,
  readClipboardImage,
  richClipboardParts,
} from "./clipboard-images.js";
import { appendLiveCommandText, commandOutputModel, isCommandTool } from "./command-output.js";
import { applyLanguage, getLanguage, LANGUAGE_STORAGE_KEY, t as tr } from "./i18n.js";
import { initUnifiedAgentUi } from "./unified-agent-ui.js";
import { MAX_PASTED_TEXT_BYTES, shouldAttachPastedText } from "./large-paste.js";
import { markdownNode } from "./markdown.js";
import { memoryCitationModel } from "./memory-citations.js";
import { mergeModelEffortUsage, mergeModelUsage, modelUsageRows } from "./model-usage.js";
import {
  shouldCollapseAssistantOutput,
  shouldCollapseUserMessage,
  toolFileList,
} from "./message-presentation.js";
import {
  recordSteerReceipt,
  mergePendingSnapshot,
  pendingInputSummary,
  reconcilePendingMessages,
  restorePendingDraft,
} from "./pending-state.js";
import {
  browserNotificationState,
  disableBrowserNotifications,
  enableBrowserNotifications,
  shouldShowBrowserNotification,
  showBrowserNotification,
} from "./browser-notifications.js";
import {
  completionMatchesActiveTurn,
  effectiveActiveTurnId,
  restoreComposerDraft,
  shouldOfferStop,
} from "./composer-state.js";
import {
  hasNewActiveThreads,
  persistExpandedProjects,
  recentSidebarThreads,
  sidebarProjectGroups,
  storedExpandedProjects,
} from "./project-state.js";
import { renderRuntimeArchitecture } from "./runtime-architecture.js";
import { taskOverview } from "./task-overview.js";
import { toolOutputImageUrls } from "./tool-image.js";
import { imageViewerItemsForTrigger, toolImageGalleryItemKey } from "./image-viewer-list.js";
import { imageNeedsVerticalScroll, scrollAfterScale } from "./image-viewer-geometry.js";
import {
  reconcileCompactionProgress,
  startCompactionProgress,
  updateCompactionProgress,
} from "./compaction-progress.js";
import { orderedTurnChildren, turnUsageHost } from "./turn-stack.js";
import { createToolGroupClock, formatRunningToolDuration, formatToolAge } from "./tool-duration.js";
import { trafficMonitor } from "./traffic-monitor.js";
import { composeVoiceTranscript } from "./voice-transcript.js";
import { weeklyUsageBuckets } from "./weekly-usage-chart.js";
import { initPasskeySettings } from "./passkey-settings.js";
import { initSettingsPanel } from "./settings-panel.js";
import {
  forgetSessionId,
  rememberSessionId,
  sessionHash,
  sessionIdFromHash,
  storedSessionId,
} from "./session-route.js";
import {
  DRAFT_STORAGE_KEY,
  applyTheme,
  persistDrafts,
  saveDraft,
  state,
  storedTheme,
  watchSystemTheme,
} from "./state.js";
import {
  activeToolGroupTarget,
  activityAgents,
  activityToolTitle,
  activityThreadIds,
  adjacentTurnIndex,
  documentOwnsMessageScroll,
  latestActivityMessages,
  messageIdentity,
  messageBottomDistance,
  messageBottomScrollTop,
  messagePersistsWhenTurnCollapsed,
  silentAssistantFinal,
  scrollTopForViewportAnchor,
  shouldFollowMessageTail,
  shouldResumeMessageTail,
  toolGroupIdentity,
  visibleTimelineMessages,
} from "./viewport-state.js";
import {
  endsToolPhase,
  activeActivityOverlay,
  activityOverlayConfirmed,
  completedActivityOverlay,
  mergeActivityProjection,
} from "./thread-activity-state.js";
document.documentElement.toggleAttribute("data-demo", demoMode);
const restoredExpandedProjects = storedExpandedProjects(window.localStorage);
if (restoredExpandedProjects !== null) {
  state.expanded = restoredExpandedProjects;
  state.expandedPreferenceSaved = true;
}

function rememberExpandedProjects() {
  state.expandedPreferenceSaved = true;
  persistExpandedProjects(window.localStorage, state.expanded);
}
function setProjectExpanded(projectPath, expanded, persist = true) {
  if (expanded) state.expanded.add(projectPath);
  else state.expanded.delete(projectPath);
  if (persist) rememberExpandedProjects();
}

function browserAudioAvailable() {
  return Boolean(
    demoMode ||
    (window.isSecureContext &&
      navigator.mediaDevices?.getUserMedia &&
      window.MediaRecorder &&
      (window.AudioContext || window.webkitAudioContext)),
  );
}

function formatResourceBytes(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes < 0) return tr("unknownValue");
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 ** 2).toFixed(bytes < 10 * 1024 ** 2 ? 1 : 0)} MiB`;
}

function renderTrafficMonitor() {
  const { enabled, totals, recent } = trafficMonitor.snapshot();
  const root = $("trafficMonitorResults");
  const recentOpen = Boolean(root.querySelector("details")?.open);
  $("trafficMonitorToggle").checked = enabled;
  $("trafficMonitorClear").hidden = !enabled;
  root.hidden = !enabled;
  if (!enabled || $("settingsPanel").hidden) return;
  root.replaceChildren();
  const totalBytes = totals.reduce((sum, item) => sum + item.bytes, 0);
  const totalCount = totals.reduce((sum, item) => sum + item.count, 0);
  const heading = document.createElement("strong");
  heading.textContent = tr("trafficMonitorTotal", {
    bytes: formatResourceBytes(totalBytes),
    count: totalCount,
  });
  root.appendChild(heading);
  if (!recent.length) {
    const empty = document.createElement("div");
    empty.className = "settings-help";
    empty.textContent = tr("trafficMonitorEmpty");
    root.appendChild(empty);
    return;
  }
  const totalsList = document.createElement("div");
  totalsList.className = "traffic-monitor-totals";
  for (const item of totals) {
    const row = document.createElement("div");
    const label = document.createElement("span");
    const value = document.createElement("span");
    label.textContent = `${item.name} · ${item.count}`;
    value.textContent = formatResourceBytes(item.bytes);
    row.append(label, value);
    totalsList.appendChild(row);
  }
  root.appendChild(totalsList);
  const details = document.createElement("details");
  details.className = "traffic-monitor-recent";
  details.open = recentOpen;
  const summary = document.createElement("summary");
  summary.textContent = tr("trafficMonitorRecent");
  details.appendChild(summary);
  for (const item of recent) {
    const row = document.createElement("div");
    const label = document.createElement("span");
    const value = document.createElement("span");
    label.textContent = `${new Date(item.time).toLocaleTimeString()} · ${item.name}`;
    value.textContent = formatResourceBytes(item.bytes);
    row.title = String(item.status);
    row.append(label, value);
    details.appendChild(row);
  }
  root.appendChild(details);
}
let trafficMonitorRenderTimer = null;
trafficMonitor.subscribe(() => {
  if ($("settingsPanel").hidden) return;
  if (trafficMonitorRenderTimer !== null) return;
  trafficMonitorRenderTimer = window.setTimeout(() => {
    trafficMonitorRenderTimer = null;
    renderTrafficMonitor();
  }, 250);
});

function renderRuntimeResources() {
  const root = $("resourceStatus"),
    resources = state.runtimeResources;
  if (!root) return;
  const wasOpen = Boolean(root.querySelector("details")?.open);
  root.textContent = "";
  if (!resources) return;
  const session = resources.session_cache || {},
    tools = resources.tool_cache || {},
    project = resources.project_cache || {},
    performanceSummary = resources.performance?.summary || [],
    serverTiming = performanceSummary.find(
      (item) => item.source === "server" && item.metric === "messages_read",
    ),
    clientTiming = performanceSummary.find(
      (item) => item.source === "client" && item.metric === "messages_visible",
    ),
    entry = document.createElement("details"),
    summary = document.createElement("summary"),
    dot = document.createElement("span"),
    name = document.createElement("span"),
    value = document.createElement("span"),
    detail = document.createElement("div");
  entry.className = "component-entry resource-entry";
  entry.open = wasOpen;
  dot.className = "component-dot";
  name.className = "component-name";
  name.textContent = tr("memoryAndCaches");
  value.className = "component-state";
  value.textContent = tr("cacheSummary", {
    used: session.message_entries ?? 0,
    capacity: session.message_capacity ?? 0,
    size: formatResourceBytes(session.rollout_bytes ?? 0),
  });
  detail.className = "component-detail resource-detail";
  for (const text of [
    tr("peakMemory", { size: formatResourceBytes(resources.memory?.peak_rss_bytes) }),
    tr("sessionMessageCache", {
      used: session.message_entries ?? 0,
      capacity: session.message_capacity ?? 0,
      messages: session.messages ?? 0,
    }),
    tr("cachedRollouts", {
      size: formatResourceBytes(session.rollout_bytes ?? 0),
      records: session.tool_records ?? 0,
    }),
    tr("toolParseCache", { threads: tools.threads ?? 0, calls: tools.tool_calls ?? 0 }),
    tr("projectIndexCache", { state: project.indexed ? tr("cached") : tr("uncached") }),
    serverTiming
      ? tr("serverMessageTiming", {
          average: serverTiming.average_ms ?? 0,
          max: serverTiming.max_ms ?? 0,
          count: serverTiming.count ?? 0,
        })
      : null,
    clientTiming
      ? tr("clientMessageTiming", {
          average: clientTiming.average_ms ?? 0,
          max: clientTiming.max_ms ?? 0,
          count: clientTiming.count ?? 0,
        })
      : null,
  ]) {
    if (!text) continue;
    const row = document.createElement("div");
    row.textContent = text;
    detail.appendChild(row);
  }
  summary.append(dot, name, value);
  entry.append(summary, detail);
  root.appendChild(entry);
}

function renderCodexGuiService(root, expanded, service) {
  if (!service) return;
  const expected = Boolean(service.interposition_expected),
    configured = Boolean(service.ws_environment_configured),
    matches = service.ws_environment_matches_expected,
    environmentReady = configured && matches !== false && !service.local_daemon_environment_set,
    stdioCount = Number(service.stdio_app_server_count || 0),
    inspectionFailed = Boolean(service.inspection_error),
    needsAttention = expected && (inspectionFailed || !environmentReady || stdioCount > 0),
    running = Boolean(service.gui_running),
    limited = !needsAttention && running && stdioCount > 0,
    entry = document.createElement("details"),
    summary = document.createElement("summary"),
    dot = document.createElement("span"),
    name = document.createElement("span"),
    value = document.createElement("span"),
    detail = document.createElement("div");
  entry.className = `component-entry${needsAttention ? " failed" : limited ? " limited" : running || (expected && environmentReady) ? " running" : ""}`;
  entry.dataset.component = "codex-gui";
  entry.open = expanded.has("codex-gui");
  dot.className = "component-dot";
  name.className = "component-name";
  name.textContent = tr("codexGuiComponent");
  value.className = "component-state";
  value.textContent = !service.available
    ? tr("componentUnavailable")
    : needsAttention
      ? tr("componentNeedsAttention")
      : running
        ? stdioCount > 0
          ? tr("componentStdio")
          : tr("componentRunning")
        : expected && environmentReady
          ? tr("componentReady")
          : tr("componentStopped");
  detail.className = "component-detail";
  for (const text of [
    running ? tr("codexGuiProcessRunning") : tr("codexGuiProcessStopped"),
    !expected
      ? configured
        ? tr("codexGuiWsUnexpected")
        : tr("codexGuiWsNotExpected")
      : !configured
        ? tr("codexGuiWsMissing")
        : matches === false
          ? tr("codexGuiWsMismatch")
          : tr("codexGuiWsReady"),
    service.local_daemon_environment_set
      ? tr("codexGuiLocalDaemonSet")
      : tr("codexGuiLocalDaemonUnset"),
    stdioCount > 0 ? tr("codexGuiStdioDetected", { count: stdioCount }) : tr("codexGuiStdioNone"),
    expected && !configured && stdioCount > 0
      ? tr("codexGuiMissingWsAndStdio")
      : expected && stdioCount > 0
        ? tr("codexGuiStdioWarning")
        : null,
    service.inspection_error
      ? tr("codexGuiInspectionError", { error: service.inspection_error })
      : null,
  ]) {
    if (!text) continue;
    const row = document.createElement("div");
    row.textContent = text;
    detail.appendChild(row);
  }
  summary.append(dot, name, value);
  entry.append(summary, detail);
  root.appendChild(entry);
}

function renderManagedServices() {
  const root = $("componentStatus"),
    services = state.managedServices;
  if (!root) return;
  renderRuntimeArchitecture(
    $("runtimeArchitecture"),
    {
      managedServices: state.managedServices,
      directAppServer: state.directAppServer,
      serverCapabilities: state.serverCapabilities,
      browserMicrophoneAvailable: browserAudioAvailable(),
    },
    tr,
  );
  renderRuntimeResources();
  const expanded = new Set(
    [...root.querySelectorAll("details[open]")].map((entry) => entry.dataset.component),
  );
  root.textContent = "";
  if (!services) return;
  const backendSelect = $("audioBackendSelect"),
    backend = services.audio_backend;
  backendSelect.value = backend?.selected || "auto";
  backendSelect.querySelector('[value="whiskey_asr"]').disabled = !backend?.whiskey_available;
  backendSelect.querySelector('[value="whisper_cpp"]').disabled = !backend?.whisper_available;
  backendSelect.disabled = !backend || Boolean(voiceSession) || voiceTranscribing;
  const heading = document.createElement("div");
  heading.className = "component-status-title";
  heading.textContent = tr("managedComponents");
  root.appendChild(heading);
  renderCodexGuiService(root, expanded, services.codex_gui);
  for (const [key, label, service] of [
    ["app-server", tr("appServerComponent"), services.app_server],
    ["ws-bridge", tr("wsBridgeComponent"), services.desktop_interposition],
    ...(services.whisper?.enabled ? [["whisper", tr("whisperComponent"), services.whisper]] : []),
    ...(services.whiskey?.enabled ? [["whiskey", tr("whiskeyBackend"), services.whiskey]] : []),
  ]) {
    const status = service?.status || {},
      enabled = Boolean(service?.enabled),
      running = enabled && (key === "whiskey" ? Boolean(service.ready) : Boolean(status.running)),
      limited = running && service?.capability === "resume_compatibility_only",
      failed = enabled && !running && Boolean(status.last_error),
      entry = document.createElement("details"),
      summary = document.createElement("summary"),
      dot = document.createElement("span"),
      name = document.createElement("span"),
      value = document.createElement("span"),
      detail = document.createElement("div");
    entry.className = `component-entry${limited ? " limited" : running ? " running" : failed ? " failed" : ""}`;
    entry.dataset.component = key;
    entry.open = expanded.has(key);
    dot.className = "component-dot";
    name.className = "component-name";
    name.textContent = label;
    value.className = "component-state";
    value.textContent = !enabled
      ? tr("componentExternal")
      : service?.fallback && !service?.needed
        ? tr("componentStandby")
        : limited
          ? tr("componentLimited")
          : running
            ? tr("componentRunning")
            : tr("componentStopped");
    detail.className = "component-detail";
    if (key === "whiskey") {
      const ownership = document.createElement("div");
      ownership.textContent = tr("whiskeyServiceDetail");
      detail.appendChild(ownership);
    } else if (enabled) {
      const restart = document.createElement("div");
      restart.textContent = tr("restartCount", { count: status.restart_count || 0 });
      detail.appendChild(restart);
    } else {
      const ownership = document.createElement("div");
      ownership.textContent = tr("componentExternalDetail");
      detail.appendChild(ownership);
    }
    if (service?.listen) {
      const listen = document.createElement("div");
      listen.textContent = tr("listenAddress", { address: service.listen });
      detail.appendChild(listen);
    }
    if (key === "whisper" && enabled) {
      for (const text of [
        service.model ? tr("whisperModel", { model: service.model }) : null,
        service.language ? tr("whisperLanguage", { language: service.language }) : null,
        service.prompt ? tr("whisperPrompt", { prompt: service.prompt }) : null,
        tr(service.simplify_chinese ? "whisperSimplifiedEnabled" : "whisperSimplifiedDisabled"),
        service.threads ? tr("whisperThreads", { count: service.threads }) : null,
      ]) {
        if (!text) continue;
        const parameter = document.createElement("div");
        parameter.textContent = text;
        detail.appendChild(parameter);
      }
    }
    if (key === "ws-bridge" && service?.capability === "resume_compatibility_only") {
      const limitation = document.createElement("div");
      limitation.textContent = tr("desktopMcpCompatibilityOnly");
      detail.appendChild(limitation);
    }
    if (key === "ws-bridge" && service?.max_frame_bytes) {
      const limits = document.createElement("div");
      limits.textContent = tr("webSocketLimits", {
        frame: formatResourceBytes(service.max_frame_bytes),
        message: formatResourceBytes(service.max_message_bytes),
      });
      detail.appendChild(limits);
    }
    if (enabled) {
      const error = document.createElement("div");
      error.textContent = status.last_error
        ? tr("lastStartupError", { error: status.last_error })
        : tr("noStartupError");
      detail.appendChild(error);
    }
    if (key === "app-server" && enabled) {
      const restartButton = document.createElement("button");
      restartButton.className = "component-action";
      restartButton.type = "button";
      restartButton.disabled = appServerRestartPending;
      restartButton.textContent = tr("restartAppServer");
      restartButton.onclick = async (event) => {
        event.stopPropagation();
        if (!window.confirm(tr("restartAppServerConfirm"))) return;
        appServerRestartPending = true;
        appServerRestartBaseline = Number(status.restart_count || 0);
        renderManagedServices();
        try {
          await command({ command: "managed_app_server_restart" }, false);
          notify(tr("restartAppServerRequested"));
        } catch (error) {
          appServerRestartPending = false;
          renderManagedServices();
          notify(error.message, true);
        }
      };
      detail.appendChild(restartButton);
    }
    summary.append(dot, name, value);
    entry.append(summary, detail);
    root.appendChild(entry);
  }
}

async function loadStatus() {
  const r = await command({ command: "status" }, false),
    backend = r.write_backend || {};
  state.directAppServer = Boolean(backend.app_server_available);
  state.appServerMode = backend.app_server_mode || null;
  state.managedServices = r.managed_services || null;
  state.serverCapabilities = r.capabilities || null;
  state.runtimeResources = r.runtime_resources || null;
  renderManagedServices();
  syncVoiceCapability();
  const appServer = state.directAppServer
    ? tr("directOnline")
    : state.appServerMode === "desktop_bundled_only"
      ? tr("bundledPrivate")
      : tr("directOffline");
  const base = r.demo
    ? tr("demoReady", { protocol: r.protocol_version })
    : tr("bridgeReady", {
        protocol: r.protocol_version,
        backend: appServer,
      });
  const schemaVersion = backend.schema_version,
    runtimeVersion = backend.runtime_version,
    runtimeBase = runtimeVersion?.replace(/-(?:bundled|standalone)$/, ""),
    mismatch = Boolean(schemaVersion && runtimeBase && schemaVersion !== runtimeBase);
  $("bridgeState").textContent = [
    base,
    schemaVersion ? `schema ${schemaVersion}` : "",
    runtimeVersion ? `app-server ${runtimeVersion}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  $("bridgeState").classList.toggle("version-mismatch", mismatch);
  $("bridgeState").title = mismatch
    ? `Schema ${schemaVersion} does not match app-server ${runtimeVersion}`
    : backend.runtime_user_agent || "";
}
let usageWindows = null;
let usageWindowsLoading = false;
let weeklyHistory = null;
let weeklyHistoryLoading = false;
let weeklyHistoryScale = "day";
function renderWeeklyHistory() {
  const root = $("weeklyHistoryChart");
  root.replaceChildren();
  for (const [scale, id] of [
    ["day", "weeklyHistoryDay"],
    ["hour", "weeklyHistoryHour"],
  ]) {
    $(id).classList.toggle("active", weeklyHistoryScale === scale);
    $(id).setAttribute("aria-pressed", String(weeklyHistoryScale === scale));
  }
  const samples = weeklyHistory?.samples || [];
  const latest = samples.findLast((sample) => Number.isFinite(sample.remaining_percent));
  $("weeklyHistorySummary").textContent = latest
    ? tr("weeklyHistoryCurrent", {
        percent: latest.remaining_percent,
        time: new Date(latest.observed_at * 1000).toLocaleString(),
      })
    : tr("weeklyHistoryEmpty");
  if (!samples.length) {
    root.textContent = tr("weeklyHistoryEmpty");
    return;
  }
  const buckets = weeklyUsageBuckets(samples, weeklyHistoryScale);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 320 154");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", tr("weeklyRemainingHistory"));
  const add = (name, attributes, parent = svg) => {
    const node = document.createElementNS("http://www.w3.org/2000/svg", name);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
    parent.append(node);
    return node;
  };
  for (const percent of [100, 50, 0]) {
    const y = 8 + (100 - percent) * 1.16;
    add("line", { x1: 27, x2: 312, y1: y, y2: y, class: "weekly-history-grid" });
    add("text", { x: 0, y: y + 3, class: "weekly-history-label" }).textContent = `${percent}`;
  }
  let path = "";
  let lineOpen = false;
  buckets.forEach((bucket, index) => {
    const value = bucket.sample?.remaining_percent;
    if (!Number.isFinite(value)) {
      lineOpen = false;
      return;
    }
    const x = 27 + (index / (buckets.length - 1)) * 285;
    const y = 8 + (100 - Math.max(0, Math.min(100, value))) * 1.16;
    path += `${lineOpen ? " L" : " M"}${x.toFixed(2)} ${y.toFixed(2)}`;
    lineOpen = true;
  });
  add("path", { d: path.trim(), class: "weekly-history-line" });
  buckets.forEach((bucket, index) => {
    const value = bucket.sample?.remaining_percent;
    const x = 27 + (index / (buckets.length - 1)) * 285;
    if (!Number.isFinite(value)) {
      if (bucket.sample?.error_code) {
        const failed = add("circle", { cx: x, cy: 124, r: 2, class: "weekly-history-failed" });
        add("title", {}, failed).textContent = tr("weeklyHistoryFailedPoint", {
          time: new Date(bucket.sample.observed_at * 1000).toLocaleString(),
        });
      }
      return;
    }
    const y = 8 + (100 - Math.max(0, Math.min(100, value))) * 1.16;
    const circle = add("circle", {
      cx: x,
      cy: y,
      r: weeklyHistoryScale === "day" ? 3.5 : 2,
      class: "weekly-history-point",
    });
    add("title", {}, circle).textContent = tr("weeklyHistoryPoint", {
      time: new Date(bucket.sample.observed_at * 1000).toLocaleString(),
      percent: value,
    });
  });
  const formatTime = (time) =>
    new Date(time).toLocaleString(
      getLanguage() === "zh" ? "zh-CN" : "en-US",
      weeklyHistoryScale === "day"
        ? { month: "numeric", day: "numeric" }
        : { month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" },
    );
  add("text", { x: 27, y: 150, class: "weekly-history-label" }).textContent = formatTime(
    buckets[0].time,
  );
  add("text", { x: 312, y: 150, "text-anchor": "end", class: "weekly-history-label" }).textContent =
    formatTime(buckets.at(-1).time);
  root.append(svg);
}
async function refreshWeeklyHistory() {
  if (weeklyHistoryLoading || document.hidden || $("settingsPanel").hidden) return;
  weeklyHistoryLoading = true;
  try {
    weeklyHistory = await command(
      {
        command: "weekly_usage_history",
        now_seconds: Math.floor(Date.now() / 1000),
      },
      false,
    );
    renderWeeklyHistory();
  } catch (error) {
    if (!weeklyHistory) $("weeklyHistoryChart").textContent = tr("weeklyHistoryUnavailable");
    $("weeklyHistoryChart").title = error.message;
  } finally {
    weeklyHistoryLoading = false;
  }
}
function renderUsageWindows() {
  const root = $("usageWindows");
  root.replaceChildren();
  if (!usageWindows) {
    root.textContent = tr("usageLoading");
    return;
  }
  const formatter = new Intl.NumberFormat(getLanguage() === "zh" ? "zh-CN" : "en-US");
  for (const [key, label] of [
    ["seven_days", "usageSevenDays"],
    ["thirty_days", "usageThirtyDays"],
  ]) {
    const usage = usageWindows[key] || {};
    const card = document.createElement("div");
    card.className = "usage-window";
    const title = document.createElement("span");
    title.className = "usage-window-title";
    title.textContent = tr(label);
    const total = document.createElement("strong");
    total.textContent = formatter.format(usage.total_tokens || 0);
    const detail = document.createElement("span");
    detail.className = "usage-window-detail";
    detail.textContent = [
      `${tr("sessionInputTokens")} ${formatter.format(usage.input_tokens || 0)}`,
      `${tr("sessionOutputTokens")} ${formatter.format(usage.output_tokens || 0)}`,
      `${tr("sessionCachedTokens")} ${formatter.format(usage.cached_input_tokens || 0)}`,
    ].join(" · ");
    card.append(title, total, detail);
    root.append(card);
  }
}
async function refreshUsageWindows() {
  if (usageWindowsLoading || document.hidden || $("settingsPanel").hidden) return;
  usageWindowsLoading = true;
  try {
    usageWindows = await command({ command: "token_usage_windows" }, false);
    renderUsageWindows();
  } catch (error) {
    if (!usageWindows) $("usageWindows").textContent = tr("usageLoadFailed");
    $("usageWindows").title = error.message;
  } finally {
    usageWindowsLoading = false;
  }
}
function setThreadHeaderExpanded(expanded) {
  if (!matchMedia("(max-width:800px)").matches) expanded = false;
  const header = document.querySelector(".thread-head"),
    title = $("threadTitle");
  header.classList.toggle("expanded", expanded);
  title.setAttribute("aria-expanded", String(expanded));
  title.title = tr(expanded ? "collapseHeader" : "expandHeader");
}
function isHistoryFullscreen() {
  return document.querySelector("main").classList.contains("history-fullscreen");
}
function syncHistoryFullscreenButton() {
  const fullscreen = isHistoryFullscreen(),
    button = $("historyFullscreenBtn"),
    labelKey = fullscreen ? "exitHistoryFullscreen" : "enterHistoryFullscreen";
  button.setAttribute("aria-pressed", String(fullscreen));
  button.dataset.i18nAriaLabel = labelKey;
  button.setAttribute("aria-label", tr(labelKey));
  button.title = tr(labelKey);
}
function setHistoryFullscreen(fullscreen) {
  const messageView = state.current ? captureMessageView() : null;
  document.querySelector("main").classList.toggle("history-fullscreen", fullscreen);
  document.documentElement.classList.toggle("history-fullscreen", fullscreen);
  setThreadHeaderExpanded(false);
  syncHistoryFullscreenButton();
  requestAnimationFrame(() => {
    restoreMessageView(messageView);
    updateTurnNavigation();
  });
}
function renderRepairHint(required = state.repairRequired) {
  state.repairRequired = Boolean(required);
  const button = $("repairHintBtn"),
    bubble = $("repairHintBubble");
  button.hidden = !state.current || !state.repairRequired;
  if (button.hidden) {
    bubble.hidden = true;
    button.setAttribute("aria-expanded", "false");
  }
}
function formatSessionDuration(milliseconds) {
  const seconds = Math.max(0, Math.round(Number(milliseconds || 0) / 1000));
  if (seconds < 60) return tr("turnDurationSeconds", { seconds });
  return tr("turnDurationMinutes", {
    minutes: Math.floor(seconds / 60),
    seconds: seconds % 60,
  });
}
function normalizeTokenUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  const read = (snake, camel) => Math.max(0, Number(usage[snake] ?? usage[camel] ?? 0) || 0);
  return {
    total_tokens: read("total_tokens", "totalTokens"),
    input_tokens: read("input_tokens", "inputTokens"),
    cached_input_tokens: read("cached_input_tokens", "cachedInputTokens"),
    cache_write_input_tokens: read("cache_write_input_tokens", "cacheWriteInputTokens"),
    output_tokens: read("output_tokens", "outputTokens"),
    reasoning_output_tokens: read("reasoning_output_tokens", "reasoningOutputTokens"),
  };
}
function tokenUsageSince(total, baseline) {
  const current = normalizeTokenUsage(total),
    before = normalizeTokenUsage(baseline);
  if (!current) return null;
  if (!before) return current;
  return Object.fromEntries(
    Object.keys(current).map((key) => [key, Math.max(0, current[key] - before[key])]),
  );
}
function cacheHitPercent(usage) {
  const input = Number(usage?.input_tokens || 0),
    cached = Number(usage?.cached_input_tokens || 0);
  return input > 0 ? (cached / input) * 100 : 0;
}
function applyThreadTokenUsage(total, turn = null, turnId = state.activeTurnId) {
  const normalizedTotal = normalizeTokenUsage(total);
  if (!normalizedTotal) return;
  state.threadStatistics = { ...(state.threadStatistics || {}), ...normalizedTotal };
  const normalizedTurn = normalizeTokenUsage(
    turn || tokenUsageSince(normalizedTotal, state.turnUsageBaseline),
  );
  state.liveTurnUsage =
    turnId && normalizedTurn ? { ...normalizedTurn, turn_id: turnId, live: true } : null;
}
function mergeThreadStatistics(statistics) {
  if (!statistics || !state.threadStatistics) return statistics;
  const merged = { ...statistics };
  for (const key of [
    "total_tokens",
    "input_tokens",
    "cached_input_tokens",
    "cache_write_input_tokens",
    "output_tokens",
    "reasoning_output_tokens",
  ]) {
    merged[key] = Math.max(Number(statistics[key] || 0), Number(state.threadStatistics[key] || 0));
  }
  merged.model_usage = mergeModelUsage(statistics.model_usage, state.threadStatistics.model_usage);
  merged.model_effort_usage = mergeModelEffortUsage(
    statistics.model_effort_usage,
    state.threadStatistics.model_effort_usage,
  );
  return merged;
}
function renderThreadStatistics(statistics = state.threadStatistics) {
  state.threadStatistics = statistics || null;
  const section = $("threadStatistics"),
    grid = $("threadStatGrid");
  section.hidden = !state.current || !statistics;
  grid.textContent = "";
  if (section.hidden) return;
  const active =
    Number(statistics.turns || 0) >
    Number(statistics.completed_turns || 0) + Number(statistics.cancelled_turns || 0);
  const values = [
    [tr("sessionDuration"), formatSessionDuration(statistics.total_duration_ms)],
    [
      tr("sessionTurns"),
      active
        ? tr("activeTurnIncluded", { count: statistics.turns || 0 })
        : String(statistics.turns || 0),
    ],
    [tr("sessionTools"), Number(statistics.tool_calls || 0).toLocaleString()],
    [tr("sessionTokens"), Number(statistics.total_tokens || 0).toLocaleString()],
    [tr("sessionInputTokens"), Number(statistics.input_tokens || 0).toLocaleString()],
    [tr("sessionOutputTokens"), Number(statistics.output_tokens || 0).toLocaleString()],
    [tr("sessionCachedTokens"), Number(statistics.cached_input_tokens || 0).toLocaleString()],
    [tr("sessionCacheHitRate"), `${cacheHitPercent(statistics).toFixed(1)}%`],
    [
      tr("sessionCacheWriteTokens"),
      Number(statistics.cache_write_input_tokens || 0).toLocaleString(),
    ],
  ];
  if (state.modelContextWindow)
    values.push([tr("modelContextWindow"), Number(state.modelContextWindow).toLocaleString()]);
  const modelRows = modelUsageRows(statistics);
  for (const [label, value] of values) {
    const item = document.createElement("div"),
      name = document.createElement("span"),
      amount = document.createElement("strong");
    name.textContent = label;
    amount.textContent = value;
    item.append(name, amount);
    if (label === tr("sessionTokens") && modelRows.length) {
      item.classList.add("thread-stat-tokens");
      const breakdown = document.createElement("div");
      breakdown.className = "thread-stat-models";
      for (const row of modelRows) {
        const line = document.createElement("div");
        line.className = "thread-stat-model";
        const model = document.createElement("span");
        const modelName = row.model === "unknown" ? tr("sessionUnknownModel") : row.model;
        const effortNames = {
          unknown: tr("sessionEffortUnknown"),
          none: tr("sessionEffortNone"),
          low: tr("sessionEffortLow"),
          medium: tr("sessionEffortMedium"),
          high: tr("sessionEffortHigh"),
          xhigh: tr("sessionEffortXhigh"),
          max: tr("sessionEffortMax"),
        };
        const effortName = row.effort ? effortNames[row.effort] || row.effort : null;
        model.textContent = effortName ? `${modelName} · ${effortName}` : modelName;
        const total = document.createElement("strong");
        total.textContent = Number(row.total_tokens || 0).toLocaleString();
        const details = document.createElement("small");
        details.textContent = [
          `${tr("sessionInputTokens")} ${Number(row.input_tokens || 0).toLocaleString()}`,
          `${tr("sessionOutputTokens")} ${Number(row.output_tokens || 0).toLocaleString()}`,
          `${tr("sessionCachedTokens")} ${Number(row.cached_input_tokens || 0).toLocaleString()}`,
        ].join(" · ");
        line.append(model, total);
        if (Number(row.input_tokens || 0) + Number(row.output_tokens || 0) > 0)
          line.append(details);
        breakdown.append(line);
      }
      item.append(breakdown);
    }
    grid.appendChild(item);
  }
}
let expandedGoalThreadId = null;
let goalStateVersion = 0;
const asyncQuestionsByThread = new Map();
const asyncNoticesByThread = new Map();
const noticeSelection = new Map();
let expandedNoticeThread = null;
let renderedNotice = null;
function noticePage() {
  const threadId = state.current?.id;
  const items = (asyncNoticesByThread.get(threadId) || []).filter(
    (item) => !answeredAsyncQuestions.has(`${threadId}:${item.item_id}`),
  );
  const index = Math.max(0, items.findIndex((item) => item.item_id === noticeSelection.get(threadId)));
  return { items, index, threadId };
}
function renderAsyncNotice() {
  const { items, index, threadId } = noticePage();
  const panel = $("asyncNotice"), body = $("asyncNoticeText");
  panel.hidden = !items.length;
  if (renderedNotice && (panel.hidden || renderedNotice.threadId !== threadId)) {
    body.replaceChildren();
    renderedNotice = null;
  }
  if (panel.hidden) {
    if (expandedNoticeThread === threadId) expandedNoticeThread = null;
    return;
  }
  const expanded = expandedNoticeThread === threadId;
  $("asyncNoticeToggle").setAttribute("aria-expanded", String(expanded));
  $("asyncNoticeCount").textContent = String(items.length);
  $("asyncNoticeActions").hidden = body.hidden = !expanded;
  if (!expanded) return;
  const item = items[index];
  noticeSelection.set(threadId, item.item_id);
  $("asyncNoticePosition").textContent = `${index + 1}/${items.length}`;
  $("asyncNoticePrev").disabled = index === 0;
  $("asyncNoticeNext").disabled = index === items.length - 1;
  const cwd = state.current?.cwd;
  if (renderedNotice?.itemId === item.item_id && renderedNotice?.text === item.text &&
      renderedNotice?.cwd === cwd) return;
  body.replaceChildren(markdownNode(item.text, markdownOptions(threadId)));
  renderedNotice = { threadId, itemId: item.item_id, text: item.text, cwd };
  body.scrollTop = 0;
}
function stepAsyncNotice(delta) {
  const { items, index, threadId } = noticePage();
  if (!items[index + delta]) return;
  noticeSelection.set(threadId, items[index + delta].item_id);
  renderAsyncNotice();
}
const answeredAsyncQuestions = new Set();
let collapsedAsyncQuestionKey = null;
let asyncQuestionStateVersion = 0;
let asyncQuestionBusy = false;
let asyncQuestionError = "";
let renderedAsyncQuestionKey = null;

function currentAsyncQuestion() {
  return (asyncQuestionsByThread.get(state.current?.id) || []).find(
    (entry) => !answeredAsyncQuestions.has(`${state.current.id}:${entry.item_id}`),
  );
}
function renderAsyncQuestion() {
  renderAsyncNotice();
  const question = currentAsyncQuestion();
  const panel = $("asyncQuestionPanel"),
    restore = $("asyncQuestionRestoreBtn");
  const key = questionPanelKey(state.current?.id, question);
  panel.hidden = !question || collapsedAsyncQuestionKey === key;
  restore.hidden = !question || collapsedAsyncQuestionKey !== key;
  if (!question) {
    renderedAsyncQuestionKey = null;
    return;
  }
  if (renderedAsyncQuestionKey !== key) {
    renderedAsyncQuestionKey = key;
    asyncQuestionError = "";
    const fields = $("asyncQuestionFields");
    fields.replaceChildren();
    for (const [index, item] of question.questions.entries()) {
      const field = document.createElement("fieldset"),
        legend = document.createElement("legend");
      legend.textContent = item.title || "";
      field.append(legend);
      if (Array.isArray(item.options)) {
        for (const [optionIndex, option] of item.options.entries()) {
          const label = document.createElement("label"),
            radio = document.createElement("input"),
            span = document.createElement("span");
          radio.type = "radio";
          radio.name = `async-question-${index}`;
          radio.value = option;
          radio.checked = optionIndex === 0;
          span.textContent = option;
          label.append(radio, span);
          field.append(label);
        }
        const other = document.createElement("label"),
          radio = document.createElement("input"),
          span = document.createElement("span");
        radio.type = "radio";
        radio.name = `async-question-${index}`;
        radio.value = "__custom__";
        span.textContent = tr("asyncQuestionOther");
        other.append(radio, span);
        field.append(other);
      }
      const custom = document.createElement("textarea");
      custom.name = `async-answer-${index}`;
      custom.setAttribute("aria-label", item.title || tr("asyncQuestionOther"));
      if (Array.isArray(item.options))
        custom.onfocus = () => {
          field.querySelector('input[value="__custom__"]').checked = true;
        };
      field.append(custom);
      fields.append(field);
    }
  }
  const active = state.activeTurnId;
  const mode = asyncQuestionReplyMode(question.turn_id, active);
  $("asyncQuestionState").textContent = asyncQuestionBusy
    ? tr("asyncQuestionBusy")
    : asyncQuestionError
      ? asyncQuestionError
    : !currentThreadWritable()
      ? tr("asyncQuestionReadOnly")
      : mode === "changed"
        ? tr("asyncQuestionChanged")
        : "";
  $("asyncQuestionState").classList.toggle("error", Boolean(asyncQuestionError));
  const submit = $("asyncQuestionSubmitBtn");
  submit.textContent = tr(mode === "steer" ? "asyncQuestionSteer" : "asyncQuestionNewTurn");
  submit.disabled = asyncQuestionBusy || !currentThreadWritable() || mode === "changed";
  $("asyncQuestionDismissBtn").disabled = asyncQuestionBusy;
}
async function refreshAsyncQuestions(threadId) {
  const version = asyncQuestionStateVersion;
  const result = await command({ command: "async_questions", thread_id: threadId }, false);
  if (!snapshotIsCurrent(version, asyncQuestionStateVersion, threadId, state.current?.id)) return;
  asyncNoticesByThread.set(threadId, Array.isArray(result.notices) ? result.notices : []);
  const previous = asyncQuestionsByThread.get(threadId) || [];
  asyncQuestionsByThread.set(threadId, Array.isArray(result.questions) ? result.questions : []);
  if (pinLayout.show_priority && (previous.length || result.questions?.length)) renderProjects();
  renderAsyncQuestion();
}
let asyncQuestionRefreshTimer = null;
function scheduleAsyncQuestionRefresh() {
  clearTimeout(asyncQuestionRefreshTimer);
  asyncQuestionRefreshTimer = null;
  if (!state.current?.id || state.current.projectless_draft || document.hidden) return;
  const threadId = state.current.id;
  asyncQuestionRefreshTimer = setTimeout(
    async () => {
      asyncQuestionRefreshTimer = null;
      if (state.current?.id === threadId) {
        await refreshAsyncQuestions(threadId).catch(() => {});
        scheduleAsyncQuestionRefresh();
      }
    },
    state.activeTurnId ? 20_000 : 90_000,
  );
}
async function submitAsyncQuestion(event) {
  event.preventDefault();
  const question = currentAsyncQuestion();
  if (!question || asyncQuestionBusy || !state.current) return;
  const threadId = state.current.id;
  requireCurrentThreadWriter();
  const mode = asyncQuestionReplyMode(question.turn_id, state.activeTurnId);
  if (mode === "changed") return;
  const fields = [...$("asyncQuestionFields").querySelectorAll("fieldset")];
  const answers = fields.map((field, index) => {
    const choice = field.querySelector(`input[name="async-question-${index}"]:checked`);
    return (
      choice && choice.value !== "__custom__" ? choice.value : field.querySelector("textarea").value
    ).trim();
  });
  if (answers.some((answer) => !answer)) {
    asyncQuestionError = tr("asyncQuestionAnswerRequired");
    renderAsyncQuestion();
    fields
      .find((field, index) => !answers[index])
      ?.querySelector("textarea")
      ?.focus();
    return;
  }
  asyncQuestionBusy = true;
  asyncQuestionError = "";
  renderAsyncQuestion();
  try {
    await command(
      {
        command: "async_question_reply",
        thread_id: threadId,
        item_id: question.item_id,
        turn_id: question.turn_id,
        answers,
        mode,
      },
      false,
    );
    answeredAsyncQuestions.add(`${threadId}:${question.item_id}`);
    if (pinLayout.show_priority) renderProjects();
    asyncQuestionStateVersion++;
    if (state.current?.id === threadId) renderAsyncQuestion();
    scheduleEventRefresh(threadId, true);
  } catch (error) {
    asyncQuestionError = error.message || String(error);
    await Promise.allSettled([refreshActivity(), refreshAsyncQuestions(threadId)]);
    throw error;
  } finally {
    asyncQuestionBusy = false;
    renderAsyncQuestion();
  }
}

async function dismissAsyncQuestion() {
  const question = currentAsyncQuestion();
  if (!question || asyncQuestionBusy || !state.current) return;
  const threadId = state.current.id;
  asyncQuestionBusy = true;
  renderAsyncQuestion();
  try {
    await command(
      { command: "async_question_dismiss", thread_id: threadId, item_id: question.item_id },
      false,
    );
    answeredAsyncQuestions.add(`${threadId}:${question.item_id}`);
    if (pinLayout.show_priority) renderProjects();
    asyncQuestionStateVersion++;
    if (state.current?.id === threadId) renderAsyncQuestion();
  } finally {
    asyncQuestionBusy = false;
    renderAsyncQuestion();
  }
}

function formatGoalDuration(value) {
  const seconds = Math.max(0, Math.floor(Number(value) || 0));
  if (seconds < 60) return tr("goalSeconds", { count: seconds });
  if (seconds < 3600) return tr("goalMinutes", { count: Math.floor(seconds / 60) });
  return tr("goalHours", { count: (seconds / 3600).toFixed(seconds < 36_000 ? 1 : 0) });
}
function renderGoalPanel() {
  const goal = state.threadGoal,
    panel = $("goalPanel"),
    restore = $("goalRestoreBtn");
  const expanded = !!goal && expandedGoalThreadId === state.current?.id;
  panel.hidden = !expanded;
  restore.hidden = !goal || expanded;
  restore.setAttribute("aria-expanded", String(expanded));
  if (!goal) {
    expandedGoalThreadId = null;
    return;
  }
  $("goalRestorePreview").textContent = goal.objective || "";
  const status = goal.status || "active",
    statusKey =
      {
        active: "goalActive",
        paused: "goalPaused",
        blocked: "goalBlocked",
        usageLimited: "goalUsageLimited",
        budgetLimited: "goalBudgetLimited",
        complete: "goalComplete",
      }[status] || "goalUnknown";
  $("goalStatus").dataset.status = status;
  $("goalStatus").textContent = tr(statusKey);
  $("goalTime").textContent = tr("goalElapsed", {
    time: formatGoalDuration(goal.timeUsedSeconds),
  });
  $("goalObjective").textContent = goal.objective || "";
  const tokenBudget = Number(goal.tokenBudget),
    tokensUsed = Math.max(0, Number(goal.tokensUsed) || 0),
    hasBudget = Number.isFinite(tokenBudget) && tokenBudget > 0;
  $("goalBudget").hidden = !hasBudget;
  if (hasBudget) {
    $("goalBudgetText").textContent =
      `${tokensUsed.toLocaleString()} / ${tokenBudget.toLocaleString()}`;
    const percent = Math.min(100, Math.max(0, (tokensUsed / tokenBudget) * 100));
    $("goalProgress").style.setProperty("--goal-progress", `${percent.toFixed(1)}%`);
    $("goalProgress").setAttribute("aria-valuenow", String(Math.round(percent)));
    $("goalProgress").setAttribute("aria-valuemin", "0");
    $("goalProgress").setAttribute("aria-valuemax", "100");
  }
  const toggle = $("goalToggleBtn"),
    { canPause, canResume } = goalToggleState(status);
  toggle.hidden = !canPause && !canResume;
  toggle.disabled = state.goalBusy || !currentThreadWritable();
  toggle.textContent = tr(canPause ? "pauseGoal" : "resumeGoal");
  $("goalEditBtn").disabled = toggle.disabled;
  $("goalDeleteBtn").hidden = status !== "paused";
  $("goalDeleteBtn").disabled = toggle.disabled;
  $("goalActionHelp").textContent = tr(
    canPause ? "pauseGoalHelp" : canResume ? "resumeGoalHelp" : "goalReadOnlyHelp",
  );
}
async function updateThreadGoal(request, successKey) {
  if (!state.current || !state.threadGoal || state.goalBusy) return;
  requireCurrentThreadWriter();
  const threadId = state.current.id;
  const version = goalStateVersion;
  state.goalBusy = true;
  renderGoalPanel();
  try {
    const result = await command(
      { ...request, thread_id: threadId },
      false,
    );
    if (snapshotIsCurrent(version, goalStateVersion, threadId, state.current?.id)) {
      goalStateVersion++;
      state.threadGoal = result.goal || null;
      renderGoalPanel();
    }
    if (state.current?.id === threadId) notify(tr(successKey));
  } finally {
    state.goalBusy = false;
    renderGoalPanel();
  }
}
function setGoalPanelCollapsed(collapsed) {
  expandedGoalThreadId = collapsed ? null : state.current?.id;
  renderGoalPanel();
}
function openGoalEditDialog() {
  if (!state.threadGoal) return;
  requireCurrentThreadWriter();
  $("goalObjectiveInput").value = state.threadGoal.objective || "";
  $("goalEditDialog").hidden = false;
  requestAnimationFrame(() => $("goalObjectiveInput").focus());
}
function closeGoalEditDialog() {
  $("goalEditDialog").hidden = true;
}
async function toggleLanguage() {
  applyLanguage(getLanguage() === "en" ? "zh" : "en");
  syncHistoryFullscreenButton();
  syncComposerPlaceholder();
  setSendMode($("sendMode").value, state.modeAutomatic);
  renderProjects();
  renderPending();
  renderComposerAttachments();
  renderComposerReference();
  syncVoiceCapability();
  renderManagedServices();
  renderUsageWindows();
  renderWeeklyHistory();
  renderAsyncQuestion();
  renderTasksButton();
  renderTaskOverviews();
  renderBrowserNotifications();
  renderGoalPanel();
  showActivity();
  await loadStatus();
  if (state.current) await openThread(state.current, { quiet: true, preserveView: true });
}
async function openDefaultProjectThread() {
  if (!state.projects.length) return;
  const project = state.projects.find((item) => item.kind !== "section") || state.projects[0];
  if (!state.expandedPreferenceSaved) setProjectExpanded(project.path, true);
  const threads = await loadProjectThreads(project);
  if (threads.length) await openThread(threads[0], { replaceHash: true });
}
let projectsLoadVersion = 0;
async function loadProjects({ restoreSession = true } = {}) {
  const version = ++projectsLoadVersion;
  const r = await command({ command: "projects", include_archived: $("archived").checked }, false);
  if (version !== projectsLoadVersion) return;
  state.projects = r.projects || [];
  state.projectLoadGeneration += 1;
  const knownPaths = new Set(state.projects.map((project) => project.path));
  for (const [path, page] of state.projectThreads) {
    if (!knownPaths.has(path) || page.includeArchived !== $("archived").checked)
      state.projectThreads.delete(path);
  }
  let removedStalePath = false;
  for (const path of state.expanded) {
    if (knownPaths.has(path)) continue;
    state.expanded.delete(path);
    removedStalePath = true;
  }
  if (removedStalePath && state.expandedPreferenceSaved) rememberExpandedProjects();
  renderProjects();
  if (state.sessionView === "recent")
    void loadRecentThreads().catch((error) => notify(error.message));
  void loadPins().then(() => renderProjects());
  if (!state.current && restoreSession) {
    const hashedId = sessionIdFromHash(window.location.hash),
      requestedId = hashedId || storedSessionId(window.localStorage);
    if (requestedId) {
      try {
        await openSessionById(requestedId, {
          fromHash: Boolean(hashedId),
          replaceHash: !hashedId,
        });
        preloadExpandedProjectThreads();
        return;
      } catch {
        state.current = null;
      }
    }
    await openDefaultProjectThread();
  }
  preloadExpandedProjectThreads();
}
let projectRefreshTimer = null;
function scheduleProjectRefresh() {
  if (projectRefreshTimer !== null) return;
  projectRefreshTimer = setTimeout(() => {
    projectRefreshTimer = null;
    loadProjects({ restoreSession: false }).catch(() => {});
  }, 100);
}
async function loadRecentThreads() {
  const generation = ++state.recentLoadGeneration;
  const includeArchived = $("archived").checked;
  state.recentThreadsLoading = true;
  renderProjects();
  try {
    const response = await command(
      { command: "ls", limit: 50, include_archived: includeArchived },
      false,
    );
    if (generation !== state.recentLoadGeneration || includeArchived !== $("archived").checked)
      return;
    state.recentThreads = (response.threads || []).slice(0, 50);
  } finally {
    if (generation === state.recentLoadGeneration) {
      state.recentThreadsLoading = false;
      renderProjects();
    }
  }
}
function toggleSessionView() {
  state.sessionView = state.sessionView === "projects" ? "recent" : "projects";
  renderProjects();
  if (state.sessionView === "recent") run(loadRecentThreads);
}
async function loadInitialView() {
  const hashedId = sessionIdFromHash(window.location.hash),
    requestedId = hashedId || storedSessionId(window.localStorage);
  if (!requestedId) return loadProjects();
  const sessionRequest = openSessionById(requestedId, {
      fromHash: Boolean(hashedId),
      replaceHash: !hashedId,
    }),
    projectsRequest = loadProjects({ restoreSession: false });
  try {
    await sessionRequest;
  } catch {
    await projectsRequest;
    if (!state.current) await openDefaultProjectThread();
    preloadExpandedProjectThreads();
    return;
  }
  await projectsRequest;
  if (state.current?.id === requestedId) await revealSessionProject(state.current);
  preloadExpandedProjectThreads();
}
let pinLayout = {};
let pinTasks = [];
let priorityRows = [];
let unreadRows = [];
const attentionEnabled = () => pinLayout.show_priority || pinLayout.show_unread;
let priorityTimer = null;
let priorityLoading = false;
let priorityDirty = false;
let priorityError = false;


function refreshPriority() {
  if (!attentionEnabled()) return;
  if (priorityLoading) {
    priorityDirty = true;
    return;
  }
  if (priorityTimer) return;
  priorityTimer = setTimeout(async () => {
    priorityTimer = null;
    if (!attentionEnabled()) return;
    priorityLoading = true;
    priorityError = false;
    if (!priorityRows.length) renderProjects();
    try {
      const result = await command({ command: "thread_priority" }, false);
      priorityRows = result.threads || [];
      unreadRows = result.unread || [];
    } catch {
      priorityError = true;
    } finally {
      priorityLoading = false;
      if (attentionEnabled()) renderProjects();
      if (priorityDirty) {
        priorityDirty = false;
        refreshPriority();
      }
    }
  }, 200);
}

let pinRevision = 0;
let pinsCollapsed = localStorage.getItem("sidebar.pinsCollapsed") === "1";
async function loadPins() {
  const revision = ++pinRevision;
  try {
    const result = await command({ command: "thread_pins" }, false),
      ids = Array.isArray(result.thread_ids) ? result.thread_ids : [];
    if (revision !== pinRevision) return;
    pinLayout = result.layout || {};
    refreshPriority();
    if (Array.isArray(result.automations)) pinTasks = result.automations;
    state.pinAvailable = Boolean(result.available);
    state.pinnedIds = new Set(ids);
    const returned = new Map(
      (Array.isArray(result.threads) ? result.threads : []).map((thread) => [thread.id, thread]),
    );
    for (const data of state.projectThreads.values()) {
      for (const thread of data.threads) {
        if (!returned.has(thread.id)) returned.set(thread.id, thread);
      }
    }
    state.pinnedThreads = ids
      .map((id) => returned.get(id))
      .filter(Boolean)
      .map((thread) => ({ ...thread, pinned: true }));
    const ranks = new Map(ids.map((id, rank) => [id, rank]));
    for (const data of state.projectThreads.values()) {
      for (const thread of data.threads) thread.pinned = state.pinnedIds.has(thread.id);
      data.threads.sort(
        (left, right) =>
          (ranks.get(left.id) ?? Number.MAX_SAFE_INTEGER) -
          (ranks.get(right.id) ?? Number.MAX_SAFE_INTEGER),
      );
    }
  } catch {
    // Keep the last confirmed pins until the next successful refresh.
  }
}
async function loadProjectThreads(project, offset = 0) {
  const generation = state.projectLoadGeneration,
    includeArchived = $("archived").checked,
    key = `${generation}:${includeArchived ? 1 : 0}:${project.path}:${offset}`;
  if (state.projectThreadLoads.has(key)) return state.projectThreadLoads.get(key);
  const request = (async () => {
    const r = await command(
      {
        command: "project_threads",
        project_path: project.path,
        include_archived: includeArchived,
        offset,
        limit: 50,
      },
      false,
    );
    if (generation !== state.projectLoadGeneration || includeArchived !== $("archived").checked)
      return [];
    const prior = offset ? state.projectThreads.get(project.path)?.threads || [] : [];
    state.projectThreads.set(project.path, {
      generation,
      includeArchived,
      threads: prior.concat(
        (r.threads || []).map((thread) => ({ ...thread, project_path: project.path })),
      ),
      available: r.available || 0,
    });
    renderProjects();
    return state.projectThreads.get(project.path).threads;
  })();
  state.projectThreadLoads.set(key, request);
  try {
    return await request;
  } finally {
    if (state.projectThreadLoads.get(key) === request) state.projectThreadLoads.delete(key);
  }
}
function preloadExpandedProjectThreads() {
  const projects = state.projects.filter(
    (project) => state.expanded.has(project.path) && state.projectThreads.get(project.path)?.generation !== state.projectLoadGeneration,
  );
  let next = 0;
  const worker = async () => {
    while (next < projects.length) {
      const project = projects[next++];
      await loadProjectThreads(project).catch(() => {});
    }
  };
  void Promise.allSettled(Array.from({ length: Math.min(3, projects.length) }, worker));
}
async function toggleProject(project, autoOpen = false) {
  if (state.expanded.has(project.path) && !autoOpen) {
    setProjectExpanded(project.path, false);
    renderProjects();
    return;
  }
  setProjectExpanded(project.path, true);
  const page = state.projectThreads.get(project.path);
  renderProjects();
  const threads = page?.generation === state.projectLoadGeneration
    ? page.threads
    : await loadProjectThreads(project);
  if (autoOpen && !state.current && threads.length) await openThread(threads[0]);
}
async function toggleThreadPin(thread) {
  if (!state.pinAvailable || state.pinBusy.has(thread.id)) return;
  const pinned = !thread.pinned,
    project = pinnedProject(thread);
  state.pinBusy.add(thread.id);
  renderProjects();
  try {
    await command({ command: "thread_pin", thread_id: thread.id, pinned }, false);
    if (pinned) state.pinnedIds.add(thread.id);
    else state.pinnedIds.delete(thread.id);
    await loadPins();
    if (!pinned && project && state.projectThreads.has(project.path)) {
      await loadProjectThreads(project);
    }
    notify(tr(pinned ? "sessionPinned" : "sessionUnpinned"));
  } finally {
    state.pinBusy.delete(thread.id);
    renderProjects();
  }
}
function threadMatches(thread, query) {
  return `${thread.title || ""} ${thread.id} ${thread.cwd || ""} ${thread.git_branch || ""}`
    .toLowerCase()
    .includes(query);
}
function setThreadRunState(threadId, runState) {
  if (!threadId || !["active", "completed", "cancelled", "failed"].includes(runState)) return;
  state.threadRunStates.set(threadId, runState);
  if (runState === "active") {
    state.updatingThreads.add(threadId);
    trackTask(threadId);
  } else state.updatingThreads.delete(threadId);
  if (state.taskTrackedIds.has(threadId)) markTaskDirty(threadId);
  renderTasksButton();
}
function completedTurnRunState(turn) {
  if (["interrupted", "cancelled", "canceled"].includes(turn?.status)) return "cancelled";
  if (turn?.status === "failed" || turn?.error) return "failed";
  if (["inProgress", "active"].includes(turn?.status)) return "active";
  return "completed";
}
const turnErrorsByThread = new Map();
const dismissedTurnErrors = new Map();
let turnErrorVersion = 0;
function turnErrorMessage(error) {
  const message = typeof error?.message === "string" ? error.message.trim() : "";
  const code = typeof error?.codexErrorInfo === "string" ? error.codexErrorInfo : "";
  return (message || code || tr("notificationRunFailed")).slice(0, 2000);
}
function renderTurnError() {
  const threadId = state.current?.id;
  const entry = turnErrorsByThread.get(threadId);
  const key = entry && `${entry.turnId}:${entry.message}:${entry.willRetry}`;
  const visible = entry && dismissedTurnErrors.get(threadId) !== key;
  $("turnErrorBanner").hidden = !visible;
  $("turnErrorStopBtn").hidden = !visible || !entry.willRetry || !state.activeTurnId;
  if (visible)
    $("turnErrorText").textContent = tr(
      entry.willRetry ? "turnRetryingError" : "turnStoppedError",
      { error: entry.message },
    );
}
function setTurnError(threadId, turnId, error, willRetry) {
  if (!threadId) return;
  const message = turnErrorMessage(error);
  const previous = turnErrorsByThread.get(threadId);
  if (
    previous?.turnId === turnId &&
    previous.message === message &&
    previous.willRetry === willRetry
  )
    return;
  turnErrorsByThread.set(threadId, { turnId, message, willRetry });
  turnErrorVersion++;
  if (state.current?.id === threadId) renderTurnError();
}
function clearTurnError(threadId) {
  if (!turnErrorsByThread.delete(threadId)) return;
  dismissedTurnErrors.delete(threadId);
  turnErrorVersion++;
  if (state.current?.id === threadId) renderTurnError();
}
async function refreshLastTurnError(threadId) {
  const version = turnErrorVersion;
  const result = await command({ command: "thread_last_error", thread_id: threadId }, false);
  if (!snapshotIsCurrent(version, turnErrorVersion, threadId, state.current?.id)) return;
  if (result.status === "failed" && result.error)
    setTurnError(threadId, result.turn_id, result.error, false);
}
function knownThread(threadId) {
  return (
    state.pinnedThreads.find((thread) => thread.id === threadId) ||
    [...state.projectThreads.values()]
      .flatMap((entry) => entry.threads)
      .find((thread) => thread.id === threadId) ||
    (state.current?.id === threadId ? state.current : null)
  );
}
function renderBrowserNotifications() {
  const status = browserNotificationState(globalThis.Notification, window.localStorage),
    button = $("notificationBtn"),
    help = $("notificationHelp");
  if (!button || !help) return;
  button.disabled = !status.supported || status.permission === "denied";
  button.dataset.enabled = String(status.enabled);
  button.textContent = tr(
    !status.supported
      ? "notificationsUnsupported"
      : status.permission === "denied"
        ? "notificationsBlocked"
        : status.enabled
          ? "disableNotifications"
          : "enableNotifications",
  );
  help.textContent = tr(
    !status.supported
      ? "notificationsUnsupportedHelp"
      : status.permission === "denied"
        ? "notificationsBlockedHelp"
        : status.enabled
          ? "notificationsEnabledHelp"
          : "notificationsDisabledHelp",
  );
}
async function toggleBrowserNotifications() {
  const status = browserNotificationState(globalThis.Notification, window.localStorage),
    next = status.enabled
      ? disableBrowserNotifications(globalThis.Notification, window.localStorage)
      : await enableBrowserNotifications(globalThis.Notification, window.localStorage);
  renderBrowserNotifications();
  if (next.permission === "granted") {
    notify(tr(next.enabled ? "notificationsEnabled" : "notificationsDisabled"));
  }
}
let deferredCompletionToast = null,
  previousAppServerService = null,
  appServerRestartPending = false,
  appServerRestartBaseline = 0;

function notifyServiceEvent(body, bad = false) {
  const useSystemNotification = shouldShowBrowserNotification({
    NotificationApi: globalThis.Notification,
    storage: window.localStorage,
    documentHidden: document.hidden,
    windowFocused: document.hasFocus(),
  });
  if (useSystemNotification) {
    showBrowserNotification(globalThis.Notification, {
      title: tr("appServerComponent"),
      body,
      tag: "codex-bridge:app-server",
      onClick: () => window.focus(),
    });
  } else {
    notify(body, bad);
  }
}

function observeAppServerService(service) {
  if (!service) return;
  const next = {
      running: Boolean(service.enabled && service.status?.running),
      restartCount: Number(service.status?.restart_count || 0),
      error: service.status?.last_error || null,
    },
    previous = previousAppServerService;
  previousAppServerService = next;
  if (!previous) return;
  if (appServerRestartPending && next.running && next.restartCount > appServerRestartBaseline) {
    appServerRestartPending = false;
    notifyServiceEvent(tr("appServerRecovered"));
    return;
  }
  if (previous.running && !next.running) {
    notifyServiceEvent(
      next.error ? tr("appServerStopped", { reason: next.error }) : tr("appServerUnavailable"),
      true,
    );
  } else if (!previous.running && next.running) {
    notifyServiceEvent(tr("appServerRecovered"));
  }
}
function notifyTurnFinished(threadId, runState, turnId) {
  if (turnId) {
    if (state.notifiedTurnIds.has(turnId)) return;
    state.notifiedTurnIds.add(turnId);
    while (state.notifiedTurnIds.size > 100) {
      state.notifiedTurnIds.delete(state.notifiedTurnIds.values().next().value);
    }
  }
  const thread = knownThread(threadId),
    title = thread?.title || tr("session"),
    body = tr(
      runState === "failed"
        ? "notificationRunFailed"
        : runState === "cancelled"
          ? "notificationRunCancelled"
          : "notificationRunCompleted",
    ),
    notificationState = browserNotificationState(globalThis.Notification, window.localStorage),
    useSystemNotification = shouldShowBrowserNotification({
      NotificationApi: globalThis.Notification,
      storage: window.localStorage,
      documentHidden: document.hidden,
      windowFocused: document.hasFocus(),
    });
  if (!useSystemNotification) {
    if (!notificationState.supported || notificationState.permission !== "granted") {
      const text = `${title} · ${body}`;
      if (document.hidden) deferredCompletionToast = text;
      else notify(text, false, "completion");
    }
    return;
  }
  showBrowserNotification(globalThis.Notification, {
    title,
    body,
    tag: `codex-bridge:${threadId}`,
    onClick: () => {
      window.focus();
      window.location.hash = sessionHash(threadId);
    },
  });
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden || !deferredCompletionToast) return;
  notify(deferredCompletionToast, false, "completion");
  deferredCompletionToast = null;
});
function trackTask(threadId) {
  if (!threadId) return;
  state.taskTrackedIds.add(threadId);
  const terminalIds = [...state.taskTrackedIds].filter(
    (id) => state.threadRunStates.get(id) !== "active",
  );
  while (terminalIds.length > 8) {
    const stale = terminalIds.shift();
    state.taskTrackedIds.delete(stale);
    state.taskOverviews.delete(stale);
    state.taskDirtyIds.delete(stale);
  }
}
function markTaskDirty(threadId) {
  if (!state.taskTrackedIds.has(threadId)) return;
  state.taskDirtyIds.add(threadId);
  scheduleTasksRefresh();
}
function taskStateLabel(runState) {
  return tr(
    runState === "active"
      ? "taskActive"
      : runState === "completed"
        ? "taskCompleted"
        : runState === "cancelled"
          ? "taskCancelled"
          : "taskFailed",
  );
}
function renderTasksButton() {
  const count = [...state.threadRunStates.values()].filter((value) => value === "active").length,
    badge = $("tasksCount"),
    button = $("tasksBtn");
  if (!badge || !button) return;
  badge.textContent = String(count);
  badge.hidden = count === 0;
  button.classList.toggle("has-active", count > 0);
  button.setAttribute("aria-label", tr("tasksAriaCount", { count }));
}
function taskMessageNode(
  text,
  className,
  threadId,
  { collapsible = false, expanded = false } = {},
) {
  const message = document.createElement("section"),
    body = document.createElement("div");
  message.className = `message ${className} task-message`;
  body.className = "message-body";
  body.appendChild(markdownNode(text, markdownOptions(threadId)));
  message.appendChild(body);
  if (collapsible && (text.length > 360 || text.split("\n").length > 8)) {
    const toggle = document.createElement("button"),
      sync = () => {
        message.classList.toggle("expanded", expanded);
        toggle.textContent = tr(expanded ? "showLess" : "showMore");
        toggle.setAttribute("aria-expanded", String(expanded));
      };
    message.classList.add("collapsible");
    toggle.className = "task-message-toggle";
    toggle.type = "button";
    toggle.onclick = () => {
      expanded = !expanded;
      sync();
    };
    sync();
    message.appendChild(toggle);
  }
  return message;
}
function taskEventNode(overview, runState, threadId) {
  const event = document.createElement("section"),
    body = document.createElement("div");
  event.className = "message assistant task-message task-event";
  body.className = "message-body";
  if (overview?.activity?.phase === "compacting") {
    body.textContent = tr("taskCompacting");
  } else if (overview?.activity?.active_tool || overview?.latestTool) {
    const activeToolName = overview.activity?.active_tool,
      tool =
        activeToolName && overview.latestTool?.name !== activeToolName
          ? { name: activeToolName, preview: activeToolName, status: "running" }
          : overview.latestTool || {
              name: activeToolName,
              preview: activeToolName,
              status: "running",
            },
      row = document.createElement("div"),
      icon = document.createElement("span"),
      text = document.createElement("span"),
      running = runState === "active" && (activeToolName === tool.name || !toolFinished(tool));
    row.className = "task-event-tool";
    icon.className = `tool-icon ${toolIconClass(tool.name)}`;
    text.textContent =
      activityToolTitle(tool, knownThread(threadId)) ||
      `${toolActionText(tool.name, running)} ${toolSummaryPreview(tool)}`.trim();
    row.append(icon, text);
    body.appendChild(row);
  } else if (runState === "active") {
    body.textContent = tr("taskThinking");
  } else {
    body.textContent = taskStateLabel(runState);
  }
  event.appendChild(body);
  return event;
}
function taskCardNode(threadId, overview, runState, replyExpanded = false) {
  const card = document.createElement("article"),
    head = document.createElement("header"),
    title = document.createElement("h3"),
    open = document.createElement("a"),
    status = document.createElement("span"),
    thread = overview?.thread || knownThread(threadId);
  card.className = `task-entry ${runState}`;
  card.dataset.threadId = threadId;
  head.className = "task-entry-head";
  title.className = "task-entry-title";
  title.textContent = thread?.title || threadId;
  open.className = "task-open";
  open.href = sessionHash(threadId);
  open.textContent = tr("openSession");
  open.onclick = (event) => {
    event.preventDefault();
    closeTasksDialog();
    run(() => openSessionById(threadId));
  };
  status.className = `thread-run-state ${runState} task-status`;
  status.title = taskStateLabel(runState);
  status.setAttribute("aria-label", status.title);
  head.append(title, open, status);
  card.appendChild(head);
  if (overview?.userText) card.appendChild(taskMessageNode(overview.userText, "user", threadId));
  if (overview?.assistantText)
    card.appendChild(
      taskMessageNode(overview.assistantText, "assistant", threadId, {
        collapsible: true,
        expanded: replyExpanded,
      }),
    );
  if (overview?.error) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = tr("taskLoadFailed");
    card.appendChild(empty);
  } else if (overview) {
    if (runState === "active" || !overview.assistantText)
      card.appendChild(taskEventNode(overview, runState, threadId));
  } else {
    const loading = document.createElement("div");
    loading.className = "empty";
    loading.textContent = tr("loadingLatest");
    card.appendChild(loading);
  }
  card.dataset.signature = JSON.stringify({ overview, runState, language: getLanguage() });
  return card;
}
function renderTaskOverviews() {
  const root = $("tasksList");
  if (!root || !state.tasksOpen) return;
  const existing = new Map(
      [...root.querySelectorAll(":scope > .task-entry")].map((card) => [
        card.dataset.threadId,
        card,
      ]),
    ),
    ids = [...state.taskTrackedIds].sort((left, right) => {
      const leftActive = state.threadRunStates.get(left) === "active" ? 1 : 0,
        rightActive = state.threadRunStates.get(right) === "active" ? 1 : 0;
      return rightActive - leftActive;
    }),
    fragment = document.createDocumentFragment();
  if (!ids.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = tr("noTrackedTasks");
    root.replaceChildren(empty);
    return;
  }
  for (const threadId of ids) {
    const overview = state.taskOverviews.get(threadId),
      runState = state.threadRunStates.get(threadId) || "active",
      signature = JSON.stringify({ overview, runState, language: getLanguage() }),
      previous = existing.get(threadId);
    fragment.appendChild(
      previous?.dataset.signature === signature
        ? previous
        : taskCardNode(
            threadId,
            overview,
            runState,
            Boolean(previous?.querySelector(".task-message.assistant.expanded")),
          ),
    );
  }
  root.replaceChildren(fragment);
}
let tasksRefreshTimer = null;
let tasksFallbackTimer = null;
let lastTaskOverviewRefresh = 0;
function scheduleTasksRefresh(delay = 180) {
  if (!state.tasksOpen || document.hidden || tasksRefreshTimer) return;
  const wait = Math.max(delay, 2500 - (Date.now() - lastTaskOverviewRefresh));
  tasksRefreshTimer = setTimeout(() => {
    tasksRefreshTimer = null;
    refreshTaskOverviews().catch(() => {});
  }, wait);
}
function scheduleTasksFallback() {
  clearTimeout(tasksFallbackTimer);
  tasksFallbackTimer = null;
  if (!state.tasksOpen || document.hidden) return;
  tasksFallbackTimer = setTimeout(
    async () => {
      tasksFallbackTimer = null;
      try {
        await refreshTaskOverviews();
      } catch {
        // The next fallback or live event can retry a failed read.
      } finally {
        scheduleTasksFallback();
      }
    },
    state.eventStreamConnected ? 15_000 : 5000,
  );
}
async function refreshTaskOverviews(force = false) {
  if (!state.tasksOpen || document.hidden || state.tasksRefreshing) return;
  const ids = [...state.taskTrackedIds].filter(
    (threadId) =>
      force ||
      !state.taskOverviews.has(threadId) ||
      state.taskDirtyIds.has(threadId) ||
      state.threadRunStates.get(threadId) === "active",
  );
  if (!ids.length) return renderTaskOverviews();
  state.tasksRefreshing = true;
  lastTaskOverviewRefresh = Date.now();
  $("tasksBtn").classList.add("refreshing");
  for (const threadId of ids) state.taskDirtyIds.delete(threadId);
  try {
    await Promise.all(
      ids.map(async (threadId) => {
        try {
          const [messages, activity] = await Promise.all([
            command({ command: "messages", thread_id: threadId, before: null, limit: 20 }, false),
            command({ command: "thread_activity", thread_id: threadId }, false),
          ]);
          const overview = taskOverview(messages, activity),
            runState = state.threadRunStates.get(threadId),
            previousAttempts = state.taskOverviews.get(threadId)?.terminalRefreshes || 0;
          if (runState !== "active" && !overview.assistantText && previousAttempts < 4) {
            overview.terminalRefreshes = previousAttempts + 1;
            state.taskDirtyIds.add(threadId);
          }
          state.taskOverviews.set(threadId, overview);
        } catch {
          if (!state.taskOverviews.has(threadId))
            state.taskOverviews.set(threadId, { error: true });
        }
      }),
    );
  } finally {
    state.tasksRefreshing = false;
    $("tasksBtn").classList.remove("refreshing");
    renderTaskOverviews();
    if (state.taskDirtyIds.size) scheduleTasksRefresh();
  }
}
function openTasksDialog() {
  for (const [threadId, runState] of state.threadRunStates) {
    if (runState === "active") trackTask(threadId);
  }
  state.tasksOpen = true;
  $("tasksDialog").hidden = false;
  renderTaskOverviews();
  refreshTaskOverviews(true).catch(() => {});
  scheduleTasksFallback();
}
function closeTasksDialog() {
  state.tasksOpen = false;
  $("tasksDialog").hidden = true;
  clearTimeout(tasksRefreshTimer);
  tasksRefreshTimer = null;
  clearTimeout(tasksFallbackTimer);
  tasksFallbackTimer = null;
}
const THREAD_ARCHIVE_SWIPE_WIDTH = 76;
let openThreadArchiveRow = null;
function setThreadArchiveSwipe(row, open, { immediate = false } = {}) {
  const action = row.querySelector(".thread-archive-action");
  if (immediate) {
    row.classList.add("swipe-immediate");
    requestAnimationFrame(() =>
      requestAnimationFrame(() => row.classList.remove("swipe-immediate")),
    );
  }
  row.classList.toggle("swipe-open", open);
  row.style.setProperty("--thread-swipe-offset", `${open ? THREAD_ARCHIVE_SWIPE_WIDTH : 0}px`);
  if (action) {
    action.tabIndex = open ? 0 : -1;
    action.setAttribute("aria-hidden", String(!open));
  }
  if (open) openThreadArchiveRow = row;
  else if (openThreadArchiveRow === row) openThreadArchiveRow = null;
}
function closeThreadArchiveSwipe(except = null, { immediate = false } = {}) {
  if (!openThreadArchiveRow || openThreadArchiveRow === except) return;
  setThreadArchiveSwipe(openThreadArchiveRow, false, { immediate });
}
function bindThreadArchiveSwipe(row, content) {
  let gesture = null,
    suppressOpenUntil = 0;
  row.addEventListener(
    "touchstart",
    (event) => {
      if (!matchMedia("(max-width:800px)").matches || event.touches.length !== 1) return;
      if (event.target.closest(".thread-archive-action")) return;
      event.stopPropagation();
      const touch = event.touches[0],
        startOffset = row.classList.contains("swipe-open") ? THREAD_ARCHIVE_SWIPE_WIDTH : 0;
      gesture = {
        x: touch.clientX,
        y: touch.clientY,
        horizontal: false,
        startOffset,
        offset: startOffset,
      };
    },
    { passive: true },
  );
  row.addEventListener(
    "touchmove",
    (event) => {
      if (!gesture || event.touches.length !== 1) return;
      event.stopPropagation();
      const touch = event.touches[0],
        dx = touch.clientX - gesture.x,
        dy = touch.clientY - gesture.y;
      if (!gesture.horizontal && Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx) * 1.2) {
        closeThreadArchiveSwipe(null, { immediate: true });
        gesture = null;
        return;
      }
      if (!gesture.horizontal && Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.2) {
        closeThreadArchiveSwipe(row, { immediate: true });
        gesture.horizontal = true;
        row.classList.add("swipe-dragging");
      }
      if (!gesture.horizontal) return;
      event.preventDefault();
      gesture.offset = Math.max(0, Math.min(THREAD_ARCHIVE_SWIPE_WIDTH, gesture.startOffset + dx));
      row.style.setProperty("--thread-swipe-offset", `${gesture.offset}px`);
    },
    { passive: false },
  );
  const finish = (event) => {
    if (!gesture) return;
    event.stopPropagation();
    row.classList.remove("swipe-dragging");
    if (gesture.horizontal) {
      suppressOpenUntil = performance.now() + 500;
      setThreadArchiveSwipe(row, gesture.offset >= THREAD_ARCHIVE_SWIPE_WIDTH * 0.45);
    } else closeThreadArchiveSwipe(row);
    gesture = null;
  };
  row.addEventListener("touchend", finish, { passive: true });
  row.addEventListener(
    "touchcancel",
    (event) => {
      if (!gesture) return;
      event.stopPropagation();
      row.classList.remove("swipe-dragging");
      setThreadArchiveSwipe(row, gesture.startOffset > 0);
      gesture = null;
    },
    { passive: true },
  );
  content.addEventListener(
    "click",
    (event) => {
      if (performance.now() < suppressOpenUntil) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (!row.classList.contains("swipe-open")) return;
      event.preventDefault();
      event.stopPropagation();
      setThreadArchiveSwipe(row, false);
    },
    true,
  );
}
function threadRow(thread) {
  const row = document.createElement("div");
  row.className = `thread-row${state.pinAvailable && !thread.archived ? "" : " no-pin"}`;
  const content = document.createElement("div"),
    button = document.createElement("button");
  content.className = "thread-row-content";
  button.className = "thread" + (state.current?.id === thread.id ? " active" : "");
  button.innerHTML = '<div class="thread-name"></div><div class="thread-meta"></div>';
  const name = document.createElement("span");
  name.textContent = thread.title || thread.id;
  if (thread.compressed ?? thread.rollout_path?.endsWith(".jsonl.zst")) {
    const marker = document.createElement("span");
    marker.className = "thread-compressed";
    marker.textContent = "🗜︎";
    marker.title = tr("compressedHistory");
    marker.setAttribute("role", "img");
    marker.setAttribute("aria-label", marker.title);
    name.prepend(marker);
  }
  button.children[0].appendChild(name);
  const runState =
    state.threadRunStates.get(thread.id) ||
    (state.updatingThreads.has(thread.id) ? "active" : null);
  if (runState) {
    const indicator = document.createElement("span"),
      label = tr(
        runState === "active"
          ? "modelRunning"
          : runState === "completed"
            ? "runCompleted"
            : "runFailedOrCancelled",
      );
    indicator.className = `thread-run-state ${runState}`;
    indicator.setAttribute("aria-label", label);
    indicator.title = label;
    button.children[0].appendChild(indicator);
  }
  button.children[1].textContent = `${thread.git_branch || tr("noBranch")} · ${timeText(thread.updated_at_ms, getLanguage() === "zh" ? "zh-CN" : "en")}${thread.archived ? ` · ${tr("archived")}` : ""}`;
  if (thread.priority) {
    const label = { waiting: "pinWaiting", active: "modelRunning", unread: "pinUnread" };
    button.children[1].prepend(tr(label[thread.priority]) + " · ");
  }
  button.onclick = () => openThread(thread);
  content.appendChild(button);
  if (state.pinAvailable && !thread.archived) {
    const pin = document.createElement("button"),
      label = tr(thread.pinned ? "unpinSession" : "pinSession");
    pin.className = `thread-pin${thread.pinned ? " pinned" : ""}`;
    pin.type = "button";
    pin.innerHTML =
      '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M9 3h6l-1 6 3 3v2H7v-2l3-3-1-6Zm3 11v7" /></svg>';
    pin.title = label;
    pin.setAttribute("aria-label", label);
    pin.setAttribute("aria-pressed", String(Boolean(thread.pinned)));
    pin.disabled = state.pinBusy.has(thread.id);
    pin.onclick = () => run(() => toggleThreadPin(thread));
    content.appendChild(pin);
  }
  if (!thread.archived) {
    const archive = document.createElement("button");
    archive.className = "thread-archive-action";
    archive.type = "button";
    archive.textContent = tr("archiveSession");
    archive.title = tr("archiveSession");
    archive.setAttribute("aria-label", `${tr("archiveSession")}: ${thread.title || thread.id}`);
    archive.setAttribute("aria-hidden", "true");
    archive.tabIndex = -1;
    archive.disabled = state.archiveBusy.has(thread.id);
    archive.onclick = (event) => {
      event.stopPropagation();
      run(() => archiveThread(thread));
    };
    row.appendChild(archive);
    bindThreadArchiveSwipe(row, content);
  }
  row.appendChild(content);
  return row;
}
function pinnedProject(thread) {
  if (thread.project_path) {
    const assigned = state.projects.find((project) => project.path === thread.project_path);
    if (assigned) return assigned;
  }
  for (const [projectPath, data] of state.projectThreads) {
    if (data.threads.some((candidate) => candidate.id === thread.id))
      return state.projects.find((project) => project.path === projectPath);
  }
  const cwd = String(thread.cwd || "").replace(/\/+$/, "");
  return state.projects
    .filter((project) => {
      const path = String(project.path).replace(/\/+$/, "");
      return cwd === path || cwd.startsWith(`${path}/`);
    })
    .sort((left, right) => String(right.path).length - String(left.path).length)[0];
}
function updateSessionHash(threadId, replace = false) {
  const hash = sessionHash(threadId);
  if (window.location.hash === hash) return;
  window.history[replace ? "replaceState" : "pushState"](null, "", hash);
}
async function revealSessionProject(thread) {
  const project = pinnedProject(thread);
  if (!pinLayout.hide_pinned && state.pinnedIds.has(thread.id))
    return renderProjects();
  if (!project) return renderProjects();
  if (project.section_path) setProjectExpanded(project.section_path, true);
  setProjectExpanded(project.path, true);
  if (!state.projectThreads.has(project.path)) await loadProjectThreads(project);
  else renderProjects();
}
async function openSessionById(threadId, { fromHash = false, replaceHash = false } = {}) {
  const previous = state.current;
  const known = state.pinnedThreads.find((thread) => thread.id === threadId) ||
    [...state.projectThreads.values()]
      .flatMap((entry) => entry.threads)
      .find((thread) => thread.id === threadId) || {
      id: threadId,
      title: threadId,
      cwd: "",
      git_branch: null,
    };
  try {
    await openThread(known, { writeHash: !fromHash, replaceHash });
    await revealSessionProject(state.current);
  } catch (error) {
    state.current = previous;
    renderProjects();
    if (previous) await openThread(previous, { quiet: true, writeHash: false });
    throw error;
  }
}
function renderProjects() {
  const q = $("search").value.trim().toLowerCase(),
    root = $("projects");
  const viewButton = $("sessionViewBtn"),
    recent = state.sessionView === "recent",
    viewLabel = tr(recent ? "projectSessions" : "recentSessions");
  viewButton.setAttribute("aria-pressed", String(recent));
  viewButton.setAttribute("aria-label", viewLabel);
  viewButton.title = viewLabel;
  closeThreadArchiveSwipe();
  root.textContent = "";
  const { folders, tasks } = pinContents(state.projects, pinTasks, pinLayout);
  const matchesProject = (p) =>
    `${p.kind === "chats" ? tr("chats") : p.name} ${p.kind === "chats" ? "" : p.path}`
      .toLowerCase().includes(q) ||
    state.projectThreads.get(p.path)?.threads.some((t) => (pinLayout.hide_pinned || !state.pinnedIds.has(t.id)) && threadMatches(t, q));
  const visibleFolders = folders.filter(matchesProject);
  const visibleTasks = tasks.filter((task) => task.name.toLowerCase().includes(q));
  const pinned = pinLayout.hide_pinned ? [] : state.pinnedThreads.filter((thread) => threadMatches(thread, q));
  const recentThreads = recent
    ? recentSidebarThreads(
        state.recentThreads.filter((item) => threadMatches(item, q)),
        pinned,
      )
    : null;
  const visiblePinned = recentThreads?.pinned || pinned;
  const pinnedIds = new Set(visiblePinned.map((thread) => thread.id));
  const matchesAttention = (thread) => !pinnedIds.has(thread.id) && threadMatches(thread, q);
  const waiting = new Map();
  if (pinLayout.show_priority) {
    for (const [id, questions] of asyncQuestionsByThread) {
      if (!questions.some((item) => !answeredAsyncQuestions.has(id + ":" + item.item_id))) continue;
      const row = priorityRows.find((t) => t.id === id) || unreadRows.find((t) => t.id === id) ||
        (state.current?.id === id ? state.current : state.recentThreads.find((t) => t.id === id));
      if (row && !row.archived) waiting.set(id, { ...row, priority: "waiting" });
    }
  }
  const priority = pinLayout.show_priority
    ? [...waiting.values(), ...priorityRows.filter((t) => !waiting.has(t.id))].filter(matchesAttention) : [];
  const unread = pinLayout.show_unread
    ? unreadRows.filter((t) => !waiting.has(t.id) && matchesAttention(t)) : [];
  const pinCount = visiblePinned.length + visibleFolders.length + visibleTasks.length + priority.length + unread.length;
  if (pinCount || (!q && state.pinAvailable)) {
    const section = document.createElement("section"),
      heading = document.createElement("div"),
      toggle = document.createElement("button"),
      more = document.createElement("button"),
      list = document.createElement("div");
    section.className = "pinned-section";
    heading.className = "pinned-heading";
    toggle.className = "pin-toggle";
    toggle.innerHTML = '<span></span><span></span><span class="pinned-count"></span>';
    toggle.children[1].textContent = tr("pinnedSessions");
    toggle.children[2].textContent = String(pinCount);
    list.className = "pinned-threads";
    const sync = (collapsed) => {
      list.hidden = collapsed;
      toggle.children[0].textContent = list.hidden ? "▸" : "▾";
      toggle.setAttribute("aria-expanded", String(!list.hidden));
    };
    sync(pinsCollapsed && !q);
    toggle.disabled = !pinCount && !attentionEnabled();
    toggle.onclick = () => {
      sync(!list.hidden);
      if (!q) {
        pinsCollapsed = list.hidden;
        localStorage.setItem("sidebar.pinsCollapsed", pinsCollapsed ? "1" : "0");
      }
    };
    more.className = "pin-options";
    more.textContent = "⋯";
    more.title = tr("editPins");
    more.setAttribute("aria-label", more.title);
    more.onclick = () => editPins({
      layout: pinLayout, tr,
      save: async (layout) => {
        const result = await command({ command: "pin_layout_set", layout }, false);
        pinRevision++;
        pinLayout = result.layout;
        refreshPriority();
        renderProjects();
      },
    });
    heading.append(toggle, more);
    for (const thread of visiblePinned) list.appendChild(threadRow(thread));
    function appendGroup(key, label, rows) {
      const storageKey = "sidebar." + key + "Collapsed";
      const group = document.createElement("details"), title = document.createElement("summary");
      group.className = "priority-group";
      group.open = localStorage.getItem(storageKey) !== "1" || Boolean(q);
      title.textContent = tr(label) + " · " +
        (priorityLoading && !rows.length ? tr("loading") : rows.length);
      group.append(title);
      group.ontoggle = () => {
        if (!q && group.isConnected) {
          localStorage.setItem(storageKey, group.open ? "0" : "1");
        }
      };
      if (priorityError) {
        const retry = document.createElement("button");
        retry.textContent = tr("pinRetry");
        retry.onclick = refreshPriority;
        group.append(retry);
      }
      for (const thread of rows)
        group.append(threadRow({ ...thread, pinned: state.pinnedIds.has(thread.id) }));
      list.append(group);
    }
    if (pinLayout.show_priority) appendGroup("priority", "pinPriority", priority);
    if (pinLayout.show_unread) appendGroup("unread", "pinUnread", unread);
    for (const task of visibleTasks) {
      const button = document.createElement("button");
      button.className = "thread pinned-task";
      button.textContent = "◷ " + task.name;
      const status = document.createElement("small");
      status.textContent = !task.thread_id ? tr("pinNoRun") :
        tr(task.status === "PAUSED" ? "goalPaused" : "pinScheduled");
      button.append(status);
      button.disabled = !task.thread_id;
      button.onclick = () => run(() => openSessionById(task.thread_id));
      list.append(button);
    }
    for (const folder of visibleFolders) list.append(projectNode(folder));
    section.append(heading, list);
    root.appendChild(section);
  }
  if (recent) {
    const list = document.createElement("div");
    list.className = "recent-threads";
    for (const thread of recentThreads.recent) list.appendChild(threadRow(thread));
    if (!list.childElementCount && !pinCount) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.style.padding = "12px";
      empty.textContent = tr(state.recentThreadsLoading ? "loadingSessions" : "noRecentSessions");
      list.appendChild(empty);
    }
    root.appendChild(list);
    return;
  }
  const matchingProjects = state.projects.filter((p) => !folders.includes(p) && matchesProject(p));
  const sectionParents = state.projects.filter(
    (section) =>
      section.kind === "section" &&
      matchingProjects.some((project) => project.section_path === section.path),
  );
  const projects = [
    ...new Map([...matchingProjects, ...sectionParents].map((p) => [p.path, p])).values(),
  ];
  if (!projects.length && !pinCount) {
    root.insertAdjacentHTML("beforeend", `<div class="empty" style="padding:12px">${tr("noMatchingProjects")}</div>`);
    return;
  }
  function projectNode(p, children = []) {
    const wrap = document.createElement("section");
    wrap.className =
      p.kind === "section"
        ? "project custom-section"
        : p.section_path
          ? "project section-project"
          : "project";
    const head = document.createElement("div");
    head.className = "project-head";
    const button = document.createElement("button");
    button.className = "project-button";
    button.innerHTML =
      '<span class="chevron"></span><span class="project-name"></span><span class="project-count"></span>';
    button.children[0].textContent = state.expanded.has(p.path) ? "▾" : "▸";
    button.children[1].textContent = p.kind === "chats" ? tr("chats") : p.name;
    const pinnedCount = pinLayout.hide_pinned ? 0 : state.pinnedThreads.filter(
      (thread) => pinnedProject(thread)?.path === p.path,
    ).length;
    button.children[2].textContent = `${Math.max(0, p.thread_count - pinnedCount) + children.length}`;
    button.onclick = () => run(() => toggleProject(p));
    head.appendChild(button);
    if (p.kind === "project") {
      const create = document.createElement("button");
      create.className = "project-add";
      create.type = "button";
      create.innerHTML =
        '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>';
      create.title = tr("createInProject", { project: p.name });
      create.setAttribute("aria-label", create.title);
      create.onclick = () => showCreateDialog(p);
      const more = document.createElement("button");
      more.className = "project-add project-options";
      more.textContent = "⋯";
      more.title = tr("projectOptions");
      more.setAttribute("aria-label", more.title + " · " + p.name);
      more.onclick = () => projectPinMenu(more, p, pinLayout.pinned_projects?.includes(p.path), tr,
        async (pinned) => {
          const result = await command({ command: "project_pin", project_path: p.path, pinned }, false);
          pinRevision++;
          pinLayout = result.layout;
          renderProjects();
        });
      head.append(more, create);
    }
    wrap.appendChild(head);
    const list = document.createElement("div");
    list.className = "project-threads";
    list.hidden = !state.expanded.has(p.path);
    const data = state.projectThreads.get(p.path);
    if (!data && p.thread_count > pinnedCount) {
      list.insertAdjacentHTML("beforeend", `<div class="empty" style="padding:8px">${tr("loadingSessions")}</div>`);
    } else if (data) {
      const creation = state.threadCreationJobs.get(p.path);
      if (creation) {
        const placeholder = document.createElement("div");
        placeholder.className = "thread creation-placeholder";
        placeholder.innerHTML = '<span class="creation-spinner"></span><span></span>';
        placeholder.children[1].textContent = tr("creatingWorktreeBackground");
        list.appendChild(placeholder);
      }
      for (const t of data.threads) {
        if ((pinLayout.hide_pinned || !state.pinnedIds.has(t.id))) list.appendChild(threadRow(t));
      }
      if (data.threads.length < data.available) {
        const more = document.createElement("button");
        more.className = "thread";
        more.textContent = tr("loadMoreSessions", {
          count: data.available - data.threads.length,
        });
        more.onclick = () => run(() => loadProjectThreads(p, data.threads.length));
        list.appendChild(more);
      }
    }
    wrap.appendChild(list);
    if (children.length) {
      const nested = document.createElement("div");
      nested.className = "section-projects";
      nested.hidden = !state.expanded.has(p.path);
      for (const child of children) nested.appendChild(projectNode(child));
      wrap.appendChild(nested);
    }
    return wrap;
  }
  for (const { project, children } of sidebarProjectGroups(projects))
    root.appendChild(projectNode(project, children));
}
function populateCreateProjectSelect() {
  const select = $("createProjectSelect"),
    projects = state.projects.filter((project) => project.kind === "project"),
    chats = state.projects.find((project) => project.kind === "chats"),
    currentProject = state.current ? pinnedProject(state.current) : null;
  select.textContent = "";
  if (projects.length) {
    const group = document.createElement("optgroup");
    group.label = tr("recentProjects");
    for (const project of projects) {
      const option = document.createElement("option");
      option.value = project.path;
      option.textContent = `${project.name} — ${project.path}`;
      group.appendChild(option);
    }
    select.appendChild(group);
  }
  if (chats) {
    const group = document.createElement("optgroup"),
      option = document.createElement("option");
    group.label = tr("otherLocations");
    option.value = chats.path;
    option.textContent = tr("chatsWithoutProject");
    group.appendChild(option);
    select.appendChild(group);
  }
  if (currentProject && state.projects.some((project) => project.path === currentProject.path)) {
    select.value = currentProject.path;
  }
  const empty = !select.options.length;
  select.disabled = empty;
  $("createProjectNextBtn").disabled = empty;
}
function showCreateDialog(project = null) {
  state.creatingProject = null;
  populateCreateProjectSelect();
  $("createProjectStep").hidden = false;
  $("createModeStep").hidden = true;
  $("createProgress").textContent = "";
  $("createDialog").hidden = false;
  if (project) return showCreateMode(project);
  $("createProjectSelect").focus();
}
function showCreateMode(project) {
  state.creatingProject = project;
  const isChat = project.kind === "chats";
  $("createProject").textContent = isChat ? tr("chats") : project.path;
  $("createWorktreeBtn").hidden = isChat;
  $("createCurrentBtn").querySelector("strong").textContent = tr(
    isChat ? "newChat" : "currentDirectory",
  );
  $("createCurrentBtn").querySelector("span").textContent = tr(
    isChat ? "newChatHelp" : "currentDirectoryHelp",
  );
  $("createProjectStep").hidden = true;
  $("createModeStep").hidden = false;
  $("createCurrentBtn").focus();
}
function chooseCreateProject() {
  const project = state.projects.find((item) => item.path === $("createProjectSelect").value);
  if (!project) throw new Error(tr("chooseProject"));
  showCreateMode(project);
}
function backToCreateProject() {
  if ($("createCurrentBtn").disabled) return;
  state.creatingProject = null;
  $("createModeStep").hidden = true;
  $("createProjectStep").hidden = false;
  $("createProjectSelect").focus();
}
function closeCreateDialog() {
  if ($("createCurrentBtn").disabled) return;
  $("createDialog").hidden = true;
  state.creatingProject = null;
}
function openProjectlessDraft() {
  const previous = state.current,
    id = `draft:${
      typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`
    }`,
    thread = {
      id,
      title: tr("newChat"),
      cwd: "",
      git_branch: null,
      projectless_draft: true,
      preferred_model: state.composerModel,
    };
  state.openToken += 1;
  closePanels();
  setThreadHeaderExpanded(false);
  if (previous) {
    cancelComposerPromptEdit();
    saveDraft(previous.id, $("messageText").value, true);
    state.attachmentDrafts.set(previous.id, state.composerAttachments);
    if (state.composerReference) state.referenceDrafts.set(previous.id, state.composerReference);
  }
  state.current = thread;
  resetThreadViewState(thread);
  applyThreadWriterLock({ state: "owned", read_only: false, reason: null });
  setSendMode("send", true);
  syncTemporaryForCurrent();
  state.userScrolled = false;
  state.followMessageTail = true;
  state.pending = [];
  setMessageSyncPhase(null);
  clearMessageTimeline();
  $("threadTitle").textContent = tr("newChat");
  $("threadCompactMeta").textContent = tr("chats");
  $("threadMeta").textContent = tr("newChatHelp");
  $("workspaceDiff").hidden = true;
  renderRepairHint();
  renderThreadStatistics();
  renderPending();
  renderProjects();
  showActivity();
  updateTurnNavigation();
  window.history.pushState(null, "", `${window.location.pathname}${window.location.search}`);
  $("messageText").focus();
}
async function createThread(worktree) {
  const project = state.creatingProject;
  if (!project) throw new Error(tr("chooseProject"));
  const buttons = [$("createCurrentBtn"), $("createWorktreeBtn"), $("createCancelBtn")];
  buttons.forEach((button) => (button.disabled = true));
  $("createProgress").textContent = worktree ? tr("creatingWorktree") : tr("creatingSession");
  try {
    if (!worktree && project.kind === "chats") {
      $("createDialog").hidden = true;
      state.creatingProject = null;
      openProjectlessDraft();
      notify(tr("newChatReady"));
      return;
    }
    let r;
    if (worktree) {
      const started = await command(
          { command: "thread_create_start", project_path: project.path, model: null },
          false,
        ),
        deadline = Date.now() + 10 * 60 * 1000;
      $("createDialog").hidden = true;
      state.creatingProject = null;
      state.threadCreationJobs.set(project.path, {
        jobId: started.job_id,
        startedAt: Date.now(),
      });
      renderProjects();
      notify(tr("creatingWorktreeBackground"));
      do {
        await new Promise((resolve) => setTimeout(resolve, 900));
        r = await command({ command: "thread_create_status", job_id: started.job_id }, false);
      } while (r.status === "running" && Date.now() < deadline);
      if (r.status === "running") throw new Error(tr("creatingWorktreeTimeout"));
      state.threadCreationJobs.delete(project.path);
      renderProjects();
    } else {
      r = await command(
        {
          command: "thread_create",
          project_path: project.kind === "chats" ? null : project.path,
          worktree: false,
          model: null,
        },
        false,
      );
    }
    $("createDialog").hidden = true;
    state.creatingProject = null;
    await loadProjects();
    const targetPath = r.project_path,
      target = state.projects.find((item) => item.path === targetPath);
    if (target) {
      setProjectExpanded(target.path, true);
      await loadProjectThreads(target);
    }
    const thread = target
      ? state.projectThreads.get(target.path)?.threads.find((item) => item.id === r.thread.id) ||
        r.thread
      : r.thread;
    await openThread(thread);
    notify(worktree ? tr("createdWorktree") : tr("createdCurrent"));
  } finally {
    state.threadCreationJobs.delete(project.path);
    renderProjects();
    buttons.forEach((button) => (button.disabled = false));
    $("createProgress").textContent = "";
  }
}
let forkSource = null;
const pendingForks = new Set();
function showForkDialog(threadId, turnId) {
  if (pendingForks.has(threadId)) return notify(tr("forkBackground"));
  forkSource = { threadId, turnId };
  $("forkProgress").textContent = "";
  $("forkDialog").hidden = false;
  $("forkCurrentBtn").focus();
}
function closeForkDialog() {
  if ($("forkCurrentBtn").disabled) return;
  $("forkDialog").hidden = true;
  forkSource = null;
}
async function forkThread(worktree) {
  if (!forkSource) return;
  const { threadId, turnId } = forkSource;
  if (pendingForks.has(threadId)) return;
  pendingForks.add(threadId);
  closeForkDialog();
  notify(tr(worktree ? "creatingWorktreeBackground" : "forkBackground"));
  try {
    const started = await command(
      { command: "thread_fork_start", thread_id: threadId, last_turn_id: turnId, worktree },
      false,
    );
    const deadline = Date.now() + 10 * 60 * 1000;
    let result;
    do {
      await new Promise((resolve) => setTimeout(resolve, 750));
      try {
        result = await command({ command: "thread_fork_status", job_id: started.job_id }, false);
      } catch (error) {
        if (!error.transport) throw error;
        result = { status: "running" };
      }
    } while (result.status === "running" && Date.now() < deadline);
    if (result.status === "running") throw new Error(tr("forkUnconfirmed"));
    const fork = result.thread;
    if (state.current?.id === threadId) await openThread(fork);
    void loadProjects({ restoreSession: false }).then(async () => {
      if (state.current?.id !== fork.id) return;
      await revealSessionProject(fork);
      const project = pinnedProject(fork);
      if (project && !state.projectThreads.get(project.path)?.threads.some((t) => t.id === fork.id))
        await loadProjectThreads(project);
    }).catch((error) => notify(error.message, true));
    notify(tr(worktree ? "forkedWorktree" : "forkedCurrent"));
  } finally {
    pendingForks.delete(threadId);
  }
}
const MAX_COMPOSER_ATTACHMENTS = 6;
const MAX_ATTACHMENT_DATA_URL_BYTES = 6 * 1024 * 1024;
const TRANSCRIPTION_SAMPLE_RATE = 24_000;
const MAX_VOICE_SECONDS = 120;
let voiceRecorder = null;
let voiceStream = null;
let voiceChunks = [];
let voiceLimitTimer = null;
let voiceTranscribing = false;
let voiceSegmentTimer = null;
let voiceSession = null;
let voiceLevelTimer = null;
let voiceAudioContext = null;
const VOICE_SEGMENT_MS = 2000;
function audioTranscriptionCapability() {
  return state.serverCapabilities?.audio_transcription || null;
}
function voiceCapabilityLabel(capability = audioTranscriptionCapability()) {
  if (!browserAudioAvailable()) return tr("microphoneUnavailable");
  if (!capability) return tr("voiceStatusPending");
  if (capability.enabled) return tr("recordVoice");
  if (capability.reason === "api_key_auth_required") return tr("voiceApiKeyRequired");
  return tr("voiceUnavailable");
}
function syncVoiceCapability() {
  const button = $("voiceBtn"),
    capability = audioTranscriptionCapability(),
    unavailable = !capability?.enabled || !browserAudioAvailable(),
    submitting = document.querySelector(".composer-shell")?.classList.contains("submitting"),
    busy =
      submitting ||
      voiceTranscribing ||
      Boolean(state.composerPromptEdit) ||
      !currentThreadQueueable() ||
      Boolean(state.current?.projectless_draft);
  button.classList.toggle("unavailable", unavailable);
  button.disabled = unavailable || busy;
  $("audioInput").disabled = unavailable || busy;
  if (!button.classList.contains("recording") && !button.classList.contains("transcribing")) {
    button.title = voiceCapabilityLabel(capability);
    button.setAttribute("aria-label", button.title);
  }
}
function blobDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error(tr("imageReadFailed")));
    reader.readAsDataURL(blob);
  });
}
function bytesBase64(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return btoa(binary);
}
async function pcmAudio(blob, tailSilence = true) {
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) throw new Error(tr("audioDecodeUnavailable"));
  const context = new AudioContextClass();
  let decoded;
  try {
    decoded = await context.decodeAudioData(await blob.arrayBuffer());
  } catch {
    throw new Error(tr("audioDecodeFailed"));
  } finally {
    await context.close().catch(() => {});
  }
  if (!decoded.length || decoded.duration > MAX_VOICE_SECONDS + 1)
    throw new Error(tr("voiceTooLarge"));
  const speechSamples = Math.ceil(decoded.duration * TRANSCRIPTION_SAMPLE_RATE),
    silenceSamples = tailSilence ? Math.round(TRANSCRIPTION_SAMPLE_RATE * 0.8) : 0,
    samples = new Int16Array(speechSamples + silenceSamples),
    channels = Array.from({ length: decoded.numberOfChannels }, (_, index) =>
      decoded.getChannelData(index),
    );
  for (let index = 0; index < speechSamples; index += 1) {
    const sourcePosition = (index * decoded.sampleRate) / TRANSCRIPTION_SAMPLE_RATE,
      left = Math.min(decoded.length - 1, Math.floor(sourcePosition)),
      right = Math.min(decoded.length - 1, left + 1),
      mix = sourcePosition - left;
    let sample = 0;
    for (const channel of channels)
      sample += channel[left] + (channel[right] - channel[left]) * mix;
    sample = Math.max(-1, Math.min(1, sample / channels.length));
    samples[index] = sample < 0 ? Math.round(sample * 32768) : Math.round(sample * 32767);
  }
  return {
    data: bytesBase64(new Uint8Array(samples.buffer)),
    sample_rate: TRANSCRIPTION_SAMPLE_RATE,
    num_channels: 1,
    samples_per_channel: samples.length,
  };
}
function insertComposerText(text) {
  const textarea = $("messageText"),
    start = textarea.selectionStart ?? textarea.value.length,
    end = textarea.selectionEnd ?? start,
    before = textarea.value.slice(0, start),
    prefix = before && !/\s$/.test(before) ? " " : "",
    suffix = textarea.value.slice(end) && !/^\s/.test(textarea.value.slice(end)) ? " " : "",
    insertion = `${prefix}${text.trim()}${suffix}`;
  textarea.setRangeText(insertion, start, end, "end");
  if (!state.composerPromptEdit) saveDraft(state.current?.id, textarea.value);
  resizeComposerTextarea();
  syncSubmitAction();
  textarea.focus({ preventScroll: true });
}
function insertTranscription(text) {
  insertComposerText(text);
}

function selectedContextPrompt(selection, question) {
  if (!selection?.text) return question;
  return `Selected text from the source conversation:\n\n${selection.text}\n\nQuestion:\n${question}`;
}

function temporaryItemText(item) {
  if (!item || typeof item !== "object") return "";
  if (typeof item.text === "string") return item.text;
  if (!Array.isArray(item.content)) return "";
  return item.content
    .map((part) =>
      typeof part?.text === "string" ? part.text : typeof part === "string" ? part : "",
    )
    .filter(Boolean)
    .join("");
}

function messageCopyButton(text) {
  const copy = document.createElement("button");
  copy.className = "message-copy";
  copy.type = "button";
  copy.innerHTML =
    '<svg aria-hidden="true" viewBox="0 0 24 24"><rect x="8" y="8" width="11" height="11" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>';
  copy.title = tr("copyMessage");
  copy.setAttribute("aria-label", copy.title);
  copy.onclick = () =>
    run(async () => {
      await navigator.clipboard.writeText(text);
      notify(tr("messageCopied"));
    });
  return copy;
}

let openTurnActionKey = null;
function turnActionMenu(text, threadId, turnId) {
  const menu = document.createElement("details"),
    summary = document.createElement("summary"),
    popover = document.createElement("div");
  menu.className = "turn-action-menu";
  const key = `${threadId}:${turnId}`;
  menu.open = openTurnActionKey === key;
  menu.ontoggle = () => {
    if (menu.open) openTurnActionKey = key;
    else if (openTurnActionKey === key) openTurnActionKey = null;
  };
  summary.textContent = "⋯";
  summary.title = tr("turnActions");
  summary.setAttribute("aria-label", summary.title);
  popover.className = "turn-action-popover";
  const add = (label, action) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = tr(label);
    button.onclick = (event) => {
      event.stopPropagation();
      menu.open = false;
      action();
    };
    popover.appendChild(button);
  };
  add("copyMessage", () =>
    run(async () => {
      await navigator.clipboard.writeText(text);
      notify(tr("messageCopied"));
    }),
  );
  add("forkSession", () => showForkDialog(threadId, turnId));
  add("temporaryConversation", () => run(() => createTemporaryThread(threadId, turnId)));
  menu.append(summary, popover);
  return menu;
}

function renderTemporaryMessages() {
  const root = $("temporaryMessages"),
    temporary = state.subagentConversation || state.temporaryThread,
    readOnly = temporary?.kind === "subagent" || temporary?.kind === "subagent-picker";
  renderSubagentPrompts($("subagentPrompts"), state.subagentConversation, tr);
  root.replaceChildren();
  $("temporaryPanel").classList.toggle("read-only", readOnly);
  $("temporaryComposer").hidden = readOnly;
  $("temporaryTitle").textContent = readOnly ? `🤖 ${temporary.name}` : tr("temporaryConversation");
  $("temporaryCompactHint").textContent = readOnly
    ? tr("subagentConversationHint")
    : temporary?.id
      ? `ID ${temporary.id}`
      : tr("temporaryHint");
  $("temporaryHint").textContent = readOnly
    ? tr("subagentConversationHint")
    : temporary?.id
      ? `${tr("temporaryHint")} · ${temporary.id}`
      : tr("temporaryHint");
  $("temporaryIdBtn").hidden = readOnly || !temporary?.id;
  $("temporaryIdBtn").textContent = temporary?.id ? `ID ${temporary.id.slice(0, 8)}…` : "";
  $("temporaryIdBtn").title = temporary?.id || "";
  $("temporaryIdBtn").setAttribute("aria-label", tr("copyTemporaryId"));
  $("temporaryReference").hidden = readOnly || !temporary?.selection;
  $("temporaryReferenceText").textContent = temporary?.selection?.text || "";
  $("temporaryReferenceText").title = temporary?.selection?.text || "";
  if (!temporary) return;
  if (!readOnly && (temporary.creating || temporary.error)) {
    const status = document.createElement("div");
    status.className = temporary.error ? "error" : "loading-state";
    status.textContent = temporary.error || tr("temporaryCreating");
    root.appendChild(status);
    if (temporary.error) {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.textContent = tr("temporaryRetry");
      retry.onclick = () =>
        run(() =>
          createTemporaryThread(
            temporary.sourceThreadId,
            temporary.sourceTurnId,
            temporary.selection,
          ),
        );
      root.appendChild(retry);
    }
    $("temporarySendBtn").disabled = true;
    return;
  }
  $("temporarySendBtn").disabled = false;
  if (readOnly) {
    if (temporary.kind === "subagent-picker") {
      const picker = document.createElement("div"),
        hint = document.createElement("div");
      picker.className = "subagent-picker";
      hint.className = "meta";
      hint.textContent = tr("chooseSubagent");
      picker.appendChild(hint);
      for (const target of temporary.targets) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = `🤖 ${target.name}`;
        button.onclick = () => run(() => openSubagentTarget(target));
        picker.appendChild(button);
      }
      root.appendChild(picker);
      return;
    }
    if (temporary.loading) {
      const status = document.createElement("div");
      status.className = "loading-state";
      status.textContent = tr("subagentLoading");
      root.appendChild(status);
      return;
    }
    if (temporary.error) {
      const status = document.createElement("div");
      status.className = "error";
      status.textContent = temporary.error;
      const retry = document.createElement("button");
      retry.type = "button";
      retry.textContent = tr("temporaryRetry");
      retry.onclick = () => run(() => openSubagentTarget(temporary));
      root.append(status, retry);
      return;
    }
    if (temporary.hasMore) {
      const older = document.createElement("button");
      older.className = "older";
      older.type = "button";
      older.textContent = "↑";
      older.title = tr("loadOlder", { count: temporary.before });
      older.setAttribute("aria-label", older.title);
      older.onclick = () => run(prependSubagentMessages);
      root.appendChild(older);
    }
    for (const message of latestActivityMessages(temporary.messages)) {
      const node = messageNode(message, false, temporary.id);
      node.classList.add("temporary-message");
      root.appendChild(node);
    }
    requestAnimationFrame(() => {
      if (temporary.followTail !== false) root.scrollTop = root.scrollHeight;
    });
    return;
  }
  for (const message of temporary.messages) {
    const node = document.createElement("article"),
      body = document.createElement("div");
    node.className = `message temporary-message ${message.role}${message.running ? " running" : ""}`;
    body.className = "message-body";
    body.appendChild(markdownNode(message.text || "…"));
    if (message.text) body.appendChild(messageCopyButton(message.text));
    node.appendChild(body);
    root.appendChild(node);
  }
  if (temporary.activeTurnId || temporary.toolSteps) {
    const activity = document.createElement("div");
    activity.className = `temporary-activity${temporary.activeTurnId ? " running" : ""}`;
    activity.textContent = `${tr(temporary.activeTurnId ? "running" : "ranTools")} · ${tr("toolCount", { count: temporary.toolSteps || 0 })}`;
    root.appendChild(activity);
  }
  const starting = temporary.activeTurnId === "starting";
  $("temporaryStopBtn").hidden = !temporary.activeTurnId || starting;
  $("temporarySendBtn").hidden = Boolean(temporary.activeTurnId) && !starting;
  const shell = document.querySelector(".temporary-composer-shell");
  shell.classList.toggle("submitting", starting);
  shell.classList.toggle("agent-active", Boolean(temporary.activeTurnId) && !starting);
  requestAnimationFrame(() => {
    root.scrollTop = root.scrollHeight;
    resizeTemporaryTextarea();
  });
}

function resizeTemporaryTextarea() {
  const textarea = $("temporaryText");
  if (!textarea) return;
  const minimum = window.matchMedia("(max-width: 800px)").matches ? 56 : 44;
  const limit = Math.min(320, (window.visualViewport?.height || window.innerHeight) * 0.34);
  fitComposerText(textarea, minimum, limit);
}

function syncTemporaryForCurrent() {
  state.subagentConversation = null;
  const temporaryKey = state.current && state.activeTemporaryBySource.get(state.current.id);
  const temporary = temporaryKey ? state.temporaryThreads.get(temporaryKey) || null : null;
  state.temporaryThread = temporary;
  $("temporaryText").value = temporary?.draft || "";
  $("temporaryPanelBtn").hidden = !temporary;
  if (!temporary) {
    $("temporaryPanel").classList.remove("open");
    $("temporaryPanel").inert = true;
    document.querySelector("main").inert = false;
    $("sidebar").inert = false;
    $("tools").inert = !$("tools").classList.contains("open");
  }
  renderTemporaryMessages();
  syncScrim();
}

function openTemporaryPanel() {
  if (!state.subagentConversation && !state.temporaryThread) return;
  $("tools").classList.remove("open");
  $("temporaryPanel").inert = false;
  $("temporaryPanel").classList.add("open");
  document.querySelector("main").inert = true;
  $("sidebar").inert = true;
  $("tools").inert = true;
  syncScrim();
  if (!state.subagentConversation)
    requestAnimationFrame(() => $("temporaryText").focus({ preventScroll: true }));
}

async function openSubagentConversation(tool) {
  const targets = activityAgents(tool, state.current);
  if (!targets.length) return;
  if (targets.length > 1) {
    state.subagentConversation = {
      kind: "subagent-picker",
      name: tr("subagentConversation"),
      targets,
    };
    renderTemporaryMessages();
    openTemporaryPanel();
    return;
  }
  await openSubagentTarget(targets[0]);
}

async function openSubagentTarget(target) {
  const threadId = target.id;
  const conversation = {
    kind: "subagent",
    id: threadId,
    name: target.name || tr("subagentConversation"),
    messages: [],
    before: null,
    hasMore: false,
    loading: true,
    error: null,
    followTail: true,
  };
  state.subagentConversation = conversation;
  renderTemporaryMessages();
  openTemporaryPanel();
  try {
    const result = requireMessagePage(
      await command(
        { command: "subagent_messages", thread_id: threadId, before: null, limit: 30 },
        false,
      ),
      { latest: true },
    );
    if (state.subagentConversation !== conversation) return;
    conversation.parentPrompts = result.parent_prompts || [];
    conversation.messages = result.messages;
    conversation.before = result.page.before;
    conversation.hasMore = result.page.has_more;
    conversation.loading = false;
    renderTemporaryMessages();
  } catch (error) {
    if (state.subagentConversation !== conversation) return;
    conversation.loading = false;
    conversation.error = `${tr("subagentLoadFailed")}: ${error.message}`;
    renderTemporaryMessages();
  }
}

async function prependSubagentMessages() {
  const conversation = state.subagentConversation;
  if (!conversation || conversation.loading || !conversation.hasMore) return;
  const root = $("temporaryMessages"),
    previousHeight = root.scrollHeight,
    previousTop = root.scrollTop;
  conversation.loading = true;
  try {
    const result = requireMessagePage(
      await command(
        {
          command: "subagent_messages",
          thread_id: conversation.id,
          before: conversation.before,
          limit: 30,
        },
        false,
      ),
      { expectedEnd: conversation.before },
    );
    if (state.subagentConversation !== conversation) return;
    conversation.messages = [...result.messages, ...conversation.messages];
    conversation.before = result.page.before;
    conversation.hasMore = result.page.has_more;
    conversation.followTail = false;
    conversation.loading = false;
    renderTemporaryMessages();
    requestAnimationFrame(() => {
      root.scrollTop = previousTop + root.scrollHeight - previousHeight;
    });
  } catch (error) {
    if (state.subagentConversation !== conversation) return;
    conversation.loading = false;
    conversation.error = `${tr("subagentLoadFailed")}: ${error.message}`;
    renderTemporaryMessages();
  }
}

let subagentRefreshTimer = null;
function scheduleSubagentConversationRefresh(threadId, delay = 280) {
  if (threadId !== state.subagentConversation?.id) return;
  clearTimeout(subagentRefreshTimer);
  subagentRefreshTimer = setTimeout(() => {
    subagentRefreshTimer = null;
    refreshSubagentConversation(threadId).catch(() => {});
  }, delay);
}

async function refreshSubagentConversation(threadId) {
  const conversation = state.subagentConversation;
  const root = $("temporaryMessages");
  const canRefresh = () => state.subagentConversation === conversation &&
    !conversation.loading && !conversation.error && conversation.followTail !== false &&
    root.scrollHeight - root.scrollTop - root.clientHeight < 48;
  if (!conversation || conversation.id !== threadId || !canRefresh()) return;
  const version = conversation.refreshVersion = (conversation.refreshVersion || 0) + 1;
  const result = requireMessagePage(
    await command(
      { command: "subagent_messages", thread_id: threadId, before: null, limit: 30 },
      false,
    ),
    { latest: true },
  );
  if (!canRefresh() || version !== conversation.refreshVersion) return;
  conversation.parentPrompts = result.parent_prompts || [];
  if (JSON.stringify(conversation.messages) === JSON.stringify(result.messages)) {
    renderSubagentPrompts($("subagentPrompts"), conversation, tr);
    return;
  }
  conversation.messages = result.messages;
  conversation.before = result.page.before;
  conversation.hasMore = result.page.has_more;
  conversation.loading = false;
  renderTemporaryMessages();
}

async function createTemporaryThread(sourceThreadId, turnId, selection = null) {
  if (!state.current || state.current.id !== sourceThreadId || !turnId)
    throw new Error(tr("chooseSessionError"));
  const key = selection
    ? `${sourceThreadId}:${turnId}:selection:${selection.messageIndex}:${selection.text}`
    : `${sourceThreadId}:${turnId}`;
  let temporary = state.temporaryThreads.get(key);
  if (!temporary) {
    temporary = {
      id: null,
      sourceThreadId,
      sourceTurnId: turnId,
      selection: selection ? { ...selection } : null,
      draft: "",
      messages: [],
      activeTurnId: null,
      toolSteps: 0,
      toolStepIds: new Set(),
    };
    state.temporaryThreads.set(key, temporary);
  }
  state.activeTemporaryBySource.set(sourceThreadId, key);
  state.subagentConversation = null;
  state.temporaryThread = temporary;
  $("temporaryText").value = temporary.draft || "";
  $("temporaryPanelBtn").hidden = false;
  if (temporary.creating) {
    renderTemporaryMessages();
    openTemporaryPanel();
    return false;
  }
  temporary.error = null;
  temporary.creating = !temporary.id;
  renderTemporaryMessages();
  openTemporaryPanel();
  if (temporary.id) return true;
  try {
    const result = await command(
      { command: "temporary_thread_create", thread_id: sourceThreadId, last_turn_id: turnId },
      false,
    );
    temporary.id = result.thread?.id;
    if (!temporary.id) throw new Error(tr("temporaryCreateFailed"));
    temporary.creating = false;
    if (state.current?.id !== sourceThreadId) return false;
    if (state.temporaryThread === temporary) renderTemporaryMessages();
    return true;
  } catch (error) {
    temporary.creating = false;
    temporary.error = error.message;
    if (state.temporaryThread === temporary) renderTemporaryMessages();
    throw error;
  }
}

async function sendTemporaryMessage() {
  const temporary = state.temporaryThread,
    textarea = $("temporaryText"),
    text = textarea.value.trim();
  if (!temporary?.id || temporary.creating || temporary.error || !text || temporary.activeTurnId)
    return;
  if (temporary.sourceThreadId !== state.current?.id) throw new Error(tr("pendingWrongSession"));
  const submissionId = newSubmissionId();
  const requestText =
    temporary.selection && !temporary.selectionSent
      ? selectedContextPrompt(temporary.selection, text)
      : text;
  temporary.messages.push({ role: "user", text });
  temporary.messages.push({ role: "assistant", text: "", id: null, running: true });
  temporary.activeTurnId = "starting";
  temporary.toolSteps = 0;
  temporary.toolStepIds = new Set();
  textarea.value = "";
  temporary.draft = "";
  renderTemporaryMessages();
  try {
    const result = await command(
      {
        command: "temporary_turn_start",
        thread_id: temporary.id,
        text: requestText,
        submission_id: submissionId,
        attachments: [],
      },
      false,
    );
    if (temporary.selection) temporary.selectionSent = true;
    if (temporary.activeTurnId === "starting") temporary.activeTurnId = result.turn_id;
    if (result.demo_reply) {
      const assistant = temporary.messages.at(-1);
      assistant.text = result.demo_reply;
      assistant.running = false;
      temporary.activeTurnId = null;
    }
    renderTemporaryMessages();
  } catch (error) {
    temporary.activeTurnId = null;
    temporary.messages.at(-1).text = error.message;
    temporary.messages.at(-1).running = false;
    temporary.draft = text;
    if (state.temporaryThread === temporary) textarea.value = text;
    renderTemporaryMessages();
    throw error;
  }
}
async function transcribeAudio(audio) {
  if (!state.current) throw new Error(tr("chooseSessionError"));
  if (voiceTranscribing) return;
  voiceTranscribing = true;
  const button = $("voiceBtn");
  button.disabled = true;
  button.classList.add("transcribing");
  button.title = tr("transcribingVoice");
  button.setAttribute("aria-label", button.title);
  notify(tr("transcribingVoice"));
  try {
    const result = await command(
      { command: "audio_transcribe", thread_id: state.current.id, audio },
      false,
    );
    insertTranscription(result.text || "");
    notify(tr("voiceTranscribed"));
  } catch (error) {
    if (error.message.includes("audio_transcription_auth_required"))
      throw new Error(tr("voiceApiKeyRequired"));
    throw error;
  } finally {
    voiceTranscribing = false;
    button.classList.remove("transcribing");
    syncVoiceCapability();
  }
}
function renderComposerAttachments() {
  const tray = $("composerAttachments");
  tray.replaceChildren();
  state.composerAttachments.forEach((attachment, index) => {
    const item = document.createElement("div");
    item.className = `composer-attachment ${attachment.type}`;
    if (attachment.type === "image" || attachment.type === "uploaded_image") {
      const image = document.createElement("img");
      image.src = attachment.type === "uploaded_image"
        ? "/api/attachment-thumbnail?id=" + encodeURIComponent(attachment.id)
        : attachment.url;
      image.alt = attachment.name || tr("attachment");
      item.appendChild(image);
    } else if (attachment.type === "pasted_text") {
      const icon = document.createElement("span"),
        label = document.createElement("span");
      icon.className = "pasted-text-icon";
      icon.textContent = "▤";
      label.className = "pasted-text-label";
      label.textContent = tr("pastedTextName");
      item.append(icon, label);
      item.title = tr("pastedTextSize", { count: attachment.text.length });
    } else if (attachment.type === "file" || attachment.type === "uploading") {
      const icon = document.createElement("span"),
        label = document.createElement("span");
      icon.className = "pasted-text-icon";
      icon.textContent = "▤";
      label.className = "pasted-text-label";
      label.textContent = attachment.name;
      item.append(icon, label);
      item.title = attachment.name;
      if (attachment.type === "uploading") {
        const progress = document.createElement("div"),
          fill = document.createElement("span"),
          percent = document.createElement("span");
        progress.className = "attachment-upload-progress";
        progress.setAttribute("role", "progressbar");
        progress.setAttribute("aria-label", `${attachment.name}: ${tr("fileUploading")}`);
        progress.setAttribute("aria-valuemin", "0");
        progress.setAttribute("aria-valuemax", "100");
        progress.setAttribute("aria-valuenow", String(attachment.progress));
        fill.style.width = `${attachment.progress}%`;
        percent.className = "attachment-upload-percent";
        percent.textContent = `${attachment.progress}%`;
        if (attachment.retry) {
          const retry = document.createElement("button");
          retry.type = "button";
          retry.textContent = tr("retryUpload");
          retry.title = attachment.error;
          retry.onclick = () => run(attachment.retry);
          item.appendChild(retry);
        }
        progress.append(fill);
        item.append(percent, progress);
      }
    } else {
      item.innerHTML =
        '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M5 9v6M9 6v12M13 4v16M17 7v10M21 10v4"/></svg>';
      item.title = attachment.name || tr("recordVoice");
    }
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "attachment-remove";
    remove.textContent = "×";
    remove.title = tr("removeAttachment");
    remove.setAttribute("aria-label", remove.title);
    remove.onclick = () => {
      state.composerAttachments.splice(index, 1);
      renderComposerAttachments();
    };
    if (attachment.type !== "uploading" || attachment.retry) item.appendChild(remove);
    tray.appendChild(item);
  });
  tray.hidden = !state.composerAttachments.length;
  resizeComposerTextarea();
  syncSubmitAction();
}
function renderComposerReference() {
  const root = $("composerReference"),
    reference = state.composerReference;
  root.replaceChildren();
  if (!reference?.text) {
    root.hidden = true;
    return;
  }
  const content = document.createElement("div"),
    label = document.createElement("span"),
    text = document.createElement("span"),
    remove = document.createElement("button");
  content.className = "composer-reference-content";
  label.className = "composer-reference-label";
  label.textContent = tr("selectedContext");
  text.className = "composer-reference-text";
  text.textContent = reference.text;
  remove.type = "button";
  remove.className = "attachment-remove";
  remove.textContent = "×";
  remove.title = tr("removeReference");
  remove.setAttribute("aria-label", remove.title);
  remove.onclick = () => setComposerReference();
  content.append(label, text);
  root.append(content, remove);
  root.hidden = false;
}

function setComposerReference(reference = null, persist = true) {
  state.composerReference = reference?.turnId ? { ...reference } : null;
  if (state.current?.id && persist) {
    if (state.composerReference)
      state.referenceDrafts.set(state.current.id, state.composerReference);
    else state.referenceDrafts.delete(state.current.id);
  }
  renderComposerReference();
  resizeComposerTextarea();
}
async function uploadAttachment(file, pending, image = false) {
  const render = () => {
    if (state.composerAttachments.includes(pending)) renderComposerAttachments();
  };
  delete pending.retry;
  delete pending.error;
  pending.progress ??= 0;
  render();
  try {
    if (image && demoMode) {
      Object.assign(pending, { type: "image", url: await blobDataUrl(file) });
      return;
    }
    const uploaded = await uploadComposerFile(file, (progress) => {
      pending.progress = progress;
      render();
    });
    // Withdrawing another message can copy the attachment list while this
    // request is running. Complete the shared card in every draft reference.
    delete pending.progress;
    if (image) {
      delete pending.name;
      Object.assign(pending, { type: "uploaded_image", id: uploaded.id });
    } else {
      Object.assign(pending, uploaded, { type: "file" });
    }
  } catch (error) {
    pending.error = error.message;
    pending.retry = () => uploadAttachment(file, pending, image);
    throw error;
  } finally {
    render();
  }
}
let addingComposerFiles = false;
async function addFiles(files) {
  if (addingComposerFiles) throw new Error(tr("fileUploadInProgress"));
  const available = MAX_COMPOSER_ATTACHMENTS - state.composerAttachments.length;
  if (files.length > available) throw new Error(tr("attachmentLimit"));
  const batch = Array.from(files, (file) => {
    if (!file.size || file.size > 32 * 1024 * 1024) throw new Error(tr("fileTooLarge"));
    return { file, pending: { type: "uploading", name: file.name || tr("pastedImageName"), progress: 0 } };
  });
  state.composerAttachments.push(...batch.map(({ pending }) => pending));
  addingComposerFiles = true;
  try {
    let failure;
    for (const { file, pending } of batch) {
      try {
        await uploadAttachment(file, pending, isComposerImage(file));
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure) throw failure;
  } finally {
    addingComposerFiles = false;
  }
}
async function addAudioFile(file) {
  if (file.size > MAX_ATTACHMENT_DATA_URL_BYTES) throw new Error(tr("voiceTooLarge"));
  await transcribeAudio(await pcmAudio(file));
}
function resetVoiceRecorder() {
  clearTimeout(voiceLimitTimer);
  clearTimeout(voiceSegmentTimer);
  clearInterval(voiceLevelTimer);
  voiceAudioContext?.close().catch(() => {});
  voiceAudioContext = null;
  voiceLevelTimer = null;
  voiceLimitTimer = null;
  voiceSegmentTimer = null;
  voiceStream?.getTracks().forEach((track) => track.stop());
  voiceStream = null;
  voiceRecorder = null;
  voiceChunks = [];
  voiceSession = null;
  $("voiceBtn").classList.remove("recording");
  syncVoiceCapability();
  syncSubmitAction();
}
async function toggleVoiceRecording() {
  if (voiceRecorder?.state === "recording") {
    if (voiceSession) voiceSession.stopping = true;
    voiceRecorder.stop();
    return;
  }
  if (voiceTranscribing) return;
  if (demoMode) {
    await transcribeAudio({
      data: "AAAAAA==",
      sample_rate: TRANSCRIPTION_SAMPLE_RATE,
      num_channels: 1,
      samples_per_channel: 2,
    });
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    $("audioInput").click();
    return;
  }
  try {
    voiceStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const preferred = ["audio/mp4", "audio/webm;codecs=opus", "audio/webm"].find((type) =>
      MediaRecorder.isTypeSupported(type),
    );
    voiceRecorder = preferred
      ? new MediaRecorder(voiceStream, { mimeType: preferred })
      : new MediaRecorder(voiceStream);
    const session = {
      threadId: state.current.id,
      textarea: $("messageText"),
      before: $("messageText").value.slice(0, $("messageText").selectionStart),
      after: $("messageText").value.slice($("messageText").selectionEnd),
      rendered: $("messageText").value,
      decodePending: Promise.resolve(),
      requestLoop: Promise.resolve(),
      requestRunning: false,
      pendingAudio: new Map(),
      utterances: [],
      activeUtterance: null,
      stopping: false,
    };
    voiceSession = session;
    voiceChunks = [];
    voiceRecorder.ondataavailable = (event) => event.data.size && voiceChunks.push(event.data);
    voiceRecorder.onerror = () => {
      voiceRecorder.onstop = null;
      resetVoiceRecorder();
      notify(tr("microphoneUnavailable"), true);
    };
    voiceRecorder.onstop = () => {
      const mime = voiceRecorder?.mimeType || voiceChunks[0]?.type || "audio/webm";
      const blob = new Blob(voiceChunks, { type: mime });
      const endUtterance = session.stopping || session.pauseFlush;
      session.pauseFlush = false;
      voiceChunks = [];
      if (!session.stopping && voiceSession === session && voiceRecorder) {
        voiceRecorder.start();
        session.segmentStartedAt = performance.now();
        session.hasSpeech = false;
        voiceSegmentTimer = setTimeout(
          () => voiceRecorder?.state === "recording" && voiceRecorder.stop(),
          VOICE_SEGMENT_MS,
        );
      } else {
        clearTimeout(voiceLimitTimer);
        clearInterval(voiceLevelTimer);
        voiceAudioContext?.close().catch(() => {});
        voiceAudioContext = null;
        voiceLevelTimer = null;
        voiceLimitTimer = null;
        voiceStream?.getTracks().forEach((track) => track.stop());
        voiceStream = null;
        voiceRecorder = null;
        $("voiceBtn").classList.remove("recording");
        voiceTranscribing = true;
        syncVoiceCapability();
      }
      if (blob.size >= 1000) {
        session.decodePending = session.decodePending
          .then(async () => {
            const chunk = await pcmAudio(blob, false);
            const pcm = Uint8Array.from(atob(chunk.data), (character) => character.charCodeAt(0));
            let utterance = session.activeUtterance;
            if (!utterance) {
              utterance = { chunks: [], bytes: 0, revision: 0, applied: -1, text: "" };
              session.utterances.push(utterance);
              session.activeUtterance = utterance;
            }
            utterance.chunks.push(pcm);
            utterance.bytes += pcm.length;
            const revision = ++utterance.revision;
            const combined = new Uint8Array(utterance.bytes + TRANSCRIPTION_SAMPLE_RATE);
            let offset = 0;
            for (const item of utterance.chunks) {
              combined.set(item, offset);
              offset += item.length;
            }
            if (endUtterance || utterance.bytes >= 45 * TRANSCRIPTION_SAMPLE_RATE * 2)
              session.activeUtterance = null;
            session.pendingAudio.set(utterance, { revision, combined });
            if (session.requestRunning) return;
            session.requestRunning = true;
            session.requestLoop = (async () => {
              while (session.pendingAudio.size) {
                const [current, item] = session.pendingAudio.entries().next().value;
                session.pendingAudio.delete(current);
                let text;
                try {
                  const result = await command(
                    {
                      command: "audio_transcribe",
                      thread_id: session.threadId,
                      audio: {
                        data: bytesBase64(item.combined),
                        sample_rate: TRANSCRIPTION_SAMPLE_RATE,
                        num_channels: 1,
                        samples_per_channel: item.combined.length / 2,
                      },
                    },
                    false,
                  );
                  text = result.text?.trim();
                } catch (error) {
                  if (!error.message?.includes("audio_transcription_empty"))
                    notify(error.message, true);
                  continue;
                }
                if (!text || item.revision < current.applied) continue;
                current.applied = item.revision;
                current.text = text;
                const transcript = composeVoiceTranscript(
                  session.utterances.map((entry) => ({ text: entry.text, punctuate: true })),
                );
                const prefix = session.before && !/\s$/.test(session.before) ? " " : "";
                const previousRendered = session.rendered;
                session.rendered = session.before + prefix + transcript + session.after;
                if (
                  state.current?.id === session.threadId &&
                  session.textarea.value !== previousRendered
                )
                  continue;
                saveDraft(session.threadId, session.rendered);
                if (state.current?.id === session.threadId) {
                  session.textarea.value = session.rendered;
                  const caret = (session.before + prefix + transcript).length;
                  session.textarea.setSelectionRange(caret, caret);
                  resizeComposerTextarea();
                  syncSubmitAction();
                }
              }
              session.requestRunning = false;
            })();
          })
          .catch((error) => notify(error.message, true));
      }
      if (session.stopping)
        session.decodePending
          .then(() => session.requestLoop)
          .finally(() => {
            voiceTranscribing = false;
            if (voiceSession === session) voiceSession = null;
            syncVoiceCapability();
            syncSubmitAction();
          });
    };
    voiceRecorder.start();
    session.segmentStartedAt = performance.now();
    session.hasSpeech = false;
    voiceSegmentTimer = setTimeout(
      () => voiceRecorder?.state === "recording" && voiceRecorder.stop(),
      VOICE_SEGMENT_MS,
    );
    try {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      voiceAudioContext = new AudioContextClass();
      const source = voiceAudioContext.createMediaStreamSource(voiceStream);
      const analyser = voiceAudioContext.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      const levels = new Uint8Array(analyser.fftSize);
      voiceLevelTimer = setInterval(() => {
        if (voiceRecorder?.state !== "recording") return;
        analyser.getByteTimeDomainData(levels);
        let energy = 0;
        for (const level of levels) energy += (level - 128) ** 2;
        const now = performance.now();
        if (Math.sqrt(energy / levels.length) > 2.5) {
          session.hasSpeech = true;
          session.lastSpeechAt = now;
        } else if (
          session.hasSpeech &&
          now - session.lastSpeechAt > 750 &&
          now - session.segmentStartedAt > 1200
        ) {
          clearTimeout(voiceSegmentTimer);
          session.pauseFlush = true;
          voiceRecorder.stop();
        }
      }, 150);
    } catch {
      voiceAudioContext?.close().catch(() => {});
      voiceAudioContext = null;
    }
    $("voiceBtn").classList.add("recording");
    syncSubmitAction();
    $("voiceBtn").title = tr("stopRecording");
    $("voiceBtn").setAttribute("aria-label", $("voiceBtn").title);
    voiceLimitTimer = setTimeout(() => {
      if (voiceRecorder?.state === "recording") {
        if (voiceSession) voiceSession.stopping = true;
        voiceRecorder.stop();
      }
    }, 120000);
    notify(tr("voiceRecording"));
  } catch (error) {
    resetVoiceRecorder();
    throw new Error(error?.message || tr("microphoneUnavailable"));
  }
}
function byteText(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}
function tokenCountText(value) {
  const count = Number(value);
  if (!Number.isFinite(count)) return "0";
  return new Intl.NumberFormat(getLanguage() === "zh" ? "zh-CN" : "en", {
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(count);
}
function turnMetaNode(text, title = text) {
  const line = document.createElement("div");
  line.className = "turn-meta-line";
  line.textContent = text;
  line.title = title;
  return line;
}
function turnTokenUsageText(item) {
  return tr("turnTokenUsage", {
    total: tokenCountText(item?.total_tokens),
    input: tokenCountText(item?.input_tokens),
    cached: tokenCountText(item?.cached_input_tokens),
    output: tokenCountText(item?.output_tokens),
    hitRate: cacheHitPercent(item).toFixed(1),
  });
}
function liveTurnTokenUsageText(item) {
  return tr("liveTurnTokenUsage", {
    total: tokenCountText(item?.total_tokens),
    hitRate: cacheHitPercent(item).toFixed(0),
  });
}
function memoryCitationNode(items) {
  const model = memoryCitationModel(items),
    details = document.createElement("details"),
    summary = document.createElement("summary"),
    list = document.createElement("div");
  details.className = "memory-citations";
  summary.textContent = model.files.join(" · ");
  summary.title = model.entries
    .map(({ source, note }) => [source, note].filter(Boolean).join(" · "))
    .join("\n");
  list.className = "memory-citation-list";
  for (const { source, note } of model.entries) {
    const line = document.createElement("div");
    line.className = "memory-citation-entry";
    line.textContent = tr("memoryCitation", { source, note: note ? ` · ${note}` : "" });
    list.appendChild(line);
  }
  details.append(summary, list);
  preserveMessageDisclosureOnClick(details, summary);
  return details;
}
const imageViewer = {
  root: null,
  stage: null,
  image: null,
  scaleLabel: null,
  previous: null,
  next: null,
  position: null,
  items: [],
  index: 0,
  scale: 1,
  scrollableTall: false,
  x: 0,
  y: 0,
  pointers: new Map(),
  gesture: null,
  lastTap: null,
  suppressDoubleClickUntil: 0,
  returnFocus: null,
  viewportMeta: null,
  viewportContent: null,
};

function clampImageScale(scale) {
  return Math.min(8, Math.max(1, scale));
}

function renderImageTransform() {
  const target = imageViewer.animatedCanvas || imageViewer.image;
  if (imageViewer.scrollableTall) {
    target.style.transform = "";
    target.style.width = `${imageViewer.stage.clientWidth * imageViewer.scale}px`;
  } else {
    target.style.width = "";
    target.style.transform = `translate3d(${imageViewer.x}px, ${imageViewer.y}px, 0) scale(${imageViewer.scale})`;
  }
  imageViewer.scaleLabel.textContent = `${Math.round(imageViewer.scale * 100)}%`;
}

function updateImageViewerLayout() {
  const { image, stage } = imageViewer;
  imageViewer.scrollableTall = imageNeedsVerticalScroll(
    imageViewer.animatedCanvas?.width ?? image.naturalWidth,
    imageViewer.animatedCanvas?.height ?? image.naturalHeight,
    stage.clientWidth,
    stage.clientHeight,
  );
  stage.classList.toggle("scrollable-tall", imageViewer.scrollableTall);
  renderImageTransform();
}

function setImageScale(scale, origin = null) {
  const previous = imageViewer.scale,
    next = clampImageScale(scale);
  if (imageViewer.scrollableTall) {
    const stage = imageViewer.stage,
      rect = stage.getBoundingClientRect(),
      focusX = origin ? origin.x - rect.left : rect.width / 2,
      focusY = origin ? origin.y - rect.top : rect.height / 2,
      scrollLeft = stage.scrollLeft,
      scrollTop = stage.scrollTop;
    imageViewer.scale = next;
    renderImageTransform();
    const ratio = next / previous;
    stage.scrollLeft = scrollAfterScale(scrollLeft, focusX, ratio);
    stage.scrollTop = scrollAfterScale(scrollTop, focusY, ratio);
    return;
  }
  if (origin && previous !== next) {
    const rect = imageViewer.stage.getBoundingClientRect(),
      offsetX = origin.x - rect.left - rect.width / 2,
      offsetY = origin.y - rect.top - rect.height / 2,
      ratio = next / previous;
    imageViewer.x = offsetX - (offsetX - imageViewer.x) * ratio;
    imageViewer.y = offsetY - (offsetY - imageViewer.y) * ratio;
  }
  imageViewer.scale = next;
  if (next === 1) imageViewer.x = imageViewer.y = 0;
  renderImageTransform();
}

function resetImageZoom() {
  imageViewer.scale = 1;
  imageViewer.x = imageViewer.y = 0;
  renderImageTransform();
  imageViewer.stage.scrollTo(0, 0);
}

function showImageViewerItem(index) {
  if (index < 0 || index >= imageViewer.items.length) return;
  imageViewer.index = index;
  const item = imageViewer.items[index];
  imageViewer.scrollableTall = false;
  imageViewer.stage.classList.remove("scrollable-tall");
  if (!imageViewer.animatedCanvas) imageViewer.image.src = item.source || "";
  if (!item.source && item.load) {
    item
      .load()
      .then((source) => {
        if (imageViewer.items[index] !== item || imageViewer.index !== index || !source) return;
        item.source = source;
        imageViewer.image.src = source;
      })
      .catch(() => {});
  }
  imageViewer.image.alt = item.alt || "";
  imageViewer.previous.hidden =
    imageViewer.next.hidden =
    imageViewer.position.hidden =
      imageViewer.items.length < 2;
  imageViewer.previous.disabled = index === 0;
  imageViewer.next.disabled = index === imageViewer.items.length - 1;
  imageViewer.position.textContent = `${index + 1} / ${imageViewer.items.length}`;
  resetImageZoom();
}

function preventPageGestureWhileViewingImage(event) {
  if (!imageViewer.root || imageViewer.root.hidden) return;
  if (event.type.startsWith("gesture") || event.touches?.length > 1) event.preventDefault();
}

function lockPageZoomForImageViewer() {
  const meta = document.querySelector('meta[name="viewport"]');
  if (!meta || imageViewer.viewportMeta) return;
  imageViewer.viewportMeta = meta;
  imageViewer.viewportContent = meta.getAttribute("content");
  const content = (imageViewer.viewportContent || "width=device-width,initial-scale=1")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .filter((part) => !/^(maximum-scale|user-scalable)\s*=/i.test(part));
  content.push("maximum-scale=1", "user-scalable=no");
  meta.setAttribute("content", content.join(","));
}

function restorePageZoomAfterImageViewer() {
  const { viewportMeta, viewportContent } = imageViewer;
  if (!viewportMeta) return;
  if (viewportContent === null) viewportMeta.removeAttribute("content");
  else viewportMeta.setAttribute("content", viewportContent);
  imageViewer.viewportMeta = null;
  imageViewer.viewportContent = null;
}

function closeImageViewer() {
  if (!imageViewer.root || imageViewer.root.hidden) return;
  for (const pointerId of imageViewer.pointers.keys()) {
    if (imageViewer.stage.hasPointerCapture(pointerId)) {
      imageViewer.stage.releasePointerCapture(pointerId);
    }
  }
  resetImageZoom();
  const canvas = imageViewer.animatedCanvas;
  if (canvas) {
    canvas.replaceWith(imageViewer.image);
    canvas.className = "file-preview-image";
    canvas.style.removeProperty("width");
    canvas.style.removeProperty("transform");
    imageViewer.canvasPlaceholder.replaceWith(canvas);
    imageViewer.canvasPlaceholder = null;
    imageViewer.animatedCanvas = null;
  }
  imageViewer.root.hidden = true;
  imageViewer.pointers.clear();
  imageViewer.gesture = null;
  imageViewer.lastTap = null;
  imageViewer.suppressDoubleClickUntil = 0;
  imageViewer.items = [];
  document.body.classList.remove("image-viewer-open");
  restorePageZoomAfterImageViewer();
  imageViewer.returnFocus?.focus();
  imageViewer.returnFocus = null;
}

function ensureImageViewer() {
  if (imageViewer.root) return;
  const root = document.createElement("div"),
    toolbar = document.createElement("div"),
    stage = document.createElement("div"),
    image = document.createElement("img"),
    zoomOut = document.createElement("button"),
    scaleLabel = document.createElement("button"),
    zoomIn = document.createElement("button"),
    previous = document.createElement("button"),
    next = document.createElement("button"),
    position = document.createElement("span"),
    close = document.createElement("button");
  root.className = "image-viewer";
  root.hidden = true;
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.setAttribute("aria-label", tr("imageViewer"));
  toolbar.className = "image-viewer-toolbar";
  stage.className = "image-viewer-stage";
  image.className = "image-viewer-image";
  image.onload = updateImageViewerLayout;
  image.alt = "";
  image.draggable = false;
  for (const [button, text, title] of [
    [zoomOut, "−", tr("zoomOut")],
    [scaleLabel, "100%", tr("resetZoom")],
    [zoomIn, "+", tr("zoomIn")],
    [close, "×", tr("closeImageViewer")],
  ]) {
    button.type = "button";
    button.textContent = text;
    button.title = title;
    button.setAttribute("aria-label", title);
  }
  scaleLabel.className = "image-viewer-scale";
  close.className = "image-viewer-close";
  previous.className = "image-viewer-nav image-viewer-previous";
  next.className = "image-viewer-nav image-viewer-next";
  position.className = "image-viewer-position";
  for (const [button, symbol, label] of [
    [previous, "‹", tr("previousImage")],
    [next, "›", tr("nextImage")],
  ]) {
    button.type = "button";
    button.textContent = symbol;
    button.title = label;
    button.setAttribute("aria-label", label);
  }
  position.setAttribute("aria-live", "polite");
  previous.onclick = () => showImageViewerItem(imageViewer.index - 1);
  next.onclick = () => showImageViewerItem(imageViewer.index + 1);
  zoomOut.onclick = () => setImageScale(imageViewer.scale / 1.25);
  scaleLabel.onclick = resetImageZoom;
  zoomIn.onclick = () => setImageScale(imageViewer.scale * 1.25);
  close.onclick = closeImageViewer;
  toolbar.append(zoomOut, scaleLabel, zoomIn, position, close);
  stage.appendChild(image);
  root.append(toolbar, stage, previous, next);
  root.onclick = (event) => {
    if (event.target === root) closeImageViewer();
  };
  for (const eventName of ["gesturestart", "gesturechange", "gestureend"]) {
    document.addEventListener(eventName, preventPageGestureWhileViewingImage, {
      capture: true,
      passive: false,
    });
  }
  for (const eventName of ["touchstart", "touchmove"]) {
    document.addEventListener(eventName, preventPageGestureWhileViewingImage, {
      capture: true,
      passive: false,
    });
  }
  root.addEventListener(
    "wheel",
    (event) => {
      if (event.ctrlKey) event.preventDefault();
    },
    { passive: false },
  );
  stage.ondblclick = (event) => {
    event.preventDefault();
    if (performance.now() < imageViewer.suppressDoubleClickUntil) return;
    setImageScale(imageViewer.scale > 1 ? 1 : 2, { x: event.clientX, y: event.clientY });
  };
  stage.onwheel = (event) => {
    if (imageViewer.scrollableTall && !event.ctrlKey) return;
    event.preventDefault();
    setImageScale(imageViewer.scale * (event.deltaY < 0 ? 1.15 : 1 / 1.15), {
      x: event.clientX,
      y: event.clientY,
    });
  };
  stage.onpointerdown = (event) => {
    if (!imageViewer.scrollableTall) {
      event.preventDefault();
      stage.setPointerCapture(event.pointerId);
    }
    imageViewer.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const points = [...imageViewer.pointers.values()];
    if (points.length === 1) {
      imageViewer.gesture = {
        kind: "pan",
        pointerId: event.pointerId,
        pointerType: event.pointerType,
        startedAt: performance.now(),
        x: points[0].x,
        y: points[0].y,
        imageX: imageViewer.x,
        imageY: imageViewer.y,
      };
    } else if (points.length === 2) {
      imageViewer.gesture = {
        kind: "pinch",
        distance: Math.max(1, Math.hypot(points[1].x - points[0].x, points[1].y - points[0].y)),
        centerX: (points[0].x + points[1].x) / 2,
        centerY: (points[0].y + points[1].y) / 2,
        scale: imageViewer.scale,
        imageX: imageViewer.x,
        imageY: imageViewer.y,
      };
    }
  };
  stage.onpointermove = (event) => {
    if (!imageViewer.pointers.has(event.pointerId)) return;
    imageViewer.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const points = [...imageViewer.pointers.values()],
      gesture = imageViewer.gesture;
    if (
      points.length === 1 &&
      gesture?.kind === "pan" &&
      imageViewer.scale > 1 &&
      !imageViewer.scrollableTall
    ) {
      imageViewer.x = gesture.imageX + points[0].x - gesture.x;
      imageViewer.y = gesture.imageY + points[0].y - gesture.y;
      renderImageTransform();
    } else if (points.length === 2 && gesture?.kind === "pinch") {
      const distance = Math.hypot(points[1].x - points[0].x, points[1].y - points[0].y),
        centerX = (points[0].x + points[1].x) / 2,
        centerY = (points[0].y + points[1].y) / 2,
        scale = clampImageScale(gesture.scale * (distance / gesture.distance));
      if (imageViewer.scrollableTall) {
        setImageScale(scale, { x: centerX, y: centerY });
        return;
      }
      const ratio = scale / gesture.scale,
        rect = stage.getBoundingClientRect(),
        originX = gesture.centerX - rect.left - rect.width / 2,
        originY = gesture.centerY - rect.top - rect.height / 2,
        nextOriginX = centerX - rect.left - rect.width / 2,
        nextOriginY = centerY - rect.top - rect.height / 2;
      imageViewer.scale = scale;
      imageViewer.x = nextOriginX - (originX - gesture.imageX) * ratio;
      imageViewer.y = nextOriginY - (originY - gesture.imageY) * ratio;
      renderImageTransform();
    }
  };
  const endPointer = (event) => {
    const gesture = imageViewer.gesture,
      point = imageViewer.pointers.get(event.pointerId),
      now = performance.now(),
      swipe =
        event.type === "pointerup" &&
        gesture?.kind === "pan" &&
        gesture.pointerType !== "mouse" &&
        imageViewer.scale === 1 &&
        point &&
        Math.abs(point.x - gesture.x) > 55 &&
        Math.abs(point.x - gesture.x) > Math.abs(point.y - gesture.y) * 1.3,
      isTouchTap =
        event.type === "pointerup" &&
        imageViewer.pointers.size === 1 &&
        gesture?.kind === "pan" &&
        gesture.pointerId === event.pointerId &&
        gesture.pointerType !== "mouse" &&
        now - gesture.startedAt < 350 &&
        point &&
        Math.hypot(point.x - gesture.x, point.y - gesture.y) < 12;
    if (swipe) {
      imageViewer.lastTap = null;
      showImageViewerItem(imageViewer.index + (point.x < gesture.x ? 1 : -1));
    } else if (isTouchTap) {
      const previous = imageViewer.lastTap;
      if (
        previous &&
        now - previous.time < 350 &&
        Math.hypot(point.x - previous.x, point.y - previous.y) < 28
      ) {
        imageViewer.lastTap = null;
        imageViewer.suppressDoubleClickUntil = now + 500;
        setImageScale(imageViewer.scale > 1 ? 1 : 2, { x: point.x, y: point.y });
      } else {
        imageViewer.lastTap = { x: point.x, y: point.y, time: now };
      }
    } else if (gesture?.kind === "pinch") {
      imageViewer.lastTap = null;
    }
    imageViewer.pointers.delete(event.pointerId);
    imageViewer.gesture = null;
  };
  stage.onpointerup = endPointer;
  stage.onpointercancel = endPointer;
  stage.onlostpointercapture = endPointer;
  document.body.appendChild(root);
  Object.assign(imageViewer, { root, stage, image, scaleLabel, previous, next, position });
}

function openImageViewer(source, alt = "", trigger = null) {
  ensureImageViewer();
  lockPageZoomForImageViewer();
  const { items, index } = imageViewerItemsForTrigger(trigger, source, alt);
  if (trigger instanceof HTMLCanvasElement) {
    const placeholder = document.createComment("gif preview");
    trigger.replaceWith(placeholder);
    trigger.className = "image-viewer-image";
    imageViewer.image.replaceWith(trigger);
    imageViewer.animatedCanvas = trigger;
    imageViewer.canvasPlaceholder = placeholder;
  }
  imageViewer.items = items;
  imageViewer.returnFocus = trigger;
  showImageViewerItem(index);
  imageViewer.root.hidden = false;
  document.body.classList.add("image-viewer-open");
  if (imageViewer.animatedCanvas || (imageViewer.image.complete && imageViewer.image.naturalWidth)) updateImageViewerLayout();
  imageViewer.root.querySelector(".image-viewer-close").focus();
}

function makeInspectableImage(img) {
  img.classList.add("inspectable-image");
  const fitTallImage = () => {
    img.classList.toggle(
      "tall-conversation-image",
      img.naturalWidth > 0 && img.naturalHeight / img.naturalWidth > 1.25,
    );
  };
  img.addEventListener("load", fitTallImage, { once: true });
  if (img.complete) fitTallImage();
  img.tabIndex = 0;
  img.setAttribute("role", "button");
  img.title = tr("openImage");
  img.setAttribute("aria-label", `${img.alt || tr("attachment")}. ${tr("openImage")}`);
  img.onclick = () =>
    openImageViewer(img.dataset.fullSrc || img.currentSrc || img.src, img.alt, img);
  img.onkeydown = (event) => {
    if (!["Enter", " "].includes(event.key)) return;
    event.preventDefault();
    openImageViewer(img.dataset.fullSrc || img.currentSrc || img.src, img.alt, img);
  };
  return img;
}

let filePreview = null,
  filePreviewRequest = null;
async function getFilePreview() {
  if (filePreview) return filePreview;
  filePreviewRequest ||= import("./file-preview.js")
    .then(({ createFilePreviewController }) =>
      createFilePreviewController({
        root: $("filePreviewDialog"),
        title: $("filePreviewTitle"),
        meta: $("filePreviewMeta"),
        body: $("filePreviewBody"),
        closeButton: $("filePreviewClose"),
        downloadButton: $("filePreviewDownload"),
        shareButton: $("filePreviewShare"),
        transfer: $("filePreviewTransfer"),
        progress: $("filePreviewProgress"),
        progressText: $("filePreviewProgressText"),
        modeButton: $("filePreviewMode"),
        translate: tr,
        onError: (error) => notify(error.message || String(error), true),
        renderMarkdown: (source, path, tableParser) =>
          markdownNode(source, { ...markdownOptions(state.current?.id, path), tableParser }),
        inspectImage: openImageViewer,
        closeGifInspection: () => { if (imageViewer.animatedCanvas) closeImageViewer(); },
      }),
    )
    .catch((error) => {
      filePreviewRequest = null;
      throw error;
    });
  filePreview = await filePreviewRequest;
  return filePreview;
}

let activePreview = null;

function closeFilePreview() {
  if (!activePreview) return;
  activePreview.abort();
  activePreview = null;
  filePreview?.close();
  $("filePreviewDialog").hidden = true;
  $("filePreviewStatus").hidden = true;
  $("filePreviewRetry").onclick = null;
  document.body.classList.remove("file-preview-open");
}

async function openSessionFile(threadId, path, { name, reference, position, inline } = {}) {
  if (!threadId || state.current?.id !== threadId) return;
  closeFilePreview();
  const request = new AbortController();
  activePreview = request;
  const status = $("filePreviewStatus");
  $("filePreviewBody").replaceChildren();
  $("filePreviewBody").hidden = true;
  for (const id of ["filePreviewTransfer", "filePreviewDownload", "filePreviewShare", "filePreviewMode", "filePreviewRetry"])
    $(id).hidden = true;
  $("filePreviewTitle").textContent = name || path.split("/").at(-1);
  $("filePreviewMeta").textContent = "";
  $("filePreviewStatusText").textContent = tr("loading");
  status.dataset.loading = "true";
  status.hidden = false;
  $("filePreviewDialog").hidden = false;
  document.body.classList.add("file-preview-open");
  $("filePreviewClose").focus({ preventScroll: true });
  try {
    const [preview, controller] = await Promise.all([
      inline || requestFilePreview(threadId, path, reference, request.signal),
      getFilePreview(),
    ]);
    if (activePreview !== request) return;
    if (state.current?.id !== threadId) return closeFilePreview();
    const resolved = preview.path || path;
    status.hidden = true;
    $("filePreviewBody").hidden = false;
    controller.open(preview, position, {
      path: resolved,
      key: resolved && `${threadId}:${resolved}`,
      refresh: () => requestFilePreview(threadId, resolved, reference?.session_agents || reference?.instruction_action ? null : reference),
    });
  } catch (error) {
    if (activePreview !== request) return;
    if (state.current?.id !== threadId) return closeFilePreview();
    delete status.dataset.loading;
    status.hidden = false;
    $("filePreviewBody").hidden = true;
    $("filePreviewStatusText").textContent =
      error.message === "No AGENTS.md in the session workdir" ? tr("noSessionAgents") : error.message;
    const retry = $("filePreviewRetry");
    retry.hidden = false;
    retry.onclick = () => openSessionFile(threadId, path, { name, reference, position, inline });
  }
}

$("filePreviewClose").onclick = closeFilePreview;
$("filePreviewDialog").onclick = (event) => {
  if (event.target === event.currentTarget) closeFilePreview();
};

function appendContextValue(details, value, label) {
  const values = Array.isArray(value) ? value : [value];
  let rendered = false;
  for (const part of values) {
    if (part?.type === "input_image" && typeof part.image_url === "string") {
      const img = document.createElement("img");
      img.src = part.image_url;
      img.alt = label || tr("attachment");
      details.appendChild(makeInspectableImage(img));
      rendered = true;
      continue;
    }
    if (part?.type === "input_audio" && typeof part.audio_url === "string") {
      const audio = document.createElement("audio");
      audio.controls = true;
      audio.src = part.audio_url;
      details.appendChild(audio);
      rendered = true;
      continue;
    }
    const raw =
      typeof part?.text === "string"
        ? part.text
        : typeof part?.output_text === "string"
          ? part.output_text
          : null;
    if (raw !== null && !/^<\/?image(?:\s|>)/.test(raw.trim())) {
      const pre = document.createElement("pre");
      pre.textContent = raw;
      details.appendChild(pre);
      rendered = true;
    }
  }
  if (!rendered) {
    const pre = document.createElement("pre");
    pre.textContent = JSON.stringify(value, null, 2);
    details.appendChild(pre);
  }
}
function contentNode(item, threadId = state.current?.id) {
  if (item.kind === "text") return markdownNode(item.text, markdownOptions(threadId));
  if (item.kind === "async_question_reply") {
    const container = document.createElement("div"),
      heading = document.createElement("span");
    container.className = "async-reply-content";
    heading.className = "async-reply-heading";
    heading.textContent = tr("asyncQuestionAnswer");
    container.append(heading);
    for (const reply of item.replies || []) {
      const row = document.createElement("div"),
        question = document.createElement("span"),
        answer = document.createElement("strong");
      row.className = "async-reply-row";
      question.className = "async-reply-question";
      question.textContent = reply.question || "";
      answer.textContent = reply.answer || "";
      if (reply.question) row.append(question);
      row.append(answer);
      container.append(row);
    }
    return container;
  }
  if (item.kind === "goal") {
    const details = document.createElement("details"),
      summary = document.createElement("summary"),
      label = document.createElement("span"),
      preview = document.createElement("span"),
      full = document.createElement("div");
    details.className = "context-block goal-trigger-content";
    label.className = "goal-trigger-label";
    label.textContent = tr("goalUpdated");
    preview.className = "goal-trigger-preview";
    preview.textContent = item.text || "";
    full.className = "goal-trigger-full";
    full.textContent = item.text || "";
    summary.append(label, preview);
    details.append(summary, full);
    preserveMessageDisclosureOnClick(details, summary);
    return details;
  }
  if (item.kind === "pasted_text") {
    const button = document.createElement("button"),
      icon = document.createElement("span");
    button.type = "button";
    button.className = "pasted-text-message";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = "▤";
    button.append(icon, tr("pastedTextName"));
    button.onclick = () => openSessionFile(threadId, item.path, {
      name: tr("pastedTextName"),
      reference: { message_index: item.message_index },
      inline: typeof item.text === "string" ? {
        kind: "text",
        name: tr("pastedTextName"),
        mime_type: "text/plain; charset=utf-8",
        size: new Blob([item.text]).size,
        content: item.text,
      } : null,
    });
    return button;
  }
  if (item.kind === "uploaded_file") {
    const button = document.createElement("button"),
      icon = document.createElement("span");
    button.type = "button";
    button.className = "pasted-text-message";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = "▤";
    button.append(icon, item.name || tr("attachment"));
    button.onclick = () => openSessionFile(threadId, item.path, {
      name: item.name || tr("attachment"),
      reference: { message_index: item.message_index },
    });
    return button;
  }
  if (item.kind === "context_compaction") {
    const notice = document.createElement("div"),
      icon = document.createElement("span"),
      label = document.createElement("span"),
      started = Number(item.started_at_ms),
      completed = Number(item.completed_at_ms),
      seconds =
        Number.isFinite(started) && Number.isFinite(completed) && completed >= started
          ? Math.max(1, Math.round((completed - started) / 1000))
          : null;
    notice.className = "context-compaction-notice";
    icon.className = "context-compaction-icon";
    icon.textContent = "↻";
    icon.setAttribute("aria-hidden", "true");
    label.textContent = tr("contextCompactionComplete");
    notice.append(icon, label);
    if (seconds !== null) {
      const duration = document.createElement("span");
      duration.className = "context-compaction-duration";
      duration.textContent = tr("contextCompactionDuration", { seconds });
      notice.appendChild(duration);
    }
    return notice;
  }
  if (item.kind === "turn_usage") {
    const node = turnMetaNode(turnTokenUsageText(item));
    node.classList.add("turn-token-usage");
    return node;
  }
  const details = document.createElement("details");
  details.className = "context-block";
  const summary = document.createElement("summary");
  summary.textContent = item.label || tr("injectedContext");
  const size = document.createElement("span");
  size.className = "context-size";
  size.textContent = byteText(item.bytes || 0);
  summary.appendChild(size);
  details.appendChild(summary);
  preserveMessageDisclosureOnClick(details, summary);
  details.ontoggle = () => {
    if (!details.open || details.dataset.loaded) return;
    details.dataset.loaded = "1";
    if (item.content) {
      appendContextValue(details, item.content, item.label);
      return;
    }
    if (typeof item.text === "string") {
      appendContextValue(details, { text: item.text }, item.label);
      return;
    }
    const loading = document.createElement("pre");
    loading.textContent = tr("loading");
    details.appendChild(loading);
    run(async () => {
      const r = await command(
        {
          command: "message_content",
          thread_id: threadId,
          message_index: item.message_index,
          content_index: item.content_index,
          content_end: item.content_end ?? null,
        },
        false,
      );
      loading.remove();
      appendContextValue(details, r.content, item.label);
    });
  };
  return details;
}
const markdownImagePreviewCache = new Map();
function markdownImagePreviewNode(threadId, path, label) {
  if (!threadId) return null;
  const frame = document.createElement("span"),
    status = document.createElement("span"),
    cacheKey = `${threadId}:${path}`;
  frame.className = "markdown-image-preview";
  status.className = "tool-image-preview-status";
  status.textContent = tr("loading");
  frame.appendChild(status);
  let previewRequest = markdownImagePreviewCache.get(cacheKey);
  if (!previewRequest) {
    previewRequest = requestFilePreview(threadId, path).catch((error) => {
      markdownImagePreviewCache.delete(cacheKey);
      throw error;
    });
    markdownImagePreviewCache.set(cacheKey, previewRequest);
  }
  previewRequest
    .then((preview) => {
      if (!frame.isConnected) return;
      if (preview.kind !== "image" || !preview.preview_url)
        throw new Error(tr("filePreviewUnsupported"));
      const img = document.createElement("img");
      img.src = preview.preview_url;
      img.alt = label || preview.name || path.split("/").at(-1) || tr("toolResultImage");
      img.loading = "lazy";
      frame.replaceChildren(makeInspectableImage(img));
    })
    .catch((error) => {
      if (!frame.isConnected) return;
      status.textContent = error.message;
      status.classList.add("error");
    });
  return frame;
}

function markdownOptions(threadId, filePath = null) {
  const cwd = state.current?.id === threadId ? state.current.cwd : null;
  const baseDirectory = filePath?.includes("/")
    ? filePath.slice(0, filePath.lastIndexOf("/"))
    : cwd;
  return {
    baseDirectory,
    requestLocalFilePreview: (path, position) => openSessionFile(threadId, path, { position }),
    localImagePreviewNode: (path, label) => markdownImagePreviewNode(threadId, path, label),
    onError: (error) => notify(error.message, true),
  };
}
function toolValueText(value) {
  if (typeof value === "string") {
    try {
      return JSON.stringify(JSON.parse(value), null, 2);
    } catch {
      return value;
    }
  }
  return JSON.stringify(value, null, 2);
}
function toolValueWithoutImages(value) {
  if (typeof value === "string") {
    if (/^data:image\/[^;]+;base64,/i.test(value)) return undefined;
    try {
      return toolValueWithoutImages(JSON.parse(value));
    } catch {
      return value;
    }
  }
  if (Array.isArray(value)) {
    const items = value.map(toolValueWithoutImages).filter((item) => item !== undefined);
    return items.length ? items : undefined;
  }
  if (value && typeof value === "object") {
    if (value.type === "image" && (value.data || value.image_url)) return undefined;
    const entries = Object.entries(value)
      .filter(([key]) => key !== "image_url")
      .map(([key, nested]) => [key, toolValueWithoutImages(nested)])
      .filter(([, nested]) => nested !== undefined);
    return entries.length ? Object.fromEntries(entries) : undefined;
  }
  return value;
}
function appendToolValue(parent, value) {
  let parsed = value;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {}
  }
  const values = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.content)
      ? parsed.content
      : [parsed];
  for (const part of values) {
    let imageUrl = typeof part?.image_url === "string" ? part.image_url : null;
    if (!imageUrl && part?.type === "image" && typeof part.data === "string")
      imageUrl = `data:${part.mimeType || part.mime_type || "image/png"};base64,${part.data}`;
    if (imageUrl && /^(?:data:image\/|https?:\/\/)/i.test(imageUrl)) {
      appendToolResultImage(parent, imageUrl);
      continue;
    }
    if (typeof part?.audio_url === "string") {
      const audio = document.createElement("audio");
      audio.controls = true;
      audio.src = part.audio_url;
      parent.appendChild(audio);
      continue;
    }
    const raw =
      typeof part?.text === "string"
        ? part.text
        : typeof part?.output_text === "string"
          ? part.output_text
          : null;
    const nestedImages = toolOutputImageUrls(part);
    const text =
      raw !== null
        ? raw
        : nestedImages.length
          ? toolValueText(toolValueWithoutImages(part))
          : toolValueText(part);
    if (text !== undefined) {
      const pre = document.createElement("pre");
      pre.textContent = text;
      parent.appendChild(pre);
    }
    for (const url of nestedImages) appendToolResultImage(parent, url);
  }
}
function appendToolResultImage(parent, url, name = tr("toolResultImage")) {
  const img = document.createElement("img");
  img.src = url;
  img.alt = name;
  img.loading = "lazy";
  parent.appendChild(makeInspectableImage(img));
}
const toolImagePreviewCache = new Map();
const toolImageGalleryState = new Map();
const queuedToolImagePreviews = [];
let activeToolImagePreviews = 0;
function drainToolImagePreviewQueue() {
  while (activeToolImagePreviews < 2 && queuedToolImagePreviews.length) {
    const next = queuedToolImagePreviews.shift();
    activeToolImagePreviews++;
    Promise.resolve()
      .then(next.start)
      .then(next.resolve, next.reject)
      .finally(() => {
        activeToolImagePreviews--;
        drainToolImagePreviewQueue();
      });
  }
}
function queueToolImagePreview(start) {
  return new Promise((resolve, reject) => {
    queuedToolImagePreviews.push({ start, resolve, reject });
    drainToolImagePreviewQueue();
  });
}
function loadImageNearViewport(element, load) {
  if (!globalThis.IntersectionObserver) {
    requestAnimationFrame(load);
    return;
  }
  const observer = new IntersectionObserver(
    (entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      load();
    },
    { rootMargin: "160px" },
  );
  observer.observe(element);
}
function toolImagePreviews(tool, threadId) {
  const fileImage = tool.name === "view_image" && typeof tool.image_path === "string";
  if (!threadId || (!fileImage && !tool.has_image)) return Promise.resolve([]);
  if (!fileImage && !Number.isInteger(tool.message_index)) return Promise.resolve([]);
  const cacheKey = fileImage
    ? `${threadId}:file:${tool.image_path}`
    : `${threadId}:tool:${tool.message_index}:${tool.tool_index}:${tool.status}:${tool.bytes}`;
  let previewRequest = toolImagePreviewCache.get(cacheKey);
  if (!previewRequest) {
    const embeddedImages = () =>
      command(
        {
          command: "tool_content",
          thread_id: threadId,
          message_index: tool.message_index,
          tool_index: tool.tool_index,
        },
        false,
      ).then((detail) =>
        toolOutputImageUrls(detail.tool?.output).map((url) => ({ url, name: null })),
      );
    previewRequest = queueToolImagePreview(() =>
      fileImage
        ? requestFilePreview(threadId, tool.image_path, {
            message_index: tool.message_index,
            tool_index: tool.tool_index,
          })
            .then((preview) =>
              preview.kind === "image" && preview.preview_url
                ? [
                    {
                      url: preview.preview_url,
                      thumbnailUrl: preview.thumbnail_url || preview.preview_url,
                      name: preview.name,
                    },
                  ]
                : embeddedImages(),
            )
            .catch(embeddedImages)
        : embeddedImages(),
    ).catch((error) => {
      toolImagePreviewCache.delete(cacheKey);
      throw error;
    });
    toolImagePreviewCache.set(cacheKey, previewRequest);
    if (toolImagePreviewCache.size > 12)
      toolImagePreviewCache.delete(toolImagePreviewCache.keys().next().value);
  }
  return previewRequest.then((images) => {
    if (!images.length) toolImagePreviewCache.delete(cacheKey);
    return images;
  });
}
function toolCallImagesNode(tool, threadId) {
  const container = document.createElement("div"),
    status = document.createElement("span");
  container.className = "tool-call-images";
  status.className = "tool-image-preview-status";
  status.textContent = tr("loading");
  container.appendChild(status);
  loadImageNearViewport(container, () =>
    toolImagePreviews(tool, threadId)
      .then((images) => {
        if (!container.isConnected) return;
        if (!images.length) throw new Error(tr("waitingScreenshot"));
        container.replaceChildren();
        for (const image of images)
          appendToolResultImage(container, image.url, image.name || tr("toolResultImage"));
      })
      .catch((error) => {
        if (!container.isConnected) return;
        status.textContent = error.message;
        status.classList.toggle("error", tool.status !== "running");
      }),
  );
  return container;
}
function toolImageGalleryNode(tools, threadId, galleryKey, existing = null) {
  if (existing?.dataset.galleryKey === galleryKey && existing.updateTools) {
    existing.updateTools(tools);
    return existing;
  }
  const gallery = document.createElement("div"),
    frame = document.createElement("figure"),
    status = document.createElement("span"),
    thumbnails = document.createElement("div");
  gallery.className = "tool-image-preview-list";
  gallery.dataset.galleryKey = galleryKey;
  frame.className = "tool-image-preview";
  frame.hidden = true;
  status.className = "tool-image-preview-status";
  status.textContent = tr("loading");
  frame.appendChild(status);
  thumbnails.className = "tool-image-thumbnails";
  thumbnails.hidden = false;
  gallery.append(frame, thumbnails);
  const saved = toolImageGalleryState.get(galleryKey) || {};
  let currentTools = tools,
    selectedKey = saved.selectedKey || null,
    thumbnailObserver = null,
    thumbnailsReady = false;
  const imageOffsets = new Map();
  if (selectedKey && Number.isInteger(saved.offset)) imageOffsets.set(selectedKey, saved.offset);
  const showThumbnail = (button, images) => {
    if (
      !gallery.isConnected ||
      !thumbnails.contains(button) ||
      !images.length ||
      button.querySelector("img")
    )
      return;
    const thumbnail = document.createElement("img");
    thumbnail.src = images[0].thumbnailUrl || images[0].url;
    thumbnail.onerror = () => {
      thumbnail.onerror = null;
      thumbnail.src = images[0].url;
    };
    thumbnail.alt = "";
    thumbnail.loading = "lazy";
    button.replaceChildren(thumbnail);
    button.dataset.fullSource = images[0].url;
  };
  const loadThumbnail = (index) => {
    const button = thumbnails.children[index],
      tool = currentTools[index];
    if (!button || button.dataset.thumbnailLoading) return;
    button.dataset.thumbnailLoading = "true";
    toolImagePreviews(tool, threadId)
      .then((images) => {
        if (!images.length) delete button.dataset.thumbnailLoading;
        showThumbnail(button, images);
      })
      .catch(() => {
        delete button.dataset.thumbnailLoading;
      });
  };
  const select = (index, cycle = false, full = true) => {
    const tool = currentTools[index];
    if (!tool) return;
    const key = toolImageGalleryItemKey(tool);
    selectedKey = key;
    status.textContent = tr("loading");
    status.classList.remove("error");
    frame.hidden = false;
    frame.replaceChildren(status);
    [...thumbnails.children].forEach((button, position) =>
      button.setAttribute("aria-pressed", String(position === index)),
    );
    toolImageGalleryState.set(galleryKey, {
      open: true,
      selectedKey: key,
      offset: imageOffsets.get(key) ?? 0,
    });
    if (toolImageGalleryState.size > 100)
      toolImageGalleryState.delete(toolImageGalleryState.keys().next().value);
    toolImagePreviews(tool, threadId)
      .then((images) => {
        if (!gallery.isConnected || selectedKey !== key) return;
        if (!images.length) throw new Error(tr("waitingScreenshot"));
        const offset = cycle
          ? ((imageOffsets.get(key) ?? -1) + 1) % images.length
          : Math.min(imageOffsets.get(key) ?? 0, images.length - 1);
        imageOffsets.set(key, offset);
        toolImageGalleryState.set(galleryKey, { open: true, selectedKey: key, offset });
        frame.replaceChildren();
        appendToolResultImage(
          frame,
          full ? images[offset].url : images[offset].thumbnailUrl || images[offset].url,
          images[offset].name || tr("toolResultImage"),
        );
        const previewImage = frame.querySelector("img");
        previewImage.dataset.fullSrc = images[offset].url;
        if (!full && images[offset].thumbnailUrl) {
          previewImage.onerror = () => {
            previewImage.onerror = null;
            previewImage.src = images[offset].url;
          };
        }
        const button = thumbnails.children[index];
        if (button?.dataset.toolKey === key) {
          showThumbnail(button, images);
          button.dataset.fullSource = images[offset].url;
          if (images.length > 1) button.title = `${offset + 1}/${images.length}`;
        }
      })
      .catch((error) => {
        if (!gallery.isConnected || selectedKey !== key) return;
        status.textContent = error.message;
        status.classList.add("error");
      });
  };
  gallery.updateTools = (nextTools) => {
    const prior = new Map(
      [...thumbnails.children].map((button) => [button.dataset.toolKey, button]),
    );
    currentTools = nextTools;
    const added = [];
    const buttons = nextTools.map((tool, index) => {
      const key = toolImageGalleryItemKey(tool),
        button = prior.get(key) || document.createElement("button");
      button.type = "button";
      button.dataset.toolKey = key;
      button.dataset.toolIndex = String(index);
      if (!button.querySelector("img")) button.textContent = String(index + 1);
      button.setAttribute("aria-label", tr("toolImageNumber", { index: index + 1 }));
      button.setAttribute("aria-pressed", String(key === selectedKey && !frame.hidden));
      button.loadFullImage = () =>
        toolImagePreviews(currentTools[index], threadId).then((images) => images[0]?.url || null);
      button.onclick = () => select(index, true);
      if (!prior.has(key)) added.push({ button, index });
      return button;
    });
    reconcileChildren(thumbnails, buttons);
    if (thumbnailsReady)
      for (const { button, index } of added) {
        if (index < 4 || !thumbnailObserver) loadThumbnail(index);
        else thumbnailObserver.observe(button);
      }
    if (selectedKey && !nextTools.some((tool) => toolImageGalleryItemKey(tool) === selectedKey)) {
      selectedKey = null;
      frame.hidden = true;
      toolImageGalleryState.delete(galleryKey);
    }
  };
  gallery.updateTools(tools);
  loadImageNearViewport(gallery, () => {
    if (!gallery.isConnected) return;
    thumbnailsReady = true;
    for (let index = 0; index < Math.min(currentTools.length, 4); index++) loadThumbnail(index);
    if (!globalThis.IntersectionObserver) {
      return;
    }
    thumbnailObserver = new IntersectionObserver(
      (entries) => {
        if (!gallery.isConnected) return thumbnailObserver.disconnect();
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          thumbnailObserver.unobserve(entry.target);
          loadThumbnail(Number(entry.target.dataset.toolIndex));
        }
      },
      { root: thumbnails, rootMargin: "0px 120px" },
    );
    [...thumbnails.children].forEach((button, index) => {
      button.dataset.toolIndex = String(index);
      thumbnailObserver.observe(button);
    });
  });
  if (saved.open && selectedKey) {
    requestAnimationFrame(() => {
      const index = currentTools.findIndex((tool) => toolImageGalleryItemKey(tool) === selectedKey);
      if (gallery.isConnected && index >= 0) select(index);
    });
  }
  return gallery;
}
function appendPatchDiff(parent, patch, label = "Diff", kind = "update") {
  const card = document.createElement("div"),
    head = document.createElement("div"),
    title = document.createElement("span"),
    copy = document.createElement("button"),
    content = document.createElement("pre");
  card.className = "diff-card";
  head.className = "diff-head";
  title.textContent = label;
  copy.className = "diff-copy";
  copy.type = "button";
  copy.textContent = "⧉";
  copy.title = tr("copyPatch");
  copy.setAttribute("aria-label", copy.title);
  copy.onclick = () =>
    run(async () => {
      await navigator.clipboard.writeText(patch);
      notify(tr("diffCopied"));
    });
  head.append(title, copy);
  content.className = "diff-content";
  const lines = patch.split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (const line of lines) {
    const lineKind = diffLineKind(line, kind);
    if (lineKind === "skip") continue;
    const row = document.createElement("span");
    row.className = `diff-line${lineKind === "context" ? "" : ` ${lineKind}`}`;
    row.textContent = line || " ";
    content.appendChild(row);
  }
  card.append(head, content);
  parent.appendChild(card);
}

function appendCommandActions(parent, input) {
  const actions = Array.isArray(input?.commandActions) ? input.commandActions : [];
  if (!actions.length) return false;
  const title = document.createElement("h5");
  const parallel =
    input.parallel === true ||
    ["parallel", "concurrent"].includes(input.executionMode || input.execution_mode);
  title.textContent = parallel
    ? tr("parallelCommands", { count: actions.length })
    : tr("commandActions", { count: actions.length });
  const list = document.createElement("div");
  list.className = `command-actions${parallel ? " parallel" : ""}`;
  for (const [index, action] of actions.entries()) {
    const item = document.createElement("section"),
      head = document.createElement("div"),
      number = document.createElement("span"),
      kind = document.createElement("span"),
      target = document.createElement("span"),
      command = document.createElement("pre");
    item.className = "command-action";
    head.className = "command-action-head";
    number.className = "command-action-number";
    number.textContent = String(index + 1);
    kind.className = "command-action-kind";
    kind.textContent = action?.type || tr("command");
    target.className = "command-action-target";
    target.textContent = action?.name || action?.path || action?.query || "";
    command.textContent = action?.command || toolValueText(action);
    head.append(number, kind);
    if (target.textContent) head.appendChild(target);
    item.append(head, command);
    list.appendChild(item);
  }
  parent.append(title, list);
  return true;
}
const liveCommandOutputs = new Map();

function commandTerminalNode(model, live = false) {
  const terminal = document.createElement("section"),
    header = document.createElement("div"),
    title = document.createElement("span"),
    events = document.createElement("span"),
    output = document.createElement("pre");
  terminal.className = "command-terminal";
  header.className = "command-terminal-header";
  title.className = "command-terminal-title";
  title.textContent = ">_  " + tr("terminalOutput");
  events.className = "command-terminal-events";
  const stateLabel =
    model.event === "running"
      ? tr("running")
      : model.event === "failed"
        ? tr("commandFailed")
        : tr("commandFinished");
  const exitLabel = model.exitCode === null ? "" : `${tr("exitCode")} ${model.exitCode}`;
  events.textContent = [
    stateLabel,
    exitLabel,
    model.durationMs === null ? "" : `${(model.durationMs / 1000).toFixed(2)}s`,
  ]
    .filter(Boolean)
    .join(" · ");
  events.classList.toggle("error", model.exitCode !== null && model.exitCode !== 0);
  header.append(title, events);
  output.className = "command-terminal-output";
  output.textContent = model.text || tr(live ? "waitingOutput" : "noCommandOutput");
  terminal.append(header, output);
  if (live) terminal.dataset.commandLiveId = state.liveAppServerTool?.id || "";
  return terminal;
}

function appendCommandResult(parent, value, status) {
  const model = commandOutputModel(value, status);
  parent.appendChild(commandTerminalNode(model));
  if (model.parsed !== null) {
    const parsed = document.createElement("details"),
      heading = document.createElement("summary"),
      content = document.createElement("pre");
    parsed.className = "command-parsed";
    heading.textContent = tr("parsedContent");
    content.textContent = JSON.stringify(model.parsed, null, 2);
    parsed.append(heading, content);
    parent.appendChild(parsed);
  }
  if (model.extra !== null) {
    const heading = document.createElement("h5");
    heading.textContent = tr("commandMetadata");
    parent.appendChild(heading);
    appendToolValue(parent, model.extra);
  }
}

function liveCommandNode(tool) {
  if (!tool?.id || !isCommandTool(tool.name)) return null;
  const text = liveCommandOutputs.get(tool.id) || "";
  return commandTerminalNode({ text, event: "running", exitCode: null, durationMs: null }, true);
}

function updateLiveCommandNodes(itemId) {
  for (const node of document.querySelectorAll("[data-command-live-id]")) {
    if (node.dataset.commandLiveId !== itemId) continue;
    const output = node.querySelector(".command-terminal-output");
    if (output) {
      const nearBottom = output.scrollHeight - output.clientHeight - output.scrollTop < 24;
      output.textContent = liveCommandOutputs.get(itemId) || tr("waitingOutput");
      if (nearBottom) output.scrollTop = output.scrollHeight;
    }
  }
}
const renderedMessageState = new WeakMap();

async function showToolGroupSummary(threadId, messageIndex) {
  const dialog = document.createElement("dialog"),
    header = document.createElement("div"),
    title = document.createElement("h2"),
    close = document.createElement("button"),
    body = document.createElement("div");
  dialog.className = "tool-summary-dialog";
  header.className = "tool-summary-dialog-header";
  title.textContent = tr("toolGroupSummary");
  close.type = "button";
  close.textContent = tr("close");
  close.onclick = () => dialog.close();
  body.className = "tool-summary-dialog-body";
  body.textContent = tr("toolGroupSummarizing");
  header.append(title, close);
  dialog.append(header, body);
  document.body.appendChild(dialog);
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  dialog.showModal();
  try {
    const summary = await command(
      { command: "tool_group_summarize", thread_id: threadId, message_index: messageIndex },
      false,
    );
    if (dialog.open) body.replaceChildren(markdownNode(summary.text));
  } catch (error) {
    if (dialog.open) body.textContent = error.message;
  }
}

const toolGroupClock = createToolGroupClock();
let runningToolDurationTimer = null;

function runningToolDurationNode(key, candidate) {
  const startedAt = toolGroupClock.startedAt(key, candidate);
  const duration = document.createElement("span");
  duration.className = "tool-group-duration";
  duration.dataset.toolStartedAt = String(startedAt);
  duration.textContent = formatRunningToolDuration(startedAt, Date.now(), getLanguage());
  return duration;
}

function updateRunningToolDurations() {
  for (const duration of $("messages").querySelectorAll(".tool-group-duration")) {
    duration.textContent = formatRunningToolDuration(
      Number(duration.dataset.toolStartedAt),
      Date.now(),
      getLanguage(),
    );
  }
}

let toolAgeTimer = null;

function appendToolAge(parent, completed) {
  const age = formatToolAge(completed, Date.now(), getLanguage());
  if (!age) return;
  const time = document.createElement("time");
  time.className = "tool-age";
  time.dataset.completed = String(completed);
  time.dateTime = new Date(completed).toISOString();
  time.title = new Date(completed).toLocaleString();
  time.textContent = age;
  parent.append(time);
}

function updateToolAges() {
  const now = Date.now();
  for (const time of $("messages").querySelectorAll(".tool-age")) {
    const age = formatToolAge(Number(time.dataset.completed), now, getLanguage());
    if (time.textContent !== age) time.textContent = age;
  }
}

function syncRunningToolDurationTimer() {
  const ages = !document.hidden && $("messages").querySelector(".tool-age");
  if (ages && toolAgeTimer === null) {
    updateToolAges();
    toolAgeTimer = setInterval(updateToolAges, 60_000);
  } else if (!ages && toolAgeTimer !== null) {
    clearInterval(toolAgeTimer);
    toolAgeTimer = null;
  }
  const running = !document.hidden && $("messages").querySelector(".tool-group-duration");
  if (running && runningToolDurationTimer === null) {
    updateRunningToolDurations();
    runningToolDurationTimer = setInterval(updateRunningToolDurations, 1000);
  } else if (!running && runningToolDurationTimer !== null) {
    clearInterval(runningToolDurationTimer);
    runningToolDurationTimer = null;
  }
}

function toolGroupNode(
  message,
  activeToolCallId = null,
  threadId = state.current?.id,
  liveTool = null,
  turnRunning = false,
) {
  const tools = message.tools || [];
  if (!tools.length && !liveTool) return null;
  const group = document.createElement("details"),
    groupKey = toolGroupIdentity(threadId, message, liveTool);
  group.className = "tool-group";
  group.dataset.toolGroupKey = groupKey;
  group.open = state.expandedToolGroupIds.has(groupKey);
  const hasImage = tools.some((tool) => tool.has_image);
  const matchedRunningTool = activeToolCallId
      ? tools.findLast((tool) => tool.call_id === activeToolCallId)
      : null,
    runningTool = matchedRunningTool || liveTool,
    latest = runningTool || tools.at(-1),
    summary = document.createElement("summary"),
    icon = document.createElement("span"),
    label = document.createElement("span"),
    running = Boolean(runningTool) || turnRunning,
    priorToolCount = tools.length - (matchedRunningTool ? 1 : 0);
  summary.className = "tool-group-summary";
  summary.classList.toggle("running", running);
  icon.className = `tool-icon ${toolIconClass(latest.name)}`;
  icon.title = latest.name;
  const editedFiles = tools.reduce((total, tool) => total + (tool.file_count || 0), 0);
  const editedFileList = toolFileList(tools, state.current?.cwd);
  const activityTitle = activityToolTitle(latest, state.current);
  label.className = "tool-summary-label";
  label.textContent = activityTitle
    ? activityTitle
    : running
      ? runningTool
        ? [
            activityTitle || toolActionText(latest.name, true),
            activityTitle ? "" : toolSummaryPreview(latest),
            priorToolCount ? `+${priorToolCount}` : "",
          ]
            .filter(Boolean)
            .join(" ")
        : [tr("running"), tr("toolCount", { count: tools.length })].join(" · ")
      : [
          tr("ranTools"),
          tr("toolCount", { count: tools.length }),
          editedFileList || (editedFiles ? tr("editedFiles", { count: editedFiles }) : ""),
        ]
          .filter(Boolean)
          .join(" ");
  label.title =
    toolFileList(tools, state.current?.cwd, 8) ||
    (running ? latest.preview || latest.name : label.textContent);
  summary.append(icon, label);
  if (running) {
    const liveStart =
      state.liveAppServerTool?.id === activeToolCallId ? state.liveAppServerTool.startedAtMs : null;
    summary.append(runningToolDurationNode(groupKey, liveStart || message.timestamp));
  }
  if (!running && !activityTitle) appendToolAge(summary, message.tools_completed_at_ms);
  if (activityTitle && activityThreadIds(latest).length > 0) {
    summary.classList.add("subagent-link");
    summary.title = tr("openSubagentConversation", { name: activityTitle });
    summary.setAttribute("aria-label", summary.title);
    summary.onclick = (event) => {
      event.preventDefault();
      event.stopPropagation();
      run(() => openSubagentConversation(latest));
    };
  } else {
    summary.onclick = (event) => {
      event.preventDefault();
      preserveMessageElementPosition(summary, () => {
        if (group.open) state.expandedToolGroupIds.delete(groupKey);
        else state.expandedToolGroupIds.add(groupKey);
        group.open = !group.open;
      });
    };
  }
  if (hasImage) summary.appendChild(toolImageIndicator());
  group.appendChild(summary);
  if (tools.length && !running && Number.isInteger(message.message_index) && threadId) {
    const summarize = document.createElement("button");
    summarize.className = "tool-group-summarize";
    summarize.type = "button";
    summarize.textContent = "✦";
    summarize.title = tr("toolGroupSummary");
    summarize.setAttribute("aria-label", summarize.title);
    summarize.onclick = (event) => {
      event.preventDefault();
      event.stopPropagation();
      void showToolGroupSummary(threadId, message.message_index);
    };
    group.appendChild(summarize);
  }
  const list = document.createElement("div");
  list.className = "tool-list";
  for (const [toolPosition, tool] of tools.entries()) {
    const detail = document.createElement("details");
    detail.className = "tool-call";
    const sourceMessageIndex = tool.message_index ?? message.message_index,
      sourceToolIndex = tool.tool_index ?? toolPosition,
      imageTool = { ...tool, message_index: sourceMessageIndex, tool_index: sourceToolIndex },
      disclosureKey = `${threadId || ""}:${sourceMessageIndex}:${sourceToolIndex}`;
    detail.dataset.toolKey = `${sourceMessageIndex}:${sourceToolIndex}`;
    detail.open = state.expandedToolCallIds.has(disclosureKey);
    const head = document.createElement("summary"),
      icon = document.createElement("span"),
      preview = document.createElement("span"),
      status = document.createElement("span");
    head.classList.toggle("has-image", Boolean(tool.has_image));
    icon.className = `tool-icon ${toolIconClass(tool.name)}`;
    icon.title = tool.name;
    preview.className = "tool-preview";
    preview.appendChild(document.createTextNode(localizedToolPreview(tool)));
    if (tool.additions !== null && tool.additions !== undefined) {
      const add = document.createElement("span"),
        del = document.createElement("span");
      add.className = "tool-add";
      add.textContent = `+${tool.additions}`;
      del.className = "tool-del";
      del.textContent = `−${tool.deletions || 0}`;
      preview.append(add, del);
    }
    status.className = "tool-state";
    status.textContent = toolFinished(tool) ? "✓" : "…";
    head.append(icon, preview);
    if (tool.has_image) head.appendChild(toolImageIndicator());
    head.appendChild(status);
    detail.appendChild(head);
    head.onclick = (event) => {
      event.preventDefault();
      preserveMessageElementPosition(head, () => {
        if (detail.open) state.expandedToolCallIds.delete(disclosureKey);
        else state.expandedToolCallIds.add(disclosureKey);
        detail.open = !detail.open;
      });
    };
    detail.ontoggle = () => {
      if (!detail.open || detail.dataset.loaded) return;
      detail.dataset.loaded = "1";
      const body = document.createElement("div");
      body.className = "tool-detail";
      body.textContent = tr("loading");
      detail.appendChild(body);
      run(async () => {
        const r = await command(
          {
            command: "tool_content",
            thread_id: threadId,
            message_index: sourceMessageIndex,
            tool_index: sourceToolIndex,
          },
          false,
        );
        body.textContent = "";
        const outputTitle = document.createElement("h5");
        outputTitle.textContent = tr("result");
        if (r.display_input?.type === "fileChange" && Array.isArray(r.display_input?.changes)) {
          for (const change of r.display_input.changes) {
            if (typeof change?.diff === "string")
              appendPatchDiff(body, change.diff, change.path || "Diff", change.kind?.type);
          }
          body.appendChild(outputTitle);
        } else if (r.display_input?.operation === "apply_patch" && r.display_input?.patch) {
          appendPatchDiff(body, r.display_input.patch, "Diff", "apply_patch");
          body.appendChild(outputTitle);
        } else {
          const inputTitle = document.createElement("h5");
          inputTitle.textContent = tr("input");
          const input = document.createElement("pre");
          if (appendCommandActions(body, r.display_input)) {
            body.appendChild(outputTitle);
          } else {
            input.textContent =
              typeof r.display_input?.command === "string"
                ? r.display_input.command
                : toolValueText(r.display_input);
            body.append(inputTitle, input, outputTitle);
          }
        }
        if (isCommandTool(tool.name)) appendCommandResult(body, r.tool.output, r.tool.status);
        else if (r.tool.output != null) appendToolValue(body, r.tool.output);
        if (tool.name === "view_image" && !toolOutputImageUrls(r.tool.output).length) {
          const images = await toolImagePreviews(imageTool, threadId);
          for (const image of images)
            appendToolResultImage(body, image.url, image.name || tr("toolResultImage"));
        }
      });
    };
    list.appendChild(detail);
    if (tool.has_image || (tool.name === "view_image" && tool.image_path))
      list.appendChild(toolCallImagesNode(imageTool, threadId));
  }
  if (runningTool && isCommandTool(runningTool.name)) {
    const terminal = liveCommandNode(state.liveAppServerTool);
    if (terminal) list.appendChild(terminal);
  }
  group.appendChild(list);
  return group;
}
function toolImageIndicator() {
  const indicator = document.createElement("span");
  indicator.className = "tool-image-indicator";
  indicator.title = tr("toolResultImage");
  indicator.setAttribute("role", "img");
  indicator.setAttribute("aria-label", indicator.title);
  indicator.innerHTML =
    '<svg aria-hidden="true" viewBox="0 0 24 24"><rect x="3.5" y="4.5" width="17" height="15" rx="2"/><circle cx="9" cy="10" r="1.5"/><path d="m5.5 17 4.2-4.2 3.2 3 2.2-2.1 3.4 3.3"/></svg>';
  return indicator;
}
function toolFinished(tool) {
  return tool.has_output || ["completed", "failed", "declined", "cancelled"].includes(tool.status);
}
function toolIconClass(name) {
  if (["exec", "exec_command"].includes(name)) return "exec_command";
  if (["wait", "wait_agent"].includes(name)) return "agent";
  return ["apply_patch", "write_stdin", "web_search", "view_image"].includes(name) ? name : "other";
}
function toolActionText(name, running) {
  if (running) {
    if (name === "apply_patch") return tr("editing");
    if (name === "write_stdin") return tr("waitingOutput");
    if (name === "web_search") return tr("searching");
    return tr("running");
  }
  if (name === "apply_patch") return tr("edited");
  if (name === "write_stdin") return tr("continued");
  return ["exec", "exec_command"].includes(name) ? tr("ran") : tr("completed");
}
function toolSummaryPreview(tool) {
  if (tool.name === "write_stdin") return "";
  return localizedToolPreview(tool);
}
function localizedToolPreview(tool) {
  const preview = tool.preview || tool.name;
  if (tool.name === "write_stdin") return tr("waitingOutput");
  const activityTitle = activityToolTitle(tool, state.current);
  if (activityTitle) return activityTitle;
  if (tool.name === "web_search") {
    const match = preview.replace(/^搜索\s+/, "").match(/^(.*) 等 (\d+) 项$/);
    return match
      ? `${match[1]} ${tr("queryCount", { count: match[2] })}`
      : preview.replace(/^搜索\s+/, "");
  }
  if (tool.name === "apply_patch") {
    const files = toolFileList([tool], state.current?.cwd);
    if (files) return files;
    if (tool.file_count > 1) return tr("filesShort", { count: tool.file_count });
    return preview.replace(/^已(?:编辑|新建|删除|移动)\s+/, "");
  }
  if (tool.name === "exec_command" && tool.command_action_count > 1) {
    const mode = tool.command_actions_parallel ? "parallelCommandsShort" : "commandActionsShort";
    return `${preview} · ${tr(mode, { count: tool.command_action_count })}`;
  }
  return preview;
}

function groupedTurns(messages) {
  const groups = [];
  let legacyTurn = 0;
  for (const message of messages) {
    let key = message.turn_id ? `turn:${message.turn_id}` : null;
    const previous = groups.at(-1);
    if (!key) {
      if (!previous || (message.role === "user" && previous.hasUser)) legacyTurn += 1;
      key = `legacy:${legacyTurn}`;
    }
    let group = groups.at(-1);
    if (!group || group.key !== key) {
      group = { key, turnId: message.turn_id || null, messages: [], hasUser: false };
      groups.push(group);
    }
    group.messages.push(message);
    if (message.role === "user" && message.category === "user") group.hasUser = true;
  }
  return groups;
}

function turnHasUsage(message) {
  return message.content?.some((item) => item.kind === "turn_usage");
}

function turnUsageItem(group) {
  const finalUsage = group.messages
    .flatMap((message) => message.content || [])
    .findLast((item) => item.kind === "turn_usage");
  if (finalUsage) return finalUsage;
  return state.liveTurnUsage?.turn_id === group.turnId ? state.liveTurnUsage : null;
}

function turnDuration(group) {
  const times = group.messages
    .map((message) => Date.parse(message.timestamp))
    .filter(Number.isFinite);
  const seconds =
    times.length > 1
      ? Math.max(0, Math.round((Math.max(...times) - Math.min(...times)) / 1000))
      : 0;
  return seconds >= 60
    ? tr("turnDurationMinutes", { minutes: Math.floor(seconds / 60), seconds: seconds % 60 })
    : tr("turnDurationSeconds", { seconds });
}

function turnSummaryText(group) {
  const tools = group.messages.flatMap((message) => message.tools || []),
    deferredTools = group.messages.reduce(
      (total, message) => total + (message.deferred_tool_count || 0),
      0,
    ),
    files =
      tools.reduce((total, tool) => total + (tool.file_count || 0), 0) +
      group.messages.reduce((total, message) => total + (message.deferred_file_count || 0), 0);
  return tr("turnSummary", {
    duration: turnDuration(group),
    tools: tools.length + deferredTools,
    files: files ? tr("turnEditedFiles", { count: files }) : "",
  });
}

function reconcileChildren(parent, nodes) {
  let cursor = parent.firstChild;
  for (const node of nodes) {
    if (node === cursor) cursor = cursor.nextSibling;
    else parent.insertBefore(node, cursor);
  }
  while (cursor) {
    const next = cursor.nextSibling;
    cursor.remove();
    cursor = next;
  }
}

function messageTailStatusText() {
  if (state.messageSyncPhase === "loading") return tr("loadingLatest");
  if (state.messageSyncPhase === "reconnecting") return tr("reconnectingMessages");
  return "";
}

function messageTailStatusNode(root = $("messages")) {
  const status =
      root.querySelector(":scope > .message-tail-status") || document.createElement("div"),
    label = status.querySelector(":scope > span:last-child") || document.createElement("span");
  status.className = "message-tail-status";
  status.dataset.phase = state.messageSyncPhase || "";
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  label.textContent = messageTailStatusText();
  if (!status.childNodes.length) {
    const spinner = document.createElement("span");
    spinner.className = "message-tail-spinner";
    spinner.setAttribute("aria-hidden", "true");
    status.append(spinner, label);
  }
  return status;
}

function renderMessageTailStatus(followTail = true) {
  const root = $("messages"),
    previous = root.querySelector(":scope > .message-tail-status");
  if (!state.messageSyncPhase) {
    previous?.remove();
    return;
  }
  const status = messageTailStatusNode(root);
  if (status !== root.lastElementChild) root.appendChild(status);
  if (followTail && state.followMessageTail)
    requestAnimationFrame(() => {
      if (status.isConnected) scheduleMessageTailLock();
    });
}

function setMessageSyncPhase(phase = null) {
  const changed = state.messageSyncPhase !== phase;
  state.messageSyncPhase = phase;
  renderMessageTailStatus(changed);
}

function showMessageLoadFailure(root, error, messages = []) {
  // Existing turns (including open tools), pending input and the reader's
  // scroll anchor stay mounted when a replacement snapshot is unavailable.
  if (root.querySelector(":scope > :not(#outboxTray, .message-tail-status, .message-load-error)"))
    return;
  root.querySelector(":scope > .message-load-error")?.remove();
  const notice = document.createElement("div"),
    detail = document.createElement("span"),
    retry = document.createElement("button");
  notice.className = "empty message-load-error";
  detail.textContent = error?.message || String(error);
  retry.type = "button";
  retry.textContent = tr("retryMessages");
  retry.onclick = () => run(refreshThread);
  notice.append(detail, retry);
  root.appendChild(notice);
  for (const message of messages) {
    const text = (message.content || [])
      .filter((item) => item.kind === "text" && typeof item.text === "string")
      .map((item) => item.text)
      .join("\n\n");
    if (!text) continue;
    const fallback = document.createElement("article");
    fallback.className = `message ${message.category || message.role || ""}`;
    fallback.textContent = text;
    root.appendChild(fallback);
  }
}

function captureMessageElementPosition(element) {
  state.followMessageTail = false;
  state.userScrolled = true;
  messageScrollIntentVersion += 1;
  messageUserInteracting = false;
  clearTimeout(messageInteractionTimer);
  cancelAnimationFrame(messageTailFrame);
  cancelAnimationFrame(messageTailSettleFrame);
  const beforeTop = element?.getBoundingClientRect().top,
    intentVersion = messageScrollIntentVersion;
  const apply = (focus) => {
    if (
      intentVersion !== messageScrollIntentVersion ||
      !focus?.isConnected ||
      focus.hidden ||
      focus.getClientRects().length === 0
    )
      return;
    setMessageScrollTop(
      scrollTopForViewportAnchor(
        messageScrollMetrics().top,
        beforeTop,
        focus.getBoundingClientRect().top,
      ),
    );
  };
  return (focus = element) => {
    apply(focus);
    requestAnimationFrame(() => {
      apply(focus);
      requestAnimationFrame(() => apply(focus));
    });
  };
}
function preserveMessageElementPosition(element, change) {
  const restore = captureMessageElementPosition(element);
  change();
  restore();
}
function preserveMessageDisclosureOnClick(details, summary) {
  summary.onclick = (event) => {
    event.preventDefault();
    preserveMessageElementPosition(summary, () => {
      details.open = !details.open;
    });
  };
}

function collapseExpandedMessages() {
  const prefix = `${state.current?.id || ""}:`,
    expandedTurns = [...state.expandedTurnIds].filter((key) => key.startsWith(prefix)),
    expandedMessages = [...state.expandedLongMessageIds].filter((key) => key.startsWith(prefix)),
    expandedToolGroups = [...state.expandedToolGroupIds].filter((key) => key.startsWith(prefix)),
    expandedToolCalls = [...state.expandedToolCallIds].filter((key) => key.startsWith(prefix));
  for (const key of expandedTurns) state.expandedTurnIds.delete(key);
  for (const key of expandedMessages) state.expandedLongMessageIds.delete(key);
  for (const key of expandedToolGroups) state.expandedToolGroupIds.delete(key);
  for (const key of expandedToolCalls) state.expandedToolCallIds.delete(key);
  const expandedCount =
    expandedTurns.length +
    expandedMessages.length +
    expandedToolGroups.length +
    expandedToolCalls.length;
  if (expandedCount) renderVisibleMessages();
  notify(tr(expandedCount ? "messagesCollapsed" : "noExpandedMessages", { count: expandedCount }));
  closePanels();
}

function layoutTurnGroup(section, group, messageNodes, completed) {
  const finalPosition = group.messages.findLastIndex(
      (message) => message.role === "assistant" && message.phase === "final_answer",
    ),
    fallbackFinalPosition = group.messages.findLastIndex((message) => message.role === "assistant"),
    finalIndex = finalPosition >= 0 ? finalPosition : fallbackFinalPosition,
    finalNode = finalIndex >= 0 ? messageNodes[finalIndex] : null,
    userNodes = messageNodes.filter(
      (node, index) =>
        group.messages[index].role === "user" && group.messages[index].category === "user",
    ),
    persistentNodes = messageNodes.filter((node, index) =>
      messagePersistsWhenTurnCollapsed(group.messages[index]),
    ),
    visibleLeadingNodes = messageNodes.filter(
      (node) => userNodes.includes(node) || persistentNodes.includes(node),
    ),
    hiddenNodes = messageNodes.filter(
      (node) => node !== finalNode && !visibleLeadingNodes.includes(node),
    ),
    hasFinalTools = Boolean(finalIndex >= 0 && group.messages[finalIndex].tools?.length),
    hasDeferred = group.messages.some((message) => message.deferred),
    usage = turnUsageItem(group),
    foldable =
      completed &&
      Boolean(finalNode) &&
      (hiddenNodes.length > 0 || hasFinalTools || hasDeferred || Boolean(usage));

  if (completed && finalNode && group.turnId && !silentAssistantFinal(group.messages[finalIndex])) {
    const body = finalNode.querySelector(":scope > .message-body");
    const copy = body?.querySelector(
      ":scope > .message-copy, :scope > .message-tool-row > .message-copy",
    );
    const text =
      group.messages[finalIndex].content
        ?.filter((item) => item.kind === "text" && typeof item.text === "string")
        .map((item) => item.text)
        .join("\n\n") || "";
    copy?.remove();
    if (body && !body.querySelector(":scope > .turn-action-menu"))
      body.appendChild(turnActionMenu(text, state.current?.id, group.turnId));
  }

  section.className = "turn-group";
  section.dataset.turnKey = group.key;
  if (!foldable) {
    for (const [index, node] of messageNodes.entries()) {
      node.hidden = silentAssistantFinal(group.messages[index]);
      node.classList.remove("has-turn-usage");
      node.style.removeProperty("--turn-stack-depth");
      node.querySelector(":scope > .turn-fold-usage")?.remove();
      for (const token of node.querySelectorAll(".turn-token-usage")) token.hidden = false;
    }
    const liveUsage = usage?.live
      ? section.querySelector(".turn-live-usage") || document.createElement("div")
      : null;
    if (liveUsage) {
      liveUsage.className = "turn-live-usage turn-meta-line";
      liveUsage.textContent = liveTurnTokenUsageText(usage);
    }
    reconcileChildren(section, messageNodes);
    if (liveUsage) {
      const toolRow = [...messageNodes]
        .reverse()
        .find((node) => node.querySelector(".message-tool-row"))
        ?.querySelector(".message-tool-row");
      if (toolRow) toolRow.querySelector(".tool-group")?.after(liveUsage);
      else section.appendChild(liveUsage);
    }
    return;
  }
  for (const node of messageNodes)
    for (const token of node.querySelectorAll(".turn-token-usage")) token.hidden = true;

  const expansionKey = `${state.current?.id || ""}:${group.key}`,
    expanded = state.expandedTurnIds.has(expansionKey),
    foldBlock = section.querySelector(":scope > .turn-fold-block") || document.createElement("div"),
    fold = foldBlock.querySelector(":scope > .turn-fold") || document.createElement("button"),
    divider = foldBlock.querySelector(":scope > .turn-divider") || document.createElement("hr"),
    tokenUsage =
      userNodes.map((node) => node.querySelector(":scope > .turn-fold-usage")).find(Boolean) ||
      foldBlock.querySelector(":scope > .turn-fold-usage") ||
      document.createElement("span");
  foldBlock.className = "turn-fold-block";
  fold.type = "button";
  fold.className = "turn-fold tool-group-summary";
  fold.title = tr(expanded ? "collapseTurn" : "expandTurn");
  fold.setAttribute("aria-label", fold.title);
  fold.setAttribute("aria-expanded", String(expanded));
  if (hasDeferred && group.turnId) fold.dataset.deferredTurnId = group.turnId;
  else delete fold.dataset.deferredTurnId;
  fold.replaceChildren();
  const text = document.createElement("span"),
    label = document.createElement("span");
  text.className = "turn-fold-text";
  label.className = "tool-summary-label";
  label.textContent = turnSummaryText(group);
  const usageText = usage ? turnTokenUsageText(usage) : "";
  tokenUsage.className = "turn-fold-usage";
  tokenUsage.textContent = usageText;
  tokenUsage.title = usageText;
  if (usage) tokenUsage.setAttribute("aria-label", usageText);
  else tokenUsage.removeAttribute("aria-label");
  tokenUsage.hidden = !usage;
  text.append(label);
  appendToolAge(text, group.messages.reduce(
    (latest, message) => Math.max(latest, message.tools_completed_at_ms || 0), 0,
  ));
  fold.append(text);
  fold.onclick = () => {
    if (!expanded && hasDeferred && group.turnId) {
      const restorePosition = captureMessageElementPosition(fold);
      const visibleBefore = new Set(
        messageNodes.filter((node) => !node.hidden).map((node) => node.dataset.messageIndex),
      );
      fold.disabled = true;
      fold.classList.add("loading");
      run(async () => {
        try {
          await hydrateTurn(group.turnId);
          state.expandedTurnIds.add(expansionKey);
          renderVisibleMessages({ preserveView: false });
          const revealed = [...section.querySelectorAll(":scope > .message")].find(
            (node) => !node.hidden && !visibleBefore.has(node.dataset.messageIndex),
          );
          restorePosition(revealed || fold);
        } finally {
          if (fold.isConnected) {
            fold.disabled = false;
            fold.classList.remove("loading");
          }
        }
      });
      return;
    }
    const restorePosition = captureMessageElementPosition(fold);
    if (expanded) state.expandedTurnIds.delete(expansionKey);
    else state.expandedTurnIds.add(expansionKey);
    layoutTurnGroup(section, group, messageNodes, completed);
    const revealed = expanded ? null : hiddenNodes.find((node) => node.isConnected && !node.hidden);
    restorePosition(revealed || fold);
  };
  divider.className = "turn-divider";
  foldBlock.replaceChildren(fold, divider);
  for (const node of userNodes) node.classList.remove("has-turn-usage");
  const usageHost = turnUsageHost(userNodes, expanded);
  if (usage && usageHost) {
    usageHost.classList.add("has-turn-usage");
    usageHost.append(tokenUsage);
  } else {
    foldBlock.prepend(tokenUsage);
  }
  section.classList.toggle("collapsed", !expanded);
  section.classList.toggle("expanded", expanded);
  for (const [index, node] of messageNodes.entries())
    node.hidden =
      silentAssistantFinal(group.messages[index]) || (!expanded && hiddenNodes.includes(node));
  const stack =
    !expanded && userNodes.length > 1
      ? section.querySelector(":scope > .turn-prompt-stack") || document.createElement("div")
      : null;
  if (stack) {
    stack.className = "turn-prompt-stack";
    for (const [index, node] of userNodes.entries())
      node.style.setProperty("--turn-stack-depth", String(index + 1));
    reconcileChildren(stack, userNodes);
  } else {
    for (const node of userNodes) node.style.removeProperty("--turn-stack-depth");
  }
  reconcileChildren(
    section,
    orderedTurnChildren(messageNodes, userNodes, foldBlock, stack, expanded),
  );
}

async function refreshEditableInterruptedTurn(threadId = state.current?.id) {
  if (!threadId || state.current?.id !== threadId) return;
  let turn = null;
  try {
    const result = await command({ command: "interrupted_turn_edit", thread_id: threadId }, false);
    turn = result.turn || null;
  } catch {
    // The editor remains unavailable until app-server can verify the turn.
  }
  if (state.current?.id !== threadId) return;
  if (state.activeTurnId || !currentThreadWritable()) turn = null;
  const previous = state.editableInterruptedTurn?.turn_id;
  state.editableInterruptedTurn = turn;
  if (previous !== turn?.turn_id) renderVisibleMessages();
  syncSubmitAction();
}

function renderComposerPromptEdit() {
  const edit = state.composerPromptEdit,
    composer = document.querySelector(".composer"),
    bar = $("composerEditBar");
  composer.classList.toggle("editing-prompt", Boolean(edit));
  bar.hidden = !edit;
  if (edit) {
    $("composerEditTitle").textContent = tr(
      edit.kind === "interrupted" ? "editInterruptedPrompt" : "rerunPrompt",
    );
    $("composerEditHelp").textContent = tr(
      edit.kind === "interrupted" ? "editInterruptedWarning" : "rerunPromptHelp",
    );
  }
  $("messageText").setAttribute(
    "aria-label",
    edit ? $("composerEditTitle").textContent : tr("messagePlaceholder"),
  );
  syncSubmitAction();
  syncVoiceCapability();
  resizeComposerTextarea();
}

function cancelComposerPromptEdit({ restoreDraft = true } = {}) {
  const edit = state.composerPromptEdit;
  if (!edit) return;
  state.composerPromptEdit = null;
  if (restoreDraft && state.current?.id === edit.threadId) $("messageText").value = edit.draft;
  renderComposerPromptEdit();
}

function startComposerPromptEdit(kind, threadId, turnId, text) {
  if (state.current?.id !== threadId || state.composerSubmitting) return;
  if (state.composerPromptEdit) cancelComposerPromptEdit();
  state.composerPromptEdit = {
    kind,
    threadId,
    turnId,
    draft: $("messageText").value,
  };
  closeCommandPicker();
  $("messageText").value = text;
  renderComposerPromptEdit();
  $("messageText").focus({ preventScroll: true });
}

function showInterruptedTurnEditor(threadId, turnId) {
  if (state.current?.id !== threadId || state.editableInterruptedTurn?.turn_id !== turnId) return;
  startComposerPromptEdit("interrupted", threadId, turnId, state.editableInterruptedTurn.text);
}

function showPromptRerunEditor(threadId, turnId, initialText) {
  startComposerPromptEdit("rerun", threadId, turnId, initialText);
}

async function submitComposerPromptEdit(retry = null) {
  const edit = retry
    ? { kind: "interrupted", threadId: state.current.id, turnId: retry.turn_id }
    : state.composerPromptEdit;
  const text = retry ? "" : $("messageText").value;
  if (!edit || state.composerSubmitting || (!retry && !text.trim()) || state.current?.id !== edit.threadId) return;
  setComposerSubmitting(true);
  try {
    await command(
      {
        command: edit.kind === "interrupted" ? "interrupted_turn_retry" : "prompt_rerun",
        thread_id: edit.threadId,
        turn_id: edit.turnId,
        text,
        submission_id: crypto.randomUUID(),
      },
      false,
    );
    state.messageCache.delete(edit.threadId);
    if (state.current?.id !== edit.threadId) return;
    state.editableInterruptedTurn = null;
    clearCurrentSessionMessageCaches(edit.threadId);
    cancelComposerPromptEdit();
    await openThread(state.current, { quiet: true, preserveView: false });
  } catch (error) {
    if (error.message.startsWith("retry_start_failed_after_revert:")) {
      const draft = retry?.text ?? text;
      saveDraft(edit.threadId, draft, true);
      state.messageCache.delete(edit.threadId);
      if (state.current?.id === edit.threadId) {
        state.editableInterruptedTurn = null;
        clearCurrentSessionMessageCaches(edit.threadId);
        cancelComposerPromptEdit();
        $("messageText").value = draft;
        resizeComposerTextarea();
        await openThread(state.current, { quiet: true, preserveView: false });
      }
    }
    throw error;
  } finally {
    setComposerSubmitting(false);
  }
}

function sourceSessionLink({ source_thread_id: id, source_thread_title: title }) {
  const link = document.createElement("a");
  link.className = "source-session";
  link.href = sessionHash(id);
  link.title = id;
  link.textContent = tr("sentFromSession", { name: title || knownThread(id)?.title || id });
  return link;
}

function messageNode(
  m,
  activeToolCallId = null,
  threadId = state.current?.id,
  liveTool = null,
  turnRunning = false,
  previousGallery = null,
) {
  const box = document.createElement("article");
  box.className = `message ${m.category || m.role || ""}${m.goal_trigger ? " goal-trigger" : ""}`;
  box.dataset.messageKey = messageIdentity(m);
  box.dataset.messageIndex = String(m.message_index);
  if (m.turn_id) box.dataset.turnId = m.turn_id;
  const head = document.createElement("div");
  head.className = "message-head";
  const a = document.createElement("span"),
    b = document.createElement("span"),
    date = m.timestamp ? new Date(m.timestamp) : null,
    validDate = date && !Number.isNaN(date.valueOf());
  a.textContent = m.category === "context" ? tr("injectedContext") : m.role || "message";
  b.textContent = validDate
    ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : m.timestamp || "";
  if (validDate) b.title = date.toLocaleString();
  if (m.role === "assistant") {
    if (b.textContent) head.appendChild(b);
  } else head.append(a, b);
  const body = document.createElement("div");
  body.className = "message-body";
  if (m.source_thread_id) body.appendChild(sourceSessionLink(m));
  const content = m.content || [],
    ordinaryItems = content.filter(
      (item) => !["turn_usage", "memory_citation"].includes(item.kind),
    ),
    usageItems = content.filter((item) => item.kind === "turn_usage"),
    memoryItems = content.filter((item) => item.kind === "memory_citation");
  const collapsibleRole = !m.goal_trigger && (m.role === "assistant" || m.role === "user"),
    messageOutput = collapsibleRole ? document.createElement("div") : body;
  if (collapsibleRole) {
    messageOutput.className = `${m.role}-output collapse-candidate`;
    body.appendChild(messageOutput);
  }
  for (const item of ordinaryItems) messageOutput.appendChild(contentNode(item, threadId));
  if (collapsibleRole && ordinaryItems.length) {
    const toggle = document.createElement("button"),
      expansionKey = `${threadId || ""}:${m.role === "user" ? messageIdentity(m) : m.message_index}`;
    toggle.type = "button";
    toggle.className = "message-detail-toggle";
    toggle.hidden = true;
    toggle.onclick = () => {
      const expanded = state.expandedLongMessageIds.has(expansionKey),
        anchor = expanded ? toggle : box;
      preserveMessageElementPosition(anchor, () => {
        if (expanded) state.expandedLongMessageIds.delete(expansionKey);
        else state.expandedLongMessageIds.add(expansionKey);
        syncLongMessage(box);
      });
    };
    body.appendChild(toggle);
    box.dataset.longMessageKey = expansionKey;
  }
  const copyText = content
    .flatMap((item) =>
      item.kind === "text" && typeof item.text === "string"
        ? [item.text]
        : item.kind === "async_question_reply"
          ? (item.replies || []).map((reply) =>
              [reply.question, reply.answer].filter(Boolean).join(": "),
            )
          : [],
    )
    .join("\n\n");
  const copy = copyText ? messageCopyButton(copyText) : null,
    tools = toolGroupNode(m, activeToolCallId, threadId, liveTool, turnRunning);
  if (tools) {
    box.classList.toggle(
      "tool-only",
      !ordinaryItems.some((item) => item.kind !== "text" || item.text?.trim()),
    );
    const toolRow = document.createElement("div");
    toolRow.className = "message-tool-row";
    toolRow.appendChild(tools);
    if (copy) {
      toolRow.classList.add("has-message-copy");
      copy.classList.add("tool-message-copy");
      toolRow.appendChild(copy);
    }
    body.appendChild(toolRow);
    const imageTools = (m.tools || []).filter(
      (tool) => tool.has_image || (tool.name === "view_image" && tool.image_path),
    );
    if (imageTools.length)
      body.appendChild(
        toolImageGalleryNode(
          imageTools.map((tool) => ({
            ...tool,
            message_index: tool.message_index ?? m.message_index,
            tool_index: tool.tool_index ?? (m.tools || []).indexOf(tool),
          })),
          threadId,
          `${toolGroupIdentity(threadId, m)}:images`,
          previousGallery,
        ),
      );
  } else if (copy) body.appendChild(copy);
  for (const item of usageItems) body.appendChild(contentNode(item, threadId));
  if (memoryItems.length) body.appendChild(memoryCitationNode(memoryItems));
  if (head.childNodes.length) box.appendChild(head);
  box.appendChild(body);
  if (
    m.role === "user" &&
    m.category === "user" &&
    m.turn_id &&
    state.current?.id === threadId &&
    state.editableInterruptedTurn?.interrupted !== false &&
    state.editableInterruptedTurn?.turn_id === m.turn_id
  ) {
    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "interrupted-prompt-edit";
    edit.title = tr("editInterruptedPrompt");
    edit.setAttribute("aria-label", edit.title);
    edit.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4 20 4.5-1 10-10-3.5-3.5-10 10L4 20Zm9.5-13.5L17 10"/></svg>';
    edit.onclick = () => showInterruptedTurnEditor(threadId, m.turn_id);
    box.appendChild(edit);
  } else if (
    m.role === "user" &&
    m.category === "user" &&
    m.turn_id &&
    state.current?.id === threadId &&
    state.activeTurnId !== m.turn_id &&
    ordinaryItems.filter((item) => item.kind === "text").length === 1
  ) {
    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "interrupted-prompt-edit";
    edit.title = tr("rerunPrompt");
    edit.setAttribute("aria-label", edit.title);
    edit.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4 20 4.5-1 10-10-3.5-3.5-10 10L4 20Zm9.5-13.5L17 10"/></svg>';
    edit.onclick = () =>
      showPromptRerunEditor(
        threadId,
        m.turn_id,
        ordinaryItems.find((item) => item.kind === "text").text || "",
      );
    box.appendChild(edit);
  }
  renderedMessageState.set(box, {
    signature: JSON.stringify(m),
    activeToolCallId,
  });
  return box;
}

function syncLongMessage(message) {
  const output = message.querySelector(
      ":scope > .message-body > .assistant-output, :scope > .message-body > .user-output",
    ),
    toggle = message.querySelector(":scope > .message-body > .message-detail-toggle"),
    key = message.dataset.longMessageKey;
  if (!output || !toggle || !key) return;
  const userMessage = output.classList.contains("user-output"),
    long = userMessage
      ? shouldCollapseUserMessage(
          output.scrollHeight,
          parseFloat(getComputedStyle(output).lineHeight),
        )
      : shouldCollapseAssistantOutput(output.scrollHeight, messageScrollMetrics().client),
    expanded = long && state.expandedLongMessageIds.has(key);
  output.classList.toggle("collapsible", long);
  output.classList.toggle("expanded", expanded);
  output.classList.remove("collapse-candidate");
  toggle.hidden = !long;
  const label = tr(
    userMessage
      ? expanded
        ? "collapseUserMessage"
        : "expandUserMessage"
      : expanded
        ? "collapseMessageDetails"
        : "expandMessageDetails",
  );
  // This function is called from the message MutationObserver. Replacing the
  // text node unconditionally would trigger that observer again forever and
  // lock the browser main thread immediately after the first message page.
  if (toggle.textContent !== label) toggle.textContent = label;
  toggle.setAttribute("aria-expanded", String(expanded));
}

function syncLongMessages(root = $("messages")) {
  for (const message of root.querySelectorAll(".message[data-long-message-key]"))
    syncLongMessage(message);
}

function loadedToolDetails(root) {
  return new Map(
    [...root.querySelectorAll(".tool-call")].map((detail) => [detail.dataset.toolKey, detail]),
  );
}

function openToolGroupKeys(root) {
  return new Set(
    [...root.querySelectorAll(".tool-group[open]")].map((group) => group.dataset.toolGroupKey),
  );
}

function preserveToolDisclosure(previousGroups, previousTools, next) {
  for (const group of next.querySelectorAll(".tool-group")) {
    if (!previousGroups.has(group.dataset.toolGroupKey)) continue;
    group.open = true;
    state.expandedToolGroupIds.add(group.dataset.toolGroupKey);
  }
  for (const detail of next.querySelectorAll(".tool-call")) {
    const previousDetail = previousTools.get(detail.dataset.toolKey);
    if (!previousDetail) continue;
    detail.open = previousDetail.open;
    const disclosureKey = `${state.current?.id || ""}:${detail.dataset.toolKey}`;
    if (detail.open) state.expandedToolCallIds.add(disclosureKey);
    else state.expandedToolCallIds.delete(disclosureKey);
    const loadedBody = previousDetail.querySelector(":scope > .tool-detail");
    if (!loadedBody) continue;
    detail.dataset.loaded = "1";
    detail.appendChild(loadedBody);
  }
}

function reconcileMessageNodes(root, response) {
  const sourceMessages = latestActivityMessages(response.messages);
  state.liveCompaction = reconcileCompactionProgress(
    state.liveCompaction,
    { active_turn_id: state.activeTurnId },
    sourceMessages,
  );
  const activeToolCallId = state.activityPhase === "tool" ? state.activeToolCallId : null,
    activeTarget = activeToolGroupTarget(
      sourceMessages,
      state.activeTurnId,
      activeToolCallId,
      state.activityPhase,
    ),
    matchedLiveTool = activeToolCallId
      ? activeTarget?.tools?.findLast((tool) => tool.call_id === activeToolCallId)
      : null,
    liveTool =
      activeTarget && state.activityPhase === "tool" && !matchedLiveTool
        ? {
            call_id: activeToolCallId,
            name: state.activeTool || "tool",
            status: "running",
          }
        : null,
    messages = sourceMessages,
    existing = new Map(
      [...root.querySelectorAll(".message[data-message-key]")].map((message) => [
        message.dataset.messageKey,
        message,
      ]),
    ),
    messageNodes = new Map(),
    nodes = [],
    turnSections = new Map(
      [...root.querySelectorAll(":scope > .turn-group")].map((section) => [
        section.dataset.turnKey,
        section,
      ]),
    ),
    previousToolGroups = openToolGroupKeys(root),
    previousToolDetails = loadedToolDetails(root);
  let activeTurnSection = null;
  if (response.page.has_more) nodes.push(root.querySelector(":scope > .older") || olderButton());
  for (const message of messages) {
    const key = messageIdentity(message),
      previous = existing.get(key),
      messageActiveToolCallId =
        message === activeTarget
          ? activeToolCallId || `active-turn:${state.activeTurnId}`
          : null,
      messageLiveTool = message === activeTarget ? liveTool : null,
      messageTurnRunning = message === activeTarget,
      previousState = previous ? renderedMessageState.get(previous) : null,
      signature = JSON.stringify(message);
    if (
      previous &&
      previousState?.signature === signature &&
      previousState.activeToolCallId === messageActiveToolCallId
    ) {
      messageNodes.set(key, previous);
      continue;
    }
    const next = messageNode(
      message,
      messageActiveToolCallId,
      state.current?.id,
      messageLiveTool,
      messageTurnRunning,
      previous?.querySelector(".tool-image-preview-list"),
    );
    preserveToolDisclosure(previousToolGroups, previousToolDetails, next);
    messageNodes.set(key, next);
  }
  const turns = groupedTurns(messages);
  for (const [turnIndex, turn] of turns.entries()) {
    const section = turnSections.get(turn.key) || document.createElement("section"),
      members = turn.messages.map((message) => messageNodes.get(messageIdentity(message))),
      completed =
        turn.turnId !== state.activeTurnId &&
        (turn.messages.some(
          (message) => message.phase === "final_answer" || turnHasUsage(message),
        ) ||
          turnIndex < turns.length - 1);
    layoutTurnGroup(section, turn, members, completed);
    if (turn.turnId === state.activeTurnId) activeTurnSection = section;
    nodes.push(section);
  }
  if (state.activeTurnId && state.activityPhase === "tool" && !activeTarget) {
    const liveTool = liveToolActivityNode(root);
    if (activeTurnSection) {
      activeTurnSection.insertBefore(
        liveTool,
        activeTurnSection.querySelector(":scope > .turn-live-usage"),
      );
    } else nodes.push(liveTool);
  }
  if (state.liveCompaction?.threadId === state.current?.id) {
    const notice = liveCompactionNode(root, state.liveCompaction);
    const turn = state.liveCompaction.turnId;
    const section = turn ? nodes.find((node) => node.dataset?.turnKey === `turn:${turn}`) : null;
    if (section) section.appendChild(notice);
    else nodes.push(notice);
  } else root.querySelector(".live-compaction")?.remove();
  if (backgroundAgents.agents.length) nodes.push(subagentProgressNode(root, backgroundAgents.agents, tr, openSubagentTarget));
  nodes.push($("outboxTray"));
  if (
    !messages.length &&
    !state.liveCompaction &&
    !state.pending.some((entry) => entry.thread_id === state.current?.id)
  ) {
    const empty = root.querySelector(":scope > .empty") || document.createElement("div");
    empty.className = "empty";
    empty.textContent = tr("noMessages");
    nodes.push(empty);
  }
  if (state.messageSyncPhase) nodes.push(messageTailStatusNode(root));
  // Move only nodes whose order changed. Re-appending every existing message to
  // a fragment briefly detaches the whole timeline and produces a visible jump.
  let cursor = root.firstChild;
  for (const node of nodes) {
    if (node === cursor) cursor = cursor.nextSibling;
    else root.insertBefore(node, cursor);
  }
  while (cursor) {
    const next = cursor.nextSibling;
    cursor.remove();
    cursor = next;
  }
  syncRunningToolDurationTimer();
  scheduleMessageLayoutSync();
}

function liveCompactionNode(root, progress) {
  const notice = root.querySelector(".live-compaction") || document.createElement("section"),
    row = document.createElement("div"),
    icon = document.createElement("span"),
    label = document.createElement("span");
  notice.className = `message compaction live-compaction ${progress.phase}`;
  row.className = "context-compaction-notice";
  icon.className = "context-compaction-icon";
  icon.textContent = "↻";
  icon.setAttribute("aria-hidden", "true");
  label.textContent = tr(
    progress.phase === "completed" ? "contextCompactionComplete" : "compacting",
  );
  row.append(icon, label);
  notice.replaceChildren(row);
  return notice;
}

function clearMessageTimeline() {
  backgroundAgents.reset(state.current?.id);
  const tray = $("outboxTray");
  $("messages").replaceChildren(tray);
  syncRunningToolDurationTimer();
}

function liveToolActivityNode(root = $("messages")) {
  const node = root.querySelector(".live-tool-activity") || document.createElement("article"),
    body = document.createElement("div"),
    row = document.createElement("div"),
    summary = document.createElement("div"),
    icon = document.createElement("span"),
    label = document.createElement("span"),
    name = state.activeTool || "tool";
  node.className = "message assistant live-tool-activity";
  node.dataset.callId = state.activeToolCallId || "";
  body.className = "message-body";
  row.className = "message-tool-row";
  summary.className = "tool-group-summary running live-tool-summary";
  summary.setAttribute("role", "status");
  summary.setAttribute("aria-live", "polite");
  icon.className = `tool-icon ${toolIconClass(name)}`;
  icon.title = name;
  label.className = "tool-summary-label";
  label.textContent = `${toolActionText(name, true)} ${name}`.trim();
  summary.append(icon, label);
  const groupKey = `${state.current?.id || ""}:call:${state.activeToolCallId || state.activeTurnId}`;
  summary.append(runningToolDurationNode(groupKey, state.liveAppServerTool?.startedAtMs));
  row.appendChild(summary);
  body.appendChild(row);
  if (state.liveAppServerTool?.id) {
    const terminal = liveCommandNode(state.liveAppServerTool);
    if (terminal) body.appendChild(terminal);
  }
  while (node.firstChild) node.firstChild.remove();
  node.appendChild(body);
  return node;
}

function activeToolMessage(messages = state.visibleMessages) {
  if (!state.activeTurnId || state.activityPhase !== "tool") return null;
  const visible = latestActivityMessages(messages);
  for (let messageIndex = visible.length - 1; messageIndex >= 0; messageIndex -= 1) {
    const message = visible[messageIndex];
    if (message.turn_id !== state.activeTurnId) continue;
    if (message.role === "user") break;
    for (let toolIndex = (message.tools || []).length - 1; toolIndex >= 0; toolIndex -= 1) {
      const tool = message.tools[toolIndex];
      if (state.activeToolCallId) {
        if (tool.call_id === state.activeToolCallId) return { message, tool };
      } else if (!toolFinished(tool) && (!state.activeTool || tool.name === state.activeTool)) {
        return { message, tool };
      }
    }
  }
  return null;
}

function appServerItemTool(item) {
  const type = item?.type,
    names = {
      commandExecution: "exec_command",
      fileChange: "apply_patch",
      webSearch: "web_search",
      imageView: "view_image",
    };
  let name = names[type] || null;
  if (type === "mcpToolCall")
    name = [item.server, item.tool].filter(Boolean).join(".") || "mcp_tool";
  else if (type === "dynamicToolCall")
    name = [item.namespace, item.tool].filter(Boolean).join(".") || "dynamic_tool";
  else if (type === "collabAgentToolCall") name = item.tool || "collab_agent";
  if (!name) return null;
  return { id: item.id || null, name };
}
function pendingNode(entry) {
  const box = document.createElement("article");
  // The dashed outline represents an input that has not yet materialized in
  // the authoritative rollout. Keep it through queueing/accepted/dequeued;
  // reconciliation removes the item only when the user message lands.
  const submitting = entry.status !== "failed" && entry.action !== "draft";
  box.className = `outbox-item${entry.action === "steer" ? " steer" : ""}${entry.handoff ? " handoff" : ""}${submitting ? " submitting" : ""}`;
  box.dataset.pendingId = entry.id;
  box.dataset.pendingSignature = JSON.stringify({
    ...entry,
    draft_text: undefined,
    attachments: undefined,
  });
  const body = document.createElement("div");
  body.className = "message-body";
  if (entry.source_thread_id) body.appendChild(sourceSessionLink(entry));
  body.appendChild(markdownNode(entry.text, markdownOptions(entry.thread_id || state.current?.id)));
  const preview = document.createElement("button");
  preview.type = "button";
  preview.className = "outbox-preview message-body";
  preview.title = tr("expandPending");
  preview.setAttribute("aria-expanded", "false");
  preview.textContent = body.lastElementChild?.textContent?.trim() || entry.text || tr("expandPending");
  preview.onclick = (event) => {
    $("outboxTray").classList.remove("compact");
    syncOutboxCompactLabel();
    if (event.detail === 0) {
      body.tabIndex = -1;
      body.focus({ preventScroll: true });
    }
  };
  box.appendChild(preview);
  const meta = document.createElement("div"),
    withdrawable =
      entry.action === "draft" ||
      entry.status === "failed" ||
      (entry.status === "unconfirmed" && entry.local_submission) ||
      (entry.status === "queued" && ["app_server_queue", "demo_wasm"].includes(entry.source));
  meta.className = "outbox-meta";
  const uncertain = ["unconfirmed", "delivery_unconfirmed", "recovering"].includes(entry.status);
  if (submitting && !uncertain) {
    const acknowledged = entry.handoff || ["queued", "accepted", "applied", "processing"].includes(entry.status),
      signal = document.createElement("span");
    signal.className = "delivery-signal";
    signal.dataset.direction = acknowledged ? "return" : "send";
    signal.title = tr(acknowledged ? "serverAccepted" : "submittingToServer");
    signal.setAttribute("role", "img");
    signal.setAttribute("aria-label", signal.title);
    signal.appendChild(document.createElement("i"));
    meta.appendChild(signal);
  }
  if (entry.action === "steer" && ["accepted", "applied"].includes(entry.status)) {
    const stage = document.createElement("span");
    stage.className = "outbox-status";
    stage.setAttribute("role", "status");
    stage.textContent = tr(entry.status === "applied" ? "steerIncluded" : "steerWaiting");
    meta.appendChild(stage);
    preview.textContent = stage.textContent + " · " + preview.textContent;
  } else if (!entry.handoff) {
    const mode = document.createElement("span"),
      menu = document.createElement("details"),
      summary = document.createElement("summary"),
      popover = document.createElement("div");
    mode.className = "outbox-mode";
    mode.textContent = tr(entry.action === "draft" ? "savedDraft" : entry.action === "steer" ? "followUp" : "queue");
    if (entry.action === "draft") {
      const send = document.createElement("button");
      send.type = "button";
      send.className = "outbox-steer-action";
      send.textContent = tr("send");
      send.onclick = (event) => {
        event.stopPropagation();
        run(async () => {
          send.disabled = true;
          send.textContent = tr("loading");
          try {
            await command({ command: "draft_send", id: entry.id, thread_id: entry.thread_id }, false);
            if (state.current?.id !== entry.thread_id) return;
            state.pending = state.pending.filter((item) => item.id !== entry.id || item.action !== "draft");
            renderPending();
            await refreshPending();
          } finally {
            send.disabled = false;
            send.textContent = tr("send");
          }
        });
      };
      meta.appendChild(send);
    }
    if (entry.status === "unconfirmed" && entry.retry_request) {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.textContent = tr("retrySteerSubmission");
      retry.onclick = () => run(async () => {
        retry.disabled = true;
        try {
          const receipt = await command(entry.retry_request, false);
          if (receipt.status === "failed")
            throw new Error(receipt.error || tr("notificationRunFailed"));
          if (receipt.status === "applied")
            state.pending = state.pending.filter((item) => item.id !== entry.id);
          else
            Object.assign(entry, {
              status: receipt.status === "steered" ? "accepted" : receipt.status,
              retry_request: null,
            });
          renderPending();
          await refreshPending();
        } finally {
          retry.disabled = false;
        }
      });
      meta.appendChild(retry);
    }
    if (entry.status === "failed" && entry.error) {
      const status = document.createElement("span");
      status.className = "outbox-status";
      status.textContent = entry.error;
      meta.appendChild(status);
    }
    const nativeQueue = ["app_server_queue", "demo_wasm"].includes(entry.source);
    if (
      entry.status === "unconfirmed" ||
      entry.status === "delivery_unconfirmed" ||
      entry.status === "recovering"
    ) {
      const status = document.createElement("span");
      status.className = "outbox-status";
      status.textContent = tr(
        entry.status === "recovering" ? "deliveryRecovering" : "deliveryUnconfirmed",
      );
      status.title = tr(
        entry.status === "unconfirmed" ? "deliveryUnconfirmedHelp" : "deliveryRecoveryHelp",
      );
      meta.appendChild(status);
    }
    if (entry.action === "queue" && entry.status === "queued" && nativeQueue) {
      const convert = document.createElement("button");
      convert.className = "outbox-steer-action";
      convert.type = "button";
      convert.textContent = tr("convertToSteer");
      convert.onclick = (event) => {
        event.stopPropagation();
        run(() => convertPendingToSteer(entry, convert));
      };
      meta.appendChild(convert);
    }
    meta.appendChild(mode);
    if (!withdrawable) {
      box.append(meta, body);
      return box;
    }
    menu.className = "outbox-menu";
    summary.textContent = "•••";
    summary.title = tr("pendingMenu");
    summary.setAttribute("aria-label", summary.title);
    popover.className = "outbox-menu-popover";
    const remove = document.createElement("button");
    remove.className = "outbox-delete";
    remove.type = "button";
    remove.textContent = tr(entry.status === "unconfirmed" ? "restoreDraft" : "withdraw");
    remove.title = tr(entry.status === "unconfirmed" ? "deliveryUnconfirmedHelp" : "deleteRestore");
    remove.setAttribute("aria-label", remove.title);
    remove.onclick = (event) => {
      event.stopPropagation();
      menu.open = false;
      run(() =>
        entry.status === "unconfirmed"
          ? restoreUnconfirmedPending(entry, remove)
          : deletePending(entry, remove),
      );
    };
    popover.appendChild(remove);
    const drop = document.createElement("button");
    drop.className = "outbox-delete";
    drop.type = "button";
    drop.textContent = tr("dropQueuedMessage");
    drop.onclick = (event) => {
      event.stopPropagation();
      menu.open = false;
      run(() => dropPending(entry, drop));
    };
    popover.appendChild(drop);
    const hasAttachmentSummary = entry.text
      .split("\n")
      .some((line) =>
        [
          "[Image attachment]",
          "[Audio attachment]",
          "[Pasted text attachment]",
          "[File attachment]",
        ].includes(line.trim()),
      );
    const mergeableQueueCount = state.pending.filter(
      (pending) =>
        pending.thread_id === entry.thread_id &&
        pending.source_thread_id === entry.source_thread_id &&
        pending.action === "queue" &&
        pending.status === "queued" &&
        ["app_server_queue", "demo_wasm"].includes(pending.source) &&
        !pending.text
          .split("\n")
          .some((line) =>
            [
              "[Image attachment]",
              "[Audio attachment]",
              "[Pasted text attachment]",
              "[File attachment]",
            ].includes(line.trim()),
          ),
    ).length;
    if (
      entry.action === "queue" &&
      entry.status === "queued" &&
      nativeQueue &&
      !hasAttachmentSummary &&
      mergeableQueueCount > 1
    ) {
      const merge = document.createElement("button");
      merge.type = "button";
      merge.textContent = tr("mergeQueuedMessages");
      merge.onclick = (event) => {
        event.stopPropagation();
        menu.open = false;
        run(() => mergePendingMessages(entry, merge));
      };
      popover.prepend(merge);
    }
    menu.append(summary, popover);
    meta.appendChild(menu);
  }
  box.append(meta, body);
  return box;
}
function renderPending() {
  const tray = $("outboxTray"),
    entries = state.pending.filter((entry) => entry.thread_id === state.current?.id),
    displayEntries = entries.map((entry) =>
      entry.preview && (entry.status === "applied" || (entry.action !== "steer" && entry.status === "accepted"))
        ? { ...entry, handoff: true }
        : entry,
    );
  const existingById = new Map([...tray.children].map((node) => [node.dataset.pendingId, node])),
    nodes = displayEntries.map((entry) => {
      const existing = existingById.get(entry.id),
        signature = JSON.stringify({ ...entry, draft_text: undefined, attachments: undefined });
      if (existing?.dataset.pendingSignature === signature) return existing;
      const open = existing?.querySelector(".outbox-menu")?.open,
        node = pendingNode(entry);
      if (open && node.querySelector(".outbox-menu"))
        node.querySelector(".outbox-menu").open = true;
      return node;
    });
  let cursor = tray.firstChild;
  for (const node of nodes) {
    if (node === cursor) cursor = cursor.nextSibling;
    else tray.insertBefore(node, cursor);
  }
  while (cursor) {
    const next = cursor.nextSibling;
    cursor.remove();
    cursor = next;
  }
  tray.hidden = !tray.childElementCount;
  if (entries.length) $("messages").querySelector(":scope > .empty")?.remove();
  syncOutboxCompactLabel();
  schedulePendingFallback();
  if (state.followMessageTail && entries.length) requestAnimationFrame(scheduleMessageTailLock);
}
let pendingFallbackTimer = null;
function schedulePendingFallback(reset = false) {
  const shouldPoll =
    state.eventStreamConnected &&
    state.pending.some((entry) => entry.thread_id === state.current?.id && entry.action !== "draft");
  if (reset || !shouldPoll) {
    clearTimeout(pendingFallbackTimer);
    pendingFallbackTimer = null;
  }
  if (pendingFallbackTimer !== null || !shouldPoll) return;
  pendingFallbackTimer = setTimeout(
    async () => {
      pendingFallbackTimer = null;
      try {
        await refreshPending();
      } catch {
        // Keep the pending card available while the server is unreachable.
      } finally {
        schedulePendingFallback();
      }
    },
    document.hidden ? 30_000 : 5000,
  );
}
function syncOutboxCompactLabel() {
  const tray = $("outboxTray"),
    label = tr(tray.classList.contains("compact") ? "expandPending" : "collapsePending");
  tray.title = label;
  tray.setAttribute("aria-label", label);
}
function mergePendingResponse(
  messages,
  preserveLocal = true,
  authoritativeMessages = visibleTimelineMessages(state.visibleMessages, state.leadingTurnUsers),
  appliedIds = [],
) {
  const applied = new Set(appliedIds);
  const remote = (Array.isArray(messages) ? messages : []).filter((entry) => {
    if (entry.action !== "steer") return true;
    return !applied.has(entry.id) && !state.steerReceipts?.has(entry.thread_id + "/" + entry.id) &&
      !state.pending.some((old) => old.id === entry.id && old.status === "applied");
  });
  const previews = state.pending.filter((entry) => entry.preview &&
    (applied.has(entry.id) || entry.status === "applied") &&
    !remote.some((item) => item.id === entry.id))
    .map((entry) => ({ ...entry, status: "applied", handoff: true }));
  const pending = preserveLocal
    ? mergePendingSnapshot(remote, state.pending.filter((entry) =>
        !applied.has(entry.id) && entry.status !== "applied"), state.pendingInFlight)
    : remote;
  return reconcilePendingMessages([...pending, ...previews], authoritativeMessages);
}
let pendingSnapshotGeneration = 0;
let pendingAppliedGeneration = 0;
let pendingStream = false;
let pendingRevision = 0;
function applyPendingSnapshot(threadId, snapshot, generation, preserve = true) {
  if (threadId !== state.current?.id || !Array.isArray(snapshot.messages)) return;
  if (generation < pendingAppliedGeneration || (snapshot.revision && snapshot.revision <= pendingRevision)) return;
  pendingAppliedGeneration = generation;
  pendingRevision = snapshot.revision || pendingRevision;
  state.pending = mergePendingResponse(snapshot.messages, preserve, undefined, snapshot.applied_ids);
  renderPending();
}
async function refreshPending({ preserveOptimistic = true } = {}) {
  const threadId = state.current?.id || null,
    generation = ++pendingSnapshotGeneration;
  const r = await command({ command: "pending_messages", thread_id: threadId }, false);
  applyPendingSnapshot(threadId, r, generation, preserveOptimistic);
}
async function deletePending(entry, button) {
  if (state.current?.id !== entry.thread_id) throw new Error(tr("pendingWrongSession"));
  const attachmentCount =
    entry.attachments?.length ??
    entry.text
      .split("\n")
      .filter((line) => /^\[(?:Image|Audio|Pasted text|File) attachment\]$/.test(line.trim()))
      .length;
  if (state.composerAttachments.length + attachmentCount > MAX_COMPOSER_ATTACHMENTS)
    throw new Error(tr("attachmentLimit"));
  button.disabled = true;
  try {
    const r = await command(
      { command: "pending_message_delete", id: entry.id, thread_id: entry.thread_id },
      false,
    );
    const active = state.current?.id === entry.thread_id;
    const restored = restorePendingDraft(
      active ? $("messageText").value : state.drafts.get(entry.thread_id) || "",
      active ? state.composerAttachments : state.attachmentDrafts.get(entry.thread_id) || [],
      entry.draft_text ?? r.text ?? entry.text,
      entry.attachments ?? r.attachments,
      MAX_COMPOSER_ATTACHMENTS,
    );
    if (!restored) throw new Error(tr("attachmentLimit"));
    const text = restored.text;
    state.attachmentDrafts.set(entry.thread_id, restored.attachments);
    saveDraft(entry.thread_id, text, true);
    state.pending = state.pending.filter(
      (item) => item.id !== entry.id || item.thread_id !== entry.thread_id,
    );
    if (!active) return;
    $("messageText").value = text;
    state.composerAttachments = restored.attachments;
    renderComposerAttachments();
    resizeComposerTextarea();
    setSendMode(r.message_action === "draft" ? "draft" : r.message_action === "queue" || !currentThreadWritable() ? "send" : "steer", false);
    renderPending();
    $("messageText").focus();
    $("messageText").setSelectionRange(text.length, text.length);
    notify(r.queue_deleted ? tr("queueDeletedRestore") : tr("deletedRestore"));
  } catch (error) {
    // A queue item may have been consumed between opening the menu and the
    // delete request. Refresh its status so the stale action does not remain.
    if (state.current?.id === entry.thread_id) {
      await refreshPending({ preserveOptimistic: false }).catch(() => {});
      await openThread(state.current, { quiet: true, preserveView: true }).catch(() => {});
    }
    throw error;
  } finally {
    if (button.isConnected) button.disabled = false;
  }
}
async function restoreUnconfirmedPending(entry, button) {
  if (state.current?.id !== entry.thread_id) throw new Error(tr("pendingWrongSession"));
  button.disabled = true;
  try {
    const restored = restorePendingDraft(
      $("messageText").value,
      state.composerAttachments,
      entry.draft_text ?? entry.text,
      entry.attachments,
      MAX_COMPOSER_ATTACHMENTS,
    );
    if (!restored) throw new Error(tr("attachmentLimit"));
    state.pending = state.pending.filter((item) => item.id !== entry.id);
    $("messageText").value = restored.text;
    state.composerAttachments = restored.attachments;
    state.attachmentDrafts.set(entry.thread_id, restored.attachments);
    saveDraft(entry.thread_id, restored.text, true);
    renderComposerAttachments();
    resizeComposerTextarea();
    renderPending();
    $("messageText").focus();
    notify(tr("deliveryUnconfirmedRestored"));
  } finally {
    if (button.isConnected) button.disabled = false;
  }
}
async function dropPending(entry, button) {
  if (state.current?.id !== entry.thread_id) throw new Error(tr("pendingWrongSession"));
  button.disabled = true;
  try {
    if (entry.status !== "unconfirmed") {
      await command(
        {
          command: "pending_message_delete",
          id: entry.id,
          thread_id: entry.thread_id,
          discard: true,
        },
        false,
      );
    }
    state.pending = state.pending.filter(
      (item) => item.id !== entry.id || item.thread_id !== entry.thread_id,
    );
    renderPending();
    notify(tr("queuedMessageDropped"));
  } catch (error) {
    if (state.current?.id === entry.thread_id)
      await refreshPending({ preserveOptimistic: false }).catch(() => {});
    throw error;
  } finally {
    if (button.isConnected) button.disabled = false;
  }
}
async function convertPendingToSteer(entry, button) {
  if (state.current?.id !== entry.thread_id) throw new Error(tr("pendingWrongSession"));
  button.disabled = true;
  let submissionId = null;
  try {
    const watch = await command({ command: "thread_watch", thread_id: entry.thread_id }, false);
    if (state.current?.id !== entry.thread_id) throw new Error(tr("pendingWrongSession"));
    applyThreadWriterLock(watch.writer_lock);
    requireCurrentThreadWriter();
    const activity = await refreshActivity();
    if (!activity?.activity.active_turn_id) throw new Error(tr("convertRequiresActive"));
    const withdrawn = await command(
      { command: "pending_message_delete", id: entry.id, thread_id: entry.thread_id },
      false,
    );
    const text = entry.draft_text ?? withdrawn.text;
    const attachments = entry.attachments?.length
      ? entry.attachments
      : (withdrawn.attachments ?? entry.attachments ?? []);
    state.pending = state.pending.filter(
      (item) => item.id !== entry.id || item.thread_id !== entry.thread_id,
    );
    submissionId = newSubmissionId();
    state.pending.push({
      id: submissionId,
      thread_id: entry.thread_id,
      source_thread_id: entry.source_thread_id,
      text: pendingInputSummary(text, attachments),
      action: "steer",
      status: "steering",
      preview: true,
      source: "web_optimistic",
      local_submission: true,
      draft_text: text,
      attachments,
      after_message_index: state.lastMessageIndex ?? -1,
    });
    state.pendingInFlight.add(submissionId);
    renderPending();
    try {
      await command(
        {
          command: "steer",
          thread_id: entry.thread_id,
          source_thread_id: entry.source_thread_id,
          text,
          attachments,
          submission_id: submissionId,
        },
        false,
      );
    } catch (error) {
      state.pending = state.pending.filter((item) => item.id !== submissionId);
      await refreshPending({ preserveOptimistic: false }).catch(() => renderPending());
      const active = state.current?.id === entry.thread_id;
      const restored = restorePendingDraft(
        active ? $("messageText").value : state.drafts.get(entry.thread_id) || "",
        active ? state.composerAttachments : state.attachmentDrafts.get(entry.thread_id) || [],
        text,
        attachments,
        Number.MAX_SAFE_INTEGER,
      );
      state.attachmentDrafts.set(entry.thread_id, restored.attachments);
      saveDraft(entry.thread_id, restored.text, true);
      if (active) {
        $("messageText").value = restored.text;
        state.composerAttachments = restored.attachments;
        renderComposerAttachments();
        setSendMode("steer", false);
        resizeComposerTextarea();
      }
      throw new Error(`${tr("convertFailedRestored")} ${error.message || error}`);
    }
    state.pendingInFlight.delete(submissionId);
    const converted = state.pending.find((item) => item.id === submissionId);
    if (converted?.status === "steering") converted.status = "accepted";
    renderPending();
    notify(tr("queueConverted"));
    try {
      if (state.current?.id === entry.thread_id)
        await openThread(state.current, { quiet: true, preserveView: true });
      else await refreshPending();
    } catch {
      notify(tr("acceptedRefreshFailed"), true);
    }
  } finally {
    if (submissionId) state.pendingInFlight.delete(submissionId);
    if (button.isConnected) button.disabled = false;
  }
}
async function mergePendingMessages(entry, button) {
  if (state.current?.id !== entry.thread_id) throw new Error(tr("pendingWrongSession"));
  button.disabled = true;
  try {
    const result = await command(
      { command: "pending_messages_merge", id: entry.id, thread_id: entry.thread_id },
      false,
    );
    if (state.current?.id === entry.thread_id) {
      if (Array.isArray(result.removed_ids)) {
        pendingAppliedGeneration = ++pendingSnapshotGeneration;
        const removed = new Set(result.removed_ids);
        state.pending = state.pending.filter((item) =>
          item.thread_id !== entry.thread_id || !removed.has(item.id));
        renderPending();
        await refreshPending();
      } else {
        await refreshPending({ preserveOptimistic: false });
      }
    }
    notify(tr("queuedMessagesMerged", { count: result.merged_count }));
  } finally {
    if (button.isConnected) button.disabled = false;
  }
}
function olderButton() {
  const button = document.createElement("button"),
    label = tr("loadOlder", { count: state.before });
  button.className = "older";
  button.textContent = "↑";
  button.title = label;
  button.setAttribute("aria-label", label);
  button.onclick = () => run(loadOlder);
  return button;
}
// Only a rendered, visible tail may acknowledge its own revision. Never
// retry an old view with a newer receipt after an app-server conflict.
let readCandidate = null, readTimer = null;
function scheduleVisibleRead() {
  if (!readCandidate) return;
  clearTimeout(readTimer);
  const candidate = readCandidate;
  readTimer = setTimeout(async () => {
    if (candidate !== readCandidate || state.current?.id !== candidate.id ||
        document.hidden || !document.hasFocus() || $("scrim").classList.contains("show") ||
        document.querySelector("dialog[open]") || messageBottomDistance(messageScrollMetrics()) > 16)
      return;
    const tail = $("messages").querySelector(`.message[data-message-index="${candidate.index}"]`);
    if (!tail || !tail.getClientRects().length) return;
    const rect = tail.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.bottom - 4);
    if (!tail.contains(hit)) return;
    readCandidate = null;
    try {
      await command({ command: "thread_mark_read", thread_id: candidate.id, revision: candidate.revision }, false);
      refreshPriority();
    } catch {
      // A new result may have changed the revision. Leave it unread.
      refreshPriority();
    }
  }, 600);
}
window.addEventListener("focus", scheduleVisibleRead);
document.addEventListener("visibilitychange", scheduleVisibleRead);
document.addEventListener("close", scheduleVisibleRead, true);

async function fetchMessages(before = null, limit = state.pageSize) {
  const started = performance.now(),
    result = await command(
      { command: "messages", thread_id: state.current.id, before, limit },
      false,
    ),
    received = performance.now(),
    bytes = new TextEncoder().encode(JSON.stringify(result)).byteLength;
  recordPerformance("messages_receive", received - started, {
    bytes,
  });
  messageResponseTimings.set(result, { started, received });
  return result;
}
const messageResponseTimings = new WeakMap();
function reportMessagesRendered(result, renderStarted) {
  const timing = messageResponseTimings.get(result);
  requestAnimationFrame(() => {
    const rendered = performance.now(),
      renderDuration = rendered - renderStarted;
    // Background WebKit/Chromium tabs can throttle animation frames for tens
    // of seconds. Those samples do not describe an interactive first paint.
    if (renderDuration > 5_000) return;
    recordPerformance("messages_render", renderDuration);
    if (timing) recordPerformance("messages_visible", rendered - timing.started);
  });
}
function hydratedTurnKey(threadId, turnId) {
  return `${threadId}:${turnId}`;
}
function mergeHydratedTurnMessages(messages, threadId = state.current?.id) {
  if (!threadId) return messages;
  return messages.map((message) => {
    if (!message.turn_id) return message;
    return (
      state.hydratedTurns
        .get(hydratedTurnKey(threadId, message.turn_id))
        ?.get(message.message_index) || message
    );
  });
}
function renderVisibleMessages({ preserveView = true } = {}) {
  if (!state.current) return;
  const view = preserveView ? captureMessageView() : null;
  reconcileMessageNodes($("messages"), {
    messages: visibleTimelineMessages(state.visibleMessages, state.leadingTurnUsers),
    page: {
      start: state.historyStart ?? 0,
      end: state.historyEnd ?? state.visibleMessages.length,
      total: state.historyTotal ?? state.visibleMessages.length,
      has_more: state.hasMore,
    },
  });
  syncLongMessages();
  if (view) restoreMessageView(view);
}
async function hydrateTurn(turnId, { render = false } = {}) {
  const threadId = state.current?.id;
  if (!threadId || !turnId) return null;
  const key = hydratedTurnKey(threadId, turnId);
  let request = state.hydratingTurns.get(key);
  if (!request && !state.hydratedTurns.has(key)) {
    request = command({ command: "turn_messages", thread_id: threadId, turn_id: turnId }, false)
      .then((result) => {
        if (result.thread_id !== threadId || result.turn_id !== turnId) {
          throw new Error(tr("historyOutOfSync"));
        }
        const messages = new Map(
          (result.messages || [])
            .filter(
              (message) =>
                message.turn_id === turnId && Number.isSafeInteger(message.message_index),
            )
            .map((message) => [message.message_index, message]),
        );
        if (!messages.size) throw new Error(tr("historyOutOfSync"));
        if (state.hydratingTurns.get(key) !== request) return null;
        state.hydratedTurns.set(key, messages);
        return messages;
      })
      .finally(() => {
        if (state.hydratingTurns.get(key) === request) state.hydratingTurns.delete(key);
      });
    state.hydratingTurns.set(key, request);
  }
  if (request) await request;
  if (state.current?.id !== threadId) return null;
  state.visibleMessages = mergeHydratedTurnMessages(state.visibleMessages, threadId);
  if (render) renderVisibleMessages();
  return state.hydratedTurns.get(key) || null;
}
// Message indices come from the current rollout parse, not immutable event IDs. Continue a
// page only while its boundary is exact; otherwise rebuild the visible region atomically.
function isValidMessagePage(result, { latest = false, expectedEnd = null } = {}) {
  const page = result?.page,
    messages = result?.messages;
  if (!page || !Array.isArray(messages)) return false;
  const bounds = [page.start, page.end, page.total];
  if (
    !bounds.every(Number.isSafeInteger) ||
    page.start < 0 ||
    page.start > page.end ||
    page.end > page.total ||
    page.end - page.start !== messages.length ||
    page.before !== page.start ||
    (latest && page.end !== page.total) ||
    (expectedEnd !== null && page.end !== expectedEnd)
  )
    return false;
  return messages.every((message, offset) => message.message_index === page.start + offset);
}
function requireMessagePage(result, options) {
  if (!isValidMessagePage(result, options)) throw new Error(tr("historyOutOfSync"));
  return result;
}
function applyMessagePageState(result) {
  state.lastMessageIndex = result.messages.length ? result.page.end - 1 : null;
  state.before = result.page.before;
  state.hasMore = result.page.has_more;
  state.historyStart = result.page.start;
  state.historyEnd = result.page.end;
  state.historyTotal = result.page.total;
}
try { state.keepTask = localStorage.getItem("composer.keepTask") !== "off"; }
catch { state.keepTask = true; }

function setSendMode(mode, automatic = false) {
  $("sendMode").value = mode;
  state.modeAutomatic = automatic;
  const button = $("sendModeToggle"),
    keep = mode === "steer" && state.keepTask;
  button.dataset.mode = mode;
  button.textContent = tr(mode === "draft" ? "savedDraft" : mode === "steer" ? "followUp" : "queue") + (keep ? "!" : "");
  button.title = keep ? tr("keepTask") : tr("sendModeAria");
  button.setAttribute("aria-label", button.textContent + " · " + button.title);
  for (const option of $("deliveryMenu").children)
    option.setAttribute("aria-pressed", String(option.dataset.mode === (keep ? "keep" : mode)));
}
function usesDocumentMessageScroll() {
  return documentOwnsMessageScroll({
    mobile: matchMedia("(max-width:800px)").matches,
    fullscreen: isHistoryFullscreen(),
  });
}
function messageScrollMetrics() {
  const root = $("messages");
  if (usesDocumentMessageScroll()) {
    const viewport = window.visualViewport;
    return {
      top: viewport?.pageTop ?? window.scrollY,
      height: root.getBoundingClientRect().bottom + window.scrollY,
      client: viewport?.height ?? window.innerHeight,
    };
  }
  return { top: root.scrollTop, height: root.scrollHeight, client: root.clientHeight };
}
function setMessageScrollTop(top, behavior = "auto") {
  if (usesDocumentMessageScroll()) window.scrollTo({ top, behavior });
  else $("messages").scrollTo({ top, behavior });
}
let messageTailFrame = 0,
  messageTailSettleFrame = 0,
  messageScrollIntentVersion = 0,
  messageUserInteracting = false,
  messageInteractionStartTop = 0,
  messageInteractionDirection = null,
  messageInteractionTimer = null;
function settleMessageInteraction() {
  clearTimeout(messageInteractionTimer);
  messageInteractionTimer = setTimeout(() => {
    messageUserInteracting = false;
    const metrics = messageScrollMetrics();
    if (
      messageInteractionDirection === "down" &&
      shouldResumeMessageTail(messageInteractionStartTop, metrics)
    )
      state.followMessageTail = true;
    if (state.followMessageTail) scheduleMessageTailLock();
  }, 180);
}
function editingInDocumentViewport() {
  return usesDocumentMessageScroll() && document.activeElement === $("messageText");
}
function applyMessageTailLock() {
  if (!state.followMessageTail || messageUserInteracting || editingInDocumentViewport()) return;
  setMessageScrollTop(messageBottomScrollTop(messageScrollMetrics()), "auto");
}
function scheduleMessageTailLock() {
  if (!state.followMessageTail || messageUserInteracting || editingInDocumentViewport()) return;
  cancelAnimationFrame(messageTailFrame);
  cancelAnimationFrame(messageTailSettleFrame);
  messageTailFrame = requestAnimationFrame(() => {
    messageTailFrame = 0;
    applyMessageTailLock();
    messageTailSettleFrame = requestAnimationFrame(() => {
      messageTailSettleFrame = 0;
      applyMessageTailLock();
    });
  });
}
function scrollMessagesToBottom(behavior = "auto") {
  state.userScrolled = false;
  state.followMessageTail = true;
  if (editingInDocumentViewport()) return;
  setMessageScrollTop(messageBottomScrollTop(messageScrollMetrics()), behavior);
  scheduleMessageTailLock();
}
function messageViewportTop() {
  if (!usesDocumentMessageScroll()) return $("messages").getBoundingClientRect().top;
  return Math.max(0, document.querySelector(".thread-head")?.getBoundingClientRect().bottom || 0);
}
function turnNavigationState(direction) {
  const turns = [...$("messages").querySelectorAll(":scope > .turn-group")],
    viewportTop = messageViewportTop() + 8,
    index = adjacentTurnIndex(
      turns.map((turn) => turn.getBoundingClientRect().top),
      viewportTop,
      direction,
    );
  return { turns, viewportTop, index };
}
function updateTurnNavigation() {
  const navigation = $("turnNavigation"),
    turns = $("messages").querySelectorAll(":scope > .turn-group");
  navigation.hidden = !state.current || turns.length < 2;
  if (navigation.hidden) return;
  const viewportTop = messageViewportTop() + 8,
    positions = [...turns].map((turn) => turn.getBoundingClientRect().top);
  $("previousTurnBtn").disabled = adjacentTurnIndex(positions, viewportTop, "up") < 0;
  $("nextTurnBtn").disabled =
    messageBottomDistance(messageScrollMetrics()) < 2 ||
    adjacentTurnIndex(positions, viewportTop, "down") < 0;
}
let turnNavigationFrame = 0;
function scheduleTurnNavigationUpdate() {
  if (turnNavigationFrame) return;
  turnNavigationFrame = requestAnimationFrame(() => {
    turnNavigationFrame = 0;
    updateTurnNavigation();
  });
}
function scrollToAdjacentTurn(direction) {
  if (direction === "down" && messageBottomDistance(messageScrollMetrics()) < 2)
    return updateTurnNavigation();
  const { turns, viewportTop, index } = turnNavigationState(direction);
  if (index < 0) return updateTurnNavigation();
  messageScrollIntentVersion += 1;
  messageUserInteracting = false;
  clearTimeout(messageInteractionTimer);
  state.userScrolled = true;
  state.followMessageTail = false;
  const targetTop = turns[index].getBoundingClientRect().top,
    scrollTop = messageScrollMetrics().top + targetTop - viewportTop;
  setMessageScrollTop(scrollTop, "auto");
  requestAnimationFrame(updateTurnNavigation);
}
function showActivity() {
  const active = Boolean(state.activeTurnId || state.liveCompaction?.phase === "running"),
    el = $("runState"),
    label =
      state.activityPhase === "compacting"
        ? tr("sessionCompacting")
        : state.activityPhase === "tool"
          ? tr("toolRunning", { tool: state.activeTool ? ` · ${state.activeTool}` : "" })
          : tr("modelRunning");
  el.classList.toggle("active", active);
  document.querySelector(".composer-shell").classList.toggle("agent-active", active);
  if (state.threadWriterLock?.state === "owned") $("writerLockBtn").disabled = active;
  syncSubmitAction();
  el.textContent = active
    ? state.pendingChanges
      ? tr("hasUpdates", { label })
      : label
    : state.pendingChanges
      ? tr("idleUpdates")
      : tr("idle");
}
function setUsageUnavailable(error) {
  state.usageUnavailable = true;
  const health = $("usageHealth");
  health.hidden = false;
  health.title = error?.message || error || tr("weeklyUnavailable");
  $("usageState").textContent = "";
  $("composerStatus").hidden = false;
  renderPending();
}
function renderComposerModelStatus() {
  const label = modelStatusLabel(
    state.rolloutModel,
    state.rolloutEffort,
    state.composerModel,
    state.composerEffort,
  );
  $("effortState").textContent = label || tr("selectModel");
  $("modelPickerBtn").title = label || tr("selectModelHelp");
}
async function refreshComposerStatus() {
  if (!state.current || document.hidden) return;
  const usage = $("usageState"),
    health = $("usageHealth"),
    effort = $("effortState");
  if (state.current.projectless_draft) {
    state.usageUnavailable = false;
    usage.textContent = "";
    health.hidden = true;
    health.title = "";
    effort.textContent = state.composerModel || "";
    $("modelPickerBtn").disabled = true;
    $("composerStatus").hidden = !state.composerModel;
    renderPending();
    return;
  }
  if (!state.directAppServer && state.appServerMode === "desktop_bundled_only") {
    state.usageUnavailable = false;
    state.composerModel = null;
    state.composerEffort = null;
    usage.textContent = "";
    health.hidden = true;
    health.title = "";
    effort.textContent = tr("bundledOnly");
    $("modelPickerBtn").title = tr("bundledOnlyHelp");
    $("modelPickerBtn").disabled = true;
    $("composerStatus").hidden = false;
    renderPending();
    return;
  }
  const threadId = state.current.id;
  let r;
  try {
    r = await command({ command: "composer_status", thread_id: threadId }, false);
  } catch (error) {
    if (state.current?.id === threadId && !error?.transport) setUsageUnavailable(error);
    return;
  }
  if (state.current?.id !== threadId) return;
  const weekly = r.weekly_usage;
  state.composerModel = r.model || null;
  state.composerEffort = r.reasoning_effort || null;
  state.usageUnavailable = !weekly;
  usage.textContent = weekly ? tr("weeklyRemaining", { percent: weekly.remaining_percent }) : "";
  usage.title = weekly?.resets_at
    ? tr("resetsAt", {
        time: new Date(weekly.resets_at * 1000).toLocaleString(
          getLanguage() === "zh" ? "zh-CN" : "en",
        ),
      })
    : "";
  health.hidden = Boolean(weekly);
  health.title = r.weekly_usage_error?.message || "";
  renderComposerModelStatus();
  $("modelPickerBtn").disabled = !currentThreadWritable();
  $("composerStatus").hidden = !state.current;
  renderPending();
}
function selectedModelOption() {
  return state.modelOptions.find((model) => model.id === $("modelSelect").value);
}
function renderEffortOptions(preferred) {
  const model = selectedModelOption(),
    select = $("effortSelect");
  select.textContent = "";
  for (const effort of model?.efforts || []) {
    const option = document.createElement("option");
    option.value = effort.id;
    option.textContent = effort.id;
    select.appendChild(option);
  }
  const available = (model?.efforts || []).map((effort) => effort.id);
  select.value = available.includes(preferred)
    ? preferred
    : available.includes(model?.default_effort)
      ? model.default_effort
      : available[0] || "";
  renderModelDescription();
}
function renderModelDescription() {
  const model = selectedModelOption(),
    effort = model?.efforts?.find((item) => item.id === $("effortSelect").value),
    parts = [model?.description, effort?.description].filter(Boolean);
  $("modelDescription").textContent = parts.join(" · ");
}
function renderModelOptions() {
  const select = $("modelSelect");
  select.textContent = "";
  for (const model of state.modelOptions) {
    const option = document.createElement("option");
    option.value = model.id;
    option.textContent = model.name;
    select.appendChild(option);
  }
  if (state.modelOptions.some((model) => model.id === state.composerModel))
    select.value = state.composerModel;
  renderEffortOptions(state.composerEffort);
}
function renderWorkspaceDiff(summary) {
  const button = $("workspaceDiff");
  button.hidden = Boolean(summary.clean);
  button.classList.toggle("dirty", !summary.clean);
  if (summary.clean) {
    button.textContent = tr("diffClean");
  } else {
    const untracked = summary.untracked_files
      ? tr("untracked", { count: summary.untracked_files })
      : "";
    button.textContent = tr("diffFiles", {
      count: summary.files_changed,
      additions: summary.additions,
      deletions: summary.deletions,
      untracked,
    });
  }
  const baseline = summary.base_branch || summary.base_sha.slice(0, 8);
  button.title = tr("diffWorkingTree", {
    baseline,
    sha: summary.base_sha.slice(0, 8),
    skipped: summary.untracked_lines_skipped
      ? tr("diffSkipped", { count: summary.untracked_lines_skipped })
      : "",
  });
}
async function refreshWorkspaceDiff(force = false) {
  if (!state.current || state.current.projectless_draft || state.workspaceDiffPolling) return;
  if (!force && Date.now() - state.lastWorkspaceDiffRefresh < 3000) return;
  const threadId = state.current.id,
    button = $("workspaceDiff");
  state.workspaceDiffPolling = true;
  button.disabled = true;
  try {
    const summary = await command({ command: "workspace_diff", thread_id: threadId }, false);
    if (state.current?.id !== threadId) return;
    state.lastWorkspaceDiffRefresh = Date.now();
    renderWorkspaceDiff(summary);
  } catch (error) {
    if (state.current?.id !== threadId || error?.transport) return;
    button.hidden = false;
    button.classList.remove("dirty");
    button.textContent = error.message.startsWith("not_git_repository")
      ? tr("notGit")
      : tr("diffUnavailable");
    button.title = error.message;
  } finally {
    state.workspaceDiffPolling = false;
    button.disabled = false;
  }
}
async function toggleModelPicker() {
  const picker = $("modelPicker");
  if (!picker.hidden) {
    picker.hidden = true;
    return;
  }
  if (!state.current) throw new Error(tr("chooseSessionError"));
  const r = await command({ command: "composer_options" }, false);
  state.modelOptions = Array.isArray(r.models) ? r.models : [];
  if (!state.modelOptions.length) throw new Error(tr("noModels"));
  renderModelOptions();
  picker.hidden = false;
}
async function applyThreadSettings() {
  if (!state.current) throw new Error(tr("chooseSessionError"));
  requireCurrentThreadWriter();
  const threadId = state.current.id,
    model = $("modelSelect").value,
    effort = $("effortSelect").value;
  await command({ command: "thread_settings_update", thread_id: threadId, model, effort }, false);
  if (state.current?.id !== threadId) return;
  $("modelPicker").hidden = true;
  await refreshComposerStatus();
  notify(tr("switchedModel", { model, effort }));
}
const backgroundAgents = subagentProgress();
async function refreshActivity() {
  if (!state.current || state.current.projectless_draft) return null;
  const threadId = state.current.id,
    requestedOverlay = state.liveActivityOverlay,
    agentVersion = backgroundAgents.request(),
    r = await command({ command: "thread_activity", thread_id: threadId }, false);
  if (state.current?.id !== threadId) return null;
  if (requestedOverlay !== state.liveActivityOverlay) return null;
  const openChild = state.subagentConversation?.id;
  const oldChild = openChild && backgroundAgents.agents.find((agent) => agent.id === openChild);
  const wasTracking = backgroundAgents.tracking;
  const agentsChanged = backgroundAgents.snapshot(threadId, agentVersion, r.subagents || []);
  if (openChild && agentsChanged) {
    const child = backgroundAgents.agents.find((agent) => agent.id === openChild);
    if (child && JSON.stringify(oldChild) !== JSON.stringify(child))
      scheduleSubagentConversationRefresh(openChild);
  }
  if (wasTracking !== backgroundAgents.tracking) scheduleActivityFallback();
  const activity = r.activity,
    previous = state.activityFileLen,
    previousActiveTurnId = state.activeTurnId,
    previousPhase = state.activityPhase,
    previousToolCallId = state.activeToolCallId;
  state.rolloutModel = activity.model || null;
  state.rolloutEffort = activity.reasoning_effort || null;
  renderComposerModelStatus();
  state.activityFileLen = activity.file_len;
  const authoritativeActive = state.authoritativeThreadActive.get(threadId),
    effectiveActivity =
      authoritativeActive === false
        ? {
            ...activity,
            active_turn_id: null,
            phase: null,
            active_tool: null,
            active_tool_call_id: null,
          }
        : activity;
  if (activityOverlayConfirmed(state.liveActivityOverlay, effectiveActivity)) {
    state.liveActivityOverlay = null;
  }
  const projection = mergeActivityProjection(effectiveActivity, state.liveActivityOverlay);
  state.liveCompaction = reconcileCompactionProgress(
    state.liveCompaction,
    effectiveActivity,
    state.visibleMessages,
  );
  state.activeTurnId = effectiveActiveTurnId(
    projection.activeTurnId,
    authoritativeActive,
    state.activeTurnId,
  );
  if (state.activeTurnId !== previousActiveTurnId) scheduleAsyncQuestionRefresh();
  state.activityPhase =
    state.liveCompaction?.phase === "running" ? "compacting" : projection.activityPhase;
  state.activeTool = projection.activeTool;
  state.activeToolCallId = projection.activeToolCallId;
  if (agentsChanged || previousPhase !== state.activityPhase || previousToolCallId !== state.activeToolCallId) {
    const followTail = shouldFollowMessageTail(state.followMessageTail);
    renderVisibleMessages();
    if (followTail) requestAnimationFrame(scheduleMessageTailLock);
  }
  state.modelContextWindow = Number(activity.model_context_window || 0) || null;
  if (activity.thread_token_usage) {
    if (state.activeTurnId && activity.turn_token_usage)
      state.turnUsageBaseline = tokenUsageSince(
        activity.thread_token_usage,
        activity.turn_token_usage,
      );
    applyThreadTokenUsage(
      activity.thread_token_usage,
      activity.turn_token_usage,
      state.activeTurnId,
    );
    renderThreadStatistics();
  }
  if (state.activeTurnId) setThreadRunState(threadId, "active");
  else if (state.threadRunStates.get(threadId) === "active")
    setThreadRunState(threadId, "completed");
  renderPending();
  if (!state.activeTurnId && $("sendMode").value === "steer") setSendMode("send", true);
  else if (state.activeTurnId && state.modeAutomatic) setSendMode("steer", true);
  showActivity();
  renderAsyncQuestion();
  return { activity, changed: previous !== null && previous !== activity.file_len };
}
async function pollActivity() {
  if (state.polling || !state.current || state.current.projectless_draft) return;
  state.polling = true;
  try {
    const result = await refreshActivity();
    if (result?.changed) {
      state.pendingChanges = true;
      showActivity();
      refreshWorkspaceDiff().catch(() => {});
      refreshAsyncQuestions(state.current.id).catch(() => {});
    }
    if (state.pendingChanges) {
      const refreshDelay = 400 - (Date.now() - state.lastMessageRefresh);
      if (refreshDelay > 0) {
        scheduleEventRefresh(state.current.id, false, refreshDelay);
        return;
      }
      await openThread(state.current, { quiet: true, preserveView: true });
      return;
    }
    if (!pendingStream) await refreshPending();
  } finally {
    state.polling = false;
  }
}
let activityFallbackTimer = null;
function scheduleActivityFallback() {
  clearTimeout(activityFallbackTimer);
  activityFallbackTimer = null;
  if (!state.current || state.current.projectless_draft) return;
  if (state.eventStreamConnected && (document.hidden || (!backgroundAgents.tracking && !state.pendingChanges))) return;
  const hasPending = state.pending.some((entry) => entry.thread_id === state.current.id && entry.action !== "draft");
  let delay = 10_000;
  if (document.hidden) delay = 30_000;
  else if (state.eventStreamConnected) delay = backgroundAgents.tracking ? 5000 : 10_000;
  else if (state.activeTurnId || hasPending) delay = 1500;
  activityFallbackTimer = setTimeout(async () => {
    activityFallbackTimer = null;
    try {
      await pollActivity();
    } catch {
      // Continue the fallback until the event stream recovers.
    } finally {
      scheduleActivityFallback();
    }
  }, delay);
}
let eventRefreshTimer = null;
function scheduleEventRefresh(threadId, immediate = false, delay = null) {
  if (threadId !== state.current?.id) return;
  state.pendingChanges = true;
  if (eventRefreshTimer && !immediate) return;
  clearTimeout(eventRefreshTimer);
  eventRefreshTimer = setTimeout(
    () => {
      eventRefreshTimer = null;
      pollActivity().catch(() => {});
    },
    immediate ? 0 : (delay ?? 280),
  );
}
function handleTemporaryAppServerEvent(method, params, threadId) {
  const temporary = [...state.temporaryThreads.values()].find((entry) => entry.id === threadId);
  if (!temporary) return false;
  const item = params.item || null,
    itemType = item?.type,
    assistant = () => {
      let message = temporary.messages.findLast(
        (entry) => entry.role === "assistant" && entry.running,
      );
      if (!message) {
        message = { role: "assistant", text: "", id: null, running: true };
        temporary.messages.push(message);
      }
      return message;
    };
  if (method === "item/started" || method === "item/completed") {
    const tool = appServerItemTool(item);
    if (tool) {
      const id = tool.id || params.itemId;
      if (id) {
        temporary.toolStepIds ||= new Set();
        if (!temporary.toolStepIds.has(id)) {
          temporary.toolStepIds.add(id);
          temporary.toolSteps = (temporary.toolSteps || 0) + 1;
        }
      } else if (method === "item/started") {
        temporary.toolSteps = (temporary.toolSteps || 0) + 1;
      }
      if (temporary === state.temporaryThread) renderTemporaryMessages();
      return true;
    }
  }
  if (method === "turn/started") temporary.activeTurnId = params.turn?.id || temporary.activeTurnId;
  else if (method === "item/started" && itemType === "agentMessage") {
    assistant().id = item.id || null;
  } else if (method === "item/agentMessage/delta") {
    const message = assistant();
    message.id ||= params.itemId || null;
    message.text += typeof params.delta === "string" ? params.delta : "";
  } else if (method === "item/completed" && itemType === "agentMessage") {
    const message = assistant(),
      text = temporaryItemText(item);
    message.id = item.id || message.id;
    if (text) message.text = text;
    message.running = false;
  } else if (method === "turn/completed") {
    temporary.activeTurnId = null;
    const message = temporary.messages.findLast((entry) => entry.role === "assistant");
    if (message) message.running = false;
  } else return true;
  if (temporary === state.temporaryThread) renderTemporaryMessages();
  return true;
}

function resumeModelPhase() {
  state.liveAppServerTool = null;
  state.activityPhase = "model";
  state.activeTool = null;
  state.activeToolCallId = null;
  state.liveActivityOverlay = activeActivityOverlay(state.activeTurnId, "model");
  renderVisibleMessages();
  showActivity();
}
function handleBridgeEvent(event) {
  unifiedAgentUi.onEvent(event);
  if (event?.type === "bridge_event_gap" ||
      (event?.type === "bridge_event_stream" && event.status !== "ready")) {
    state.liveActivityOverlay = null;
    state.liveAppServerTool = null;
  }
  if (event?.type === "bridge_event_stream") {
    state.eventStreamConnected = event.status === "ready";
    if (state.eventStreamConnected) refreshPriority();
    pendingStream = state.eventStreamConnected && event.pending_snapshots === true;
    pendingRevision = 0;
    pendingAppliedGeneration = ++pendingSnapshotGeneration;
    if (pendingStream) watchPending(state.current?.id);
    scheduleActivityFallback();
    schedulePendingFallback(true);
    scheduleTasksFallback();
    if (state.eventStreamConnected && state.current?.id) {
      refreshAsyncQuestions(state.current.id).catch(() => {});
      if (state.pendingChanges) scheduleEventRefresh(state.current.id, true);
    }
    if (!state.eventStreamConnected) {
      setMessageSyncPhase("reconnecting");
      state.pendingChanges = true;
      pollActivity().catch(() => {});
    }
    return;
  }
  if (event?.type === "bridge_pending_snapshot") {
    applyPendingSnapshot(event.thread_id, event, ++pendingSnapshotGeneration);
    return;
  }
  if (event?.type === "bridge_event_gap") {
    if (state.current?.id) refreshPending().catch(() => {});
    setMessageSyncPhase("reconnecting");
    state.lastMessageRefresh = 0;
    for (const threadId of state.taskTrackedIds) state.taskDirtyIds.add(threadId);
    scheduleTasksRefresh(0);
    scheduleEventRefresh(state.current?.id, true);
    if (state.current?.id) refreshAsyncQuestions(state.current.id).catch(() => {});
    loadProjects().catch(() => {});
    return;
  }
  if (event?.type === "bridge_projects_changed") {
    scheduleProjectRefresh();
    return;
  }
  if (event?.type === "bridge_app_server_connection") {
    loadStatus().catch(() => {});
    return;
  }
  if (event?.type === "bridge_service_snapshot") {
    observeAppServerService(event.managed_services?.app_server);
    state.managedServices = event.managed_services || null;
    state.serverCapabilities = event.capabilities || state.serverCapabilities;
    state.runtimeResources = event.runtime_resources || state.runtimeResources;
    renderManagedServices();
    syncVoiceCapability();
    return;
  }
  if (event?.type === "bridge_thread_activity_snapshot") {
    if (!Array.isArray(event.active_thread_ids)) return;
    const refreshProjects = hasNewActiveThreads(state.threadRunStates, event.active_thread_ids);
    state.updatingThreads.clear();
    state.threadRunStates.clear();
    const snapshotIds = new Set(
      event.thread_states && typeof event.thread_states === "object"
        ? Object.keys(event.thread_states)
        : event.active_thread_ids,
    );
    for (const threadId of state.taskTrackedIds) {
      if (snapshotIds.has(threadId)) continue;
      state.taskTrackedIds.delete(threadId);
      state.taskOverviews.delete(threadId);
      state.taskDirtyIds.delete(threadId);
    }
    if (event.thread_states && typeof event.thread_states === "object") {
      for (const [threadId, runState] of Object.entries(event.thread_states)) {
        state.authoritativeThreadActive.set(threadId, runState === "active");
        setThreadRunState(threadId, runState);
      }
    }
    for (const threadId of event.active_thread_ids) {
      if (typeof threadId === "string" && threadId) setThreadRunState(threadId, "active");
    }
    if (refreshProjects) scheduleProjectRefresh();
    renderProjects();
    renderTaskOverviews();
    return;
  }
  if (event?.type !== "app_server") return;
  const message = event.message || {},
    method = message.method,
    params = message.params || {},
    threadId = params.threadId || null;
  if (!method) return;
  const committedInput = method === "item/completed" && params.item?.type === "userMessage";
  if (committedInput && threadId === state.current?.id) state.inputRevision++;
  if (threadId && committedInput && recordSteerReceipt(state, threadId, params.item))
    renderPending();
  if (threadId === state.current?.id && (method === "item/started" || method === "item/completed") && backgroundAgents.event(threadId, params.item)) {
    renderVisibleMessages();
    scheduleActivityFallback();
  }
  if (method === "thread/settings/updated" && threadId === state.current?.id && $("tools").classList.contains("open"))
    syncApprovalMode(null, true);
  if (method === "error" && threadId === state.current?.id) {
    if (!state.activeTurnId || params.turnId === state.activeTurnId)
      setTurnError(threadId, params.turnId, params.error, Boolean(params.willRetry));
  }
  if (
    method === "item/completed" &&
    threadId &&
    params.item?.type === "agentMessage" &&
    params.item?.delivery === "async" &&
    Array.isArray(params.item.questions) &&
    params.item.questions.length
  ) {
    const questions = asyncQuestionsByThread.get(threadId) || [];
    if (!questions.some((entry) => entry.item_id === params.item.id)) {
      if (threadId === state.current?.id) asyncQuestionStateVersion++;
      asyncQuestionsByThread.set(threadId, [
        {
          item_id: params.item.id,
          turn_id: params.turnId || state.activeTurnId,
          questions: params.item.questions,
        },
        ...questions,
      ]);
      if (threadId === state.current?.id) renderAsyncQuestion();
      if (pinLayout.show_priority) renderProjects();
    }
  }
  if (method === "item/completed" && threadId && threadId === state.current?.id &&
      params.item?.type === "agentMessage" && params.item.delivery === "async" &&
      !params.item.questions?.length && params.item.id && params.item.text?.trim()) {
    const notices = asyncNoticesByThread.get(threadId) || [];
    if (!notices.some((entry) => entry.item_id === params.item.id)) {
      asyncQuestionStateVersion++;
      asyncNoticesByThread.set(threadId, [{ item_id: params.item.id, text: params.item.text }, ...notices]);
      renderAsyncNotice();
    }
  }
  if (threadId && handleTemporaryAppServerEvent(method, params, threadId)) return;
  if (
    threadId === state.subagentConversation?.id &&
    (method.startsWith("turn/") || method.startsWith("item/") || method === "thread/status/changed")
  ) {
    scheduleSubagentConversationRefresh(threadId, method === "turn/completed" ? 0 : 280);
    return;
  }
  if (method === "account/updated") {
    loadStatus().catch(() => {});
    return;
  }
  if (threadId && state.taskTrackedIds.has(threadId)) markTaskDirty(threadId);
  if (threadId && ["thread/readState/changed", "thread/status/changed", "turn/started",
    "turn/completed", "thread/archived", "thread/unarchived"].includes(method)) refreshPriority();
  if (method === "thread/status/changed" && threadId) {
    updateThreadLiveFromStatus(threadId, params.status);
  } else if (method === "turn/started" && threadId) {
    clearTurnError(threadId);
    state.liveCompaction = updateCompactionProgress(state.liveCompaction, method, params);
    if (threadId === state.current?.id && state.editableInterruptedTurn) {
      state.editableInterruptedTurn = null;
      renderVisibleMessages();
    }
    state.authoritativeThreadActive.set(threadId, true);
    setThreadRunState(threadId, "active");
    renderProjects();
    if (threadId === state.current?.id) {
      state.activeTurnId = params.turn?.id || state.activeTurnId;
      state.activityPhase = state.liveCompaction?.phase === "running" ? "compacting" : "model";
      state.activeTool = null;
      state.activeToolCallId = null;
      state.liveAppServerTool = null;
      state.liveActivityOverlay = activeActivityOverlay(state.activeTurnId, "model");
      state.turnUsageBaseline = normalizeTokenUsage(state.threadStatistics);
      state.liveTurnUsage = null;
      renderVisibleMessages();
      showActivity();
      renderAsyncQuestion();
    }
  } else if (method === "item/started" && threadId === state.current?.id) {
    if (endsToolPhase(state, method, params)) resumeModelPhase();
    if (params.item?.type === "contextCompaction") {
      state.liveCompaction = updateCompactionProgress(state.liveCompaction, method, params);
      state.authoritativeThreadActive.set(threadId, true);
      state.activeTurnId = params.turnId || state.activeTurnId;
      state.activityPhase = "compacting";
      state.activeTool = null;
      state.activeToolCallId = null;
      state.liveAppServerTool = null;
      state.liveActivityOverlay = activeActivityOverlay(state.activeTurnId, "compacting");
      renderVisibleMessages();
      showActivity();
    }
    const liveTool = appServerItemTool(params.item);
    if (liveTool) {
      if (isCommandTool(liveTool.name) && liveTool.id) liveCommandOutputs.set(liveTool.id, "");
      state.liveAppServerTool = { ...liveTool, startedAtMs: Date.now() };
      state.authoritativeThreadActive.set(threadId, true);
      state.activeTurnId = params.turnId || state.activeTurnId;
      state.activityPhase = "tool";
      state.activeTool = liveTool.name;
      state.activeToolCallId = liveTool.id;
      state.liveActivityOverlay = activeActivityOverlay(state.activeTurnId, "tool", liveTool);
      const followTail = shouldFollowMessageTail(state.followMessageTail);
      renderVisibleMessages();
      showActivity();
      renderAsyncQuestion();
      if (followTail) requestAnimationFrame(scheduleMessageTailLock);
    }
  } else if (method === "item/commandExecution/outputDelta" && threadId === state.current?.id) {
    if (typeof params.itemId === "string" && typeof params.delta === "string") {
      liveCommandOutputs.set(
        params.itemId,
        appendLiveCommandText(liveCommandOutputs.get(params.itemId) || "", params.delta),
      );
      updateLiveCommandNodes(params.itemId);
    }
  } else if (method === "item/completed" && threadId === state.current?.id) {
    const previousCompaction = state.liveCompaction;
    state.liveCompaction = updateCompactionProgress(state.liveCompaction, method, params);
    if (previousCompaction !== state.liveCompaction) {
      state.activityPhase = state.activeTurnId ? "model" : null;
      state.liveActivityOverlay = activeActivityOverlay(state.activeTurnId, "model");
      renderVisibleMessages();
      showActivity();
    }
    const completedTool = appServerItemTool(params.item);
    if (completedTool?.id) liveCommandOutputs.delete(completedTool.id);
    if (endsToolPhase(state, method, params, completedTool?.id)) resumeModelPhase();
  } else if (method === "thread/tokenUsage/updated" && threadId === state.current?.id) {
    const usage = params.tokenUsage || {};
    state.modelContextWindow = Number(usage.modelContextWindow || 0) || state.modelContextWindow;
    applyThreadTokenUsage(usage.total, null, params.turnId || state.activeTurnId);
    const followTail = shouldFollowMessageTail(state.followMessageTail);
    renderThreadStatistics();
    renderVisibleMessages();
    if (followTail) requestAnimationFrame(() => scrollMessagesToBottom("auto"));
  } else if (method === "turn/completed" && threadId) {
    state.liveCompaction = updateCompactionProgress(state.liveCompaction, method, params);
    if (threadId === state.current?.id) {
      setTimeout(() => refreshEditableInterruptedTurn(threadId), 350);
    }
    const completedTurnId = params.turn?.id || null,
      completionIsCurrent =
        threadId !== state.current?.id ||
        completionMatchesActiveTurn(state.activeTurnId, completedTurnId),
      runState = completedTurnRunState(params.turn);
    // An interrupted turn may complete after the queued input has already
    // started a successor turn. Never let that older completion clear the new
    // active turn or replace its green activity state with a terminal state.
    if (completionIsCurrent) {
      state.authoritativeThreadActive.set(threadId, false);
      setThreadRunState(threadId, runState);
      if (params.turn?.error) setTurnError(threadId, completedTurnId, params.turn.error, false);
      else if (runState === "failed") setTurnError(threadId, completedTurnId, null, false);
      else clearTurnError(threadId);
    }
    notifyTurnFinished(threadId, runState, params.turn?.id);
    renderProjects();
    if (threadId === state.current?.id && completionIsCurrent) {
      state.liveAppServerTool = null;
      state.activeTurnId = null;
      state.activityPhase = null;
      state.activeTool = null;
      state.activeToolCallId = null;
      state.liveActivityOverlay = completedActivityOverlay();
      renderVisibleMessages();
      showActivity();
      renderAsyncQuestion();
    }
  }
  if (method === "thread/reverted" && threadId) {
    if (threadId === state.current?.id) clearCurrentSessionMessageCaches(threadId);
    else state.messageCache.delete(threadId);
  }
  if (method === "thread/queue/changed" && threadId === state.current?.id) {
    if (!pendingStream) refreshPending().catch(() => {});
    refreshEditableInterruptedTurn(threadId).catch(() => {});
  }
  if (method === "thread/goal/updated" && threadId === state.current?.id) {
    goalStateVersion++;
    state.threadGoal = params.goal || null;
    renderGoalPanel();
  } else if (method === "thread/goal/cleared" && threadId === state.current?.id) {
    goalStateVersion++;
    state.threadGoal = null;
    renderGoalPanel();
  }
  if (
    threadId === state.current?.id &&
    (method.startsWith("turn/") ||
      (method.startsWith("item/") && method !== "item/commandExecution/outputDelta") ||
      method === "thread/status/changed" ||
      method === "thread/reverted")
  ) {
    scheduleEventRefresh(threadId, committedInput || method === "turn/completed");
  }
}
function updateThreadLiveFromStatus(threadId, status) {
  const statusType = typeof status === "string" ? status : status?.type;
  if (!statusType) return;
  const active = statusType === "active";
  state.authoritativeThreadActive.set(threadId, active);
  if (active) setThreadRunState(threadId, "active");
  else {
    if (state.threadRunStates.get(threadId) === "active") {
      setThreadRunState(threadId, "completed");
    }
    if (threadId === state.current?.id) {
      state.liveAppServerTool = null;
      state.activeTurnId = null;
      state.activityPhase = null;
      state.activeTool = null;
      state.activeToolCallId = null;
      state.liveActivityOverlay = completedActivityOverlay();
      if ($("sendMode").value === "steer") setSendMode("send", true);
      showActivity();
      renderAsyncQuestion();
    }
  }
  renderProjects();
}
function resetHorizontalPosition() {
  const root = $("messages");
  root.scrollLeft = 0;
  document.documentElement.scrollLeft = 0;
  document.body.scrollLeft = 0;
  window.scrollTo(0, window.scrollY);
}
// Measure wrapping without collapsing the live editor around an IME selection.
function fitComposerText(textarea, minimum, limit) {
  const width = textarea.offsetWidth;
  if (!width) return;
  const shell = textarea.parentElement;
  let measure = shell.querySelector(".composer-text-measure");
  if (!measure) {
    measure = document.createElement("textarea");
    measure.className = "composer-text-measure";
    measure.inert = true;
    measure.tabIndex = -1;
    measure.setAttribute("aria-hidden", "true");
    shell.appendChild(measure);
  }
  measure.style.width = `${width}px`;
  if (measure.value !== textarea.value) measure.value = textarea.value;
  const previousHeight = textarea.clientHeight;
  const contentHeight = measure.scrollHeight;
  if (textarea.closest(".keyboard-fallback")) limit = Math.min(limit, 96);
  const height = Math.ceil(Math.max(minimum, Math.min(contentHeight, limit)));
  textarea.style.height = `${height}px`;
  textarea.style.overflowY = contentHeight > height ? "auto" : "hidden";
  if (document.activeElement !== textarea || textarea.clientHeight >= previousHeight ||
      contentHeight <= textarea.clientHeight) return;

  // A keyboard or candidate-bar resize does not generate a native caret move.
  // Scroll only the editor; leave the selection and marked IME text untouched.
  const caret = textarea.selectionDirection === "backward"
    ? textarea.selectionStart : textarea.selectionEnd;
  measure.value = textarea.value.slice(0, caret);
  const style = getComputedStyle(textarea);
  const bottom = measure.scrollHeight - parseFloat(style.paddingBottom);
  const top = bottom - parseFloat(style.lineHeight);
  if (bottom > textarea.scrollTop + textarea.clientHeight)
    textarea.scrollTop = bottom - textarea.clientHeight + parseFloat(style.paddingBottom);
  else if (top < textarea.scrollTop)
    textarea.scrollTop = top - parseFloat(style.paddingTop);
}
function resizeComposerTextarea() {
  const textarea = $("messageText"),
    composer = document.querySelector(".composer"),
    shell = document.querySelector(".composer-shell"),
    threadHead = document.querySelector(".thread-head");
  if (!textarea || !composer || !shell || !threadHead) return;
  shell.classList.toggle("has-text", Boolean(textarea.value || state.composerAttachments.length));
  syncComposerPlaceholder();
  const minimum = usesDocumentMessageScroll() ? 56 : 44;
  const viewportHeight = window.visualViewport?.height || window.innerHeight,
    composerChrome = Math.max(0, composer.offsetHeight - textarea.offsetHeight),
    available = viewportHeight - threadHead.offsetHeight - composerChrome - 16,
    desktopLimit = Math.min(320, viewportHeight * 0.34);
  fitComposerText(textarea, minimum, usesDocumentMessageScroll() ? available : desktopLimit);
}
function resizeComposerAfterViewportChange() {
  resizeComposerTextarea();
  if (document.activeElement === $("temporaryText")) resizeTemporaryTextarea();
}
function syncComposerPlaceholder() {
  const textarea = $("messageText"),
    shell = document.querySelector(".composer-shell"),
    queueOnly =
      $("sendMode").value === "send" && currentThreadQueueable() && !currentThreadWritable(),
    compact =
      usesDocumentMessageScroll() &&
      !textarea.value &&
      document.activeElement !== textarea &&
      !shell.classList.contains("input-focused");
  if (state.composerPromptEdit) {
    textarea.placeholder = tr(
      state.composerPromptEdit.kind === "interrupted" ? "editInterruptedPrompt" : "rerunPrompt",
    );
    return;
  }
  textarea.placeholder = tr(
    queueOnly
      ? compact
        ? "queueOnlyPlaceholderCompact"
        : "queueOnlyPlaceholder"
      : compact
        ? "messagePlaceholderCompact"
        : "messagePlaceholder",
  );
}
function settleHorizontalPosition() {
  requestAnimationFrame(() => {
    resetHorizontalPosition();
    requestAnimationFrame(resetHorizontalPosition);
  });
}
function captureMessageView() {
  const root = $("messages"),
    metrics = messageScrollMetrics(),
    viewportTop = messageViewportTop(),
    viewportBottom = usesDocumentMessageScroll()
      ? (window.visualViewport?.offsetTop ?? 0) +
        (window.visualViewport?.height ?? window.innerHeight)
      : root.getBoundingClientRect().bottom,
    anchor = [...root.querySelectorAll(".message[data-message-index]")].find(
      (message) =>
        !message.hidden &&
        message.getClientRects().length > 0 &&
        message.getBoundingClientRect().bottom > viewportTop + 1 &&
        message.getBoundingClientRect().top < viewportBottom - 1,
    ),
    anchorTurn = anchor?.closest(".turn-group") || null;
  return {
    atBottom: shouldFollowMessageTail(state.followMessageTail),
    top: metrics.top,
    anchorMessageIndex: anchor?.dataset.messageIndex || null,
    anchorTurnKey: anchorTurn?.dataset.turnKey || null,
    anchorOffset: anchor ? anchor.getBoundingClientRect().top - viewportTop : null,
    intentVersion: messageScrollIntentVersion,
    openDetails: [
      ...root.querySelectorAll(".message .context-block[open], .message .memory-citations[open]"),
    ].map((detail) => {
      const message = detail.closest(".message");
      const kind = detail.classList.contains("context-block") ? "context" : "memory";
      return `${message?.dataset.messageIndex || ""}:${kind}:${[
        ...message.querySelectorAll(
          `.${detail.classList.contains("context-block") ? "context-block" : "memory-citations"}`,
        ),
      ].indexOf(detail)}`;
    }),
  };
}
function restoreMessageView(view) {
  if (!view) return scrollMessagesToBottom();
  // A scroll or disclosure change during an asynchronous refresh supersedes its snapshot.
  if (view.intentVersion !== messageScrollIntentVersion) return;
  const openDetails = new Set(view.openDetails);
  for (const message of $("messages").querySelectorAll(".message")) {
    for (const [kind, selector] of [
      ["context", ".context-block"],
      ["memory", ".memory-citations"],
    ])
      [...message.querySelectorAll(selector)].forEach((detail, index) => {
        detail.open = openDetails.has(`${message.dataset.messageIndex || ""}:${kind}:${index}`);
      });
  }
  if (view.atBottom) {
    scrollMessagesToBottom("auto");
    return;
  }
  const anchor = view.anchorMessageIndex
    ? [...$("messages").querySelectorAll(".message[data-message-index]")].find(
        (message) => message.dataset.messageIndex === view.anchorMessageIndex,
      )
    : null;
  if (
    anchor &&
    !anchor.hidden &&
    anchor.getClientRects().length > 0 &&
    view.anchorOffset !== null
  ) {
    const delta = anchor.getBoundingClientRect().top - messageViewportTop() - view.anchorOffset;
    if (Number.isFinite(delta)) {
      setMessageScrollTop(messageScrollMetrics().top + delta);
      return;
    }
  }
  const turn = view.anchorTurnKey
    ? [...$("messages").querySelectorAll(":scope > .turn-group")].find(
        (section) => section.dataset.turnKey === view.anchorTurnKey,
      )
    : null;
  if (turn) {
    const focus = turn.querySelector(":scope > .turn-fold-block > .turn-fold") || turn,
      targetOffset = Math.max(
        8,
        Math.min(view.anchorOffset ?? 8, messageScrollMetrics().client / 2),
      ),
      delta = focus.getBoundingClientRect().top - messageViewportTop() - targetOffset;
    if (Number.isFinite(delta)) {
      setMessageScrollTop(messageScrollMetrics().top + delta);
      return;
    }
  }
  setMessageScrollTop(view.top);
}
function yieldToBrowser() {
  // A backgrounded or newly restored mobile tab may suspend animation frames
  // indefinitely.  This yield is on the critical path before the first
  // messages request, so use a task boundary that still runs when rAF is
  // throttled rather than making session startup depend on a paint callback.
  return new Promise((resolve) => setTimeout(resolve, 0));
}
function resetThreadViewState(thread) {
  backgroundAgents.reset(thread.id);
  setAttachOptionsOpen(false);
  closeFilePreview();
  closeCommandPicker();
  state.composerPromptEdit = null;
  renderComposerPromptEdit();
  expandedGoalThreadId = null;
  state.rolloutModel = null;
  state.rolloutEffort = null;
  goalStateVersion++;
  state.threadGoal = null;
  renderGoalPanel();
  restoreComposerDraft($("messageText"), state.drafts.get(thread.id), true);
  state.composerAttachments = state.attachmentDrafts.get(thread.id) || [];
  renderComposerAttachments();
  setComposerReference(state.referenceDrafts.get(thread.id) || null, false);
  state.before = null;
  state.hasMore = false;
  state.activityFileLen = null;
  state.activeTurnId = null;
  state.editableInterruptedTurn = null;
  state.activityPhase = null;
  state.activeTool = null;
  state.activeToolCallId = null;
  state.liveAppServerTool = null;
  state.liveActivityOverlay = null;
  state.liveCompaction = null;
  state.pendingChanges = false;
  state.historyRetryNeeded = false;
  state.repairRequired = false;
  state.threadStatistics = null;
  state.liveTurnUsage = null;
  state.turnUsageBaseline = null;
  state.modelContextWindow = null;
  state.lastMessageIndex = null;
  state.visibleMessages = [];
  state.leadingTurnUsers = [];
  state.hydratedTurns.clear();
  state.hydratingTurns.clear();
  state.historyStart = null;
  state.historyEnd = null;
  state.historyTotal = null;
  state.lastWorkspaceDiffRefresh = 0;
  $("composerStatus").hidden = true;
  $("modelPicker").hidden = true;
}
async function openThread(
  thread,
  {
    quiet = false,
    preserveView = false,
    writeHash = true,
    replaceHash = false,
    reconnect = false,
    reloadHistory = false,
  } = {},
) {
  const token = ++state.openToken,
    changedThread = state.current?.id !== thread.id,
    keepView = !changedThread && (preserveView || !quiet);
  if (state.loadingHistory) setOlderLoading(false);
  if (changedThread) {
    readCandidate = null;
    $("messageText").blur();
  }
  if (!quiet) {
    closePanels();
    setThreadHeaderExpanded(false);
    expandedGoalThreadId = null;
    renderGoalPanel();
  }
  if (changedThread && state.current) {
    state.pending = state.pending.filter((entry) => entry.status !== "applied");
    for (const entry of state.pending) delete entry.preview;
    cancelComposerPromptEdit();
    saveDraft(state.current.id, $("messageText").value, true);
    state.attachmentDrafts.set(state.current.id, state.composerAttachments);
    if (state.composerReference)
      state.referenceDrafts.set(state.current.id, state.composerReference);
  }
  state.current = thread;
  syncSessionInstructions();
  scheduleActivityFallback();
  scheduleAsyncQuestionRefresh();
  renderAsyncQuestion();
  renderTurnError();
  if (changedThread) applyThreadWriterLock({ state: "checking", read_only: true, reason: null });
  if (changedThread) {
    syncTemporaryForCurrent();
    resetThreadViewState(thread);
  }
  if (changedThread && !thread.projectless_draft) {
    $("effortState").textContent = tr("selectModel");
    $("usageState").textContent = "";
    $("usageHealth").hidden = true;
    $("composerStatus").hidden = false;
  }
  refreshComposerStatus().catch(() => {});
  if (changedThread)
    setTimeout(() => {
      if (state.current?.id === thread.id) refreshComposerStatus().catch(() => {});
    }, 1500);
  renderPending();
  if (!quiet && changedThread) {
    state.userScrolled = false;
    state.followMessageTail = true;
    document.activeElement?.blur();
    resetHorizontalPosition();
  }
  renderProjects();
  $("threadTitle").textContent = thread.title || thread.id;
  renderRepairHint();
  renderThreadStatistics();
  $("threadCompactMeta").textContent = thread.git_branch || tr("noBranch");
  $("threadMeta").textContent =
    `${thread.cwd} · ${thread.git_branch || tr("noBranch")} · ${thread.id}`;
  const root = $("messages");
  const cached = changedThread ? state.messageCache.get(thread.id) : null,
    validCached = cached && isValidMessagePage(cached, { latest: true }),
    knownTailEnd = validCached ? cached.page.end : changedThread ? null : state.historyEnd;
  if (!quiet || changedThread || reconnect)
    setMessageSyncPhase(validCached || !changedThread ? "reconnecting" : "loading");
  if (changedThread) {
    if (validCached) {
      root.replaceChildren($("outboxTray"));
      state.visibleMessages = cached.messages;
      state.leadingTurnUsers = cached.leading_turn_users || [];
      reconcileMessageNodes(root, {
        ...cached,
        messages: visibleTimelineMessages(cached.messages, state.leadingTurnUsers),
      });
      syncLongMessages();
      applyMessagePageState(cached);
      scrollMessagesToBottom("auto");
    } else {
      root.replaceChildren($("outboxTray"));
      renderMessageTailStatus();
    }
  }
  await yieldToBrowser();
  if (token !== state.openToken) return;
  const pendingGeneration = ++pendingSnapshotGeneration;
  const sameThread = () => state.current?.id === thread.id;
  const stillCurrent = () => token === state.openToken && state.current?.id === thread.id;
  void refreshActivity().catch(() => {});
  void refreshEditableInterruptedTurn(thread.id);
  void command({ command: "thread_watch", thread_id: thread.id }, false)
    .then((watch) => {
      if (!sameThread()) return;
      updateThreadLiveFromStatus(thread.id, watch.thread?.status);
      applyThreadWriterLock(watch.writer_lock);
      void refreshEditableInterruptedTurn(thread.id);
    })
    .catch((error) => {
      if (sameThread())
        applyThreadWriterLock({
          state: "unavailable",
          read_only: true,
          reason: error.message,
        });
    });
  if (pendingStream && (changedThread || !quiet || reconnect)) watchPending(thread.id);
  if (!pendingStream || changedThread || !quiet || reconnect) {
    void command({ command: "pending_messages", thread_id: thread.id }, false)
      .then((pending) => applyPendingSnapshot(thread.id, pending, pendingGeneration))
      .catch(() => {});
  }
  const goalVersion = goalStateVersion;
  void command({ command: "thread_goal_get", thread_id: thread.id }, false)
    .then((goal) => {
      if (!snapshotIsCurrent(goalVersion, goalStateVersion, thread.id, state.current?.id)) return;
      state.threadGoal = goal.goal || null;
      renderGoalPanel();
    })
    .catch(() => {});
  if (!quiet || changedThread || reconnect) void refreshAsyncQuestions(thread.id).catch(() => {});
  if (!quiet || changedThread || reconnect) void refreshLastTurnError(thread.id).catch(() => {});
  const requestedStep = state.inputRevision;
  const messagesRequest = fetchMessages(null, state.initialPageSize);
  let r;
  try {
    r = await messagesRequest;
    if (token !== state.openToken) return;
    requireMessagePage(r, { latest: true });
    const messageView = keepView ? captureMessageView() : null;
    if (reloadHistory) {
      clearCurrentSessionMessageCaches(thread.id);
      state.userScrolled = false;
      state.followMessageTail = true;
    }
    const cachedTailDoesNotOverlap =
      Number.isSafeInteger(knownTailEnd) &&
      (knownTailEnd > r.page.end || knownTailEnd < r.page.start);
    if (cachedTailDoesNotOverlap) {
      state.visibleMessages = [];
    }
    renderRepairHint(r.repair_required);
    renderThreadStatistics(mergeThreadStatistics(r.statistics));
    r.messages = mergeHydratedTurnMessages(r.messages, thread.id);
    state.leadingTurnUsers = Array.isArray(r.leading_turn_users) ? r.leading_turn_users : [];
    state.pending = mergePendingResponse(
      state.pending,
      true,
      visibleTimelineMessages(r.messages, state.leadingTurnUsers),
    );
    state.messageCache.set(thread.id, r);
    state.current = { ...thread, ...r.thread };
    syncSessionInstructions();
    renderGoalPanel();
    rememberSessionId(window.localStorage, state.current.id);
    if (writeHash) updateSessionHash(state.current.id, replaceHash);
    const preservedHasMore = state.hasMore,
      olderMessages = state.visibleMessages.filter(
        (message) => message.message_index < r.page.start,
      ),
      visibleResponse = {
        ...r,
        messages: [...olderMessages, ...r.messages],
        page: { ...r.page, has_more: olderMessages.length ? preservedHasMore : r.page.has_more },
      };
    state.visibleMessages = visibleResponse.messages;
    const activeTool = activeToolMessage(visibleResponse.messages);
    const renderStarted = performance.now();
    reconcileMessageNodes(root, {
      ...visibleResponse,
      messages: visibleTimelineMessages(visibleResponse.messages, state.leadingTurnUsers),
    });
    syncLongMessages();
    applyMessagePageState(r);
    if (olderMessages.length) {
      state.historyStart = olderMessages[0].message_index;
      state.before = state.historyStart;
      state.hasMore = preservedHasMore;
    }
    renderPending();
    restoreMessageView(messageView);
    reportMessagesRendered(r, renderStarted);
    if (r.read_revision && r.messages.length) {
      const index = r.messages.at(-1).message_index;
      if (readCandidate?.revision !== r.read_revision || readCandidate?.id !== thread.id || readCandidate.index !== index) {
        readCandidate = { id: thread.id, revision: r.read_revision, index };
        scheduleVisibleRead();
      }
    } else readCandidate = null;
    state.pendingChanges = requestedStep !== state.inputRevision;
    if (state.pendingChanges) scheduleEventRefresh(thread.id, true);
    state.historyRetryNeeded = false;
    state.lastMessageRefresh = Date.now();
    setMessageSyncPhase(null);
    showActivity();
    if (!quiet) settleHorizontalPosition();
    void refreshWorkspaceDiff(true).catch(() => {});
    return true;
  } catch (error) {
    if (token !== state.openToken) return;
    const repeatFailure = error?.transport && state.historyRetryNeeded;
    state.historyRetryNeeded = Boolean(error?.transport);
    if (state.historyRetryNeeded) {
      state.pendingChanges = true;
      scheduleActivityFallback();
    }
    setMessageSyncPhase(null);
    showMessageLoadFailure(root, error, r?.messages);
    if (!repeatFailure) notify(error?.message || String(error), true);
  }
}
async function refreshThread() {
  if (!state.current) return notify(tr("chooseSessionError"), true);
  if (state.current.projectless_draft) return notify(tr("newChatReady"));
  return openThread(state.current, { quiet: true, preserveView: true, reconnect: true });
}
function clearCurrentSessionMessageCaches(threadId) {
  const prefix = `${threadId}:`;
  state.messageCache.delete(threadId);
  for (const key of [...state.hydratedTurns.keys()]) {
    if (key.startsWith(prefix)) state.hydratedTurns.delete(key);
  }
  for (const key of [...state.hydratingTurns.keys()]) {
    if (key.startsWith(prefix)) state.hydratingTurns.delete(key);
  }
  state.visibleMessages = [];
  state.leadingTurnUsers = [];
  state.before = null;
  state.hasMore = false;
  state.historyStart = null;
  state.historyEnd = null;
  state.historyTotal = null;
  state.lastMessageIndex = null;
}
async function refreshCurrentSessionFromTools() {
  if (!state.current) throw new Error(tr("chooseSessionError"));
  if (state.current.projectless_draft) return notify(tr("newChatReady"));
  const thread = { ...state.current };
  closePanels();
  if (await openThread(thread, { quiet: true, writeHash: false, reconnect: true, reloadHistory: true }))
    notify(tr("sessionRefreshed"));
}
function setOlderLoading(loading) {
  state.loadingHistory = loading;
  const button = $("messages").querySelector(":scope > .older");
  if (!button) return;
  button.disabled = loading;
  button.setAttribute("aria-busy", String(loading));
  button.title = loading ? tr("loading") : tr("loadOlder", { count: state.before });
  button.setAttribute("aria-label", button.title);
  button.textContent = loading ? "" : "↑";
}

function maybeLoadOlder() {
  if (!state.current || !state.hasMore || state.loadingHistory || state.followMessageTail) return;
  const { top, client } = messageScrollMetrics();
  if (top <= Math.min(240, client * 0.3)) run(loadOlder);
}

async function loadOlder() {
  if (!state.current || !state.hasMore || state.loadingHistory) return;
  setOlderLoading(true);
  state.userScrolled = false;
  state.followMessageTail = false;
  const threadId = state.current.id,
    openToken = state.openToken,
    expectedEnd = state.historyStart ?? state.before,
    root = $("messages");
  let r;
  try {
    r = await fetchMessages(state.before);
  } catch (error) {
    if (state.openToken === openToken) throw error;
    return;
  } finally {
    if (state.openToken === openToken) setOlderLoading(false);
  }
  if (state.current?.id !== threadId || state.openToken !== openToken) return;
  if ((state.historyStart ?? state.before) !== expectedEnd) return;
  // The user may have scrolled while this page was in flight.
  const { height: oldHeight, top: oldTop } = messageScrollMetrics();
  if (
    !isValidMessagePage(r, { expectedEnd }) ||
    (state.historyTotal !== null && r.page.total < state.historyTotal)
  ) {
    await openThread(state.current, { quiet: true, preserveView: true });
    notify(tr("historyResynced"));
    return;
  }
  state.before = r.page.before;
  state.hasMore = r.page.has_more;
  state.historyStart = r.page.start;
  state.historyTotal = Math.max(state.historyTotal ?? 0, r.page.total);
  r.messages = mergeHydratedTurnMessages(r.messages, threadId);
  state.visibleMessages = [...r.messages, ...state.visibleMessages];
  const activeTool = activeToolMessage();
  const renderStarted = performance.now();
  reconcileMessageNodes(
    root,
    {
      ...r,
      messages: visibleTimelineMessages(state.visibleMessages, state.leadingTurnUsers),
      page: { ...r.page, start: state.historyStart, end: state.historyEnd },
    },
    activeTool,
  );
  syncLongMessages();
  reportMessagesRendered(r, renderStarted);
  const newHeight = messageScrollMetrics().height;
  setMessageScrollTop(Math.max(0, oldTop) + (newHeight - oldHeight));
}
function targetRequest(name, extra = {}) {
  if (!state.current) throw new Error(tr("chooseSessionError"));
  return { command: name, thread_id: state.current.id, ...extra };
}
function currentThreadWritable() {
  return Boolean(
    state.current && (state.current.projectless_draft || state.threadWriterLock?.state === "owned"),
  );
}
function currentThreadQueueable() {
  return Boolean(state.current);
}
function requireCurrentThreadWriter() {
  if (!currentThreadWritable()) throw new Error(tr("sessionReadOnly"));
}
function applyThreadWriterLock(lock) {
  const normalized = lock || {
    state: "unavailable",
    read_only: true,
    reason: null,
  };
  state.threadWriterLock = normalized;
  syncApprovalMode();
  const notice = $("writerLockNotice"),
    button = $("writerLockBtn"),
    stateName = normalized.state || "unavailable",
    noticeKey =
      stateName === "external"
        ? "sessionInUse"
        : stateName === "released"
          ? "sessionLockReleased"
          : "sessionLockUnavailable";
  const draft = Boolean(state.current?.projectless_draft);
  notice.hidden = !state.current || draft || stateName === "owned" || stateName === "checking";
  notice.textContent = notice.hidden ? "" : tr(noticeKey);
  notice.title = normalized.reason || notice.textContent;
  button.hidden = !state.current || draft || ["checking", "unavailable"].includes(stateName);
  button.disabled =
    stateName === "checking" || (stateName === "owned" && Boolean(state.activeTurnId));
  button.dataset.action = stateName === "owned" ? "release" : "acquire";
  button.textContent = tr(
    stateName === "owned"
      ? "releaseSessionLock"
      : stateName === "external"
        ? "retrySessionLock"
        : "acquireSessionLock",
  );
  const readOnly = !currentThreadWritable();
  $("copySessionIdBtn").disabled = !state.current?.id;
  $("relocateThreadBtn").disabled =
    !state.current ||
    draft ||
    demoMode ||
    Boolean(state.activeTurnId) ||
    ["external", "released"].includes(stateName);
  document.querySelector(".composer-shell").classList.toggle("read-only", readOnly);
  for (const id of [
    "renameThreadBtn",
    "archiveThreadBtn",
    "repairOrdinalsBtn",
    "modelPickerBtn",
  ]) {
    const control = $(id);
    if (control) control.disabled = readOnly || draft;
  }
  if (state.threadGoal) renderGoalPanel();
  syncVoiceCapability();
  syncSubmitAction();
  renderAsyncQuestion();
}
function setComposerSubmitting(active) {
  state.composerSubmitting = active;
  const shell = document.querySelector(".composer-shell");
  shell.classList.toggle("submitting", active);
  $("messageText").disabled = active;
  $("messageText").readOnly = !state.composerPromptEdit && !currentThreadQueueable();
  syncVoiceCapability();
  syncSubmitAction();
}
function syncSubmitAction() {
  const shell = document.querySelector(".composer-shell"),
    editing = Boolean(state.composerPromptEdit),
    stopReady =
      !editing &&
      shouldOfferStop({
        activeTurnId: state.activeTurnId,
      }),
    stop = $("stopBtn"),
    submit = $("submitBtn");
  shell.classList.toggle("stop-visible", stopReady);
  shell.classList.toggle("interrupting", state.interrupting);
  stop.title = tr("stopRunAria");
  stop.setAttribute("aria-label", stop.title);
  stop.setAttribute("aria-hidden", String(!stopReady));
  stop.tabIndex = stopReady ? 0 : -1;
  const writable = currentThreadWritable(),
    queueable = currentThreadQueueable();
  $("messageText").readOnly = !editing && !queueable;
  $("sendModeToggle").disabled = editing || state.composerSubmitting || !queueable;
  $("attachBtn").disabled = editing || state.composerSubmitting || !queueable;
  if (!$("attachOptions").hidden) {
    if ($("attachBtn").disabled) setAttachOptionsOpen(false);
    else $("attachDraftBtn").disabled = !$("messageText").value.trim() || Boolean(voiceSession);
  }
  $("slashBtn").disabled = editing || state.composerSubmitting || !queueable;
  $("fileInput").disabled = editing || state.composerSubmitting || !queueable;
  $("composerEditCancel").disabled = state.composerSubmitting;
  stop.disabled = state.interrupting || !writable;
  const uploading = Boolean(
    state.composerAttachments?.some((attachment) => attachment.type === "uploading"),
  );
  submit.disabled =
    state.composerSubmitting ||
    state.interrupting ||
    (editing
      ? !$("messageText").value.trim()
      : !queueable ||
        uploading ||
        (typeof voiceSession !== "undefined" && voiceSession?.threadId === state.current?.id));
  if (editing) {
    submit.title = tr(
      state.composerPromptEdit.kind === "interrupted" ? "editAndRun" : "rerunPromptSubmit",
    );
    submit.setAttribute("aria-label", submit.title);
    syncComposerPlaceholder();
    return;
  }
  const retry = !$("messageText").value.trim() &&
    !state.composerAttachments.length && !state.composerReference && originalPromptRetry();
  submit.title = tr($("sendMode").value === "draft" ? "saveDraftOnly" : retry ? "retryLastPrompt" :
    queueable && !writable && $("sendMode").value === "send"
      ? "queueWithoutLockAria"
      : "submitAria",
  );
  submit.setAttribute("aria-label", submit.title);
  syncComposerPlaceholder();
}
async function interruptCurrentRun({ confirm = true, requireActive = false } = {}) {
  requireCurrentThreadWriter();
  const interruptedTurnId = state.activeTurnId;
  if ((requireActive && !interruptedTurnId) || state.interrupting) return;
  const pendingCount = state.pending.filter(
    (entry) => entry.thread_id === state.current?.id && entry.action !== "draft" && entry.status !== "failed",
  ).length;
  if (
    confirm &&
    !window.confirm(
      tr(pendingCount ? "stopRunConfirmPending" : "stopRunConfirm", { count: pendingCount }),
    )
  )
    return;
  state.interrupting = true;
  syncSubmitAction();
  try {
    const threadId = state.current?.id;
    await command(targetRequest("interrupt", { turn_id: interruptedTurnId }));
    notify(tr("turnStopRequested"));
    // Do not delete pending inputs here. A queue/add request may still be in
    // flight, a queued item remains safely withdrawable, and an accepted item
    // must stay visible until rollout reconciliation proves that it landed.
    await Promise.allSettled([refreshPending(), refreshActivity()]);
    if (state.current?.id === threadId && !state.activeTurnId) {
      setThreadRunState(threadId, "cancelled");
      await refreshEditableInterruptedTurn(threadId);
    }
  } finally {
    state.interrupting = false;
    syncSubmitAction();
  }
}
async function continuePendingQueue() {
  if (!state.current) throw new Error(tr("chooseSessionError"));
  requireCurrentThreadWriter();
  const threadId = state.current.id,
    entry = state.pending.find(
      (pending) =>
        pending.thread_id === threadId &&
        pending.action === "queue" &&
        pending.status === "queued" &&
        ["app_server_queue", "demo_wasm"].includes(pending.source),
    );
  if (!entry) throw new Error(tr("messageRequired"));
  setComposerSubmitting(true);
  try {
    await command({ command: "pending_message_start", thread_id: threadId, id: entry.id }, false);
    notify(tr("queueContinueStarted"));
    await refreshPending({ preserveOptimistic: false });
    if (state.current?.id === threadId)
      await openThread(state.current, { quiet: true, preserveView: true });
  } finally {
    setComposerSubmitting(false);
  }
}
function newSubmissionId() {
  return `web-${
    typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`
  }`;
}
async function materializeProjectlessDraft(prompt) {
  const draftThread = state.current;
  if (!draftThread?.projectless_draft) return draftThread;
  const response = await command(
      {
        command: "thread_create",
        project_path: null,
        worktree: false,
        model: draftThread.preferred_model || null,
        prompt: prompt || null,
      },
      false,
    ),
    thread = { ...response.thread, project_path: response.project_path };
  const savedDraft = state.drafts.get(draftThread.id);
  state.drafts.delete(draftThread.id);
  state.attachmentDrafts.delete(draftThread.id);
  state.referenceDrafts.delete(draftThread.id);
  if (savedDraft) state.drafts.set(thread.id, savedDraft);
  persistDrafts();
  state.current = thread;
  applyThreadWriterLock({ state: "owned", read_only: false, reason: null });
  $("threadTitle").textContent = thread.title || thread.id;
  $("threadCompactMeta").textContent = thread.git_branch || tr("noBranch");
  $("threadMeta").textContent =
    `${thread.cwd} · ${thread.git_branch || tr("noBranch")} · ${thread.id}`;
  renderProjects();
  void loadProjects().catch(() => {});
  return thread;
}
function originalPromptRetry() {
  const turn = state.editableInterruptedTurn;
  if (!turn?.can_retry_original || state.activeTurnId || state.interrupting ||
      state.composerSubmitting || !currentThreadWritable()) return null;
  if (state.pending.some((entry) => entry.thread_id === state.current?.id && entry.action !== "draft" && entry.status !== "failed"))
    return null;
  return turn;
}
async function write(name) {
  if (state.composerAttachments.some((attachment) => attachment.type === "uploading"))
    throw new Error(tr("fileUploadInProgress"));
  const keepTask = state.keepTask !== false;
  const draft = $("messageText").value,
    text = draft.trim(),
    attachments = state.composerAttachments.map((attachment) => ({ ...attachment })),
    reference = state.composerReference ? { ...state.composerReference } : null,
    requestText = reference ? selectedContextPrompt(reference, text) : text;
  if (voiceRecorder?.state === "recording") throw new Error(tr("stopRecording"));
  if (!text && !attachments.length) {
    if (name === "draft") throw new Error(tr("messageRequired"));
    if (!reference) {
      const retry = originalPromptRetry();
      return retry ? submitComposerPromptEdit(retry) : continuePendingQueue();
    }
    throw new Error(tr("messageRequired"));
  }
  if (!state.current) throw new Error(tr("chooseSessionError"));
  if (state.current.projectless_draft) {
    setComposerSubmitting(true);
    try {
      await materializeProjectlessDraft(name === "draft" ? null : text || tr("pastedTextName"));
    } catch (error) {
      setComposerSubmitting(false);
      throw error;
    }
  }
  const threadId = state.current.id,
    submissionId = newSubmissionId();
  if (name === "draft") {
    setComposerSubmitting(true);
    try {
      const saved = await command({
        command: "draft_save", thread_id: threadId, submission_id: submissionId,
        text: requestText, attachments,
      }, false);
      saveDraft(threadId, "", true);
      state.attachmentDrafts.delete(threadId);
      state.referenceDrafts.delete(threadId);
      if (state.current?.id !== threadId) return;
      $("messageText").value = "";
      closeCommandPicker();
      resizeComposerTextarea();
      state.composerAttachments = [];
      renderComposerAttachments();
      setComposerReference(null, false);
      pendingAppliedGeneration = ++pendingSnapshotGeneration;
      if (!state.pending.some((entry) => entry.id === saved.id))
        state.pending.push({
          id: saved.id, thread_id: threadId, text: pendingInputSummary(requestText, attachments),
          action: "draft", status: "draft", source: "bridge_draft",
        });
      renderPending();
      void refreshPending().catch(() => {});
    } finally {
      setComposerSubmitting(false);
    }
    return;
  }
  let action = name === "steer" ? "steer" : "queue";
  const pendingText = pendingInputSummary(text, attachments);
  let acknowledged = false;
  const localEntry = {
    id: submissionId,
    thread_id: threadId,
    text: pendingText,
    action,
    status: `${action}ing`,
    source: "web_optimistic",
    local_submission: true,
    preview: true,
    draft_text: draft,
    attachments,
    after_message_index: state.lastMessageIndex ?? -1,
  };
  state.pending.push(localEntry);
  state.pendingInFlight.add(submissionId);
  renderPending();
  setComposerSubmitting(true);
  try {
    const queueInsteadOfSteer = () => {
      name = "send";
      action = "queue";
      const optimistic = state.pending.find((entry) => entry.id === submissionId);
      if (optimistic) {
        optimistic.action = action;
        optimistic.status = "queueing";
        renderPending();
      }
      setSendMode("send", true);
      notify(tr("noActiveTurnQueued"));
    };
    const submit = () =>
      command({
        command: name,
        ...(name === "steer" && { keep_task: keepTask }),
        thread_id: threadId,
        text: requestText,
        attachments,
        submission_id: submissionId,
      }).then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
    $("messageText").value = "";
    closeCommandPicker();
    resizeComposerTextarea();
    saveDraft(threadId, "", true);
    let outcome = await submit();
    let uncertainSteer = name === "steer" && outcome.error?.transport;
    const hasReceipt = () => state.steerReceipts?.has(threadId + "/" + submissionId);
    if (uncertainSteer && !hasReceipt()) outcome = await submit();
    if (hasReceipt()) outcome = { value: { status: "applied" } };
    if (!uncertainSteer && name === "steer" && outcome.error?.message?.startsWith("no_active_turn:")) {
      queueInsteadOfSteer();
      outcome = await submit();
    }
    if (outcome.value?.status === "failed")
      throw new Error(outcome.value.error || tr("notificationRunFailed"));
    if (outcome.error) {
      state.pendingInFlight.delete(submissionId);
      if (state.current?.id === threadId)
        await refreshPending({ preserveOptimistic: false }).catch(() => {});
      const recovered = state.pending.find((entry) => entry.id === submissionId);
      if (hasReceipt() || recovered?.status === "applied") {
        outcome = { value: { status: "applied" } };
      } else if (recovered && recovered.source !== "web_optimistic") {
        outcome = { value: { status: recovered.status } };
      } else if (outcome.error.transport) {
        // An empty or unavailable snapshot is not proof of rejection.
        // Keep the original ID, prompt and attachments for a safe retry.
        const entry = recovered || localEntry;
        entry.status = "unconfirmed";
        entry.retry_request = {
          command: name, ...(name === "steer" && { keep_task: keepTask }),
          thread_id: threadId, text: requestText, attachments, submission_id: submissionId,
        };
        if (!recovered) state.pending.push(entry);
        outcome = { value: { status: "unconfirmed" } };
      } else {
        throw outcome.error;
      }
    }
    setComposerSubmitting(false);
    acknowledged = true;
    state.pendingInFlight.delete(submissionId);
    const accepted = state.pending.find((entry) => entry.id === submissionId);
    if (accepted && accepted.status !== "applied") {
      const status = outcome.value?.status;
      if (status === "applied") Object.assign(accepted, { status, handoff: true });
      else if (["failed", "queued", "queueing", "steering", "delivery_unconfirmed", "unconfirmed", "recovering"].includes(status))
        accepted.status = status;
      else if (outcome.value) accepted.status = "accepted";
      renderPending();
    }
    state.attachmentDrafts.delete(threadId);
    state.referenceDrafts.delete(threadId);
    if (state.current?.id === threadId) {
      state.composerAttachments = [];
      renderComposerAttachments();
      setComposerReference(null, false);
    }
    if (["delivery_unconfirmed", "unconfirmed", "recovering"].includes(outcome.value?.status))
      notify(tr("deliveryUnconfirmed"));
    try {
      if (state.current?.id === threadId) await openThread(state.current, { quiet: true });
      else await refreshPending();
    } catch {
      notify(tr("acceptedRefreshFailed"), true);
      return;
    }
  } catch (error) {
    if (!acknowledged) {
      state.pending = state.pending.filter((entry) => entry.id !== submissionId || entry.source !== "web_optimistic");
      renderPending();
      if (!state.drafts.get(threadId)) saveDraft(threadId, draft, true);
      if (state.current?.id === threadId && !$("messageText").value)
        $("messageText").value = state.drafts.get(threadId) || "";
      resizeComposerTextarea();
    }
    throw error;
  } finally {
    state.pendingInFlight.delete(submissionId);
    setComposerSubmitting(false);
  }
}
function approval(name) {
  const id = Number($("approvalId").value);
  if (!Number.isSafeInteger(id) || id < 0) throw new Error(tr("validRequestId"));
  return command({ command: name, id });
}
$("search").oninput = renderProjects;
$("projects").addEventListener("scroll", () => closeThreadArchiveSwipe(null, { immediate: true }), {
  passive: true,
});
$("archived").onchange = () => run(loadProjects);
$("reloadBtn").onclick = () => window.location.reload();
$("sessionViewBtn").onclick = toggleSessionView;
$("tasksBtn").onclick = openTasksDialog;
$("tasksCloseBtn").onclick = closeTasksDialog;
$("tasksDialog").onclick = (event) => {
  if (event.target === $("tasksDialog")) closeTasksDialog();
};
$("statusBtn").onclick = () => run(loadStatus);
$("audioBackendSelect").onchange = () =>
  run(async () => {
    const select = $("audioBackendSelect");
    select.disabled = true;
    try {
      const result = await command(
        { command: "audio_backend_select", backend: select.value },
        false,
      );
      state.managedServices = result.managed_services;
      state.serverCapabilities = result.capabilities;
      renderManagedServices();
      syncVoiceCapability();
    } catch (error) {
      renderManagedServices();
      throw error;
    }
  });
$("settingsPanel").addEventListener("settings-page-change", (event) => {
  if (event.detail.page === "connection") renderTrafficMonitor();
  if (event.detail.page === "usage") {
    run(refreshUsageWindows);
    run(refreshWeeklyHistory);
  }
});
for (const [scale, id] of [
  ["day", "weeklyHistoryDay"],
  ["hour", "weeklyHistoryHour"],
]) {
  $(id).onclick = () => {
    weeklyHistoryScale = scale;
    renderWeeklyHistory();
  };
}
$("trafficMonitorToggle").onchange = (event) => {
  trafficMonitor.setEnabled(event.currentTarget.checked);
  renderTrafficMonitor();
};
$("trafficMonitorClear").onclick = () => {
  trafficMonitor.clear();
  renderTrafficMonitor();
};
renderTrafficMonitor();
$("notificationBtn").onclick = () => run(toggleBrowserNotifications);
$("languageBtn").onclick = () => run(toggleLanguage);
$("refreshBtn").onclick = () => run(refreshThread);
$("historyFullscreenBtn").onclick = () => setHistoryFullscreen(!isHistoryFullscreen());
$("collapseMessagesBtn").onclick = collapseExpandedMessages;
$("sessionRefreshBtn").onclick = () => run(refreshCurrentSessionFromTools);
$("copySessionIdBtn").onclick = () =>
  run(async () => {
    if (!state.current?.id) throw new Error(tr("chooseSessionError"));
    await navigator.clipboard.writeText(state.current.id);
    notify(tr("sessionIdCopied"));
  });
let approvalKey = null, approvalVersion = 0;
async function syncApprovalMode(mode = null, force = false) {
  const panel = $("approvalPanel"), thread = state.current;
  const id = $("tools").classList.contains("open") && !thread?.projectless_draft && thread?.id;
  const writable = id && (demoMode || currentThreadWritable());
  const key = id ? JSON.stringify([id, writable]) : null;
  if (!force && !mode && key === approvalKey) return;
  approvalKey = key;
  const version = ++approvalVersion;
  panel.hidden = !id;
  if (!id) return;
  const hint = $("approvalHint"), retry = $("approvalRetry"),
    options = panel.querySelectorAll("[data-mode]");
  retry.hidden = true;
  for (const button of options) {
    button.disabled = true;
    if (!mode) button.setAttribute("aria-pressed", "false");
  }
  hint.setAttribute("aria-busy", String(writable));
  hint.textContent = tr(writable ? "loading" : "approvalReadOnly");
  if (!writable) return;
  try {
    const result = await command({command: "thread_approval_mode", thread_id: id, ...(mode && {mode})}, false);
    if (version !== approvalVersion || state.current?.id !== id) return;
    for (const button of options) {
      const selected = result.mode === button.dataset.mode;
      button.setAttribute("aria-pressed", String(selected));
      button.disabled = selected;
    }
    hint.textContent = tr(result.mode === "full_access" ? "approvalFullHint" :
      result.mode === "auto_review" ? "approvalAutoHint" : "approvalOther");
  } catch (error) {
    if (version !== approvalVersion) return;
    hint.textContent = error.message;
    retry.hidden = false;
  } finally {
    if (version === approvalVersion) hint.setAttribute("aria-busy", "false");
  }
}
$("approvalRetry").onclick = () => syncApprovalMode(null, true);
$("approvalPanel").onclick = (event) => {
  const mode = event.target.closest("[data-mode]")?.dataset.mode;
  if (!mode || (mode === "full_access" && !window.confirm(tr("approvalConfirm")))) return;
  syncApprovalMode(mode);
};
let instructionListKey = null;
let instructionRequest = null;
async function syncSessionInstructions(force = false) {
  syncApprovalMode();
  const thread = state.current;
  const key = $("tools").classList.contains("open") && thread?.id && !thread.projectless_draft && !demoMode
    ? JSON.stringify([thread.id, thread.cwd]) : null;
  if (!force && instructionListKey === key) return;
  instructionListKey = key;
  instructionRequest?.abort();
  instructionRequest = null;
  const row = $("sessionInstructions"), primary = $("sessionAgentsBtn"), more = $("sessionInstructionsMore"),
    choices = $("sessionInstructionChoices");
  row.hidden = !key;
  more.open = false;
  more.hidden = true;
  choices.replaceChildren();
  primary.onclick = null;
  primary.disabled = true;
  primary.removeAttribute("title");
  if (!key) return;
  const request = new AbortController();
  instructionRequest = request;
  primary.textContent = tr("loading");
  primary.setAttribute("aria-busy", "true");
  const open = (name) => {
    more.open = false;
    return openSessionFile(thread.id, name, { reference: { instruction_action: "open" } });
  };
  try {
    const { files } = await requestFilePreview(thread.id, "", { instruction_action: "list" }, request.signal);
    if (request.signal.aborted || state.current?.id !== thread.id) return;
    primary.textContent = files[0] || tr("noSessionAgents");
    if (files.length) {
      primary.disabled = false;
      primary.onclick = () => open(files[0]);
    }
    for (const name of files.slice(1)) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = name;
      button.onclick = () => open(name);
      choices.appendChild(button);
    }
    more.hidden = files.length < 2;
  } catch (error) {
    if (request.signal.aborted || state.current?.id !== thread.id) return;
    primary.textContent = tr("retryInstructions");
    primary.title = error.message;
    primary.disabled = false;
    primary.onclick = () => syncSessionInstructions(true);
  } finally {
    if (instructionRequest === request) primary.removeAttribute("aria-busy");
  }
}
$("relocateThreadBtn").onclick = () =>
  run(async () => {
    if (["external", "released"].includes(state.threadWriterLock?.state))
      throw new Error(tr("sessionReadOnly"));
    if (state.activeTurnId) throw new Error(tr("sessionBusy"));
    const cwd = window.prompt(tr("relocateSessionPrompt"), state.current.cwd)?.trim();
    if (!cwd || cwd === state.current.cwd) return;
    const result = await command(targetRequest("thread_cwd_update", { cwd }), false);
    state.current = { ...state.current, cwd: result.cwd, project_path: null, git_branch: null };
    syncSessionInstructions();
    await loadProjects({ restoreSession: false });
    await openThread(state.current, { quiet: true, preserveView: true });
    await revealSessionProject(state.current);
    notify(
      tr(result.workspace_roots_applied ? "sessionRelocated" : "sessionRelocatedRootsUnverified"),
    );
  });
$("createSessionBtn").onclick = () => showCreateDialog();
$("createProjectNextBtn").onclick = () => run(chooseCreateProject);
$("createProjectBackBtn").onclick = backToCreateProject;
$("createCurrentBtn").onclick = () => run(() => createThread(false));
$("createWorktreeBtn").onclick = () => run(() => createThread(true));
$("forkCurrentBtn").onclick = () => run(() => forkThread(false));
$("forkWorktreeBtn").onclick = () => run(() => forkThread(true));
$("forkCancelBtn").onclick = closeForkDialog;
$("forkDialog").onclick = (event) => {
  if (event.target === $("forkDialog")) closeForkDialog();
};
function setAttachOptionsOpen(open) {
  $("attachOptions").hidden = !open;
  $("attachBtn").setAttribute("aria-expanded", String(open));
  if (open) {
    closeCommandPicker();
    syncSubmitAction();
  }
}
$("attachBtn").onclick = () => setAttachOptionsOpen($("attachOptions").hidden);
$("chooseFileBtn").onclick = () => {
  setAttachOptionsOpen(false);
  $("fileInput").click();
};
$("attachDraftBtn").onclick = () => {
  setAttachOptionsOpen(false);
  const textarea = $("messageText");
  if ($("attachBtn").disabled || !textarea.value.trim() || voiceSession) return;
  if (!attachComposerText(textarea.value)) return;
  textarea.value = "";
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  textarea.focus({ preventScroll: true });
};
$("fileInput").onchange = (event) => {
  const files = [...event.target.files];
  event.target.value = "";
  run(() => addFiles(files));
};
$("audioInput").onchange = (event) => {
  const [file] = event.target.files;
  event.target.value = "";
  if (file) run(() => addAudioFile(file));
};
$("voiceBtn").onclick = () => run(toggleVoiceRecording);
$("createCancelBtn").onclick = closeCreateDialog;
$("createDialog").onclick = (event) => {
  if (event.target === $("createDialog")) closeCreateDialog();
};
$("goalHideBtn").onclick = () => setGoalPanelCollapsed(true);
$("asyncNoticeToggle").onclick = () => {
  const threadId = state.current?.id;
  expandedNoticeThread = expandedNoticeThread === threadId ? null : threadId;
  renderAsyncNotice();
};
$("asyncNoticePrev").onclick = () => stepAsyncNotice(-1);
$("asyncNoticeNext").onclick = () => stepAsyncNotice(1);
$("asyncNoticeDismiss").onclick = () => run(async () => {
  const { items, index, threadId } = noticePage();
  const notice = items[index];
  if (!notice || !threadId) return;
  await command({ command: "async_question_dismiss", thread_id: threadId, item_id: notice.item_id }, false);
  const neighbor = items[index + 1] || items[index - 1];
  if (neighbor && noticeSelection.get(threadId) === notice.item_id)
    noticeSelection.set(threadId, neighbor.item_id);
  answeredAsyncQuestions.add(`${threadId}:${notice.item_id}`);
  asyncQuestionStateVersion++;
  renderAsyncNotice();
});
$("asyncQuestionHideBtn").onclick = () => {
  collapsedAsyncQuestionKey = questionPanelKey(state.current?.id, currentAsyncQuestion());
  renderAsyncQuestion();
};
$("asyncQuestionDismissBtn").onclick = () => run(dismissAsyncQuestion);
$("turnErrorDismissBtn").onclick = () => {
  const threadId = state.current?.id;
  const entry = turnErrorsByThread.get(threadId);
  if (!entry) return;
  dismissedTurnErrors.set(threadId, `${entry.turnId}:${entry.message}:${entry.willRetry}`);
  renderTurnError();
};
$("turnErrorStopBtn").onclick = () => $("stopBtn").click();
$("asyncQuestionRestoreBtn").onclick = () => {
  collapsedAsyncQuestionKey = null;
  renderAsyncQuestion();
};
$("asyncQuestionForm").onsubmit = (event) => run(() => submitAsyncQuestion(event));
$("goalRestoreBtn").onclick = () => setGoalPanelCollapsed(false);
$("goalEditBtn").onclick = openGoalEditDialog;
$("goalEditCancelBtn").onclick = closeGoalEditDialog;
$("goalEditDialog").onclick = (event) => {
  if (event.target === $("goalEditDialog")) closeGoalEditDialog();
};
$("goalToggleBtn").onclick = () =>
  run(() => {
    const { nextStatus } = goalToggleState(state.threadGoal?.status);
    if (!nextStatus) return;
    return updateThreadGoal(
      { command: "thread_goal_set", status: nextStatus },
      nextStatus === "active" ? "goalResumed" : "goalPausedNotice",
    );
  });
$("goalDeleteBtn").onclick = () =>
  run(() => {
    if (state.threadGoal?.status !== "paused" || state.goalBusy || !currentThreadWritable()) return;
    if (window.confirm(tr("deleteGoalConfirm")))
      return updateThreadGoal({ command: "thread_goal_clear" }, "goalDeleted");
  });
$("goalEditSaveBtn").onclick = () =>
  run(async () => {
    const objective = $("goalObjectiveInput").value.trim();
    if (!objective) throw new Error(tr("goalObjectiveRequired"));
    await updateThreadGoal({ command: "thread_goal_set", objective }, "goalSaved");
    closeGoalEditDialog();
  });
function toggleSendMode(open = $("deliveryMenu").hidden) {
  $("deliveryMenu").hidden = !open;
  $("sendModeToggle").setAttribute("aria-expanded", String(open));
}
$("sendModeToggle").onclick = () => toggleSendMode();
$("deliveryMenu").onclick = (event) => {
  const choice = event.target.closest("button")?.dataset.mode;
  if (!choice) return;
  if (choice === "steer" || choice === "keep") {
    state.keepTask = choice === "keep";
    try { localStorage.setItem("composer.keepTask", state.keepTask ? "on" : "off"); } catch {}
  }
  toggleSendMode(false);
  setSendMode(choice === "keep" ? "steer" : choice, false);
  syncSubmitAction();
};
document.addEventListener("pointerdown", (event) => {
  if (!$("deliveryMenu").hidden && !event.target.closest("#deliveryMenu, #sendModeToggle"))
    toggleSendMode(false);
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !$("deliveryMenu").hidden) toggleSendMode(false);
});
$("submitBtn").onclick = () =>
  run(() => (state.composerPromptEdit ? submitComposerPromptEdit() : write($("sendMode").value)));
$("composerEditCancel").onclick = () => cancelComposerPromptEdit();
$("stopBtn").onclick = () => run(() => interruptCurrentRun({ requireActive: true }));
$("interruptBtn").onclick = () => run(() => interruptCurrentRun());
$("mobileInterruptBtn").onclick = () => $("interruptBtn").click();
$("writerLockBtn").onclick = () =>
  run(async () => {
    if (!state.current) throw new Error(tr("chooseSessionError"));
    const threadId = state.current.id,
      releasing = state.threadWriterLock?.state === "owned";
    if (releasing && !window.confirm(tr("releaseSessionLockConfirm"))) return;
    const result = await command(
      {
        command: releasing ? "thread_writer_release" : "thread_writer_acquire",
        thread_id: threadId,
      },
      false,
    );
    if (state.current?.id !== threadId) return;
    applyThreadWriterLock(result.writer_lock);
    if (result.writer_lock?.state === "owned") notify(tr("sessionLockAcquiredToast"));
    else if (result.writer_lock?.state === "released") notify(tr("sessionLockReleasedToast"));
    else notify(tr("sessionLockStillUsed"), true);
  });
$("renameThreadBtn").onclick = () =>
  run(async () => {
    if (!state.current) throw new Error(tr("chooseSessionError"));
    requireCurrentThreadWriter();
    const currentName = state.current.title || "";
    const entered = window.prompt(tr("renamePrompt"), currentName);
    if (entered === null) return;
    const name = entered.trim();
    if (!name || [...name].length > 200) throw new Error(tr("renameInvalid"));
    const threadId = state.current.id;
    await command({ command: "thread_rename", thread_id: threadId, name }, false);
    if (state.current?.id === threadId) {
      state.current.title = name;
      $("threadTitle").textContent = name;
    }
    await loadProjects();
    notify(tr("sessionRenamed"));
  });
function clearArchivedCurrentThread(threadId) {
  if (state.current?.id !== threadId) return;
  closeFilePreview();
  state.openToken += 1;
  clearCurrentSessionMessageCaches(threadId);
  clearTurnError(threadId);
  forgetSessionId(window.localStorage, threadId);
  if (sessionIdFromHash(window.location.hash) === threadId)
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
  state.current = null;
  state.threadWriterLock = null;
  applyThreadWriterLock(null);
  state.threadGoal = null;
  renderGoalPanel();
  state.activeTurnId = null;
  state.activeTool = null;
  state.activityPhase = null;
  state.liveCompaction = null;
  state.pending = state.pending.filter((entry) => entry.thread_id !== threadId);
  state.pendingChanges = false;
  state.threadStatistics = null;
  state.repairRequired = false;
  state.liveTurnUsage = null;
  state.messageSyncPhase = null;
  $("threadTitle").textContent = tr("chooseSession");
  $("threadCompactMeta").textContent = "";
  $("threadMeta").textContent = "";
  clearMessageTimeline();
  $("messageText").value = "";
  state.composerAttachments = [];
  state.attachmentDrafts.delete(threadId);
  state.composerReference = null;
  state.referenceDrafts.delete(threadId);
  renderComposerAttachments();
  renderComposerReference();
  resizeComposerTextarea();
  renderPending();
  renderThreadStatistics();
  renderRepairHint();
  renderAsyncQuestion();
  renderTurnError();
  showActivity();
  closePanels();
  if (matchMedia("(max-width:800px)").matches) {
    $("sidebar").classList.add("open");
    syncScrim();
  }
}
async function archiveThread(thread, { confirm = false } = {}) {
  const threadId = thread?.id;
  if (!threadId || state.archiveBusy.has(threadId)) return;
  if (state.current?.id === threadId) requireCurrentThreadWriter();
  const title = thread.title || threadId;
  if (confirm && !window.confirm(tr("archiveConfirm", { title }))) return;
  state.archiveBusy.add(threadId);
  renderProjects();
  try {
    await command({ command: "thread_archive", thread_id: threadId }, false);
    clearArchivedCurrentThread(threadId);
    await loadProjects({ restoreSession: false });
    notify(tr("sessionArchived"));
  } finally {
    state.archiveBusy.delete(threadId);
    renderProjects();
  }
}
$("archiveThreadBtn").onclick = () =>
  run(() => {
    if (!state.current) throw new Error(tr("chooseSessionError"));
    return archiveThread(state.current, { confirm: true });
  });
$("repairOrdinalsBtn").onclick = () =>
  run(async () => {
    if (!state.current) throw new Error(tr("chooseSessionError"));
    requireCurrentThreadWriter();
    if (!window.confirm(tr("repairOrdinalsConfirm"))) return;
    const button = $("repairOrdinalsBtn"),
      threadId = state.current.id;
    button.disabled = true;
    try {
      const result = await command(
        { command: "thread_repair_ordinals", thread_id: threadId },
        false,
      );
      notify(
        result.status === "repaired"
          ? tr("repairOrdinalsDone", { count: result.renumbered_records })
          : tr("repairOrdinalsClean"),
      );
      if (state.current?.id === threadId)
        await openThread(state.current, { quiet: true, preserveView: true });
    } finally {
      button.disabled = false;
    }
  });
$("usageHealth").onclick = () => notify($("usageHealth").title || tr("weeklyUnavailable"), true);
$("usageHealth").onkeydown = (event) => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    $("usageHealth").click();
  }
};
$("workspaceDiff").onclick = () => refreshWorkspaceDiff(true);
$("themeSelect").onchange = (event) => applyTheme(event.target.value);
$("modelPickerBtn").onclick = () => run(toggleModelPicker);
$("modelPickerClose").onclick = () => ($("modelPicker").hidden = true);
$("modelSelect").onchange = () => renderEffortOptions(state.composerEffort);
$("effortSelect").onchange = renderModelDescription;
$("modelApply").onclick = () => run(applyThreadSettings);
let commandPickerMode = null;
let commandPickerExplicit = false;
let commandPickerSelected = 0;
let commandPickerItems = [];
let commandPickerSkills = [];
let commandPickerSkillThread = null;
let commandPickerLoad = 0;
let commandPickerSkillsLoading = false;
let commandPickerSkillsError = null;

function closeCommandPicker() {
  commandPickerMode = null;
  commandPickerExplicit = false;
  commandPickerItems = [];
  commandPickerSkills = [];
  commandPickerSkillThread = null;
  commandPickerLoad += 1;
  commandPickerSkillsLoading = false;
  commandPickerSkillsError = null;
  $("composerCommandPicker").hidden = true;
  $("messageText").setAttribute("aria-expanded", "false");
  $("messageText").removeAttribute("aria-activedescendant");
  $("slashBtn").setAttribute("aria-expanded", "false");
}

function currentCommandPickerTrigger() {
  const textarea = $("messageText");
  return commandPickerTrigger(
    textarea.value,
    textarea.selectionStart ?? textarea.value.length,
    commandPickerExplicit,
  );
}

async function loadCommandPickerSkills() {
  const thread = state.current;
  if (!thread || commandPickerSkillThread === thread.id) return;
  const load = ++commandPickerLoad;
  commandPickerSkillThread = thread.id;
  commandPickerSkills = [];
  commandPickerSkillsLoading = true;
  commandPickerSkillsError = null;
  try {
    const result = await command({ command: "skills_list", thread_id: thread.id }, false);
    if (load !== commandPickerLoad || state.current?.id !== thread.id) return;
    commandPickerSkills = Array.isArray(result.skills) ? result.skills : [];
  } catch (error) {
    if (load === commandPickerLoad) {
      commandPickerSkillsError = error.message;
    }
  }
  if (load !== commandPickerLoad) return;
  commandPickerSkillsLoading = false;
  if (commandPickerMode === "skills") renderCommandPicker();
}

function renderCommandPicker() {
  const trigger = currentCommandPickerTrigger();
  if (!trigger || !state.current || $("messageText").readOnly || state.composerPromptEdit) {
    closeCommandPicker();
    return;
  }
  const picker = $("composerCommandPicker"),
    options = $("composerCommandOptions"),
    query = trigger.query.toLocaleLowerCase();
  commandPickerMode = trigger.mode;
  $("composerCommandPickerTitle").textContent = tr(
    trigger.mode === "skills" ? "availableSkills" : "slashCommands",
  );
  if (trigger.mode === "skills") {
    if (commandPickerSkillThread !== state.current.id) void loadCommandPickerSkills();
    commandPickerItems = commandPickerSkills
      .filter((skill) =>
        `${skill.name} ${skill.description || ""}`.toLocaleLowerCase().includes(query),
      )
      .map((skill) => ({
        kind: "skill",
        id: skill.name,
        title: `$${skill.name}`,
        description: skill.description || "",
        icon: "✦",
      }));
  } else {
    commandPickerItems = [
      {
        kind: "command",
        id: "compact",
        title: "/compact",
        description: tr("compactCommand"),
        icon: "↘",
      },
      {
        kind: "command",
        id: "skills",
        title: "/skills",
        description: tr("skillsCommand"),
        icon: "✦",
      },
    ].filter(
      (item) =>
        (item.id !== "compact" || (currentThreadWritable() && !state.current?.projectless_draft)) &&
        item.title.slice(1).includes(query),
    );
  }
  commandPickerSelected = Math.min(
    commandPickerSelected,
    Math.max(0, commandPickerItems.length - 1),
  );
  options.replaceChildren();
  commandPickerItems.forEach((item, index) => {
    const button = document.createElement("button"),
      icon = document.createElement("span"),
      copy = document.createElement("span"),
      title = document.createElement("strong"),
      description = document.createElement("small");
    button.type = "button";
    button.id = `composer-command-option-${index}`;
    button.className = "composer-command-option";
    button.classList.toggle("active", index === commandPickerSelected);
    button.setAttribute("role", "option");
    button.setAttribute("aria-selected", String(index === commandPickerSelected));
    icon.className = "composer-command-icon";
    icon.textContent = item.icon;
    copy.className = "composer-command-copy";
    title.textContent = item.title;
    description.textContent = item.description;
    copy.append(title, description);
    button.append(icon, copy);
    button.onclick = (event) => {
      event.stopPropagation();
      run(() => selectCommandPickerItem(item));
    };
    options.appendChild(button);
  });
  if (!commandPickerItems.length) {
    const empty = document.createElement("div");
    empty.className = "composer-command-picker-title";
    empty.textContent =
      commandPickerSkillsError ||
      tr(
        trigger.mode === "skills"
          ? commandPickerSkillsLoading
            ? "loadingSkills"
            : "noSkills"
          : "noCommands",
      );
    options.appendChild(empty);
  }
  picker.hidden = false;
  $("messageText").setAttribute("aria-expanded", "true");
  $("slashBtn").setAttribute("aria-expanded", "true");
  if (commandPickerItems.length)
    $("messageText").setAttribute(
      "aria-activedescendant",
      `composer-command-option-${commandPickerSelected}`,
    );
  else $("messageText").removeAttribute("aria-activedescendant");
}

async function selectCommandPickerItem(item) {
  const textarea = $("messageText"),
    value = textarea.value,
    commandDraft = /^\/[^\s]*$/.test(value),
    trigger = currentCommandPickerTrigger();
  if (item.kind === "skill") {
    const token = `$${item.id} `,
      start =
        trigger?.mode === "skills" && Number.isInteger(trigger.start)
          ? trigger.start
          : value.length + (value && !/\s$/.test(value) ? 1 : 0);
    textarea.value =
      trigger?.mode === "skills" && Number.isInteger(trigger.start)
        ? `${value.slice(0, trigger.start)}${token}${value.slice(trigger.end)}`
        : `${value}${value && !/\s$/.test(value) ? " " : ""}${token}`;
    saveDraft(state.current?.id, textarea.value);
    resizeComposerTextarea();
    closeCommandPicker();
    textarea.focus({ preventScroll: true });
    textarea.setSelectionRange(start + token.length, start + token.length);
    return;
  }
  if (item.id === "skills") {
    textarea.value = "/skills ";
    saveDraft(state.current?.id, textarea.value);
    commandPickerExplicit = false;
    renderCommandPicker();
    textarea.focus({ preventScroll: true });
    return;
  }
  if (item.id === "compact") {
    const threadId = state.current?.id;
    await command({ command: "thread_compact", thread_id: threadId });
    if (state.current?.id === threadId) {
      state.liveCompaction = startCompactionProgress(threadId);
      state.activityPhase = "compacting";
      renderVisibleMessages();
      showActivity();
      if (commandDraft) {
        textarea.value = "";
        saveDraft(threadId, "");
      }
    }
    notify(tr("compactStarted"));
  }
  closeCommandPicker();
  resizeComposerTextarea();
}

$("slashBtn").onclick = () => {
  if (!$("composerCommandPicker").hidden) {
    closeCommandPicker();
    return;
  }
  commandPickerExplicit = true;
  commandPickerSelected = 0;
  renderCommandPicker();
};
$("messageText").oninput = () => {
  if (!$("attachOptions").hidden) setAttachOptionsOpen(false);
  if (!state.composerPromptEdit) saveDraft(state.current?.id, $("messageText").value);
  resizeComposerTextarea();
  syncSubmitAction();
  commandPickerExplicit = false;
  commandPickerSelected = 0;
  renderCommandPicker();
};
$("messageText").onpointerdown = () => (
  document.querySelector(".composer-shell").classList.add("focused", "input-focused"),
  syncSubmitAction()
);
$("messageText").onfocus = () => {
  document.querySelector(".composer-shell").classList.add("focused", "input-focused");
  syncSubmitAction();
  requestAnimationFrame(() => {
    resizeComposerTextarea();
  });
};
$("messageText").onblur = () =>
  requestAnimationFrame(() => {
    const shell = document.querySelector(".composer-shell");
    if (document.activeElement !== $("messageText")) shell.classList.remove("input-focused");
    syncSubmitAction();
  });
// Keep an existing editing selection during a toolbar tap. Only the editor
// itself may request text focus when the keyboard is closed.
for (const toolbar of document.querySelectorAll(".composer-toolbar")) {
  toolbar.addEventListener("pointerdown", (event) => {
    if (event.button === 0 && toolbar.parentElement.querySelector("textarea") === document.activeElement)
      event.preventDefault();
  });
}
function pasteComposerText(text) {
  if (!text) return;
  if (state.composerPromptEdit) return insertComposerText(text);
  if (!shouldAttachPastedText(text)) return insertComposerText(text);
  attachComposerText(text);
}
function attachComposerText(text) {
  if (state.composerAttachments.length >= MAX_COMPOSER_ATTACHMENTS) {
    notify(tr("attachmentLimit"), true);
    return false;
  }
  if (new Blob([text]).size > MAX_PASTED_TEXT_BYTES) {
    notify(tr("pastedTextTooLarge"), true);
    return false;
  }
  state.composerAttachments.push({ type: "pasted_text", id: crypto.randomUUID(), text });
  renderComposerAttachments();
  return true;
}
$("messageText").addEventListener("paste", (event) => {
  const clipboard = event.clipboardData,
    files = pastedFiles(clipboard),
    plain = clipboard?.getData("text/plain") || "",
    rich = richClipboardParts(clipboard?.getData("text/html"), plain);
  if (state.composerPromptEdit) {
    if (files.length || rich.hasImages) {
      event.preventDefault();
      insertComposerText(rich.text || plain);
    }
    return;
  }
  if (files.length || rich.hasImages) {
    event.preventDefault();
    pasteComposerText(rich.hasImages ? rich.text : "");
    const attachmentTarget = state.composerAttachments;
    run(async () => {
      if (files.length) return addFiles(files);
      const sources = rich.imageSources;
      let images = [];
      if (sources.length === 1 && !sources[0].startsWith("data:") && navigator.clipboard?.read) {
        try {
          const image = await readClipboardImage(() => navigator.clipboard.read());
          if (image) images = [image];
        } catch {
          // The HTML source remains available if clipboard permission is denied.
        }
      }
      if (!images.length) {
        for (const source of sources) {
          try {
            images.push(await imageFileFromSource(source));
          } catch {
            // Keep trying other image representations in the copied fragment.
          }
        }
      }
      if (!images.length) throw new Error(tr("pasteImageUnavailable"));
      if (state.composerAttachments !== attachmentTarget) return;
      await addFiles(images);
    });
    return;
  }
  if (!shouldAttachPastedText(plain)) return;
  event.preventDefault();
  pasteComposerText(plain);
});
document.querySelector(".composer-shell").addEventListener("focusout", () =>
  requestAnimationFrame(() => {
    const shell = document.querySelector(".composer-shell");
    if (!shell.contains(document.activeElement)) shell.classList.remove("focused");
    syncSubmitAction();
  }),
);
$("messageText").onkeydown = (e) => {
  if (e.key === "Escape" && state.composerPromptEdit) {
    e.preventDefault();
    cancelComposerPromptEdit();
    return;
  }
  if (!e.isComposing && !$("composerCommandPicker").hidden) {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeCommandPicker();
      return;
    }
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && commandPickerItems.length) {
      e.preventDefault();
      commandPickerSelected =
        (commandPickerSelected + (e.key === "ArrowDown" ? 1 : -1) + commandPickerItems.length) %
        commandPickerItems.length;
      renderCommandPicker();
      return;
    }
    if (
      (e.key === "Enter" || e.key === "Tab") &&
      !e.metaKey &&
      !e.ctrlKey &&
      commandPickerItems.length
    ) {
      e.preventDefault();
      run(() => selectCommandPickerItem(commandPickerItems[commandPickerSelected]));
      return;
    }
  }
  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
    e.preventDefault();
    $("submitBtn").click();
  }
};
$("threadTitle").onclick = () =>
  setThreadHeaderExpanded(!document.querySelector(".thread-head").classList.contains("expanded"));
$("threadTitle").onkeydown = (event) => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    $("threadTitle").click();
  }
};
$("repairHintBtn").onclick = (event) => {
  event.stopPropagation();
  const bubble = $("repairHintBubble"),
    open = bubble.hidden;
  bubble.hidden = !open;
  $("repairHintBtn").setAttribute("aria-expanded", String(open));
};
document.addEventListener("click", (event) => {
  if (
    !$("composerCommandPicker").hidden &&
    !$("composerCommandPicker").contains(event.target) &&
    !$("slashBtn").contains(event.target) &&
    event.target !== $("messageText")
  )
    closeCommandPicker();
  if (!$("attachOptions").hidden && !event.target.closest(".attach-control")) setAttachOptionsOpen(false);
  if (event.target.closest("#repairHintBtn, #repairHintBubble")) return;
  $("repairHintBubble").hidden = true;
  $("repairHintBtn").setAttribute("aria-expanded", "false");
});
$("currentBtn").onclick = () =>
  run(async () => {
    const r = await command({ command: "current" });
    await openThread(r.thread);
  });
$("tailBtn").onclick = () => run(() => command({ command: "tail" }));
$("pendingBtn").onclick = () => run(() => command({ command: "pending" }));
$("applyLastBtn").onclick = () => {
  state.pageSize = Number($("lastCount").value);
  run(refreshThread);
};
$("scrollBtn").onclick = () =>
  run(() => {
    const mode = $("scrollMode").value,
      v = $("scrollValue").value,
      req = { command: "scroll", direction: null, pixels: null, target: null, message_id: null };
    req[mode] = mode === "pixels" ? Number(v) : v;
    return command(req);
  });
$("approveBtn").onclick = () => run(() => approval("approve"));
$("declineBtn").onclick = () => run(() => approval("decline"));
$("execBtn").onclick = () =>
  run(async () => {
    let argv;
    try {
      argv = JSON.parse($("argv").value);
    } catch {
      throw new Error(tr("argvValidJson"));
    }
    if (!Array.isArray(argv) || !argv.every((x) => typeof x === "string"))
      throw new Error(tr("argvStringArray"));
    const timeout = $("timeout").value;
    return command(
      targetRequest("host_exec", { argv, timeout_seconds: timeout ? Number(timeout) : null }),
    );
  });
$("rpcBtn").onclick = () =>
  run(() => {
    const method = $("rpcMethod").value.trim();
    if (!method) throw new Error(tr("methodRequired"));
    let params;
    try {
      params = JSON.parse($("rpcParams").value);
    } catch {
      throw new Error(tr("paramsValidJson"));
    }
    return command({ command: "app_server_rpc", method, params });
  });
$("rawBtn").onclick = () =>
  run(() => {
    let req;
    try {
      req = JSON.parse($("rawRequest").value);
    } catch {
      throw new Error(tr("requestValidJson"));
    }
    return command(req);
  });
$("temporaryPanelBtn").onclick = () => {
  if ($("temporaryPanel").classList.contains("open")) closePanels();
  else openTemporaryPanel();
};
$("temporaryIdBtn").onclick = () =>
  run(async () => {
    if (!state.temporaryThread?.id) return;
    await navigator.clipboard.writeText(state.temporaryThread.id);
    notify(tr("temporaryIdCopied"));
  });
$("temporaryCloseBtn").onclick = closePanels;
$("temporaryCloseTextBtn").onclick = closePanels;
$("temporarySendBtn").onclick = () => run(sendTemporaryMessage);
$("temporaryText").onkeydown = (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
    event.preventDefault();
    $("temporarySendBtn").click();
  }
};
$("temporaryText").oninput = () => {
  if (state.temporaryThread) state.temporaryThread.draft = $("temporaryText").value;
  resizeTemporaryTextarea();
};
$("temporaryStopBtn").onclick = () =>
  run(async () => {
    const temporary = state.temporaryThread;
    if (!temporary?.activeTurnId || !window.confirm(tr("stopRunConfirm"))) return;
    await command({
      command: "temporary_turn_interrupt",
      thread_id: temporary.id,
      turn_id: temporary.activeTurnId,
    });
  });
function hideSelectionActions(clear = false) {
  $("selectionActions").hidden = true;
  if (clear) {
    window.getSelection()?.removeAllRanges();
    state.selectedMessageText = null;
  }
}
function updateSelectionActions() {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return hideSelectionActions();
  const text = selection.toString().trim();
  if (!text) return hideSelectionActions();
  const range = selection.getRangeAt(0),
    ancestor =
      range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
        ? range.commonAncestorContainer
        : range.commonAncestorContainer.parentElement,
    message = ancestor?.closest?.("#messages .message[data-message-index]");
  if (!message || !message.contains(selection.anchorNode) || !message.contains(selection.focusNode))
    return hideSelectionActions();
  const rect = range.getBoundingClientRect(),
    menu = $("selectionActions");
  state.selectedMessageText = {
    text,
    turnId: message.dataset.turnId || null,
    messageIndex: Number(message.dataset.messageIndex),
  };
  $("selectionTemporaryBtn").hidden = !state.selectedMessageText.turnId;
  menu.hidden = false;
  const width = menu.offsetWidth,
    height = menu.offsetHeight;
  menu.style.left = `${Math.max(8, Math.min(innerWidth - width - 8, rect.left + rect.width / 2 - width / 2))}px`;
  menu.style.top = `${Math.max(8, rect.top - height - 8)}px`;
}
let selectionUpdateTimer = null;
document.addEventListener("selectionchange", () => {
  clearTimeout(selectionUpdateTimer);
  selectionUpdateTimer = setTimeout(updateSelectionActions, 40);
});
$("selectionActions").addEventListener("pointerdown", (event) => event.preventDefault());
$("selectionCopyBtn").onclick = () =>
  run(async () => {
    const selection = state.selectedMessageText;
    if (!selection) return;
    await navigator.clipboard.writeText(selection.text);
    notify(tr("messageCopied"));
    hideSelectionActions(true);
  });
$("selectionInsertBtn").onclick = () => {
  const selection = state.selectedMessageText;
  if (!selection) return;
  setComposerReference(selection);
  $("messageText").focus({ preventScroll: true });
  hideSelectionActions(true);
};
$("selectionTemporaryBtn").onclick = () => {
  const selection = state.selectedMessageText,
    sourceThreadId = state.current?.id;
  if (!selection?.turnId || !sourceThreadId) return;
  hideSelectionActions(true);
  run(() => createTemporaryThread(sourceThreadId, selection.turnId, selection));
};
function syncScrim() {
  scheduleVisibleRead();
  syncSessionInstructions();
  $("scrim").classList.toggle(
    "show",
    $("tools").classList.contains("open") ||
      $("temporaryPanel").classList.contains("open") ||
      $("sidebar").classList.contains("open"),
  );
}
function closePanels() {
  if ($("tools").contains(document.activeElement)) document.activeElement.blur();
  $("tools").classList.remove("open");
  $("tools").inert = true;
  const closedSubagent =
    $("temporaryPanel").classList.contains("open") && Boolean(state.subagentConversation);
  $("temporaryPanel").classList.remove("open");
  $("temporaryPanel").inert = true;
  document.querySelector("main").inert = false;
  $("sidebar").inert = false;
  $("sidebar").classList.remove("open");
  if (closedSubagent) {
    clearTimeout(subagentRefreshTimer);
    subagentRefreshTimer = null;
    state.subagentConversation = null;
    renderTemporaryMessages();
  }
  syncScrim();
}
function bindSwipe(element, direction, onSwipe, { ignoreInteractive = false } = {}) {
  let gesture = null;
  element.addEventListener(
    "touchstart",
    (event) => {
      if (!matchMedia("(max-width:800px)").matches || event.touches.length !== 1) return;
      if (
        !ignoreInteractive &&
        event.target.closest(
          '.composer,button,input,textarea,select,a,pre,[contenteditable="true"]',
        )
      )
        return;
      const touch = event.touches[0];
      gesture = { x: touch.clientX, y: touch.clientY, horizontal: false };
    },
    { passive: true },
  );
  element.addEventListener(
    "touchmove",
    (event) => {
      if (!gesture || event.touches.length !== 1) return;
      const touch = event.touches[0],
        dx = touch.clientX - gesture.x,
        dy = touch.clientY - gesture.y;
      if (!gesture.horizontal && Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.35)
        gesture.horizontal = true;
      if (gesture.horizontal) event.preventDefault();
    },
    { passive: false },
  );
  element.addEventListener(
    "touchend",
    (event) => {
      if (!gesture) return;
      const touch = event.changedTouches[0],
        dx = touch.clientX - gesture.x,
        dy = touch.clientY - gesture.y;
      if (
        gesture.horizontal &&
        Math.abs(dx) > 64 &&
        Math.abs(dx) > Math.abs(dy) * 1.35 &&
        Math.sign(dx) === direction
      )
        onSwipe();
      gesture = null;
    },
    { passive: true },
  );
  element.addEventListener(
    "touchcancel",
    () => {
      gesture = null;
    },
    { passive: true },
  );
}
bindSwipe(document.querySelector("main"), 1, () => {
  if (
    $("tasksDialog").hidden &&
    !$("tools").classList.contains("open") &&
    !$("sidebar").classList.contains("open")
  )
    openTasksDialog();
});
bindSwipe(
  $("sidebar"),
  -1,
  () => {
    $("sidebar").classList.remove("open");
    syncScrim();
  },
  { ignoreInteractive: true },
);
window.addEventListener("pagehide", () => {
  persistDrafts();
  voiceStream?.getTracks().forEach((track) => track.stop());
});
const refreshAfterResume = () => {
  if (!state.current || document.visibilityState === "hidden") return;
  scheduleActivityFallback();
  scheduleAsyncQuestionRefresh();
  refreshAsyncQuestions(state.current.id).catch(() => {});
  schedulePendingFallback(true);
  if (state.tasksOpen) {
    refreshTaskOverviews(true).catch(() => {});
    scheduleTasksFallback();
  }
  setMessageSyncPhase("reconnecting");
  state.pendingChanges = true;
  state.lastMessageRefresh = 0;
  pollActivity().catch(() => {});
};
document.addEventListener("visibilitychange", refreshAfterResume);
document.addEventListener("visibilitychange", () => {
  syncRunningToolDurationTimer();
  scheduleActivityFallback();
  scheduleAsyncQuestionRefresh();
  schedulePendingFallback(true);
  if (document.hidden) {
    clearTimeout(tasksRefreshTimer);
    tasksRefreshTimer = null;
  }
  scheduleTasksFallback();
  if (!document.hidden) {
    refreshComposerStatus().catch(() => {});
    refreshUsageWindows().catch(() => {});
    refreshWeeklyHistory().catch(() => {});
  }
});
window.addEventListener("focus", refreshAfterResume);
window.addEventListener("online", refreshAfterResume);
window.addEventListener("hashchange", () => {
  const hashedId = sessionIdFromHash(window.location.hash),
    threadId = hashedId || storedSessionId(window.localStorage);
  if (!threadId) return;
  if (threadId === state.current?.id) {
    if (!hashedId) updateSessionHash(threadId, true);
    return;
  }
  run(() => openSessionById(threadId, { fromHash: Boolean(hashedId), replaceHash: !hashedId }));
});
const composer = document.querySelector(".composer"),
  temporaryComposer = document.querySelector(".temporary-composer"),
  mainPanel = document.querySelector("main"),
  threadHead = document.querySelector(".thread-head"),
  syncQuestionBottom = () => {
    const questionFocused = $("asyncQuestionForm").contains(document.activeElement),
      viewport = window.visualViewport,
      bottom = questionFocused && viewport
        ? Math.max(0, window.innerHeight - viewport.offsetTop - viewport.height) + 12
        : Math.max(0, window.innerHeight - composer.getBoundingClientRect().top) + 12;
    document.documentElement.style.setProperty(
      "--question-bottom",
      `${Math.ceil(bottom)}px`,
    );
  },
  syncFrameInsets = () => {
    if (composer.classList.contains("keyboard-fallback") || temporaryComposer.classList.contains("keyboard-fallback"))
      scheduleComposerViewportSync();
    syncQuestionBottom();
    mainPanel.style.setProperty(
      "--composer-height",
      `${Math.ceil(composer.getBoundingClientRect().height)}px`,
    );
    mainPanel.style.setProperty(
      "--thread-head-height",
      `${Math.ceil(threadHead.getBoundingClientRect().height)}px`,
    );
    $("temporaryPanel").style.setProperty(
      "--temporary-composer-height",
      `${Math.ceil(temporaryComposer.getBoundingClientRect().height)}px`,
    );
    scheduleMessageTailLock();
  };
// Keep the mobile composer outside the document-scrolling session grid. On iOS,
// a fixed child of that grid can retain a stale containing block after a long
// thread, keyboard dismissal, or session switch.
const mobileComposerMedia = matchMedia("(max-width: 800px)");
const standaloneTouchApp = navigator.maxTouchPoints > 0 &&
  (navigator.standalone === true || matchMedia("(display-mode: standalone)").matches);
let composerKeyboardInset = 0, keyboardDock = null, composerViewportFrame = 0;
let keyboardEarlyTimer, keyboardSettledTimer, editingViewportHeight = 0;
// If Home Screen WebKit leaves the viewport at its pre-tap size, the keyboard
// edge is unknowable. Keep the original editor in the upper visible area.
let keyboardTouch = null, keyboardTouchTimer;
function cancelKeyboardTouch() {
  clearTimeout(keyboardTouchTimer);
  keyboardTouch = null;
}
function armKeyboardTouch(event) {
  if (event.pointerType !== "touch" || !standaloneTouchApp ||
      !(navigator.standalone || /iPhone|iPad|iPod|Mac/.test(navigator.platform))) return;
  const viewport = window.visualViewport;
  const height = viewport ? viewport.height * viewport.scale : window.innerHeight;
  const input = event.currentTarget;
  if (keyboardTouch?.input === input && (keyboardTouch.ready || height < keyboardTouch.height - 64)) return;
  cancelKeyboardTouch();
  keyboardTouch = { input, height, width: window.innerWidth, ready: false };
  keyboardTouchTimer = setTimeout(() => {
    if (document.activeElement !== input) return cancelKeyboardTouch();
    keyboardTouch.ready = true;
    scheduleComposerViewportSync();
  }, 450);
}
function focusedKeyboardDock() {
  if (!mobileComposerMedia.matches && !standaloneTouchApp) return null;
  if (document.activeElement === $("messageText")) return composer;
  if (document.activeElement === $("temporaryText")) return temporaryComposer;
  return null;
}
function syncComposerKeyboardInset() {
  const dock = focusedKeyboardDock();
  if (dock !== keyboardDock) {
    if (keyboardDock) {
      keyboardDock.style.removeProperty("--composer-keyboard-inset");
      if (keyboardDock.classList.contains("keyboard-fallback")) {
        keyboardDock.classList.remove("keyboard-fallback");
        if (keyboardDock === temporaryComposer) resizeTemporaryTextarea();
        else resizeComposerTextarea();
      }
    }
    keyboardDock = dock;
    composerKeyboardInset = 0;
    editingViewportHeight = 0;
  }
  if (!dock) return;
  const viewport = window.visualViewport;
  const height = viewport?.height || window.innerHeight;
  const scale = viewport?.scale || 1;
  if (keyboardTouch && (keyboardTouch.width !== window.innerWidth ||
      height * scale < keyboardTouch.height - 64)) {
    // A real resize takes over, including a later dismissal with focus retained.
    keyboardTouch.ready = false;
    clearTimeout(keyboardTouchTimer);
  }
  const fallback = keyboardTouch?.ready === true && keyboardTouch.input === document.activeElement;
  const changed = dock.classList.contains("keyboard-fallback") !== fallback;
  if (changed) dock.classList.toggle("keyboard-fallback", fallback);
  if (changed || editingViewportHeight !== height) {
    editingViewportHeight = height;
    resizeComposerAfterViewportChange();
  }
  const visibleTop = viewport
    ? document.documentElement.getBoundingClientRect().top + viewport.pageTop
    : 0;
  let inset = 0;
  if (fallback) {
    const nativeInputTop = document.activeElement.getBoundingClientRect().top + composerKeyboardInset;
    inset = Math.max(0, Math.round(nativeInputTop - visibleTop - Math.min(52, height * 0.08)));
  } else if (viewport && (Math.abs(scale - 1) < 0.01 || keyboardTouch?.input === document.activeElement) && height > 0) {
    const nativeBottom = dock.getBoundingClientRect().bottom + composerKeyboardInset;
    inset = Math.max(0, Math.round(nativeBottom - visibleTop - height));
  }
  if (inset === composerKeyboardInset) return;
  composerKeyboardInset = inset;
  if (inset) dock.style.setProperty("--composer-keyboard-inset", `${inset}px`);
  else dock.style.removeProperty("--composer-keyboard-inset");
}
function scheduleComposerViewportSync() {
  if (composerViewportFrame) return;
  composerViewportFrame = requestAnimationFrame(() => {
    composerViewportFrame = 0;
    syncComposerKeyboardInset();
    syncQuestionBottom();
  });
}
function settleComposerKeyboard() {
  scheduleComposerViewportSync();
  clearTimeout(keyboardEarlyTimer);
  clearTimeout(keyboardSettledTimer);
  if (!standaloneTouchApp || document.hidden || !focusedKeyboardDock()) return;
  // Home Screen WebKit can publish final geometry after the last viewport event.
  keyboardEarlyTimer = setTimeout(scheduleComposerViewportSync, 80);
  keyboardSettledTimer = setTimeout(scheduleComposerViewportSync, 450);
}
function syncComposerPortal() {
  if (mobileComposerMedia.matches) {
    if (composer.parentElement !== document.body)
      document.body.insertBefore(composer, document.body.firstChild);
    composer.inert = mainPanel.inert;
  } else {
    if (composer.parentElement !== mainPanel) mainPanel.appendChild(composer);
    composer.inert = false;
  }
  scheduleComposerViewportSync();
  requestAnimationFrame(syncFrameInsets);
}
mobileComposerMedia.addEventListener("change", syncComposerPortal);
new MutationObserver(() => {
  if (mobileComposerMedia.matches) composer.inert = mainPanel.inert;
}).observe(mainPanel, { attributes: true, attributeFilter: ["inert"] });
syncComposerPortal();
const frameResizeObserver = new ResizeObserver(syncFrameInsets);
frameResizeObserver.observe(composer);
frameResizeObserver.observe(threadHead);
frameResizeObserver.observe(temporaryComposer);
syncFrameInsets();
resizeComposerTextarea();
window.addEventListener(
  "resize",
  () => {
    resizeComposerAfterViewportChange();
    settleComposerKeyboard();
    syncLongMessages();
    scheduleMessageTailLock();
  },
  { passive: true },
);
window.visualViewport?.addEventListener("resize", resizeComposerAfterViewportChange, {
  passive: true,
});
window.visualViewport?.addEventListener("resize", settleComposerKeyboard, { passive: true });
window.visualViewport?.addEventListener("scroll", scheduleComposerViewportSync, { passive: true });
window.visualViewport?.addEventListener("scrollend", settleComposerKeyboard, { passive: true });
for (const done of document.querySelectorAll(".composer-keyboard-done")) {
  done.onclick = () => done.closest(".composer-shell").querySelector("textarea").blur();
}
for (const input of [$("messageText"), $("temporaryText")]) {
  input.addEventListener("pointerdown", armKeyboardTouch, { passive: true });
  input.addEventListener("focus", settleComposerKeyboard);
  input.addEventListener("blur", () => {
    if (keyboardTouch?.input === input) cancelKeyboardTouch();
    settleComposerKeyboard();
    scheduleMessageTailLock();
  });
  input.addEventListener("pointerup", settleComposerKeyboard);
}
window.addEventListener("pageshow", settleComposerKeyboard);
document.addEventListener("visibilitychange", settleComposerKeyboard);
$("asyncQuestionForm").addEventListener("focusin", syncQuestionBottom);
$("asyncQuestionForm").addEventListener("focusout", () => requestAnimationFrame(syncQuestionBottom));
window.visualViewport?.addEventListener("resize", scheduleMessageTailLock, { passive: true });
document.addEventListener("click", (event) => {
  if (
    !$("modelPicker").hidden &&
    !$("modelPicker").contains(event.target) &&
    !$("modelPickerBtn").contains(event.target)
  )
    $("modelPicker").hidden = true;
  for (const menu of document.querySelectorAll(".outbox-menu[open], .turn-action-menu[open], #sessionInstructionsMore[open]")) {
    if (!menu.contains(event.target)) menu.open = false;
  }
});
document.addEventListener("keydown", (event) => {
  if (
    imageViewer.root &&
    !imageViewer.root.hidden &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    ["ArrowLeft", "ArrowRight"].includes(event.key)
  ) {
    event.preventDefault();
    showImageViewerItem(imageViewer.index + (event.key === "ArrowRight" ? 1 : -1));
    return;
  }
  if (event.key !== "Escape") return;
  if (!$("attachOptions").hidden) {
    setAttachOptionsOpen(false);
    $("attachBtn").focus({ preventScroll: true });
    return;
  }
  if ($("sessionInstructionsMore").open && $("filePreviewDialog").hidden) {
    $("sessionInstructionsMore").open = false;
    $("sessionInstructionsMore").querySelector("summary").focus();
    return;
  }
  if (imageViewer.root && !imageViewer.root.hidden) closeImageViewer();
  else if (activePreview) closeFilePreview();
  else if (!$("tasksDialog").hidden) closeTasksDialog();
  else if (!$("createDialog").hidden) closeCreateDialog();
  else if (!$("forkDialog").hidden) closeForkDialog();
  else if (isHistoryFullscreen()) setHistoryFullscreen(false);
  else closePanels();
});
$("outboxTray").addEventListener("click", (event) => {
  if (event.target !== event.currentTarget) return;
  $("outboxTray").classList.toggle("compact");
  syncOutboxCompactLabel();
});
syncOutboxCompactLabel();
const markUserMessageScroll = (direction) => {
  if (direction === "down" && state.followMessageTail) return;
  if (direction === "down" && messageBottomDistance(messageScrollMetrics()) <= 2) {
    state.followMessageTail = true;
    scheduleMessageTailLock();
    return;
  }
  messageScrollIntentVersion += 1;
  state.userScrolled = true;
  state.followMessageTail = false;
  if (!messageUserInteracting) messageInteractionStartTop = messageScrollMetrics().top;
  messageUserInteracting = true;
  messageInteractionDirection = direction;
  settleMessageInteraction();
  if (direction === "up") maybeLoadOlder();
};
let messageTouchY = null;
$("messages").addEventListener(
  "touchstart",
  (event) => {
    messageTouchY = event.touches[0]?.clientY ?? null;
  },
  { passive: true },
);
$("messages").addEventListener(
  "touchmove",
  (event) => {
    const nextY = event.touches[0]?.clientY;
    if (!Number.isFinite(nextY) || messageTouchY === null) return;
    const direction = nextY > messageTouchY ? "up" : "down";
    messageTouchY = nextY;
    markUserMessageScroll(direction);
  },
  { passive: true },
);
$("messages").addEventListener(
  "wheel",
  (event) => {
    if (event.deltaY) markUserMessageScroll(event.deltaY < 0 ? "up" : "down");
  },
  { passive: true },
);
$("messages").addEventListener(
  "pointerdown",
  (event) => {
    const root = $("messages");
    if (event.target === root && event.clientX >= root.getBoundingClientRect().right - 20)
      markUserMessageScroll("up");
  },
  { passive: true },
);
document.addEventListener("keydown", (event) => {
  if (
    event.target !== document.body &&
    event.target !== document.documentElement &&
    !$("messages").contains(event.target)
  )
    return;
  if (["PageUp", "ArrowUp", "Home"].includes(event.key)) markUserMessageScroll("up");
  if (["PageDown", "ArrowDown", "End"].includes(event.key)) markUserMessageScroll("down");
});
$("messages").addEventListener(
  "load",
  (event) => {
    if (event.target instanceof HTMLImageElement) {
      syncLongMessages();
      scheduleMessageTailLock();
    }
  },
  true,
);
const messageLayoutMutationObserver = new MutationObserver(() => {
  scheduleMessageLayoutSync();
});
let messageLayoutFrame = 0;
function scheduleMessageLayoutSync() {
  if (messageLayoutFrame) return;
  messageLayoutFrame = requestAnimationFrame(() => {
    messageLayoutFrame = 0;
    syncLongMessages();
    scheduleMessageTailLock();
    scheduleTurnNavigationUpdate();
  });
}
messageLayoutMutationObserver.observe($("messages"), { childList: true, subtree: true });
document.fonts?.ready.then(() => {
  syncLongMessages();
  scheduleMessageTailLock();
});
const handleMessageScroll = () => {
  scheduleVisibleRead();
  if (state.userScrolled && messageUserInteracting) {
    messageScrollIntentVersion += 1;
    if (
      messageInteractionDirection === "down" &&
      shouldResumeMessageTail(messageInteractionStartTop, messageScrollMetrics())
    )
      state.followMessageTail = true;
    settleMessageInteraction();
  }
  if (state.userScrolled && messageInteractionDirection === "up") maybeLoadOlder();
  scheduleTurnNavigationUpdate();
};
$("messages").onscroll = handleMessageScroll;
window.addEventListener("scroll", handleMessageScroll, { passive: true });
$("previousTurnBtn").onclick = () => scrollToAdjacentTurn("up");
$("nextTurnBtn").onclick = () => scrollToAdjacentTurn("down");
$("messages").addEventListener("pointerdown", () => setThreadHeaderExpanded(false), {
  passive: true,
});
document
  .querySelector(".composer")
  .addEventListener("pointerdown", () => setThreadHeaderExpanded(false));
document
  .querySelector(".composer")
  .addEventListener("focusin", () => setThreadHeaderExpanded(false));
document.querySelectorAll(".tool-toggle").forEach(
  (b) =>
    (b.onclick = () => {
      const opening = !$("tools").classList.contains("open");
      if (!opening && $("tools").contains(document.activeElement)) document.activeElement.blur();
      $("temporaryPanel").classList.remove("open");
      $("temporaryPanel").inert = true;
      document.querySelector("main").inert = false;
      $("sidebar").inert = false;
      $("tools").inert = !opening;
      $("tools").classList.toggle("open", opening);
      syncScrim();
    }),
);
document.querySelectorAll(".nav-toggle").forEach(
  (b) =>
    (b.onclick = () => {
      $("sidebar").classList.toggle("open");
      syncScrim();
    }),
);
$("scrim").onclick = closePanels;
applyLanguage(localStorage.getItem(LANGUAGE_STORAGE_KEY) || "en", false);
initSettingsPanel();
const unifiedAgentUi = initUnifiedAgentUi({
  command,
  openSession: openSessionById,
  run,
  tr,
  notify,
  demoMode,
});
initPasskeySettings(demoMode);
renderUsageWindows();
renderWeeklyHistory();
renderBrowserNotifications();
document.addEventListener("visibilitychange", renderBrowserNotifications);
renderTasksButton();
setSendMode("steer", false);
applyTheme(storedTheme(), false);
watchSystemTheme();
run(async () => {
  await authenticate();
  subscribeEvents(handleBridgeEvent);
  await Promise.all([loadStatus(), loadInitialView()]);
});
setInterval(() => refreshComposerStatus().catch(() => {}), 60000);
setInterval(() => refreshUsageWindows().catch(() => {}), 300000);
setInterval(() => refreshWeeklyHistory().catch(() => {}), 300000);
