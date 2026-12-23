import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

import {
  completionMatchesActiveTurn,
  effectiveActiveTurnId,
  restoreComposerDraft,
  shouldOfferStop,
} from "../src/composer-state.js";
import {
  BROWSER_NOTIFICATIONS_STORAGE_KEY,
  browserNotificationState,
  disableBrowserNotifications,
  enableBrowserNotifications,
  shouldShowBrowserNotification,
  showBrowserNotification,
} from "../src/browser-notifications.js";
import { createAuthenticationGate } from "../src/auth-gate.js";
import { createEventSequenceTracker } from "../src/event-sequence.js";
import {
  imageFileFromSource,
  pastedFiles,
  readClipboardImage,
  richClipboardParts,
} from "../src/clipboard-images.js";
import { demoCommandWithInstance } from "../src/demo-client.js";
import { goalToggleState } from "../src/goal-state.js";
import { imageViewerItemsForTrigger, toolImageGalleryItemKey } from "../src/image-viewer-list.js";
import { imageNeedsVerticalScroll, scrollAfterScale } from "../src/image-viewer-geometry.js";
import { goalPanelKey, questionPanelKey, snapshotIsCurrent } from "../src/floating-panel-state.js";
import { asyncQuestionReplyMode } from "../src/async-question-state.js";
import { commandPickerTrigger } from "../src/command-picker.js";
import { appendLiveCommandText, commandOutputModel, isCommandTool } from "../src/command-output.js";
import { LARGE_PASTE_CHARS, shouldAttachPastedText } from "../src/large-paste.js";
import { orderedTurnChildren, turnUsageHost } from "../src/turn-stack.js";
import { recentSidebarThreads } from "../src/project-state.js";
import { createTrafficMonitor, monitoredJson } from "../src/traffic-monitor.js";
import { createToolGroupClock, formatRunningToolDuration, formatToolAge } from "../src/tool-duration.js";

test("tool age uses the completion clock and skips missing timestamps", () => {
  const now = 100_000_000;
  for (const [minutes, en, zh] of [[0, "just now", "刚刚"], [1, "1 min ago", "1 分钟前"],
    [59, "59 mins ago", "59 分钟前"], [60, "1 hr ago", "1 小时前"], [121, "2 hrs ago", "2 小时前"]]) {
    assert.equal(formatToolAge(now - minutes * 60000, now, "en"), en);
    assert.equal(formatToolAge(now - minutes * 60000, now, "zh"), zh);
  }
  assert.equal(formatToolAge(undefined, now, "en"), "");
});

test("running tool group duration keeps its start across refreshes and formats by language", async () => {
  const clock = createToolGroupClock(),
    start = Date.parse("2026-10-21T00:00:00Z");
  assert.equal(clock.startedAt("thread:call-a", "2026-10-21T00:00:00Z", start + 5000), start);
  assert.equal(clock.startedAt("thread:call-a", null, start + 45_000), start);
  assert.equal(formatRunningToolDuration(0, 59_000, "en"), "59 s");
  assert.equal(formatRunningToolDuration(0, 60_000, "en"), "1 min");
  assert.equal(formatRunningToolDuration(0, 2_400, "zh"), "2 秒");
  assert.equal(formatRunningToolDuration(0, 120_000, "zh"), "2 分钟");
  const source = await readFile(mainScriptPath, "utf8");
  assert.match(source, /if \(running\) \{[\s\S]*?summary\.append\(runningToolDurationNode/);
  assert.match(source, /syncRunningToolDurationTimer\(\);\s*scheduleMessageLayoutSync\(\)/);
});

test("Bridge traffic monitor is opt-in, bounded, and aggregates response bytes", async () => {
  const values = new Map();
  const monitor = createTrafficMonitor({
    getItem: (key) => values.get(key),
    setItem: (key, value) => values.set(key, value),
  });
  monitor.record("messages", 100);
  assert.equal(monitor.snapshot().recent.length, 0);
  monitor.setEnabled(true);
  assert.deepEqual(await monitoredJson(new Response('{"name":"会话"}'), "json", monitor), {
    name: "会话",
  });
  assert.equal(
    monitor.snapshot().totals[0].bytes,
    new TextEncoder().encode('{"name":"会话"}').byteLength,
  );
  monitor.record("messages", 100);
  monitor.record("messages", 250);
  monitor.record("events", 20);
  assert.deepEqual(monitor.snapshot().totals[0], {
    name: "messages",
    count: 2,
    bytes: 350,
    maxBytes: 250,
  });
  for (let index = 0; index < 105; index++) monitor.record("events", index);
  assert.equal(monitor.snapshot().recent.length, 100);
  monitor.setEnabled(false);
  monitor.record("messages", 1000);
  assert.equal(monitor.snapshot().totals.find((item) => item.name === "messages").bytes, 350);
  monitor.clear();
  assert.deepEqual(monitor.snapshot().totals, []);
});

test("recent view keeps pinned sessions visible without duplicates or exceeding 50 rows", async () => {
  const pinned = [{ id: "old-pin" }, { id: "recent-pin" }];
  const recent = [
    { id: "recent-pin" },
    ...Array.from({ length: 60 }, (_, index) => ({ id: `r${index}` })),
  ];
  const view = recentSidebarThreads(recent, pinned);
  assert.deepEqual(view.pinned, pinned);
  assert.equal(view.pinned.length + view.recent.length, 50);
  assert.equal(
    view.recent.some((thread) => thread.id === "recent-pin"),
    false,
  );
  const source = await readFile(mainScriptPath, "utf8");
  const pinLoad = source.slice(
    source.indexOf("async function loadPins()"),
    source.indexOf("async function loadProjectThreads"),
  );
  assert.doesNotMatch(pinLoad, /if \(!state\.directAppServer\)/);
  assert.match(source, /Promise\.all\(\[loadStatus\(\), loadInitialView\(\)\]\)/);
});

test("floating prompts stay scoped to their item and reject snapshots older than live events", () => {
  const goal = { createdAt: "2026-10-10T00:00:00Z", objective: "Current goal" };
  const dismissedGoal = goalPanelKey("thread-a", goal);
  assert.equal(goalPanelKey("thread-a", goal), dismissedGoal);
  assert.notEqual(goalPanelKey("thread-b", goal), dismissedGoal);
  assert.notEqual(
    goalPanelKey("thread-a", { ...goal, createdAt: "2026-10-10T01:00:00Z" }),
    dismissedGoal,
  );
  const dismissedQuestion = questionPanelKey("thread-a", { item_id: "question-1" });
  assert.notEqual(questionPanelKey("thread-a", { item_id: "question-2" }), dismissedQuestion);
  assert.notEqual(questionPanelKey("thread-b", { item_id: "question-1" }), dismissedQuestion);
  assert.equal(snapshotIsCurrent(2, 2, "thread-a", "thread-a"), true);
  assert.equal(snapshotIsCurrent(2, 3, "thread-a", "thread-a"), false);
  assert.equal(snapshotIsCurrent(2, 2, "thread-a", "thread-b"), false);
});

test("mobile clarification keeps the goal panel available above it", async () => {
  const stylesheet = await readFile(new URL("../src/styles.css", import.meta.url), "utf8");
  const mobilePanels = stylesheet.slice(
    stylesheet.indexOf("@media (max-width: 789px)"),
    stylesheet.indexOf("\n.goal-head {"),
  );
  assert.match(mobilePanels, /body:has\(\.goal-float:not\(\[hidden\]\)\) \.async-stack/);
  assert.match(mobilePanels, /--async-top:/);
  assert.doesNotMatch(mobilePanels, /display:\s*none/);
  const mobileLayout = stylesheet.slice(stylesheet.indexOf("@media (max-width: 800px)"));
  assert.match(mobileLayout, /#sidebar\s*\{[^}]*transform:\s*translateX\(-105%\)/);
  assert.doesNotMatch(mobileLayout, /(?:^|\n)\s*aside\s*\{[^}]*translateX\(-105%\)/);
  assert.match(stylesheet, /\.async-stack\s*\{[^}]*top:\s*var\(--async-top\)/);
  assert.match(stylesheet, /\.async-stack\s*\{[^}]*max-height:[^}]*var\(--question-bottom/s);
  const source = await readFile(mainScriptPath, "utf8");
  assert.match(source, /--question-bottom/);
  assert.match(source, /composer\.getBoundingClientRect\(\)\.top/);
});

test("editing an earlier prompt reloads the replaced history in the same session", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  assert.match(
    source,
    /command: edit\.kind === "interrupted" \? "interrupted_turn_retry" : "prompt_rerun"/,
  );
  assert.match(source, /showPromptRerunEditor\(\s*threadId,\s*m\.turn_id/);
  assert.match(source, /startComposerPromptEdit\("rerun", threadId, turnId, initialText\)/);
  assert.match(
    source,
    /if \(!state\.composerPromptEdit\) saveDraft\(state\.current\?\.id, \$\("messageText"\)\.value\)/,
  );
  const handler = source.slice(source.indexOf("async function submitComposerPromptEdit("), source.indexOf("function messageNode("));
  for (const failStart of [false, true]) {
    const current = { id: "original" };
    const state = { current, messageCache: new Map(), composerPromptEdit: {
      kind: "rerun", threadId: current.id, turnId: "previous",
    }};
    const input = { value: "replacement" }, calls = [];
    const context = {
      state, $: () => input, crypto: { randomUUID: () => "submission" },
      setComposerSubmitting() {}, cancelComposerPromptEdit() {}, resizeComposerTextarea() {},
      command: async (request) => {
        assert.equal(request.thread_id, current.id);
        assert.equal(request.turn_id, "previous");
        assert.equal(request.text, input.value);
        if (failStart) throw Error("retry_start_failed_after_revert: offline");
        return { thread_id: current.id, turn_id: "replacement" };
      },
      clearCurrentSessionMessageCaches: (id) => calls.push(["clear", id]),
      openThread: (thread) => calls.push(["open", thread.id]),
      saveDraft: (id, text) => calls.push(["draft", id, text]),
    };
    const request = runInNewContext(handler + "\nsubmitComposerPromptEdit()", context);
    if (failStart) await assert.rejects(request, /offline/);
    else await request;
    assert.deepEqual(calls, [
      ...(failStart ? [["draft", current.id, "replacement"]] : []),
      ["clear", current.id], ["open", current.id],
    ]);
  }
});

test("command output keeps terminal text, exit status, and parsed JSON distinct", () => {
  const native = commandOutputModel({
    aggregatedOutput: '{"ok":true,"items":[1,2]}',
    exitCode: 0,
    durationMs: 1234,
    result: "success",
  });
  assert.equal(native.text, '{"ok":true,"items":[1,2]}');
  assert.equal(native.exitCode, 0);
  assert.equal(native.durationMs, 1234);
  assert.deepEqual(native.parsed, { ok: true, items: [1, 2] });
  assert.deepEqual(native.extra, { result: "success" });
  const wrapped = commandOutputModel([
    {
      type: "text",
      text: "Chunk ID: abc\nWall time: 0.25 seconds\nProcess exited with code 7\nFinal output:\nfailed\n",
    },
  ]);
  assert.equal(wrapped.text, "failed\n");
  assert.equal(wrapped.exitCode, 7);
  assert.equal(wrapped.durationMs, 250);
  const objectResult = commandOutputModel([
    { type: "text", text: '{"output":"done\\n","exit_code":0,"wall_time_seconds":0.05}' },
  ]);
  assert.equal(objectResult.text, "done\n");
  assert.equal(objectResult.exitCode, 0);
  assert.equal(objectResult.durationMs, 50);
  assert.equal(commandOutputModel("exit code 7\n", "failed").text, "exit code 7\n");
  assert.equal(isCommandTool("exec_command"), true);
  assert.equal(isCommandTool("web_search"), false);
  assert.equal(appendLiveCommandText("first", " second"), "first second");
});

test("collapsed steer messages form one ordered prompt stack", () => {
  const [prompt, commentary, steerOne, tool, steerTwo, final, fold, stack] = Array.from(
    { length: 8 },
    () => ({}),
  );
  const messages = [prompt, commentary, steerOne, tool, steerTwo, final];
  const users = [prompt, steerOne, steerTwo];
  assert.deepEqual(orderedTurnChildren(messages, users, fold, stack, false), [
    stack,
    fold,
    commentary,
    tool,
    final,
  ]);
  assert.deepEqual(orderedTurnChildren(messages, users, fold, null, true), [
    prompt,
    fold,
    commentary,
    steerOne,
    tool,
    steerTwo,
    final,
  ]);
  assert.equal(turnUsageHost(users, false), steerTwo);
  assert.equal(turnUsageHost(users, true), prompt);
});

test("skill slash command opens skills for exact and partial queries", () => {
  assert.deepEqual(commandPickerTrigger("/skills"), {
    mode: "skills",
    query: "",
    start: 0,
    end: 7,
  });
  assert.deepEqual(commandPickerTrigger("/skills de"), {
    mode: "skills",
    query: "de",
    start: 0,
    end: 10,
  });
  assert.equal(commandPickerTrigger("/ski").mode, "commands");
  assert.equal(commandPickerTrigger("/model").mode, "commands");
});

test("large clipboard text becomes a pasted-text attachment", async () => {
  assert.equal(shouldAttachPastedText("x".repeat(LARGE_PASTE_CHARS - 1)), false);
  assert.equal(shouldAttachPastedText("x".repeat(LARGE_PASTE_CHARS)), true);
  assert.equal(
    pendingInputSummary("Review this", [{ type: "pasted_text" }]),
    "Review this\n[Pasted text attachment]",
  );
  const source = await readFile(mainScriptPath, "utf8");
  assert.match(source, /messageText"\)\.addEventListener\("paste"/);
  assert.match(source, /state\.composerAttachments\.push\(\{ type: "pasted_text"/);
});

test("converting a composer draft keeps its exact text and clears it only after attachment succeeds", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const handler = source.slice(source.indexOf('$("attachDraftBtn").onclick'), source.indexOf('$("fileInput").onchange'));
  const attach = source.slice(source.indexOf("function attachComposerText("), source.indexOf('$("messageText").addEventListener("paste"'));
  const raw = "  小段文字\n\n  second paragraph  \n";
  let inputs = 0, error;
  const textarea = { value: raw, dispatchEvent: () => inputs++, focus() {} };
  const button = {}, attachments = [{ type: "image" }];
  const context = {
    $: id => ({ attachDraftBtn: button, attachBtn: { disabled: false }, messageText: textarea })[id],
    state: { composerAttachments: attachments }, voiceSession: null, crypto, Blob, Event,
    MAX_COMPOSER_ATTACHMENTS: 2, MAX_PASTED_TEXT_BYTES: 64,
    setAttachOptionsOpen() {}, renderComposerAttachments() {}, tr: key => key, notify: key => { error = key; },
  };
  runInNewContext(attach + handler, context);
  button.onclick();
  assert.equal(attachments[1].type, "pasted_text");
  assert.equal(attachments[1].text, raw);
  assert.equal(textarea.value, "");
  assert.equal(inputs, 1);
  textarea.value = raw;
  button.onclick();
  assert.equal(error, "attachmentLimit");
  assert.equal(textarea.value, raw);
  attachments.pop();
  textarea.value = "文".repeat(22);
  button.onclick();
  assert.equal(error, "pastedTextTooLarge");
  assert.equal(textarea.value, "文".repeat(22));
  assert.equal(attachments.length, 1);
  assert.equal(inputs, 1);
});

test("submitted pasted text appears only as an attachment in demo history", async () => {
  const command = await demoClient();
  const pasted = "x".repeat(LARGE_PASTE_CHARS);
  result(
    command({
      command: "send",
      thread_id: "demo-thread-web-ui",
      text: "Review this",
      attachments: [
        { type: "pasted_text", id: "d28b8e6c-2ab3-4df6-8d3d-40cb925665d9", text: pasted },
      ],
    }),
  );
  for (let poll = 0; poll < 4; poll++) result(command({ command: "pending_messages" }));
  const messages = result(
    command({ command: "messages", thread_id: "demo-thread-web-ui", limit: 30 }),
  ).messages;
  const user = messages.findLast((message) => message.role === "user");
  assert.deepEqual(
    user.content.map((item) => item.kind),
    ["text", "pasted_text"],
  );
  assert.equal(user.content[0].text, "Review this");
  assert.equal(user.content[1].text, pasted);
});

test("async clarification answers steer only into their originating turn", () => {
  assert.equal(asyncQuestionReplyMode("turn-a", "turn-a"), "steer");
  assert.equal(asyncQuestionReplyMode("turn-a", "turn-b"), "changed");
  assert.equal(asyncQuestionReplyMode("turn-a", null), "new_turn");
});

test("async clarification replies render as question and answer content", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  assert.match(source, /if \(item\.kind === "async_question_reply"\)/);
  assert.match(source, /question\.textContent = reply\.question \|\| ""/);
  assert.match(source, /answer\.textContent = reply\.answer \|\| ""/);
});

test("async clarification can be permanently dismissed independently of collapse", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /id="asyncQuestionDismissBtn"/);
  assert.match(source, /command: "async_question_dismiss"/);
  assert.match(source, /answeredAsyncQuestions\.add\(`\$\{threadId\}:\$\{question\.item_id\}`\)/);
  assert.match(source, /collapsedAsyncQuestionKey = questionPanelKey/);
});

test("app-server retry errors remain visible without repainting duplicates", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /id="turnErrorBanner" role="alert"/);
  assert.match(source, /method === "error" && threadId === state\.current\?\.id/);
  assert.match(source, /previous\.message === message &&\s+previous\.willRetry === willRetry/);
  assert.match(source, /if \(params\.turn\?\.error\)\s+setTurnError/);
  assert.match(source, /command: "thread_last_error"/);
  assert.match(source, /turnErrorStopBtn"\)\.onclick = \(\) => \$\("stopBtn"\)\.click\(\)/);
});

test("project changes refresh the sidebar through Bridge events", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  assert.match(source, /event\?\.type === "bridge_projects_changed"/);
  assert.match(source, /scheduleProjectRefresh\(\)/);
  assert.match(source, /loadProjects\(\{ restoreSession: false \}\)/);
});
import {
  inlineLinkParts,
  isLocalImagePath,
  localFilePath,
  localFileReference,
  relativeLocalFileReference,
} from "../src/markdown.js";
import { memoryCitationModel } from "../src/memory-citations.js";
import {
  compactToolFilePath,
  shouldCollapseAssistantOutput,
  shouldCollapseUserMessage,
  toolFileList,
} from "../src/message-presentation.js";
import {
  mergePendingSnapshot,
  pendingInputSummary,
  reconcilePendingMessages,
  restorePendingDraft,
} from "../src/pending-state.js";
import { SessionMessageCache } from "../src/message-cache.js";
import { runtimeArchitectureModel } from "../src/runtime-architecture.js";
import {
  EXPANDED_PROJECTS_STORAGE_KEY,
  persistExpandedProjects,
  sidebarProjectGroups,
  sidebarProjectOrder,
  storedExpandedProjects,
} from "../src/project-state.js";

test("custom sections stay below Pinned and before project folders", () => {
  const projects = [
    { path: "/workspace", kind: "project" },
    { path: "codex-bridge://section/design", kind: "section" },
    { path: "codex-bridge://chats", kind: "chats" },
  ];
  assert.deepEqual(
    sidebarProjectOrder(projects).map((project) => project.kind),
    ["section", "project", "chats"],
  );
  assert.equal(projects[0].kind, "project");
});

test("a project assigned to a section renders beneath that section once", () => {
  const section = { path: "codex-bridge://section/design", kind: "section" };
  const project = { path: "/workspace", kind: "project", section_path: section.path };
  const groups = sidebarProjectGroups([project, section, { path: "/other", kind: "project" }]);
  assert.deepEqual(
    groups.map(({ project, children }) => [project.path, children.map((child) => child.path)]),
    [
      [section.path, [project.path]],
      ["/other", []],
    ],
  );
});
import { taskOverview } from "../src/task-overview.js";
import { toolOutputImageUrl, toolOutputImageUrls } from "../src/tool-image.js";
import {
  activeActivityOverlay,
  activityOverlayConfirmed,
  completedActivityOverlay,
  mergeActivityProjection,
} from "../src/thread-activity-state.js";
import {
  LAST_SESSION_STORAGE_KEY,
  rememberSessionId,
  sessionHash,
  sessionIdFromHash,
  storedSessionId,
} from "../src/session-route.js";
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
} from "../src/viewport-state.js";


test("empty final answers stay out of the visible turn", () => {
  const blank = {
    role: "assistant",
    phase: "final_answer",
    content: [{ kind: "text", text: " " }, { kind: "turn_usage" }],
    tools: [],
  };
  assert.equal(silentAssistantFinal(blank), true);
  assert.equal(
    silentAssistantFinal({ ...blank, content: [{ kind: "text", text: "Ready" }] }),
    false,
  );
  assert.equal(silentAssistantFinal({ ...blank, tools: [{ name: "exec_command" }] }), false);
  assert.equal(silentAssistantFinal({ ...blank, running: true }), false);
});

test("latest turn prompts remain visible when its tool tail exceeds the first page", () => {
  const prompt = { message_index: 4, role: "user", turn_id: "turn-a" },
    steer = { message_index: 9, role: "user", turn_id: "turn-a" },
    tail = [
      { message_index: 14, role: "assistant", turn_id: "turn-a" },
      { message_index: 15, role: "assistant", turn_id: "turn-a" },
    ];
  assert.deepEqual(visibleTimelineMessages(tail, [prompt, steer]), [prompt, steer, ...tail]);
  assert.deepEqual(visibleTimelineMessages([steer, ...tail], [prompt, steer]), [
    prompt,
    steer,
    ...tail,
  ]);
});

const wasmPath = new URL(
  "../../target/wasm32-unknown-unknown/release/codex_bridge_demo.wasm",
  import.meta.url,
);
const stylesheetPath = new URL("../src/styles.css", import.meta.url);
const mainScriptPath = new URL("../src/main.js", import.meta.url);

test("goal trigger messages render as a single-line disclosure outside user bubbles", async () => {
  const [source, stylesheet] = await Promise.all([
    readFile(mainScriptPath, "utf8"),
    readFile(stylesheetPath, "utf8"),
  ]);
  const contentRenderer = source.slice(
    source.indexOf("function contentNode"),
    source.indexOf("const markdownImagePreviewCache"),
  );
  const messageRenderer = source.slice(
    source.indexOf("function messageNode"),
    source.indexOf("function settleHorizontalPosition"),
  );
  assert.match(contentRenderer, /item\.kind === "goal"/);
  assert.match(contentRenderer, /goal-trigger-content/);
  assert.match(contentRenderer, /goal-trigger-preview/);
  assert.match(messageRenderer, /m\.goal_trigger/);
  assert.match(
    messageRenderer,
    /!m\.goal_trigger && \(m\.role === "assistant" \|\| m\.role === "user"\)/,
  );
  assert.match(
    stylesheet,
    /\.goal-trigger-preview\s*\{[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/s,
  );
  assert.match(stylesheet, /\.message\.goal-trigger \.message-head\s*\{[^}]*display:\s*none;/s);
});
const apiScriptPath = new URL("../src/api.js", import.meta.url);
const indexPath = new URL("../index.html", import.meta.url);

async function demoClient() {
  const { instance } = await WebAssembly.instantiate(await readFile(wasmPath), {});
  return (request) => demoCommandWithInstance(instance, request);
}

function result(response) {
  assert.equal(response.ok, true, JSON.stringify(response));
  return response.result;
}

test("runtime architecture follows managed and selected voice backends", () => {
  const native = runtimeArchitectureModel({
    managedServices: {
      app_server: { enabled: true, status: { running: true } },
      desktop_interposition: { enabled: false, status: { running: false } },
      whisper: { enabled: true, fallback: true, needed: false, status: { running: false } },
    },
    directAppServer: true,
    audioTranscription: { enabled: true, backend: "app_server_realtime" },
  });
  assert.equal(native.appServer.phase, "running");
  assert.equal(native.whisper.phase, "standby");
  assert.equal(native.voice.nameKey, "appServerRealtime");

  const fallback = runtimeArchitectureModel({
    managedServices: {
      app_server: { enabled: false, status: { running: false } },
      whisper: { enabled: true, fallback: true, needed: true, status: { running: true } },
    },
    directAppServer: true,
    audioTranscription: { enabled: true, backend: "whisper_cpp" },
  });
  assert.equal(fallback.appServer.phase, "running");
  assert.equal(fallback.appServer.labelKey, "componentExternal");
  assert.equal(fallback.voice.phase, "running");
  assert.equal(fallback.voice.nameKey, "whisperBackend");

  const browserLimited = runtimeArchitectureModel({
    managedServices: {
      whisper: { enabled: true, fallback: true, needed: true, status: { running: true } },
    },
    audioTranscription: { enabled: true, backend: "whisper_cpp" },
    browserMicrophoneAvailable: false,
  });
  assert.equal(browserLimited.microphone.phase, "failed");
  assert.equal(browserLimited.microphone.labelKey, "browserAudioLimited");
  assert.equal(browserLimited.voice.phase, "running");

  const starting = runtimeArchitectureModel({
    managedServices: {
      whisper: { enabled: true, fallback: true, needed: true, status: { running: true } },
    },
    audioTranscription: { enabled: false, backend: "whisper_cpp", reason: "whisper_starting" },
  });
  assert.equal(starting.whisper.phase, "running");
  assert.equal(starting.voice.phase, "standby");

  const desktopLimited = runtimeArchitectureModel({
    managedServices: {
      desktop_interposition: {
        enabled: true,
        capability: "resume_compatibility_only",
        status: { running: true },
      },
    },
  });
  assert.equal(desktopLimited.wsBridge.phase, "standby");
  assert.equal(desktopLimited.wsBridge.labelKey, "componentLimited");
});

test("event sequence tracking rejects duplicates and requests scoped recovery after gaps", () => {
  const tracker = createEventSequenceTracker();
  assert.deepEqual(
    tracker.observe({ type: "bridge_event_stream", status: "ready", sequence: 10 }),
    { accept: true, gap: null },
  );
  assert.deepEqual(tracker.observe({ bridge_sequence: 11 }), { accept: true, gap: null });
  assert.equal(tracker.observe({ bridge_sequence: 11 }).accept, false);
  assert.deepEqual(tracker.observe({ bridge_sequence: 14 }).gap, {
    type: "bridge_event_gap",
    reason: "sequence_gap",
    skipped: 2,
    previous_sequence: 11,
    sequence: 14,
  });
  assert.deepEqual(
    tracker.observe({ type: "bridge_event_stream", status: "ready", sequence: 3 }).gap,
    {
      type: "bridge_event_gap",
      reason: "sequence_reset",
      skipped: 0,
      previous_sequence: 14,
      sequence: 3,
    },
  );
  assert.deepEqual(tracker.observe({ bridge_sequence: 4 }), { accept: true, gap: null });
});

test("live activity overlays prevent delayed rollout snapshots from restoring stale tools", () => {
  const running = activeActivityOverlay("turn-new", "tool", {
    id: "call-new",
    name: "apply_patch",
  });
  const oldSnapshot = {
    active_turn_id: "turn-old",
    phase: "tool",
    active_tool: "exec_command",
    active_tool_call_id: "call-old",
  };
  assert.equal(activityOverlayConfirmed(running, oldSnapshot), false);
  assert.deepEqual(mergeActivityProjection(oldSnapshot, running), running);

  const waitingForModel = activeActivityOverlay("turn-new", "model");
  assert.equal(
    activityOverlayConfirmed(waitingForModel, {
      active_turn_id: "turn-new",
      phase: "tool",
      active_tool_call_id: "call-new",
    }),
    false,
  );
  assert.equal(
    activityOverlayConfirmed(waitingForModel, {
      active_turn_id: "turn-new",
      phase: "model",
      active_tool_call_id: null,
    }),
    true,
  );
  assert.equal(activityOverlayConfirmed(completedActivityOverlay(), oldSnapshot), false);
  assert.equal(activityOverlayConfirmed(completedActivityOverlay(), {}), true);
});

test("authoritative active state retains the live turn until rollout catches up", () => {
  assert.equal(effectiveActiveTurnId(null, true, "turn-live"), "turn-live");
  assert.equal(effectiveActiveTurnId("turn-rollout", true, "turn-live"), "turn-rollout");
  assert.equal(effectiveActiveTurnId("turn-rollout", false, "turn-live"), null);
});

test("managed app-server details expose restart and live transition notifications", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const translations = await readFile(new URL("../src/i18n.js", import.meta.url), "utf8");
  assert.match(source, /key === "app-server" && enabled/);
  assert.match(source, /command\(\{ command: "managed_app_server_restart" \}, false\)/);
  assert.match(source, /observeAppServerService\(event\.managed_services\?\.app_server\)/);
  assert.match(source, /showBrowserNotification\(globalThis\.Notification/);
  assert.match(translations, /restartAppServerConfirm/);
  assert.match(translations, /appServerRecovered/);
});

test("Codex GUI component diagnoses missing WS setup and Desktop stdio fallback", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const translations = await readFile(new URL("../src/i18n.js", import.meta.url), "utf8");
  assert.match(source, /renderCodexGuiService\(root, expanded, services\.codex_gui\)/);
  assert.match(source, /service\.ws_environment_configured/);
  assert.match(source, /service\.ws_environment_matches_expected/);
  assert.match(source, /service\.stdio_app_server_count/);
  assert.match(source, /expected && !configured && stdioCount > 0/);
  assert.match(translations, /codexGuiMissingWsAndStdio/);
  assert.match(translations, /codexGuiStdioWarning/);
});

test("authoritative idle suppresses a stale rollout turn", () => {
  assert.equal(effectiveActiveTurnId("stale-rollout-turn", false), null);
  assert.equal(effectiveActiveTurnId("live-turn", true), "live-turn");
  assert.equal(effectiveActiveTurnId("compatibility-turn", undefined), "compatibility-turn");
  assert.equal(completionMatchesActiveTurn("old-turn", "old-turn"), true);
  assert.equal(completionMatchesActiveTurn("new-turn", "old-turn"), false);
});

test("same-thread refresh does not rewrite the composer or move its caret", () => {
  let value = "alpha beta",
    writes = 0;
  const textarea = {
    selectionStart: 5,
    get value() {
      return value;
    },
    set value(next) {
      writes += 1;
      value = next;
      this.selectionStart = next.length;
    },
  };
  assert.equal(restoreComposerDraft(textarea, "alpha beta", false), false);
  assert.equal(writes, 0);
  assert.equal(textarea.selectionStart, 5);
  assert.equal(restoreComposerDraft(textarea, "next thread", true), true);
  assert.equal(writes, 1);
  assert.equal(value, "next thread");
});

test("browser notifications require permission, preference, and a background page", async () => {
  const values = new Map(),
    storage = {
      getItem: (key) => values.get(key) || null,
      setItem: (key, value) => values.set(key, value),
      removeItem: (key) => values.delete(key),
    },
    notifications = [];
  class FakeNotification {
    static permission = "default";
    static async requestPermission() {
      FakeNotification.permission = "granted";
      return "granted";
    }
    constructor(title, options) {
      notifications.push({ title, options, instance: this });
    }
    close() {}
  }
  assert.equal(browserNotificationState(FakeNotification, storage).enabled, false);
  assert.equal((await enableBrowserNotifications(FakeNotification, storage)).enabled, true);
  assert.equal(values.get(BROWSER_NOTIFICATIONS_STORAGE_KEY), "enabled");
  assert.equal(
    shouldShowBrowserNotification({
      NotificationApi: FakeNotification,
      storage,
      documentHidden: false,
      windowFocused: true,
    }),
    false,
  );
  assert.equal(
    shouldShowBrowserNotification({
      NotificationApi: FakeNotification,
      storage,
      documentHidden: true,
      windowFocused: false,
    }),
    true,
  );
  let clicked = false;
  assert.equal(
    showBrowserNotification(FakeNotification, {
      title: "Session title",
      body: "Run completed",
      tag: "codex-bridge:thread-1",
      onClick: () => (clicked = true),
    }),
    true,
  );
  notifications[0].instance.onclick();
  assert.equal(clicked, true);
  assert.equal(disableBrowserNotifications(FakeNotification, storage).enabled, false);
});

test("worktree creation uses a background handle and mobile completion has a toast fallback", async () => {
  const command = await demoClient();
  const started = result(
    command({ command: "thread_create_start", project_path: "/demo/codex-app-server-webui" }),
  );
  assert.equal(started.status, "running");
  assert.equal(
    result(command({ command: "thread_create_status", job_id: started.job_id })).status,
    "running",
  );
  assert.equal(
    result(command({ command: "thread_create_status", job_id: started.job_id })).location,
    "worktree",
  );
  const [source, api, stylesheet] = await Promise.all([
    readFile(mainScriptPath, "utf8"),
    readFile(apiScriptPath, "utf8"),
    readFile(stylesheetPath, "utf8"),
  ]);
  assert.match(source, /command: "thread_create_start"/);
  assert.match(source, /command: "thread_create_status"/);
  assert.match(source, /state\.threadCreationJobs\.set/);
  assert.match(source, /deferredCompletionToast/);
  assert.match(api, /kind === "completion" \? 5200 : 2600/);
  assert.match(stylesheet, /\.composer-status:not\(\[hidden\]\)::before[\s\S]*radial-gradient/);
  assert.match(stylesheet, /\.toast\[data-kind="completion"\]/);
});

test("new session starts above pinned sessions and chooses from project history", async () => {
  const command = await demoClient();
  const projects = result(command({ command: "projects", include_archived: false })).projects;
  const historical = projects.find((project) => project.path.endsWith("/previous-project"));
  assert.ok(historical);
  assert.equal(historical.thread_count, 0);
  const emptyPage = result(
    command({ command: "project_threads", project_path: historical.path, limit: 50 }),
  );
  assert.equal(emptyPage.available, 0);

  const [html, source, stylesheet] = await Promise.all([
    readFile(indexPath, "utf8"),
    readFile(mainScriptPath, "utf8"),
    readFile(stylesheetPath, "utf8"),
  ]);
  assert.match(html, /id="createSessionBtn"[\s\S]*id="projects"/);
  assert.match(html, /id="createProjectStep"[\s\S]*id="createProjectSelect"/);
  assert.match(html, /id="createModeStep"[\s\S]*id="createCurrentBtn"/);
  assert.match(source, /function populateCreateProjectSelect/);
  assert.match(source, /function chooseCreateProject/);
  assert.match(source, /function openProjectlessDraft\(\)/);
  assert.match(source, /projectless_draft: true/);
  assert.match(source, /async function materializeProjectlessDraft\(prompt\)/);
  assert.match(
    source,
    /command: "thread_create",[\s\S]*project_path: null,[\s\S]*prompt: prompt \|\| null/,
  );
  assert.match(
    source,
    /if \(state\.current\.projectless_draft\)[\s\S]*materializeProjectlessDraft/,
  );
  assert.match(source, /if \(p\.kind === "project"\)[\s\S]*create\.className = "project-add"/);
  assert.match(source, /create\.onclick = \(\) => showCreateDialog\(p\)/);
  assert.match(source, /if \(project\) return showCreateMode\(project\)/);
  assert.match(stylesheet, /\.project-head\s*\{[^}]*display:\s*flex;/s);
  assert.match(stylesheet, /\.project-add\s*\{[^}]*width:\s*30px;/s);
  assert.match(stylesheet, /\.session-create-button\s*\{[^}]*flex:\s*1;/s);
});

test("recent session view uses the newest 50 sessions and keeps project view separate", async () => {
  const command = await demoClient();
  const recent = result(command({ command: "ls", limit: 50, include_archived: false }));
  assert.ok(recent.threads.length > 0);
  assert.ok(recent.threads.length <= 50);
  assert.deepEqual(
    recent.threads.map((thread) => thread.updated_at_ms),
    [...recent.threads.map((thread) => thread.updated_at_ms)].sort((a, b) => b - a),
  );
  const [html, source] = await Promise.all([
    readFile(indexPath, "utf8"),
    readFile(mainScriptPath, "utf8"),
  ]);
  assert.match(html, /id="createSessionBtn"[\s\S]*id="sessionViewBtn"[\s\S]*id="projects"/);
  assert.match(source, /command: "ls", limit: 50, include_archived: includeArchived/);
  assert.match(source, /recentSidebarThreads\([\s\S]*state\.recentThreads\.filter/);
  assert.match(source, /\$\("reloadBtn"\)\.onclick = \(\) => window\.location\.reload\(\)/);
});

test("compiled demo WASM supports refresh and active-run interruption", async () => {
  const command = await demoClient();
  const status = result(command({ command: "status" }));
  assert.equal(status.demo, true);
  const windows = result(command({ command: "token_usage_windows" }));
  assert.ok(windows.thirty_days.total_tokens > windows.seven_days.total_tokens);
  const weeklyHistory = result(command({ command: "weekly_usage_history" }));
  assert.ok(weeklyHistory.samples.length >= 48);
  assert.ok(weeklyHistory.samples.every((sample) => sample.remaining_percent >= 0));
  assert.equal(status.managed_services.codex_gui.stdio_app_server_count, 0);
  assert.equal(status.managed_services.app_server.status.running, true);
  assert.equal(status.managed_services.whisper.fallback, true);
  assert.equal(status.managed_services.whisper.simplify_chinese, false);
  assert.equal(status.managed_services.desktop_interposition.max_frame_bytes, 67_108_864);
  assert.equal(status.capabilities.audio_transcription.enabled, true);
  assert.equal(status.capabilities.audio_transcription.backend, "demo_wasm");
  assert.equal(status.runtime_resources.session_cache.message_capacity, 10);
  assert.ok(status.runtime_resources.memory.peak_rss_bytes > 0);

  const before = result(
    command({ command: "messages", thread_id: "demo-thread-web-ui", limit: 30 }),
  );
  const completedTurn = before.messages.find((message) => message.id === "demo-assistant-4");
  assert.deepEqual(
    completedTurn.content.slice(-2).map((item) => item.kind),
    ["memory_citation", "turn_usage"],
  );
  assert.equal(completedTurn.content.at(-1).total_tokens, 12480);
  const deferred = before.messages.find((message) => message.id === "demo-assistant-1");
  assert.equal(deferred.deferred, true);
  assert.deepEqual(deferred.content, []);
  assert.deepEqual(deferred.tools, []);
  const hydrated = result(
    command({
      command: "turn_messages",
      thread_id: "demo-thread-web-ui",
      turn_id: "demo-turn-seed-1",
    }),
  );
  assert.equal(hydrated.messages[1].content[0].kind, "text");
  assert.equal(hydrated.messages[1].tools[0].name, "exec_command");
  assert.equal(
    result(
      command({
        command: "send",
        thread_id: "demo-thread-web-ui",
        text: "WASM regression",
      }),
    ).status,
    "queued",
  );
  for (let poll = 0; poll < 3; poll += 1) result(command({ command: "pending_messages" }));

  const active = result(command({ command: "thread_activity", thread_id: "demo-thread-web-ui" }));
  assert.equal(active.activity.active_turn_id, "demo-turn-processing");
  assert.equal(
    shouldOfferStop({
      activeTurnId: active.activity.active_turn_id,
      inputFocused: false,
      submitting: false,
      interrupting: false,
    }),
    true,
  );
  assert.equal(
    shouldOfferStop({
      activeTurnId: active.activity.active_turn_id,
      inputFocused: true,
      submitting: false,
      interrupting: false,
    }),
    true,
  );
  const refreshed = result(
    command({ command: "messages", thread_id: "demo-thread-web-ui", limit: 30 }),
  );
  assert.equal(refreshed.page.total, before.page.total + 1);
  assert.equal(refreshed.messages.at(-1).content[0].text, "WASM regression");

  const queuedAfterStop = result(
    command({
      command: "send",
      thread_id: "demo-thread-web-ui",
      text: "Keep me queued after stopping",
    }),
  );

  assert.equal(
    result(command({ command: "interrupt", thread_id: "demo-thread-web-ui" })).status,
    "interrupted",
  );
  const preservedAfterStop = result(command({ command: "pending_messages" }));
  assert.equal(preservedAfterStop.messages.length, 1);
  assert.equal(preservedAfterStop.messages[0].id, queuedAfterStop.pending_id);
  assert.equal(preservedAfterStop.messages[0].status, "queued");
  const continuedAfterStop = result(
    command({
      command: "pending_message_start",
      thread_id: "demo-thread-web-ui",
      id: queuedAfterStop.pending_id,
    }),
  );
  assert.equal(continuedAfterStop.status, "accepted");
  const continuedMessages = result(
    command({ command: "messages", thread_id: "demo-thread-web-ui", limit: 30 }),
  );
  assert.equal(continuedMessages.messages.at(-1).content[0].text, "Keep me queued after stopping");
  assert.equal(
    result(command({ command: "interrupt", thread_id: "demo-thread-web-ui" })).status,
    "interrupted",
  );
  const inactive = result(command({ command: "thread_activity", thread_id: "demo-thread-web-ui" }));
  assert.equal(inactive.activity.active_turn_id, null);
  assert.equal(
    shouldOfferStop({
      activeTurnId: inactive.activity.active_turn_id,
      inputFocused: false,
      submitting: false,
      interrupting: false,
    }),
    false,
  );
});

test("live demo supports queued work, steer handoff, dynamic tools, and voice transcription", async () => {
  const command = await demoClient();
  result(
    command({
      command: "send",
      thread_id: "demo-thread-web-ui",
      text: "Fix the live demo code",
    }),
  );
  for (let poll = 0; poll < 3; poll += 1) result(command({ command: "pending_messages" }));

  const queued = result(
    command({
      command: "send",
      thread_id: "demo-thread-web-ui",
      text: "Summarize this next",
    }),
  );
  result(
    command({
      command: "steer",
      thread_id: "demo-thread-web-ui",
      text: "Keep the current answer concise",
    }),
  );
  result(command({ command: "pending_messages" }));
  const pending = result(command({ command: "pending_messages" }));
  assert.equal(pending.messages.length, 1);
  assert.equal(pending.messages[0].action, "queue");

  result(command({ command: "thread_activity", thread_id: "demo-thread-web-ui" }));
  result(command({ command: "thread_activity", thread_id: "demo-thread-web-ui" }));
  result(command({ command: "thread_activity", thread_id: "demo-thread-web-ui" }));
  const progress = result(
    command({ command: "messages", thread_id: "demo-thread-web-ui", limit: 30 }),
  );
  const toolMessage = progress.messages.findLast((message) => message.tools?.length);
  assert.equal(toolMessage.tools[0].name, "apply_patch");
  const detail = result(
    command({
      command: "tool_content",
      thread_id: "demo-thread-web-ui",
      message_index: toolMessage.message_index,
      tool_index: 0,
    }),
  );
  assert.equal(detail.tool.name, "apply_patch");
  assert.match(detail.display_input.title, /live demo state machine/i);

  const withdrawn = result(
    command({
      command: "pending_message_delete",
      thread_id: "demo-thread-web-ui",
      id: queued.pending_id,
    }),
  );
  assert.equal(withdrawn.queue_deleted, true);
  result(command({ command: "interrupt", thread_id: "demo-thread-web-ui" }));

  const beforeTranscription = result(
    command({ command: "messages", thread_id: "demo-thread-web-ui", limit: 30 }),
  ).messages.length;
  const transcription = result(
    command({
      command: "audio_transcribe",
      thread_id: "demo-thread-web-ui",
      audio: { data: "AAAAAA==", sample_rate: 24000, num_channels: 1, samples_per_channel: 2 },
    }),
  );
  assert.match(transcription.text, /summarize/i);
  assert.equal(
    result(command({ command: "messages", thread_id: "demo-thread-web-ui", limit: 30 })).messages
      .length,
    beforeTranscription,
  );
  result(
    command({
      command: "send",
      thread_id: "demo-thread-web-ui",
      text: transcription.text,
    }),
  );
  for (let poll = 0; poll < 3; poll += 1) result(command({ command: "pending_messages" }));
  for (let poll = 0; poll < 48; poll += 1) {
    const activity = result(
      command({ command: "thread_activity", thread_id: "demo-thread-web-ui" }),
    );
    if (!activity.activity.active_turn_id) break;
  }
  const completed = result(
    command({ command: "messages", thread_id: "demo-thread-web-ui", limit: 30 }),
  );
  const transcribedMessage = completed.messages.findLast((message) => message.role === "user");
  assert.match(transcribedMessage.content[0].text, /summarize/i);
});

test("submission ids remain idempotent across queue negotiation and rollout handoff", async () => {
  const command = await demoClient(),
    request = {
      command: "send",
      thread_id: "demo-thread-web-ui",
      text: "Run this exactly once",
      submission_id: "web-demo-idempotent-1",
    };
  const first = result(command(request));
  const negotiating = result(command(request));
  assert.equal(first.pending_id, request.submission_id);
  assert.equal(negotiating.replayed, true);
  assert.equal(result(command({ command: "pending_messages" })).messages[0].status, "queued");
  result(command({ command: "pending_messages" }));
  result(command({ command: "pending_messages" }));
  const applied = result(command(request));
  assert.equal(applied.replayed, true);
  assert.equal(applied.status, "applied");
  const messages = result(
    command({ command: "messages", thread_id: request.thread_id, limit: 30 }),
  ).messages.filter((message) => message.id === request.submission_id);
  assert.equal(messages.length, 1);
});

test("session hash routes to the requested demo session", async () => {
  const command = await demoClient();
  const hash = sessionHash("demo-thread-protocol");
  assert.equal(hash, "#session=demo-thread-protocol");
  const threadId = sessionIdFromHash(hash);
  assert.equal(threadId, "demo-thread-protocol");
  const page = result(command({ command: "messages", thread_id: threadId, limit: 1 }));
  assert.equal(page.thread.id, threadId);
  assert.equal(sessionIdFromHash("#demo-thread-protocol"), threadId);
  assert.equal(sessionIdFromHash("#unrelated=value"), null);
});

test("startup loads a routed session independently from project and pin discovery", async () => {
  const source = await readFile(mainScriptPath, "utf8"),
    initialFlow = source.slice(
      source.indexOf("async function loadInitialView"),
      source.indexOf("async function loadPins"),
    ),
    projectsFlow = source.slice(
      source.indexOf("async function loadProjects"),
      source.indexOf("async function loadInitialView"),
    );
  assert.match(initialFlow, /const sessionRequest = openSessionById/);
  assert.match(initialFlow, /projectsRequest = loadProjects\(\{ restoreSession: false \}\)/);
  assert.ok(initialFlow.indexOf("sessionRequest") < initialFlow.indexOf("await projectsRequest"));
  assert.doesNotMatch(projectsFlow, /Promise\.all\(\[[\s\S]*loadPins\(\)/);
  assert.match(projectsFlow, /void loadPins\(\)\.then/);
});

test("an empty hash restores the last opened session", () => {
  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) || null,
    setItem: (key, value) => values.set(key, value),
  };
  assert.equal(sessionIdFromHash(""), null);
  assert.equal(storedSessionId(storage), null);
  rememberSessionId(storage, "demo-thread-protocol");
  assert.equal(values.get(LAST_SESSION_STORAGE_KEY), "demo-thread-protocol");
  assert.equal(storedSessionId(storage), "demo-thread-protocol");
});

test("expanded project folders persist as a bounded browser preference", () => {
  const values = new Map(),
    storage = {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
    };
  assert.equal(storedExpandedProjects(storage), null);
  persistExpandedProjects(storage, new Set(["/workspace/one", "/workspace/two"]));
  assert.deepEqual([...storedExpandedProjects(storage)], ["/workspace/one", "/workspace/two"]);
  assert.equal(values.has(EXPANDED_PROJECTS_STORAGE_KEY), true);
});

test("file diffs define distinct light and dark theme palettes", async () => {
  const stylesheet = await readFile(stylesheetPath, "utf8");
  assert.match(stylesheet, /:root\s*\{[^}]*--diff-surface:\s*#191c19/s);
  assert.match(stylesheet, /html\[data-theme="light"\]\s*\{[^}]*--diff-surface:\s*#fff/s);
  assert.match(stylesheet, /\.diff-line\.add\s*\{[^}]*var\(--diff-add-bg\)/s);
  assert.match(stylesheet, /\.diff-line\.delete\s*\{[^}]*var\(--diff-delete-bg\)/s);
  assert.match(stylesheet, /\.composer-shell\s*\{[^}]*grid-template-columns: minmax\(0, 1fr\)/s);
});

test("session run snapshots preserve active, completed, and failed indicators", async () => {
  const stylesheet = await readFile(stylesheetPath, "utf8");
  const source = await readFile(mainScriptPath, "utf8");
  assert.match(source, /event\.thread_states/);
  assert.match(source, /completedTurnRunState\(params\.turn\)/);
  assert.match(source, /thread-run-state \$\{runState\}/);
  assert.match(
    stylesheet,
    /\.thread-run-state\.active\s*\{[^}]*animation:\s*thread-running-breathe 1\.8s ease-in-out infinite;/s,
  );
  assert.match(stylesheet, /@keyframes thread-running-breathe/);
  assert.match(
    stylesheet,
    /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.thread-run-state\.active\s*\{[^}]*animation:\s*none;/s,
  );
  assert.match(stylesheet, /\.thread-run-state\.completed::before\s*\{[^}]*content:\s*"✓"/s);
  assert.match(stylesheet, /\.thread-run-state\.cancelled,[\s\S]*?background:\s*var\(--danger\)/);
});

test("task overview uses the demo server's latest input and final response", async () => {
  const command = await demoClient();
  const messages = result(
    command({ command: "messages", thread_id: "demo-thread-web-ui", limit: 20 }),
  );
  const activity = result(command({ command: "thread_activity", thread_id: "demo-thread-web-ui" }));
  const overview = taskOverview(messages, activity);
  assert.match(overview.userText, /latest steer card/);
  assert.match(overview.assistantText, /steer cards stack/);
  assert.equal(overview.latestTool, null);
  assert.equal(overview.thread.id, "demo-thread-web-ui");

  const index = await readFile(indexPath, "utf8");
  const source = await readFile(mainScriptPath, "utf8");
  const stylesheet = await readFile(stylesheetPath, "utf8");
  assert.match(index, /id="tasksBtn"/);
  assert.match(index, /id="tasksDialog"[\s\S]*?id="tasksList"/);
  assert.match(source, /limit: 20/);
  assert.match(source, /scheduleTasksFallback\(\)/);
  assert.match(source, /state\.eventStreamConnected \? 15_000 : 5000/);
  assert.doesNotMatch(source, /setInterval\(\(\) => refreshTaskOverviews\(\)/);
  assert.match(source, /message \$\{className\} task-message/);
  assert.doesNotMatch(source, /task-message-label/);
  assert.match(source, /text\.length > 360 \|\| text\.split\("\\n"\)\.length > 8/);
  assert.match(stylesheet, /\.task-message\.collapsible:not\(\.expanded\) \.message-body/);
  const taskEntryStyle = stylesheet.match(/\.task-entry\s*\{[^}]*\}/s)?.[0] || "";
  assert.doesNotMatch(taskEntryStyle, /border|background/);
});

test("task overview fallback runs only while its panel is visible", async () => {
  const source = await readFile(mainScriptPath, "utf8"),
    fallbackSource = source.slice(
      source.indexOf("function scheduleTasksFallback()"),
      source.indexOf("async function refreshTaskOverviews("),
    ),
    timers = new Map(),
    state = { tasksOpen: false, eventStreamConnected: true },
    document = { hidden: false };
  let nextTimer = 0;
  const context = {
    state,
    document,
    setTimeout: (callback, delay) => {
      const id = ++nextTimer;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
  };
  runInNewContext(
    `let tasksFallbackTimer = null;\n${fallbackSource}\nglobalThis.scheduleFallback = scheduleTasksFallback;`,
    context,
  );
  context.scheduleFallback();
  assert.equal(timers.size, 0);
  state.tasksOpen = true;
  context.scheduleFallback();
  assert.equal([...timers.values()][0].delay, 15_000);
  state.eventStreamConnected = false;
  context.scheduleFallback();
  assert.equal([...timers.values()][0].delay, 5000);
  document.hidden = true;
  context.scheduleFallback();
  assert.equal(timers.size, 0);
});

test("mobile composer stays out of the message grid and catches its own pointer input", async () => {
  const index = await readFile(indexPath, "utf8");
  const stylesheet = await readFile(stylesheetPath, "utf8");
  const source = await readFile(mainScriptPath, "utf8");
  const mobile = stylesheet.slice(stylesheet.indexOf("@media (max-width: 800px)"));
  assert.match(index, /interactive-widget=resizes-content/);
  assert.match(mobile, /\.composer\s*\{[^}]*position:\s*fixed;/s);
  assert.match(source, /function syncComposerPortal\(\)/);
  assert.match(source, /document\.body\.insertBefore\(composer, document\.body\.firstChild\)/);
  assert.match(source, /composer\.inert = mainPanel\.inert/);
  assert.match(stylesheet, /html\.history-fullscreen > body > \.composer\s*\{[^}]*display:\s*none;/s);
  assert.doesNotMatch(mobile, /#messages\s*\{[^}]*grid-row:\s*2;/s);
  assert.doesNotMatch(mobile, /\.composer\s*\{[^}]*grid-row:\s*2;/s);
  assert.doesNotMatch(source, /textarea\.blur\(\)/);
  assert.match(source, /syncOutboxCompactLabel/);
  assert.doesNotMatch(mobile, /\.composer-shell[^\{]*\{[^}]*grid-template-areas:/s);
  assert.match(
    mobile,
    /\.composer-shell #stopBtn\s*\{[^}]*width:\s*clamp\(44px,[^;]*64px\);/s,
  );
  assert.match(mobile, /\.composer-shell #submitBtn\s*\{[^}]*width:\s*clamp\(44px,[^;]*64px\);/s);
  assert.match(mobile, /\.composer\s*\{[^}]*pointer-events:\s*auto;/s);
  assert.match(mobile, /\.composer-shell\s*\{[^}]*pointer-events:\s*auto;/s);
  assert.match(mobile, /\.composer-shell textarea,[\s\S]*?touch-action:\s*manipulation;/s);
  assert.match(
    mobile,
    /\.composer-shell textarea\s*\{[^}]*-webkit-appearance:\s*none;[^}]*min-height:\s*56px;[^}]*padding:\s*18px 7px;[^}]*font-family:\s*-apple-system,[^}]*font-size:\s*16px;[^}]*line-height:\s*20px;[^}]*zoom:\s*1;/s,
  );
  assert.match(
    mobile,
    /\.composer,[\s\S]*?\.composer-shell textarea\s*\{[^}]*transform:\s*none;[^}]*filter:\s*none;[^}]*perspective:\s*none;[^}]*will-change:\s*auto;/s,
  );
  assert.match(source, /function resizeComposerAfterViewportChange\(\)/);
  assert.match(mobile, /\.composer\s*\{[^}]*position:\s*fixed;/s);
  assert.doesNotMatch(source, /syncFocusedComposerViewport|composer-viewport-bottom/);
  assert.doesNotMatch(mobile, /\.composer\.viewport-anchored/);
  assert.doesNotMatch(
    source,
    /visualViewport\?\.addEventListener\("resize", resizeComposerTextarea/,
  );
  assert.doesNotMatch(stylesheet, /\.outbox-tray\.compact \.outbox-item:not\(:last-child\)/);
  assert.match(stylesheet, /\.outbox-tray\.compact > \.outbox-item\s*\{/);
  assert.match(stylesheet, /\.outbox-tray\.compact \.outbox-steer-action\s*\{[^}]*grid-area: 1 \/ 1/);
  assert.match(source, /recordPerformance\("messages_receive"/);
  assert.match(source, /recordPerformance\("messages_render"/);
  assert.match(source, /recordPerformance\("messages_visible"/);
});

test("shrinking the editor keeps the composing line visible without moving the selection", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const measure = { value: "", style: {}, get scrollHeight() {
    return this.value.split("\n").length * 20 + 36;
  } };
  const editor = {
    value: Array(26).fill("文本").join("\n"),
    closest: () => null, selectionDirection: "none", scrollTop: 335, offsetWidth: 320, style: { height: "202px" },
    get clientHeight() { return parseInt(this.style.height); },
    parentElement: { querySelector: () => measure },
  };
  editor.selectionStart = editor.selectionEnd = editor.value.length;
  const fit = runInNewContext(source.slice(source.indexOf("function fitComposerText("),
    source.indexOf("function resizeComposerTextarea()")) + "\nfitComposerText", {
    document: { activeElement: editor },
    getComputedStyle: () => ({ lineHeight: "20px", paddingBottom: "18px", paddingTop: "18px" }),
  });
  fit(editor, 56, 127);
  assert.ok(538 <= editor.scrollTop + editor.clientHeight);
  assert.equal(editor.selectionEnd, editor.value.length);
  editor.selectionStart = editor.selectionEnd = 8;
  fit(editor, 56, 100);
  assert.ok(editor.scrollTop <= 58 && editor.scrollTop + editor.clientHeight >= 78);
  assert.equal(editor.selectionEnd, 8);
});

test("mobile composer follows the visible keyboard edge only while editing", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const handlers = source.slice(source.indexOf("let composerKeyboardInset"), source.indexOf("function syncComposerPortal"));
  const textarea = {}, temporaryText = {}, timers = new Map(), viewport = { height: 844, offsetTop: 0, scale: 1 };
  let nativeDockBottom = 844, inset = 0, frame = null, documentTop = -600;
  viewport.pageTop = 600;
  const context = {
    window: { visualViewport: viewport },
    document: { activeElement: textarea, documentElement: { clientHeight: 844, getBoundingClientRect: () => ({ top: documentTop }) } },
    mobileComposerMedia: { matches: true }, standaloneTouchApp: true,
    resizeComposerAfterViewportChange() {},
    $: (id) => id === "messageText" ? textarea : temporaryText,
    setTimeout(fn, ms) { timers.set(ms, fn); return ms; },
    clearTimeout(id) { timers.delete(id); },
    composer: {
      getBoundingClientRect: () => ({ bottom: nativeDockBottom - inset }),
      style: {
        setProperty(name, value) { assert.equal(name, "--composer-keyboard-inset"); inset = parseInt(value); },
        removeProperty() { inset = 0; },
      },
    },
    requestAnimationFrame(callback) { assert.equal(frame, null); frame = callback; return 1; },
    syncQuestionBottom() {},
  };
  const classes = () => {
    const set = new Set();
    return { contains: name => set.has(name), remove: name => set.delete(name),
      toggle: (name, on) => on ? set.add(name) : set.delete(name) };
  };
  context.navigator = { standalone: true };
  context.window.innerWidth = 390;
  context.composer.classList = classes();
  textarea.getBoundingClientRect = () => ({ top: nativeDockBottom - inset - 132 });
  let tempInset = 0;
  context.temporaryComposer = {
    classList: classes(),
    getBoundingClientRect: () => ({ bottom: 844 - tempInset }),
    style: {
      setProperty(name, value) { tempInset = parseInt(value); },
      removeProperty() { tempInset = 0; },
    },
  };
  const [schedule, settle, touch] = runInNewContext(handlers + "\n[scheduleComposerViewportSync, settleComposerKeyboard, armKeyboardTouch]", context);
  function check(expected) {
    schedule();
    schedule();
    frame();
    frame = null;
    assert.equal(inset, expected);
  }
  check(0);
  viewport.height = 500;
  check(344);
  check(344);
  viewport.offsetTop = 80;
  viewport.pageTop = 680;
  check(264);
  // WebKit can pan client rects as well. The physical keyboard stays put.
  documentTop = -680;
  nativeDockBottom = 764;
  check(264);
  documentTop = -600;
  nativeDockBottom = 580; // Browser already lifted the dock.
  check(0);
  nativeDockBottom = 844;
  viewport.scale = 1.5;
  check(0);
  viewport.scale = 1;
  check(264);
  context.document.activeElement = null; // Blur before the keyboard animation finishes.
  check(0);
  context.document.activeElement = textarea;
  check(264);
  viewport.height = 844; viewport.offsetTop = 0; viewport.pageTop = 600; // Keyboard dismissed with focus retained.
  check(0);
  viewport.height = 500;
  context.document.documentElement.clientHeight = nativeDockBottom = 500;
  check(0);
  // The root already shrank but the fixed element did not. No second resize
  // event accompanies the final keyboard geometry in this sequence.
  nativeDockBottom = 844;
  viewport.height = 844;
  settle();
  frame(); frame = null;
  viewport.height = 490;
  timers.get(450)();
  frame(); frame = null;
  assert.equal(inset, 354);
  context.mobileComposerMedia.matches = false; // Installed app in landscape.
  check(354);
  context.document.activeElement = temporaryText;
  check(0);
  assert.equal(tempInset, 354);
  context.document.activeElement = null;
  settle();
  frame(); frame = null;
  assert.equal(tempInset, 0);
  assert.equal(timers.size, 0);
  context.document.activeElement = textarea;
  context.standaloneTouchApp = false;
  check(0);
  context.standaloneTouchApp = true;
  nativeDockBottom = viewport.height = 844;
  touch({ pointerType: "touch", currentTarget: textarea });
  timers.get(450)(); frame(); frame = null;
  assert.equal(context.composer.classList.contains("keyboard-fallback"), true);
  assert.equal(textarea.getBoundingClientRect().top, 52);
  viewport.height = 490;
  check(354);
  assert.equal(context.composer.classList.contains("keyboard-fallback"), false);
  viewport.height = 844;
  check(0);
});

test("chat history header toggles a composer-free full-screen reading mode", async () => {
  const [index, stylesheet, source] = await Promise.all([
    readFile(indexPath, "utf8"),
    readFile(stylesheetPath, "utf8"),
    readFile(mainScriptPath, "utf8"),
  ]);
  assert.match(index, /id="historyFullscreenBtn"/);
  assert.match(index, /data-i18n-aria-label="enterHistoryFullscreen"/);
  assert.match(index, /aria-pressed="false"/);
  assert.match(stylesheet, /main\.history-fullscreen \.composer\s*\{[^}]*display:\s*none;/s);
  assert.match(stylesheet, /main\.history-fullscreen #messages\s*\{[^}]*padding-bottom:\s*24px;/s);
  assert.match(source, /function setHistoryFullscreen\(fullscreen\)/);
  assert.match(source, /classList\.toggle\("history-fullscreen", fullscreen\)/);
  assert.match(source, /setAttribute\("aria-pressed", String\(fullscreen\)\)/);
  assert.match(source, /else if \(isHistoryFullscreen\(\)\) setHistoryFullscreen\(false\)/);
});

test("browser performance samples use the bounded demo protocol", async () => {
  const command = await demoClient();
  const response = result(
    command({
      command: "client_performance",
      samples: [
        {
          metric: "messages_visible",
          count: 2,
          total_ms: 42,
          max_ms: 30,
          total_bytes: 2048,
        },
      ],
    }),
  );
  assert.equal(response.recorded, true);
  const api = await readFile(new URL("../src/api.js", import.meta.url), "utf8");
  assert.match(api, /performanceBuckets\.set\(metric, bucket\);\s*schedulePerformanceFlush\(\)/);
  assert.doesNotMatch(api, /setInterval\(\(\) => flushPerformance\(\)/);
});

test("performance reporting sleeps when there are no samples or the tab is hidden", async () => {
  const source = await readFile(new URL("../src/api.js", import.meta.url), "utf8"),
    performanceSource = [
      source.slice(
        source.indexOf("const performanceBuckets = new Map();"),
        source.indexOf("export async function uploadComposerFile("),
      ),
      source.slice(
        source.indexOf("export function recordPerformance("),
        source.indexOf("export async function command("),
      ),
    ]
      .join("\n")
      .replaceAll("export async function", "async function")
      .replaceAll("export function", "function"),
    timers = new Map(),
    listeners = new Map(),
    requests = [];
  let timerId = 0;
  const context = {
    Map,
    Number,
    Math,
    document: {
      hidden: false,
      addEventListener: (name, listener) => listeners.set(name, listener),
    },
    window: {
      setTimeout: (callback) => {
        const id = ++timerId;
        timers.set(id, callback);
        return id;
      },
      clearTimeout: (id) => timers.delete(id),
    },
    command: async (request) => requests.push(request),
  };
  runInNewContext(
    `${performanceSource}\nglobalThis.recordPerformance = recordPerformance;`,
    context,
  );
  assert.equal(timers.size, 0);
  context.recordPerformance("messages_render", 4);
  assert.equal(timers.size, 1);
  const flush = [...timers.values()][0];
  timers.clear();
  flush();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests.length, 1);
  assert.equal(timers.size, 0);
  context.document.hidden = true;
  context.recordPerformance("messages_render", 3);
  assert.equal(timers.size, 0);
  context.document.hidden = false;
  listeners.get("visibilitychange")();
  assert.equal(timers.size, 1);
});

test("steer messages use a distinct bean-green outbox palette", async () => {
  const stylesheet = await readFile(stylesheetPath, "utf8");
  const source = await readFile(mainScriptPath, "utf8");
  assert.match(source, /entry\.action === "steer" \? " steer" : ""/);
  assert.match(stylesheet, /--steer-bg:\s*#263d2d/);
  assert.match(stylesheet, /html\[data-theme="light"\][\s\S]*--steer-bg:\s*#deeddd/);
  assert.match(stylesheet, /\.outbox-item\.steer \.message-body\s*\{[^}]*var\(--steer-bg\)/s);
});

test("mobile right swipe opens Tasks without opening the session drawer", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const gesture = source.match(
    /bindSwipe\(document\.querySelector\("main"\), 1, \(\) => \{[\s\S]*?\n\}\);/,
  )?.[0];
  assert.ok(gesture);
  assert.match(gesture, /openTasksDialog\(\)/);
  assert.doesNotMatch(gesture, /sidebar"\)\.classList\.add\("open"\)/);
});

test("mobile session rows reveal a direct archive action with a right swipe", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const stylesheet = await readFile(stylesheetPath, "utf8");
  const translations = await readFile(new URL("../src/i18n.js", import.meta.url), "utf8");
  assert.match(source, /const THREAD_ARCHIVE_SWIPE_WIDTH = 76/);
  assert.match(source, /gesture\.startOffset \+ dx/);
  assert.match(source, /gesture\.offset >= THREAD_ARCHIVE_SWIPE_WIDTH \* 0\.45/);
  assert.match(
    source,
    /if \(performance\.now\(\) < suppressOpenUntil\) \{[\s\S]*?event\.stopPropagation\(\);[\s\S]*?return;[\s\S]*?if \(!row\.classList\.contains\("swipe-open"\)\) return;/,
  );
  assert.match(source, /archive\.className = "thread-archive-action"/);
  assert.match(source, /run\(\(\) => archiveThread\(thread\)\)/);
  assert.match(source, /async function archiveThread\(thread, \{ confirm = false \} = \{\}\)/);
  assert.match(source, /command\(\{ command: "thread_archive", thread_id: threadId \}, false\)/);
  assert.match(
    stylesheet,
    /@media \(max-width: 800px\)[\s\S]*?\.thread-archive-action\s*\{[\s\S]*?width: 76px;/,
  );
  assert.match(stylesheet, /translate3d\(var\(--thread-swipe-offset, 0px\), 0, 0\)/);
  assert.match(translations, /archiveSession: "归档"/);
  const gesture = source.slice(
    source.indexOf("function bindThreadArchiveSwipe"),
    source.indexOf("function threadRow"),
  );
  const touchStart = gesture.slice(gesture.indexOf('"touchstart"'), gesture.indexOf('"touchmove"'));
  assert.doesNotMatch(touchStart, /closeThreadArchiveSwipe\(/);
  assert.match(
    gesture,
    /Math\.abs\(dy\) > 10[\s\S]*?closeThreadArchiveSwipe\(null, \{ immediate: true \}\)/,
  );
  assert.match(
    source,
    /\$\("projects"\)\.addEventListener\([\s\S]*?"scroll",[\s\S]*?closeThreadArchiveSwipe\(null, \{ immediate: true \}\)/,
  );
  assert.match(
    stylesheet,
    /\.thread-archive-action\s*\{[\s\S]*?visibility: hidden;[\s\S]*?pointer-events: none;/,
  );
  assert.match(
    stylesheet,
    /\.thread-row\.swipe-dragging \.thread-archive-action,[\s\S]*?\.thread-row\.swipe-open \.thread-archive-action\s*\{\s*visibility: visible;/,
  );
});

test("archiving the open session clears its timeline and route before refreshing projects", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const declaration = source.slice(
    source.indexOf("function clearArchivedCurrentThread(threadId)"),
    source.indexOf(
      "async function archiveThread(thread",
      source.indexOf("function clearArchivedCurrentThread(threadId)"),
    ),
  );
  const storage = new Map([["codex-bridge.last-session.v1", "archived-thread"]]);
  const elements = new Map();
  let timelineCleared = false;
  let sidebarOpened = false;
  const state = {
    current: { id: "archived-thread" },
    openToken: 1,
    pending: [],
    attachmentDrafts: new Map(),
    referenceDrafts: new Map(),
  };
  const window = {
    localStorage: {
      getItem: (key) => storage.get(key) ?? null,
      removeItem: (key) => storage.delete(key),
    },
    location: { hash: "#session=archived-thread", pathname: "/", search: "" },
    history: {
      replaceState() {
        window.location.hash = "";
      },
    },
  };
  const noOp = () => {};
  const context = {
    state,
    window,
    tr: () => "Choose a session",
    matchMedia: () => ({ matches: true }),
    $: (id) => {
      if (!elements.has(id))
        elements.set(id, {
          value: "draft",
          textContent: "",
          classList: {
            add: () => {
              sidebarOpened = true;
            },
          },
        });
      return elements.get(id);
    },
    sessionIdFromHash: (hash) => new URLSearchParams(hash.slice(1)).get("session"),
    closeFilePreview: noOp,
    forgetSessionId: (localStorage, id) => {
      if (localStorage.getItem("codex-bridge.last-session.v1") === id)
        localStorage.removeItem("codex-bridge.last-session.v1");
    },
    clearCurrentSessionMessageCaches: noOp,
    clearTurnError: noOp,
    applyThreadWriterLock: noOp,
    renderGoalPanel: noOp,
    clearMessageTimeline: () => {
      timelineCleared = true;
    },
    renderComposerAttachments: noOp,
    renderComposerReference: noOp,
    resizeComposerTextarea: noOp,
    renderPending: () => {
      assert.equal(timelineCleared, true);
      assert.equal(state.current, null);
    },
    renderThreadStatistics: noOp,
    renderRepairHint: noOp,
    renderAsyncQuestion: noOp,
    renderTurnError: noOp,
    showActivity: noOp,
    closePanels: noOp,
    syncScrim: noOp,
  };
  runInNewContext(`${declaration}\nclearArchivedCurrentThread("archived-thread")`, context);
  assert.equal(state.openToken, 2);
  assert.equal(storage.size, 0);
  assert.equal(window.location.hash, "");
  assert.equal(elements.get("messageText").value, "");
  assert.equal(sidebarOpened, true);
  assert.match(
    source.slice(source.indexOf("async function archiveThread(thread")),
    /clearArchivedCurrentThread\(threadId\);\s*await loadProjects\(\{ restoreSession: false \}\)/,
  );
});

test("composer accepts files and clipboard images while voice stays transcribed", async () => {
  const index = await readFile(indexPath, "utf8");
  const source = await readFile(mainScriptPath, "utf8");
  assert.match(index, /id="fileInput"[\s\S]*?type="file"[\s\S]*?multiple/);
  assert.match(source, /richClipboardParts\(clipboard\?\.getData\("text\/html"\), plain\)/);
  assert.match(source, /uploadComposerFile\(file,/);
  assert.match(index, /id="audioInput"[^>]*accept="audio\/\*"[^>]*capture/);
  assert.match(source, /attachments = state\.composerAttachments\.map/);
  assert.match(source, /submission_id: submissionId/);
  assert.match(source, /source: "web_optimistic"/);
  assert.match(source, /new MediaRecorder/);
  assert.match(source, /async function pcmAudio\(blob, tailSilence = true\)/);
  assert.match(source, /session\.pendingAudio\.set\(utterance, \{ revision, combined \}\)/);
  assert.match(source, /if \(session\.requestRunning\) return/);
  assert.match(source, /command: "audio_transcribe"/);
  assert.match(source, /insertTranscription\(result\.text \|\| ""\)/);
  assert.match(source, /state\.serverCapabilities = event\.capabilities/);
  assert.match(source, /method === "account\/updated"/);
  assert.match(source, /button\.classList\.toggle\("unavailable", unavailable\)/);
  assert.match(source, /window\.isSecureContext/);
  assert.match(source, /browserMicrophoneAvailable: browserAudioAvailable\(\)/);
  assert.match(source, /state\.runtimeResources = event\.runtime_resources/);
  assert.match(source, /tr\("cacheSummary"/);
  assert.match(source, /session\.message_entries/);
  assert.match(source, /session\.rollout_bytes/);
  assert.match(index, /<details class="runtime-architecture-disclosure">/);
  assert.match(index, /id="resourceStatus"/);
  assert.doesNotMatch(source, /type: "audio",\s*url/);
  assert.match(source, /if \(item\.content\) \{[\s\S]*?appendContextValue/);
  const stylesheet = await readFile(stylesheetPath, "utf8");
  assert.match(
    stylesheet,
    /\.composer-actions button\.unavailable::after\s*\{[^}]*content:\s*"×"/s,
  );
});

test("rich clipboard separates text and an embedded image without a file item", async () => {
  const source = "data:image/png;base64,aGVsbG8=";
  const parsed = richClipboardParts(
    `<p>Review this <img src="${source}"></p>`,
    `Review this ${source}`,
    () => ({
      querySelectorAll: () => [{ getAttribute: () => source }],
      body: { textContent: "Review this" },
    }),
  );
  assert.deepEqual(parsed, { hasImages: true, imageSources: [source], text: "Review this" });
  assert.deepEqual(pastedFiles({ items: [], files: [] }), []);
  const file = await imageFileFromSource(
    source,
    async () => new Response(new Blob(["image bytes"], { type: "image/png" })),
  );
  assert.equal(file.type, "image/png");
  assert.equal(await file.text(), "image bytes");
  const fallback = await readClipboardImage(async () => [
    { types: ["image/png"], getType: async () => new Blob(["clipboard"], { type: "image/png" }) },
  ]);
  assert.equal(await fallback.text(), "clipboard");
});

test("tool output images open in a zoomable viewer", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const stylesheet = await readFile(stylesheetPath, "utf8");
  assert.match(source, /function makeInspectableImage\(img\)/);
  assert.match(source, /parent\.appendChild\(makeInspectableImage\(img\)\)/);
  assert.match(source, /requestFilePreview\(threadId, tool\.image_path, \{/);
  assert.match(source, /message_index: tool\.message_index/);
  assert.match(source, /frame\.replaceChildren\(makeInspectableImage\(img\)\)/);
  assert.match(source, /function openImageViewer\(source, alt = "", trigger = null\)/);
  assert.match(source, /stage\.onwheel/);
  assert.match(source, /gesture\?\.kind === "pinch"/);
  assert.match(source, /stage\.ondblclick/);
  assert.match(source, /function lockPageZoomForImageViewer\(\)/);
  assert.match(source, /function restorePageZoomAfterImageViewer\(\)/);
  assert.match(source, /content\.push\("maximum-scale=1", "user-scalable=no"\)/);
  assert.match(source, /\["gesturestart", "gesturechange", "gestureend"\]/);
  assert.match(source, /if \(event\.ctrlKey\) event\.preventDefault\(\)/);
  assert.match(source, /gesture\.pointerType !== "mouse"/);
  assert.match(source, /imageViewer\.suppressDoubleClickUntil = now \+ 500/);
  assert.match(source, /stage\.onlostpointercapture = endPointer/);
  assert.match(
    source,
    /document\.addEventListener\(eventName, preventPageGestureWhileViewingImage/,
  );
  assert.match(source, /event\.touches\?\.length > 1/);
  assert.match(source, /restorePageZoomAfterImageViewer\(\)/);
  assert.match(stylesheet, /body\.image-viewer-open\s*\{[^}]*touch-action:\s*none;/s);
  assert.match(stylesheet, /\.image-viewer\s*\{[^}]*touch-action:\s*none;/s);
  assert.match(stylesheet, /\.image-viewer-stage\s*\{[^}]*touch-action:\s*none;/s);
  assert.match(stylesheet, /\.inspectable-image\s*\{[^}]*cursor:\s*zoom-in;/s);
  assert.match(stylesheet, /\.tool-image-preview\s*\{[^}]*height:\s*clamp\(/s);
  assert.doesNotMatch(source, /group\.open = hasImage/);
  assert.doesNotMatch(source, /detail\.open = Boolean\(tool\.has_image\)/);
  assert.doesNotMatch(source, /hasToolImage|imageToolNodes/);
  assert.match(source, /if \(hasImage\) summary\.appendChild\(toolImageIndicator\(\)\)/);
  assert.match(source, /if \(tool\.has_image\) head\.appendChild\(toolImageIndicator\(\)\)/);
  assert.match(stylesheet, /\.tool-image-indicator svg\s*\{/);
});

test("long images scroll at width fit and retain the viewed point while zooming", () => {
  assert.equal(imageNeedsVerticalScroll(1000, 4000, 400, 700), true);
  assert.equal(imageNeedsVerticalScroll(1600, 900, 400, 700), false);
  assert.equal(scrollAfterScale(1200, 350, 2), 2750);
  assert.equal(scrollAfterScale(2750, 350, 0.5), 1200);
  assert.equal(scrollAfterScale(0, 350, 0.25), 0);
});

test("image viewer starts at the selected gallery image and keeps the gallery order", () => {
  const buttons = ["one.png", "two.png", "three.png"].map((src, index) => ({
    dataset: { fullSource: src },
    querySelector: () => ({ src: `thumb-${src}` }),
    getAttribute: (name) =>
      name === "aria-label" ? `Image ${index + 1}` : index === 1 ? "true" : "false",
  }));
  const gallery = { querySelectorAll: () => buttons };
  const trigger = { closest: (selector) => selector === ".tool-image-preview-list" && gallery };
  assert.deepEqual(imageViewerItemsForTrigger(trigger, "two.png", "current"), {
    items: [
      { source: "one.png", alt: "Image 1" },
      { source: "two.png", alt: "Image 2" },
      { source: "three.png", alt: "Image 3" },
    ],
    index: 1,
  });
  const deferred = () => Promise.resolve("full-four.png");
  buttons.push({
    dataset: {},
    loadFullImage: deferred,
    querySelector: () => null,
    getAttribute: () => "Image 4",
  });
  const items = imageViewerItemsForTrigger(trigger, "two.png", "current").items;
  assert.equal(items.length, 4);
  assert.equal(items[3].source, null);
  assert.equal(items[3].load, deferred);
});

test("gallery image identity survives tool progress and appended images", () => {
  assert.equal(
    toolImageGalleryItemKey({ call_id: "call-1", status: "running", bytes: 0 }),
    toolImageGalleryItemKey({ call_id: "call-1", status: "completed", bytes: 2048 }),
  );
  assert.equal(
    toolImageGalleryItemKey({ image_path: "/example/image.png" }),
    "file:/example/image.png",
  );
  assert.notEqual(
    toolImageGalleryItemKey({ call_id: "call-1" }),
    toolImageGalleryItemKey({ call_id: "call-2" }),
  );
});

test("approval modes are scoped to one session and exclude manual review", async () => {
  const command = await demoClient();
  const set = (thread_id, mode) => command({ command: "thread_approval_mode", thread_id, mode });
  assert.equal(result(set("a")).mode, "auto_review");
  assert.equal(result(set("a", "full_access")).mode, "full_access");
  assert.equal(result(set("a")).mode, "full_access");
  assert.equal(result(set("b")).mode, "auto_review");
  assert.ok(set("a", "manual").error);
  assert.equal(result(set("a", "auto_review")).mode, "auto_review");
});

test("switching delivery mode preserves editing focus without opening the keyboard", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const textarea = { focus: () => assert.fail("toolbar requested the keyboard") };
  const toggle = { dataset: {}, setAttribute() {} }, mode = { value: "steer" }, deliveryMenu = { hidden: true, children: [] };
  const storage = new Map();
  let pointerDown;
  const toolbar = {
    parentElement: { querySelector: () => textarea },
    addEventListener(name, callback) { if (name === "pointerdown") pointerDown = callback; },
  };
  const context = {
    document: { activeElement: null, querySelectorAll: () => [toolbar], addEventListener() {} },
    state: {},
    tr: key => key === "followUp" ? "Steer" : "Queue",
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    $: (id) => ({ sendMode: mode, sendModeToggle: toggle, deliveryMenu })[id],
    syncSubmitAction() {},
  };
  runInNewContext(source.slice(source.indexOf("for (const toolbar of"), source.indexOf("function pasteComposerText")), context);
  const setup = source.slice(source.indexOf("try { state.keepTask ="), source.indexOf("function usesDocumentMessageScroll"));
  runInNewContext(setup, context);
  context.setSendMode("steer", true);
  assert.equal(toggle.textContent, "Steer!");
  runInNewContext(source.slice(source.indexOf("function toggleSendMode("), source.indexOf('$("submitBtn").onclick =', source.indexOf("function toggleSendMode("))), context);
  for (const editing of [false, true]) {
    context.document.activeElement = editing ? textarea : null;
    let prevented = false;
    pointerDown({ button: 0, preventDefault() { prevented = true; } });
    toggle.onclick();
    assert.equal(deliveryMenu.hidden, false);
    const choose = (mode) => deliveryMenu.onclick({target: {closest: () => ({dataset: {mode}})}});
    choose(editing ? "steer" : "send");
    assert.equal(deliveryMenu.hidden, true);
    assert.equal(toggle.textContent, editing ? "Steer" : "Queue");
    runInNewContext(setup, context);
    assert.equal(context.state.keepTask, !editing);
    if (editing) {
      toggle.onclick();
      choose("keep");
      assert.equal(context.state.keepTask, true);
    }
    assert.equal(prevented, editing);
    assert.equal(mode.value, editing ? "steer" : "send");
  }
});

test("expanded folders preload summaries and composer focus stays inside its input shell", async () => {
  const command = await demoClient();
  const projects = result(command({ command: "projects", include_archived: false })).projects;
  const chats = projects.find((project) => project.kind === "chats");
  assert.ok(chats);
  assert.equal(chats.path, "codex-bridge://chats");
  assert.equal(
    result(
      command({
        command: "project_threads",
        project_path: chats.path,
        include_archived: false,
      }),
    ).threads[0].id,
    "demo-thread-protocol",
  );
  const source = await readFile(mainScriptPath, "utf8");
  assert.match(source, /storedExpandedProjects\(window\.localStorage\)/);
  assert.match(source, /preloadExpandedProjectThreads\(\)/);
  assert.match(source, /Promise\.allSettled\(Array\.from\(\{ length: Math\.min\(3,/);
  assert.match(source, /\$\("sendModeToggle"\)\.onclick = \(\) => toggleSendMode/);
  assert.match(source, /\$\("submitBtn"\)\.onclick = \(\) =>\s*run/);
  assert.match(source, /\$\("stopBtn"\)\.onclick = \(\) => run/);
  assert.doesNotMatch(source, /pointerAction/);
  assert.doesNotMatch(source, /composerShell\.addEventListener\(\s*"pointerdown"/);
  assert.doesNotMatch(source, /keepComposerTextFocus/);
  assert.match(source, /querySelectorAll\("\.composer-toolbar"\)/);
  assert.match(source, /p\.kind === "chats" \? tr\("chats"\) : p\.name/);
  assert.match(source, /option\.textContent = tr\("chatsWithoutProject"\)/);
  assert.match(source, /project_path: project\.kind === "chats" \? null : project\.path/);
  assert.match(source, /\$\("createWorktreeBtn"\)\.hidden = isChat/);
  const stylesheet = await readFile(stylesheetPath, "utf8");
  assert.match(
    stylesheet,
    /@media \(max-width: 800px\)[\s\S]*?\.composer \{[\s\S]*?pointer-events: auto;/,
  );
  assert.match(
    stylesheet,
    /@media \(max-width: 800px\)[\s\S]*?\.composer-shell \{[\s\S]*?pointer-events: auto;/,
  );
});

test("structured command actions stay separate and preserve multiline commands", async () => {
  const command = await demoClient();
  const page = result(command({ command: "messages", thread_id: "demo-thread-web-ui", limit: 30 }));
  assert.equal(page.messages[1].deferred_tool_count, 1);
  const turn = result(
      command({
        command: "turn_messages",
        thread_id: "demo-thread-web-ui",
        turn_id: "demo-turn-seed-1",
      }),
    ),
    summary = turn.messages[1].tools[0];
  assert.equal(summary.command_action_count, 2);
  assert.equal(summary.command_actions_parallel, false);
  const detail = result(
    command({
      command: "tool_content",
      thread_id: "demo-thread-web-ui",
      message_index: 1,
      tool_index: 0,
    }),
  );
  assert.equal(detail.display_input.commandActions.length, 2);
  assert.match(detail.display_input.commandActions[0].command, /\n  -p codex-bridge-demo$/);
  const source = await readFile(mainScriptPath, "utf8");
  assert.match(source, /function appendCommandActions/);
  assert.match(source, /action\?\.command \|\| toolValueText\(action\)/);
});

test("local task file links resolve to workspace paths", () => {
  assert.equal(
    localFilePath("/Users/example/project/firmware image.elf"),
    "/Users/example/project/firmware image.elf",
  );
  assert.equal(
    localFilePath("file:///Users/example/project/firmware.elf"),
    "/Users/example/project/firmware.elf",
  );
  assert.equal(
    localFilePath("</Users/example/project/release.zip>"),
    "/Users/example/project/release.zip",
  );
  assert.equal(
    localFilePath("%3C%2FUsers%2Fexample%2Fproject%2Frelease.zip%3E"),
    "/Users/example/project/release.zip",
  );
  assert.equal(
    localFilePath("<file:///Users/example/project/release%20build.zip>"),
    "/Users/example/project/release build.zip",
  );
  assert.equal(
    localFilePath("https://bridge.example/%3C%2FUsers%2Fexample%2Fproject%2Frelease.zip%3E"),
    "/Users/example/project/release.zip",
  );
  assert.equal(
    localFilePath("https://bridge.example/%3C/Users/example/project/release.zip%3E"),
    "/Users/example/project/release.zip",
  );
  assert.equal(localFilePath("/Users/example/project/100%.zip"), "/Users/example/project/100%.zip");
  assert.deepEqual(localFileReference("/Users/example/project/app.js:123:7"), {
    path: "/Users/example/project/app.js",
    line: 123,
    column: 7,
  });
  assert.deepEqual(localFileReference("/Users/example/project/app.js#L45C2"), {
    path: "/Users/example/project/app.js",
    line: 45,
    column: 2,
  });
  assert.equal(localFilePath("https://example.com/firmware.elf"), null);
});

test("Markdown links with a parenthesis in an angle-wrapped filename remain renderable", () => {
  const token = "[ROM](</Users/example/data/Final Fantasy Tactics A2 (USA).nds>)";
  assert.deepEqual(inlineLinkParts(token), {
    image: false,
    label: "ROM",
    target: "</Users/example/data/Final Fantasy Tactics A2 (USA).nds>",
  });
  assert.equal(
    localFilePath(inlineLinkParts(token).target),
    "/Users/example/data/Final Fantasy Tactics A2 (USA).nds",
  );
  assert.equal(inlineLinkParts("[broken](<unclosed>)extra"), null);
});

test("relative Markdown files resolve inside the session and preview directories", () => {
  const chatDirectory = "/Users/example/Documents/Codex/new-chat";
  assert.equal(
    relativeLocalFileReference("./example-操作说明.md", chatDirectory)?.path,
    `${chatDirectory}/example-操作说明.md`,
  );
  assert.equal(
    relativeLocalFileReference("证据索引.md", chatDirectory)?.path,
    `${chatDirectory}/证据索引.md`,
  );
  assert.equal(relativeLocalFileReference("https://example.com/page", chatDirectory), null);
  assert.equal(relativeLocalFileReference("#section", chatDirectory), null);
});

test("final answer image tags render one inspectable image control", async () => {
  assert.equal(isLocalImagePath("/Users/example/project/preview.png"), true);
  assert.equal(isLocalImagePath("/Users/example/project/Preview.JPEG#L2"), true);
  assert.equal(isLocalImagePath("/Users/example/project/notes.md"), false);
  const source = await readFile(mainScriptPath, "utf8");
  const markdown = await readFile(new URL("../src/markdown.js", import.meta.url), "utf8");
  const stylesheet = await readFile(stylesheetPath, "utf8");
  assert.match(markdown, /options\.localImagePreviewNode\?\./);
  assert.match(markdown, /token\.startsWith\("!\["\)/);
  const linkRenderer = markdown.match(/function appendLink[\s\S]*?\n}\n\nfunction appendImage/);
  assert.ok(linkRenderer);
  assert.doesNotMatch(linkRenderer[0], /appendLocalImagePreview\(parent/);
  assert.match(source, /function markdownImagePreviewNode\(threadId, path, label\)/);
  assert.match(source, /preview\.kind !== "image" \|\| !preview\.preview_url/);
  assert.match(source, /frame\.replaceChildren\(makeInspectableImage\(img\)\)/);
  assert.match(stylesheet, /\.markdown-image-preview\s*\{[^}]*height:\s*clamp\(/s);
});

test("local workspace files open in a typed preview before download", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const api = await readFile(new URL("../src/api.js", import.meta.url), "utf8");
  const markdown = await readFile(new URL("../src/markdown.js", import.meta.url), "utf8");
  const preview = await readFile(new URL("../src/file-preview.js", import.meta.url), "utf8");
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  const stylesheet = await readFile(stylesheetPath, "utf8");
  assert.match(api, /fetchWithTimeout\(\s*"\/api\/file-preview"/);
  assert.match(markdown, /options\.requestLocalFilePreview/);
  assert.doesNotMatch(markdown, /link\.href = "#"/);
  assert.match(markdown, /link\.role = "button"/);
  assert.match(source, /import\("\.\/file-preview\.js"\)/);
  assert.match(source, /controller\.open\(preview, position, \{/);
  assert.match(preview, /new EditorView/);
  assert.match(preview, /EditorState\.readOnly\.of\(true\)/);
  assert.match(preview, /EditorView\.scrollIntoView\(anchor/);
  assert.match(preview, /current\.kind === "markdown"/);
  assert.match(preview, /current\.kind === "html"/);
  assert.match(preview, /current\.kind === "image"/);
  assert.match(preview, /frame\.setAttribute\("sandbox", ""\)/);
  assert.match(preview, /frame\.srcdoc = secureHtmlPreviewDocument/);
  assert.ok(preview.includes('frame.setAttribute("sandbox", "allow-scripts")'));
  assert.doesNotMatch(preview, /allow-same-origin|allow-top-navigation|allow-popups/);
  assert.ok(preview.includes('window.confirm(translate("confirmPreviewJs"))'));
  assert.ok(preview.includes('scripts = false;\n    current = preview;'));
  assert.ok(preview.includes('if (current?.kind === "html") body.replaceChildren();'));
  assert.match(preview, /"script-src 'none'"/);
  assert.match(preview, /"connect-src 'none'"/);
  assert.match(html, /id="filePreviewDialog"/);
  assert.match(stylesheet, /\.file-preview-card\s*\{/);
  assert.match(stylesheet, /\.file-preview-html\s*\{/);
});

test("file previews acknowledge before loading and ignore cancelled requests", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const implementation = source.slice(source.indexOf("let activePreview ="), source.indexOf('$("filePreviewClose").onclick'));
  const nodes = new Map();
  const $ = (id) => {
    if (!nodes.has(id)) nodes.set(id, { hidden: true, dataset: {}, focus() {}, replaceChildren() {} });
    return nodes.get(id);
  };
  const requests = [], opened = [];
  const controller = { close() {}, open: (preview) => opened.push(preview.name) };
  const { open, close } = runInNewContext(implementation + "\n({ open: openSessionFile, close: closeFilePreview })", {
    $, state: { current: { id: "a" } }, AbortController,
    document: { body: { classList: { add() {}, remove() {} } } },
    filePreview: controller, getFilePreview: async () => controller, tr: (key) => key,
    requestFilePreview: (id, path, ref, signal) =>
      new Promise((resolve, reject) => requests.push({ resolve, reject, signal })),
  });
  const first = open("a", "AGENTS.md");
  assert.equal($("filePreviewDialog").hidden, false);
  assert.equal($("filePreviewStatus").dataset.loading, "true");
  close();
  assert.equal(requests[0].signal.aborted, true);
  const second = open("a", "new.md");
  requests[0].resolve({ name: "old" });
  await first;
  assert.deepEqual(opened, []);
  requests[1].reject(new Error("timeout"));
  await second;
  assert.equal($("filePreviewStatusText").textContent, "timeout");
  assert.equal($("filePreviewRetry").hidden, false);
  const retry = $("filePreviewRetry").onclick();
  requests[2].resolve({ name: "new.md" });
  await retry;
  assert.deepEqual(opened, ["new.md"]);
  assert.equal($("filePreviewStatus").hidden, true);
});

test("interrupt requests carry the app-server turn observed by the UI", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  assert.match(source, /const interruptedTurnId = state\.activeTurnId/);
  assert.match(source, /targetRequest\("interrupt", \{ turn_id: interruptedTurnId \}\)/);
  assert.match(source, /await Promise\.allSettled\(\[refreshPending\(\), refreshActivity\(\)\]\)/);
  assert.match(source, /submit\.disabled =\s*state\.composerSubmitting \|\|\s*state\.interrupting/);
  assert.match(source, /return retry \? submitComposerPromptEdit\(retry\) : continuePendingQueue\(\)/);
  assert.match(source, /command: "pending_message_start"/);
  assert.match(source, /state\.composerPromptEdit \? submitComposerPromptEdit\(\) : write/);
  assert.match(source, /\$\("stopBtn"\)\.onclick = \(\) =>/);
  const css = await readFile(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.composer-shell\.stop-visible #stopBtn/);
  assert.doesNotMatch(css, /translateX\(calc\(var\(--submit-button-width/);
});

test("message refresh preserves stable nodes and viewport anchors", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  assert.match(source, /root\.insertBefore\(node, cursor\)/);
  assert.match(source, /anchorMessageIndex/);
  assert.match(source, /anchorTurnKey/);
  assert.match(source, /!message\.hidden/);
  assert.match(source, /message\.getClientRects\(\)\.length > 0/);
  assert.match(source, /viewport\?\.pageTop \?\? window\.scrollY/);
  assert.match(source, /viewport\?\.height \?\? window\.innerHeight/);
  assert.match(source, /shouldFollowMessageTail\(state\.followMessageTail\)/);
  assert.doesNotMatch(
    source,
    /state\.expandedTurnIds\.add\(`\$\{thread\.id\}:\$\{messageView\.anchorTurnKey\}`\)/,
  );
  const restoreView = source.slice(
    source.indexOf("function restoreMessageView"),
    source.indexOf("async function openThread"),
  );
  assert.doesNotMatch(restoreView, /scrollMessagesToBottom\("smooth"\)/);
  assert.match(restoreView, /view\.intentVersion !== messageScrollIntentVersion/);
  assert.match(restoreView, /if \(view\.atBottom\)[\s\S]*?scrollMessagesToBottom\("auto"\)/);
  assert.doesNotMatch(restoreView, /else setMessageScrollTop\(view\.top\)/);
  assert.match(restoreView, /setMessageScrollTop\(view\.top\)/);
  const reconcile = source.slice(
    source.indexOf("function reconcileMessageNodes"),
    source.indexOf("function liveCompactionNode"),
  );
  assert.doesNotMatch(reconcile, /replaceChildren/);
});

test("live tool progress follows the exact newest call instead of animating stale tools", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  assert.match(source, /mergeActivityProjection\(effectiveActivity, state\.liveActivityOverlay\)/);
  assert.match(source, /tool\.call_id === state\.activeToolCallId/);
  assert.match(source, /runningTool = matchedRunningTool \|\| liveTool/);
  assert.match(source, /priorToolCount = tools\.length - \(matchedRunningTool \? 1 : 0\)/);
  assert.match(source, /activeTarget = activeToolGroupTarget\(/);
  assert.match(source, /messages = sourceMessages/);
  assert.doesNotMatch(source, /activeTools[\s\S]*?\.flatMap/);
  assert.match(
    source,
    /messageTurnRunning = message === activeTarget/,
  );
  assert.match(
    source,
    /detail\.dataset\.toolKey = `\$\{sourceMessageIndex\}:\$\{sourceToolIndex\}`/,
  );
  assert.match(source, /activeTurnSection\.insertBefore\([\s\S]*?turn-live-usage/);
  assert.doesNotMatch(source, /nodes\.push\(liveToolActivityNode\(root\)\)/);
  assert.match(source, /method === "item\/started"/);
  assert.match(
    source,
    /state\.liveAppServerTool = \{ \.\.\.liveTool, startedAtMs: Date\.now\(\) \}/,
  );
  assert.match(source, /state\.activeToolCallId = liveTool\.id/);
  assert.match(source, /method === "item\/completed"/);
  const toolGroup = source.slice(
    source.indexOf("function toolGroupNode"),
    source.indexOf("function toolImageIndicator"),
  );
  assert.doesNotMatch(toolGroup, /findLast\(\(tool\) => !toolFinished\(tool\)\)/);
});

test("only the last tool group in a running turn receives live state", () => {
  const firstGroup = {
      message_index: 10,
      turn_id: "turn-a",
      role: "assistant",
      tools: [{ call_id: "call-1", name: "exec_command" }],
    },
    commentary = {
      message_index: 11,
      turn_id: "turn-a",
      role: "assistant",
      tools: [],
    },
    lastGroup = {
      message_index: 12,
      turn_id: "turn-a",
      role: "assistant",
      tools: [{ call_id: "call-2", name: "apply_patch" }],
    },
    newestCommentary = {
      message_index: 13,
      turn_id: "turn-a",
      role: "assistant",
      tools: [],
    },
    messages = [firstGroup, commentary, lastGroup, newestCommentary];
  assert.equal(activeToolGroupTarget(messages, "turn-a", "call-2"), lastGroup);
  assert.equal(activeToolGroupTarget(messages, "turn-a", null), lastGroup);
  assert.equal(activeToolGroupTarget(messages, "turn-a", null, "model"), null);
  assert.equal(activeToolGroupTarget(messages, "turn-a", null, "compacting"), null);
  assert.deepEqual(
    firstGroup.tools.map((tool) => tool.call_id),
    ["call-1"],
  );
  assert.deepEqual(
    lastGroup.tools.map((tool) => tool.call_id),
    ["call-2"],
  );
  assert.equal(
    activeToolGroupTarget([commentary, newestCommentary], "turn-a", "call-3"),
    newestCommentary,
  );
});

test("a new model phase ends the prior tool group's running presentation immediately", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const started = source.slice(
    source.indexOf('} else if (method === "turn/started" && threadId)'),
    source.indexOf('} else if (method === "item/started" && threadId'),
  );
  assert.match(
    started,
    /state\.activityPhase = state\.liveCompaction\?\.phase === "running" \? "compacting" : "model"/,
  );
  assert.match(started, /state\.activeToolCallId = null/);
  assert.match(started, /renderVisibleMessages\(\)/);
  assert.match(source, /activeToolGroupTarget\([\s\S]*?state\.activityPhase,/);
});

test("streaming tool disclosure survives snapshot host changes", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const stateSource = await readFile(new URL("../src/state.js", import.meta.url), "utf8");
  const specification = await readFile(
    new URL("../../docs/web-ui-streaming.md", import.meta.url),
    "utf8",
  );
  assert.match(stateSource, /expandedToolGroupIds: new Set\(\)/);
  assert.match(stateSource, /expandedToolCallIds: new Set\(\)/);
  assert.match(source, /groupKey = toolGroupIdentity\(threadId, message, liveTool\)/);
  assert.match(source, /box\.dataset\.messageKey = messageIdentity\(m\)/);
  assert.match(source, /group\.open = state\.expandedToolGroupIds\.has\(groupKey\)/);
  assert.match(source, /if \(group\.open\) state\.expandedToolGroupIds\.delete\(groupKey\)/);
  assert.match(source, /detail\.open = state\.expandedToolCallIds\.has\(disclosureKey\)/);
  assert.match(source, /if \(detail\.open\) state\.expandedToolCallIds\.delete\(disclosureKey\)/);
  assert.doesNotMatch(source, /ontoggle = \([^)]*\) => \{[\s\S]{0,160}expandedTool/);
  assert.match(source, /previousToolGroups = openToolGroupKeys\(root\)/);
  assert.match(source, /previousToolDetails = loadedToolDetails\(root\)/);
  assert.match(source, /preserveToolDisclosure\(previousToolGroups, previousToolDetails, next\)/);
  assert.match(specification, /User-controlled disclosure belongs to the logical entity/);
  assert.match(specification, /preserve a visible message\/turn anchor/);
});

test("tail following requires explicit reader intent and resumes only after reaching bottom", () => {
  assert.equal(messageBottomDistance({ top: 900, height: 1500, client: 600 }), 0);
  assert.equal(messageBottomDistance({ top: 650, height: 1500, client: 600 }), 250);
  assert.equal(messageBottomScrollTop({ height: 1500, client: 600 }), 900);
  assert.equal(messageBottomScrollTop({ height: 300, client: 600 }), 0);
  assert.equal(shouldFollowMessageTail(false), false);
  assert.equal(shouldFollowMessageTail(true), true);
  assert.equal(shouldResumeMessageTail(900, { top: 899, height: 1500, client: 600 }), false);
  assert.equal(shouldResumeMessageTail(850, { top: 900, height: 1500, client: 600 }), true);
  assert.equal(shouldResumeMessageTail(850, { top: 890, height: 1500, client: 600 }), false);
  assert.equal(shouldResumeMessageTail(850, { top: 897, height: 1500, client: 600 }), false);
});

test("mobile tail lock targets the message area, not the composer-expanded document", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const metrics = source.slice(
    source.indexOf("function messageScrollMetrics"),
    source.indexOf("function setMessageScrollTop"),
  );
  assert.match(metrics, /height: root\.getBoundingClientRect\(\)\.bottom \+ window\.scrollY/);
  assert.doesNotMatch(metrics, /document\.documentElement\.scrollHeight/);
  assert.match(source, /setMessageScrollTop\(messageBottomScrollTop\(messageScrollMetrics\(\)\)/);
});

test("user scroll intent supersedes tail lock before live content arrives", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const scrollHandler = source.slice(
    source.indexOf("const handleMessageScroll ="),
    source.indexOf('$("messages").onscroll = handleMessageScroll'),
  );
  assert.match(
    scrollHandler,
    /shouldResumeMessageTail\(messageInteractionStartTop, messageScrollMetrics\(\)\)/,
  );
  assert.match(
    scrollHandler,
    /state\.followMessageTail = true;[\s\S]*settleMessageInteraction\(\)/,
  );
  assert.doesNotMatch(source, /messageBottomDistance\(messageScrollMetrics\(\)\) < 100/);
});

test("the real scroll owner changes for mobile history fullscreen", () => {
  assert.equal(documentOwnsMessageScroll({ mobile: false, fullscreen: false }), false);
  assert.equal(documentOwnsMessageScroll({ mobile: true, fullscreen: false }), true);
  assert.equal(documentOwnsMessageScroll({ mobile: true, fullscreen: true }), false);
});

test("timeline and tool group identities survive pagination and live host migration", () => {
  assert.equal(messageIdentity({ id: "message-a", message_index: 40 }), "id:message-a");
  assert.equal(messageIdentity({ message_index: 40 }), "index:40");
  assert.equal(
    toolGroupIdentity("thread-a", { message_index: 40, tools: [] }, { id: "call-a" }),
    "thread-a:call:call-a",
  );
  assert.equal(
    toolGroupIdentity("thread-a", {
      id: "message-new-host",
      message_index: 44,
      tools: [{ call_id: "call-a" }],
    }),
    "thread-a:call:call-a",
  );
  assert.equal(
    toolGroupIdentity("thread-a", {
      id: "message-new-host",
      message_index: 44,
      tools: [{ call_id: "call-a" }, { call_id: "call-b" }, { call_id: "call-c" }],
    }),
    "thread-a:call:call-a",
  );
  assert.equal(
    toolGroupIdentity(
      "thread-a",
      {
        id: "message-new-host",
        message_index: 44,
        tools: [{ call_id: "call-a" }],
      },
      { call_id: "call-b", name: "exec_command" },
    ),
    "thread-a:call:call-a",
  );
  assert.equal(
    toolGroupIdentity("thread-a", {
      message_index: 55,
      tools: [{ call_id: "wait-9", activity_key: "wait:agent-a" }],
    }),
    "thread-a:activity:wait:agent-a",
  );
});

test("completed turns retain image messages while other history remains folded", () => {
  assert.equal(
    messagePersistsWhenTurnCollapsed({ tools: [{ name: "view_image", has_image: true }] }),
    true,
  );
  assert.equal(messagePersistsWhenTurnCollapsed({ category: "compaction", tools: [] }), true);
  assert.equal(
    messagePersistsWhenTurnCollapsed({ tools: [{ name: "exec_command", has_image: false }] }),
    false,
  );
});

test("turn navigation selects the nearest turn start in either direction", () => {
  const tops = [-800, -12, 420, 1100];
  assert.equal(adjacentTurnIndex(tops, 50, "up"), 1);
  assert.equal(adjacentTurnIndex(tops, 50, "down"), 2);
  assert.equal(adjacentTurnIndex([50, 420], 50, "up"), -1);
  assert.equal(adjacentTurnIndex([50, 420], 50, "down"), 1);
  assert.equal(adjacentTurnIndex(tops, 50, "sideways"), -1);
});

test("async tool activities keep only their latest snapshot across turns", () => {
  const messages = [
      {
        message_index: 1,
        turn_id: "turn-1",
        tools: [
          { name: "wait", activity_key: "wait:agent-a" },
          { name: "write_stdin", activity_key: "write_stdin:7" },
        ],
      },
      {
        message_index: 8,
        turn_id: "turn-2",
        tools: [{ name: "wait", activity_key: "wait:agent-a" }],
      },
      {
        message_index: 12,
        turn_id: "turn-3",
        tools: [
          { name: "write_stdin", activity_key: "write_stdin:7" },
          { name: "write_stdin", activity_key: "write_stdin:9" },
        ],
      },
    ],
    visible = latestActivityMessages(messages);
  assert.deepEqual(visible[0].tools, []);
  assert.deepEqual(
    visible[1].tools.map((tool) => tool.name),
    ["wait"],
  );
  assert.deepEqual(
    visible[2].tools.map((tool) => tool.activity_key),
    ["write_stdin:7", "write_stdin:9"],
  );
  assert.equal(
    activityToolTitle(
      { name: "wait", activity_sender_id: "agent-a" },
      { id: "agent-a", title: "layout-review" },
    ),
    "subagent",
  );
  assert.equal(activityToolTitle({ name: "wait", activity_label: "Atlas" }, null), "Atlas");
  assert.equal(activityToolTitle({ name: "wait" }, null), "subagent");
  assert.deepEqual(
    activityThreadIds({ name: "wait", activity_thread_ids: ["agent-a", "agent-a"] }),
    ["agent-a"],
  );
  assert.deepEqual(activityThreadIds({ name: "wait", activity_key: "wait:agent-a,agent-b" }), [
    "agent-a",
    "agent-b",
  ]);
  assert.deepEqual(
    activityAgents(
      {
        name: "wait",
        activity_thread_ids: ["agent-a"],
        activity_agents: [{ thread_id: "agent-a", name: "Atlas" }],
      },
      null,
    ),
    [{ id: "agent-a", name: "Atlas" }],
  );
});

test("subagent activity opens its original conversation in the temporary panel", async () => {
  const [source, stylesheet, html] = await Promise.all([
    readFile(mainScriptPath, "utf8"),
    readFile(stylesheetPath, "utf8"),
    readFile(indexPath, "utf8"),
  ]);
  assert.match(source, /if \(changedThread\) \{\s*syncTemporaryForCurrent\(\);/);
  assert.match(source, /function openSubagentConversation\(tool\)/);
  assert.match(source, /activityAgents\(tool, state\.current\)/);
  assert.match(
    source,
    /command: "subagent_messages", thread_id: threadId, before: null, limit: 30/,
  );
  assert.match(source, /messageNode\(message, false, temporary\.id\)/);
  assert.match(source, /function prependSubagentMessages\(\)/);
  assert.match(source, /scheduleSubagentConversationRefresh/);
  assert.match(html, /<details id="subagentPrompts"[^>]* hidden>/);
  assert.match(source, /conversation\.parentPrompts = result\.parent_prompts/);
  assert.match(html, /id="temporaryComposer"/);
  assert.match(stylesheet, /\.temporary-chat\.read-only \.temporary-composer/);
});

test("conversation exposes floating previous and next turn controls", async () => {
  const [html, source, stylesheet] = await Promise.all([
    readFile(indexPath, "utf8"),
    readFile(mainScriptPath, "utf8"),
    readFile(stylesheetPath, "utf8"),
  ]);
  assert.match(html, /id="turnNavigation"/);
  assert.match(html, /id="previousTurnBtn"/);
  assert.match(html, /id="nextTurnBtn"/);
  assert.match(source, /scrollToAdjacentTurn\("up"\)/);
  assert.match(source, /scrollToAdjacentTurn\("down"\)/);
  assert.match(source, /messageBottomDistance\(messageScrollMetrics\(\)\) < 2/);
  assert.match(source, /state\.followMessageTail = false/);
  assert.match(stylesheet, /\.turn-navigation\s*\{[^}]*position:\s*fixed/s);
});

test("mobile tail lock covers asynchronous layout changes", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  assert.match(
    source,
    /new MutationObserver\(\(\) => \{\s*scheduleMessageLayoutSync\(\);[\s\S]*?function scheduleMessageLayoutSync\(\) \{[\s\S]*?scheduleMessageTailLock\(\);[\s\S]*?scheduleTurnNavigationUpdate\(\);/,
  );
  assert.match(source, /event\.target instanceof HTMLImageElement/);
  assert.match(
    source,
    /document\.fonts\?\.ready\.then\(\(\) => \{[\s\S]*scheduleMessageTailLock\(\)/,
  );
  assert.match(source, /view\.intentVersion !== messageScrollIntentVersion/);
  assert.match(source, /fullscreen: isHistoryFullscreen\(\)/);
});

test("message mutation bursts perform one layout pass per frame", async () => {
  const source = await readFile(mainScriptPath, "utf8"),
    scheduler = source.slice(
      source.indexOf("let messageLayoutFrame = 0;"),
      source.indexOf('messageLayoutMutationObserver.observe($("messages")'),
    ),
    frames = [],
    calls = { messages: 0, tail: 0, navigation: 0 },
    context = {
      requestAnimationFrame: (callback) => frames.push(callback),
      syncLongMessages: () => calls.messages++,
      scheduleMessageTailLock: () => calls.tail++,
      scheduleTurnNavigationUpdate: () => calls.navigation++,
    };
  runInNewContext(`${scheduler}\nglobalThis.scheduleLayout = scheduleMessageLayoutSync;`, context);
  context.scheduleLayout();
  context.scheduleLayout();
  context.scheduleLayout();
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.deepEqual(calls, { messages: 1, tail: 1, navigation: 1 });
  context.scheduleLayout();
  assert.equal(frames.length, 1);
});

test("the hidden tools drawer cannot retain focus after it closes", async () => {
  const [html, source] = await Promise.all([
    readFile(indexPath, "utf8"),
    readFile(mainScriptPath, "utf8"),
  ]);
  assert.match(html, /<section class="tools" id="tools" inert>/);
  assert.match(
    source,
    /if \(\$\("tools"\)\.contains\(document\.activeElement\)\) document\.activeElement\.blur\(\)/,
  );
  assert.match(source, /\$\("tools"\)\.inert = true/);
  assert.match(source, /\$\("tools"\)\.inert = !opening/);
});

test("a detected rollout sequence issue appears beside the session title", async () => {
  const [html, source, stylesheet] = await Promise.all([
    readFile(indexPath, "utf8"),
    readFile(mainScriptPath, "utf8"),
    readFile(stylesheetPath, "utf8"),
  ]);
  assert.match(html, /id="threadTitle"[\s\S]*id="repairHintBtn"[\s\S]*id="repairHintBubble"/);
  assert.match(source, /renderRepairHint\(r\.repair_required\)/);
  assert.match(source, /\$\("repairHintBtn"\)\.onclick/);
  assert.match(stylesheet, /\.repair-hint-bubble\s*\{[\s\S]*position:\s*absolute/);
  const command = await demoClient();
  const page = result(command({ command: "messages", thread_id: "demo-thread-web-ui", limit: 1 }));
  assert.equal(page.repair_required, false);
});

test("session statistics are generated by the backend and rendered in Tools", async () => {
  const command = await demoClient();
  const page = result(command({ command: "messages", thread_id: "demo-thread-web-ui", limit: 1 }));
  assert.deepEqual(
    {
      turns: page.statistics.turns,
      tools: page.statistics.tool_calls,
      tokens: page.statistics.total_tokens,
      duration: page.statistics.total_duration_ms,
    },
    { turns: 3, tools: 3, tokens: 14472, duration: 45000 },
  );
  const [html, source] = await Promise.all([
    readFile(indexPath, "utf8"),
    readFile(mainScriptPath, "utf8"),
  ]);
  assert.match(html, /id="threadStatistics"[\s\S]*id="threadStatGrid"/);
  assert.match(source, /renderThreadStatistics\(mergeThreadStatistics\(r\.statistics\)\)/);
  assert.match(source, /thread\/tokenUsage\/updated/);
  assert.match(source, /sessionCacheHitRate/);
  assert.match(source, /cached_input_tokens/);
  assert.match(source, /cache_write_input_tokens/);
});

test("large-session deferred turns hydrate only after explicit expansion", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  assert.match(source, /fold\.onclick = \(\) => \{/);
  assert.match(source, /await hydrateTurn\(group\.turnId\)/);
  assert.doesNotMatch(source, /observeVisibleDeferredTurns/);
  assert.doesNotMatch(source, /scheduleVisibleTurnHydration/);
});

test("tool images load near viewport and gallery selects one tool at a time", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const imageSection = source.slice(
    source.indexOf("const queuedToolImagePreviews"),
    source.indexOf("function appendPatchDiff"),
  );
  assert.match(imageSection, /activeToolImagePreviews < 2/);
  assert.match(imageSection, /loadImageNearViewport\(container/);
  assert.match(imageSection, /loadImageNearViewport\(gallery/);
  assert.match(imageSection, /toolImagePreviews\(tool, threadId\)/);
  assert.match(imageSection, /showThumbnail\(button, images\)/);
  assert.match(imageSection, /thumbnail\.src = images\[0\]\.thumbnailUrl \|\| images\[0\]\.url/);
  assert.match(imageSection, /frame\.hidden = true/);
  assert.doesNotMatch(imageSection, /select\(selectedTool, false, false\)/);
  assert.match(imageSection, /full \? images\[offset\]\.url : images\[offset\]\.thumbnailUrl/);
  assert.match(imageSection, /root: thumbnails, rootMargin: "0px 120px"/);
  assert.match(imageSection, /thumbnailObserver\.observe\(button\)/);
  assert.match(imageSection, /existing\.updateTools\(tools\)/);
  assert.match(imageSection, /reconcileChildren\(thumbnails, buttons\)/);
  assert.match(imageSection, /open: true, selectedKey: key, offset/);
  assert.match(source, /previous\?\.querySelector\("\.tool-image-preview-list"\)/);
  assert.doesNotMatch(imageSection, /Promise\.allSettled\(tools\.map/);
});

test("goal starts as a single header line and expands only on request", async () => {
  assert.deepEqual(goalToggleState("blocked"), {
    canPause: false,
    canResume: true,
    nextStatus: "active",
  });
  assert.equal(goalToggleState("budgetLimited").nextStatus, null);
  const command = await demoClient();
  const initial = result(command({ command: "thread_goal_get", thread_id: "demo-thread-web-ui" }));
  assert.equal(initial.goal.status, "active");
  const clear = () => command({ command: "thread_goal_clear", thread_id: "demo-thread-web-ui" });
  assert.equal(clear().error.code, "goal_not_paused");
  const paused = result(
    command({ command: "thread_goal_set", thread_id: "demo-thread-web-ui", status: "paused" }),
  );
  assert.equal(paused.goal.status, "paused");
  const edited = result(
    command({
      command: "thread_goal_set",
      thread_id: "demo-thread-web-ui",
      objective: "Updated from the floating panel",
    }),
  );
  assert.equal(edited.goal.objective, "Updated from the floating panel");
  assert.equal(result(clear()).goal, null);
  assert.equal(result(command({ command: "thread_goal_get", thread_id: "demo-thread-web-ui" })).goal, null);
  assert.equal(result(clear()).goal, null);

  const [html, source, stylesheet] = await Promise.all([
    readFile(indexPath, "utf8"),
    readFile(mainScriptPath, "utf8"),
    readFile(stylesheetPath, "utf8"),
  ]);
  assert.match(html, /id="goalPanel"[\s\S]*id="goalToggleBtn"/);
  assert.match(html, /id="goalHideBtn"[\s\S]*d="m9 6 6 6-6 6"/);
  assert.match(html, /class="thread-head"[\s\S]*id="goalRestoreBtn"[\s\S]*id="goalRestorePreview"/);
  assert.match(html, /id="goalEditDialog"[\s\S]*id="goalObjectiveInput"/);
  assert.match(source, /command: "thread_goal_get"/);
  assert.match(source, /command: "thread_goal_set"/);
  assert.match(source, /method === "thread\/goal\/updated"/);
  assert.match(source, /let expandedGoalThreadId = null/);
  assert.match(source, /const expanded = !!goal && expandedGoalThreadId === state\.current\?\.id/);
  assert.match(source, /if \(!quiet\) \{[\s\S]*expandedGoalThreadId = null/);
  assert.match(
    source,
    /function resetThreadViewState\(thread\) \{[\s\S]*expandedGoalThreadId = null/,
  );
  assert.match(stylesheet, /\.goal-float\s*\{[^}]*position:\s*fixed;[^}]*right:/s);
  assert.match(stylesheet, /\.goal-restore\s*\{[^}]*height:\s*21px;/s);
});

test("pending handoff matches multimodal user messages one-to-one", async () => {
  assert.equal(
    pendingInputSummary("look here", [{ type: "image" }]),
    "look here\n[Image attachment]",
  );
  const pending = [
    {
      id: "optimistic-1",
      text: "look here\n[Image attachment]",
      after_message_index: 10,
    },
    {
      id: "optimistic-2",
      text: "look here\n[Image attachment]",
      after_message_index: 10,
    },
  ];
  const authoritative = [
    {
      id: "server-message",
      role: "user",
      message_index: 11,
      content: [
        { kind: "context", label: "Image attachment" },
        { kind: "text", text: "look here" },
      ],
    },
  ];
  assert.deepEqual(reconcilePendingMessages(pending, authoritative), [pending[1]]);
  assert.deepEqual(
    reconcilePendingMessages(
      [{ id: "image-only", text: "[Image attachment]", after_message_index: 11 }],
      [
        ...authoritative,
        {
          id: "server-image-only",
          role: "user",
          message_index: 12,
          content: [{ kind: "context", label: "Image attachment" }],
        },
      ],
    ),
    [],
  );
  assert.equal(
    reconcilePendingMessages(
      [{ id: "future", text: "look here\n[Image attachment]", after_message_index: 11 }],
      authoritative,
    ).length,
    1,
  );
  assert.deepEqual(
    reconcilePendingMessages(
      [{ id: "file-only", text: "[File attachment]", after_message_index: 12 }],
      [
        {
          role: "user",
          message_index: 13,
          content: [{ kind: "context", label: "Attached-file context" }],
        },
      ],
    ),
    [],
  );

  const source = await readFile(mainScriptPath, "utf8");
  const merge = source.slice(
    source.indexOf("function mergePendingResponse"),
    source.indexOf("async function deletePending"),
  );
  assert.match(merge, /reconcilePendingMessages/);
  assert.match(merge, /visibleTimelineMessages\(state\.visibleMessages, state\.leadingTurnUsers\)/);
  assert.match(source, /after_message_index: state\.lastMessageIndex \?\? -1/);
  const writeFlow = source.slice(
    source.indexOf("async function write"),
    source.indexOf("function approval"),
  );
  const acceptedFlow = writeFlow.slice(writeFlow.indexOf("acknowledged = true"));
  assert.doesNotMatch(acceptedFlow, /preserveOptimistic: false/);
  assert.match(acceptedFlow, /await openThread/);
});

test("authoritative pending refresh removes consumed steer without losing an in-flight send", () => {
  const consumed = { id: "old-steer", source: "bridge", status: "accepted" },
    inFlight = { id: "new-steer", source: "web_optimistic", status: "steering" },
    local = [consumed, inFlight];
  assert.deepEqual(mergePendingSnapshot([], local, new Set([inFlight.id])), [inFlight]);
  assert.deepEqual(mergePendingSnapshot([], local, new Set()), []);
  const confirmed = { id: inFlight.id, source: "bridge", status: "accepted" };
  assert.deepEqual(mergePendingSnapshot([confirmed], local, new Set([inFlight.id])), [confirmed]);
});

test("accepted local input stays visible until its matching history message arrives", async () => {
  const local = {
    id: "submit-1",
    thread_id: "thread-1",
    text: "Please check the model",
    action: "steer",
    status: "steering",
    source: "web_optimistic",
    local_submission: true,
    after_message_index: 4,
  };
  const remote = { ...local, source: "bridge", status: "accepted" };
  const accepted = mergePendingSnapshot([remote], [local], new Set());
  assert.equal(accepted[0].local_submission, true);
  assert.equal(accepted[0].status, "accepted");
  assert.equal(
    mergePendingSnapshot([{ ...remote, status: "steering" }], accepted, new Set())[0].status,
    "accepted",
  );
  assert.equal(mergePendingSnapshot([], accepted, new Set())[0].status, "unconfirmed");
  assert.equal(
    mergePendingSnapshot([], [{ ...accepted[0], status: "queued" }], new Set())[0].status,
    "unconfirmed",
  );
  assert.deepEqual(
    reconcilePendingMessages(accepted, [
      {
        id: "submit-1",
        message_index: 5,
        role: "user",
        content: [{ kind: "text", text: "Please check the model" }],
      },
    ]),
    [],
  );

  const [html, source] = await Promise.all([
    readFile(indexPath, "utf8"),
    readFile(mainScriptPath, "utf8"),
  ]);
  assert.ok(html.indexOf('id="outboxTray"') < html.indexOf('class="composer"'));
  const renderer = source.slice(
    source.indexOf("function reconcileMessageNodes"),
    source.indexOf("function clearMessageTimeline"),
  );
  assert.match(renderer, /nodes\.push\(\$\("outboxTray"\)\)/);
  assert.match(source, /function clearMessageTimeline\(\)/);
});

test("completed turns collapse by server turn id and preserve the full expansion", async () => {
  assert.equal(scrollTopForViewportAnchor(900, 700, 200), 400);
  assert.equal(scrollTopForViewportAnchor(400, 200, 700), 900);
  const command = await demoClient();
  const page = result(command({ command: "messages", thread_id: "demo-thread-web-ui", limit: 30 }));
  assert.equal(page.messages[0].turn_id, "demo-turn-seed-1");
  assert.equal(page.messages[1].turn_id, "demo-turn-seed-1");
  assert.equal(page.messages.at(-1).turn_id, "demo-turn-seed-3");
  assert.equal(
    page.messages.filter(
      (message) => message.turn_id === "demo-turn-seed-3" && message.role === "user",
    ).length,
    3,
  );

  const source = await readFile(mainScriptPath, "utf8");
  const layout = source.slice(
    source.indexOf("function groupedTurns"),
    source.indexOf("function messageNode"),
  );
  assert.match(layout, /message\.turn_id/);
  assert.match(layout, /state\.expandedTurnIds/);
  assert.match(layout, /captureMessageElementPosition\(fold\)/);
  assert.match(layout, /restorePosition\(revealed \|\| fold\)/);
  assert.match(layout, /foldBlock\.replaceChildren\(fold, divider\)/);
  assert.match(layout, /const usageHost = turnUsageHost\(userNodes, expanded\)/);
  assert.match(layout, /usageHost\.append\(tokenUsage\)/);
  assert.match(layout, /!expanded && userNodes\.length > 1/);
  assert.match(layout, /reconcileChildren\(stack, userNodes\)/);
  assert.match(
    layout,
    /orderedTurnChildren\(messageNodes, userNodes, foldBlock, stack, expanded\)/,
  );
  assert.match(layout, /node\.style\.setProperty\("--turn-stack-depth", String\(index \+ 1\)\)/);
  assert.match(layout, /turnSummaryText\(group\)/);
  assert.match(layout, /usage = turnUsageItem\(group\)/);
  assert.match(layout, /turnTokenUsageText\(usage\)/);
  assert.match(layout, /const usageText = usage \? turnTokenUsageText\(usage\) : ""/);
  assert.match(layout, /tokenUsage\.textContent = usageText/);
  assert.match(layout, /tokenUsage\.title = usageText/);
  assert.match(layout, /querySelectorAll\("\.turn-token-usage"\)/);
  assert.doesNotMatch(layout, /latestTool/);
  assert.doesNotMatch(layout, /toolIconClass/);
  const stylesheet = await readFile(stylesheetPath, "utf8");
  assert.match(stylesheet, /\.turn-fold::after\s*\{[^}]*transform:\s*rotate\(-45deg\)/s);
  assert.match(
    stylesheet,
    /\.turn-group\.expanded \.turn-fold::after\s*\{[^}]*transform:\s*rotate\(45deg\)/s,
  );
  assert.doesNotMatch(stylesheet, /\.turn-fold::before\s*\{/);
  assert.match(stylesheet, /\.turn-fold\s*\{[^}]*width:\s*fit-content;[^}]*justify-self:\s*start/s);
  assert.match(
    stylesheet,
    /\.turn-fold-text \.tool-summary-label\s*\{[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap/s,
  );
  assert.match(
    stylesheet,
    /\.turn-fold-block\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\);/s,
  );
  assert.match(
    stylesheet,
    /\.turn-fold-usage\s*\{[^}]*grid-row:\s*1;[^}]*justify-self:\s*end;[^}]*max-width:\s*100%;[^}]*overflow:\s*hidden;[^}]*text-align:\s*right;[^}]*text-overflow:\s*ellipsis/s,
  );
  assert.match(
    stylesheet,
    /\.turn-fold\s*\{[^}]*grid-row:\s*2;[^}]*color:\s*color-mix\(in srgb, var\(--muted\) 82%, var\(--panel\)\);[^}]*font-size:\s*var\(--message-disclosure-font-size\);[^}]*font-weight:\s*400;/s,
  );
  assert.match(
    stylesheet,
    /\.turn-fold-usage\s*\{[^}]*border-radius:\s*0 0 18px 18px;[^}]*background:\s*var\(--queue-bg\);[^}]*color:\s*var\(--queue-text\);/s,
  );
  assert.match(stylesheet, /\.turn-fold-usage\[hidden\]\s*\{[^}]*display:\s*none;/s);
  assert.match(
    stylesheet,
    /\.turn-prompt-stack > \.message\.user\.has-turn-usage,\s*\.turn-group:is\(\.collapsed, \.expanded\) > \.message\.user\.has-turn-usage\s*\{[^}]*padding:\s*0;[^}]*background:\s*var\(--queue-bg\);/s,
  );
  assert.match(
    stylesheet,
    /\.message\.user\.has-turn-usage > \.message-body\s*\{[^}]*border-radius:\s*21px;[^}]*background:\s*var\(--user-bg\);/s,
  );
  assert.match(
    stylesheet,
    /\.message\.user\.has-turn-usage > \.turn-fold-usage\s*\{[^}]*width:\s*100%;[^}]*margin:\s*-8px 0 0;[^}]*white-space:\s*normal;/s,
  );
  assert.match(
    stylesheet,
    /\.turn-prompt-stack\s*\{[^}]*width:\s*max-content;[^}]*max-width:\s*82%;[^}]*margin:\s*0 0 8px auto;/s,
  );
  assert.match(
    stylesheet,
    /\.turn-prompt-stack > \.message\.user\s*\{[^}]*width:\s*100%;[^}]*box-shadow:\s*0 3px 8px/s,
  );
  assert.match(
    stylesheet,
    /\.turn-prompt-stack > \.message\.user\s*\{[^}]*z-index:\s*var\(--turn-stack-depth, 0\);/s,
  );
  assert.match(
    stylesheet,
    /\.turn-prompt-stack > \.message\.user:not\(:last-child\)\s*\{[^}]*border-radius:\s*21px 21px 0 0;/s,
  );
  assert.match(
    stylesheet,
    /\.turn-prompt-stack > \.message\.user:not\(:last-child\)::after\s*\{[^}]*top:\s*calc\(100% - 8px\);[^}]*height:\s*24px;[^}]*background:\s*var\(--user-bg\);/s,
  );
  assert.match(
    stylesheet,
    /\.turn-prompt-stack > \.message\.user \+ \.message\.user\s*\{[^}]*margin-top:\s*-8px;[^}]*box-shadow:\s*0 -3px 8px/s,
  );
  assert.match(
    stylesheet,
    /\.turn-prompt-stack > \.message\.user \+ \.message\.user\.has-turn-usage > \.message-body\s*\{[^}]*box-shadow:\s*0 -3px 8px[^}]*0 3px 8px/s,
  );
  assert.match(
    stylesheet,
    /\.message\.user\.has-turn-usage > \.message-body\s*\{[^}]*box-shadow:\s*0 3px 8px/s,
  );
  assert.match(
    stylesheet,
    /\.turn-group:is\(\.collapsed, \.expanded\) > article\[class~="user"\]\s*\{[^}]*z-index:\s*1;[^}]*margin-bottom:\s*8px;/s,
  );
  assert.match(
    stylesheet,
    /\.turn-divider\s*\{[^}]*width:\s*66\.6667%;[^}]*height:\s*1px;[^}]*margin:\s*0 auto 10px;[^}]*background:\s*linear-gradient\(90deg, var\(--panel\), var\(--line\) 22%, var\(--line\) 78%, var\(--panel\)\);/s,
  );
  assert.match(stylesheet, /\.turn-divider\s*\{[^}]*grid-row:\s*3;/s);
  assert.match(source, /command: "turn_messages"/);
  assert.match(source, /await hydrateTurn\(group\.turnId\)/);
});

test("message disclosure labels share the running tool type scale", async () => {
  const stylesheet = await readFile(stylesheetPath, "utf8");
  for (const selector of [
    ".turn-fold",
    ".message-detail-toggle",
    ".memory-citations summary",
    ".context-block summary",
    ".tool-group > summary",
    ".tool-call > summary",
  ]) {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    assert.match(
      stylesheet,
      new RegExp(`${escaped}\\s*\\{[^}]*font-size:\\s*var\\(--message-disclosure-font-size\\);`),
    );
    assert.match(
      stylesheet,
      new RegExp(
        `${escaped}\\s*\\{[^}]*line-height:\\s*var\\(--message-disclosure-line-height\\);`,
      ),
    );
  }
});

test("Tools can collapse every expanded message in the current session", async () => {
  const [html, source] = await Promise.all([
    readFile(indexPath, "utf8"),
    readFile(mainScriptPath, "utf8"),
  ]);
  assert.match(html, /id="collapseMessagesBtn"[^>]*data-i18n="collapseMessages"/);
  const collapseFlow = source.slice(
    source.indexOf("function collapseExpandedMessages"),
    source.indexOf("function layoutTurnGroup"),
  );
  assert.match(collapseFlow, /state\.current\?\.id/);
  assert.match(collapseFlow, /state\.expandedTurnIds\.delete\(key\)/);
  assert.match(collapseFlow, /renderVisibleMessages\(\)/);
  assert.match(source, /\$\("collapseMessagesBtn"\)\.onclick = collapseExpandedMessages/);
});

test("Tools refresh clears current message caches and follows the latest tail", async () => {
  const [html, source] = await Promise.all([
    readFile(indexPath, "utf8"),
    readFile(mainScriptPath, "utf8"),
  ]);
  assert.match(html, /class="brand-row-actions"[\s\S]*id="sessionRefreshBtn"/);
  const refreshFlow = source.slice(
    source.indexOf("function clearCurrentSessionMessageCaches"),
    source.indexOf("async function loadOlder"),
  );
  assert.match(refreshFlow, /state\.messageCache\.delete\(threadId\)/);
  assert.match(refreshFlow, /state\.hydratedTurns\.delete\(key\)/);
  assert.match(refreshFlow, /state\.visibleMessages = \[\]/);
  const toolAction = refreshFlow.slice(refreshFlow.indexOf("async function refreshCurrentSessionFromTools"));
  assert.match(toolAction, /if \(await openThread\(thread, \{[^}]*reloadHistory: true/);
  assert.doesNotMatch(toolAction, /clearMessageTimeline|clearCurrentSessionMessageCaches/);
  const open = source.slice(source.indexOf("async function openThread("), source.indexOf("async function refreshThread()"));
  assert.ok(open.indexOf("requireMessagePage(r") < open.indexOf("if (reloadHistory)"));
  assert.match(open, /if \(reloadHistory\) \{\s*clearCurrentSessionMessageCaches\(thread.id\);[\s\S]*?state.followMessageTail = true/);
});

test("a failed message refresh leaves the mounted timeline and pending input intact", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const report = source.slice(source.indexOf("function showMessageLoadFailure("), source.indexOf("function captureMessageElementPosition("));
  const article = { open: true }, tray = { draft: "unsent" };
  const root = {
    children: [article, tray], scrollTop: 145,
    querySelector(selector) {
      assert.match(selector, /:not\(#outboxTray/);
      return article;
    },
  };
  runInNewContext(report + "\nshowMessageLoadFailure(root, new Error('request timed out after 30000 ms'))", { root });
  assert.deepEqual(root.children, [article, tray]);
  assert.equal(root.scrollTop, 145);
});

test("session return renders the latest batch before any older history", async () => {
  const [source, stateSource, stylesheet, translations] = await Promise.all([
    readFile(mainScriptPath, "utf8"),
    readFile(new URL("../src/state.js", import.meta.url), "utf8"),
    readFile(stylesheetPath, "utf8"),
    readFile(new URL("../src/i18n.js", import.meta.url), "utf8"),
  ]);
  const openFlow = source.slice(
    source.indexOf("async function openThread"),
    source.indexOf("async function refreshThread"),
  );
  assert.equal(openFlow.match(/fetchMessages\(/g)?.length, 1);
  assert.match(openFlow, /fetchMessages\(null, state\.initialPageSize\)/);
  assert.match(openFlow, /await yieldToBrowser\(\)/);
  assert.match(openFlow, /const messagesRequest = fetchMessages/);
  assert.match(openFlow, /command\(\{ command: "thread_watch"/);
  assert.match(openFlow, /command\(\{ command: "pending_messages"/);
  assert.match(openFlow, /r = await messagesRequest/);
  assert.ok(
    openFlow.indexOf('command({ command: "thread_watch"') <
      openFlow.indexOf("r = await messagesRequest"),
  );
  assert.match(stateSource, /initialPageSize: 8,[\s\S]*pageSize: 30/);
  assert.match(source, /state\.messageSyncPhase === "loading"/);
  assert.match(source, /validCached \|\| !changedThread \? "reconnecting" : "loading"/);
  assert.match(source, /setMessageSyncPhase\("reconnecting"\)/);
  assert.match(source, /state\.lastMessageRefresh = Date\.now\(\);\s+setMessageSyncPhase\(null\)/);
  assert.match(source, /knownTailEnd < r\.page\.start/);
  assert.match(source, /if \(cachedTailDoesNotOverlap\) \{\s+state\.visibleMessages = \[\]/);
  assert.doesNotMatch(source, /forwardMessagePageRequests/);
  assert.doesNotMatch(source, /messageSyncPhase === "catching_up"/);
  assert.match(source, /nodes\.push\(messageTailStatusNode\(root\)\)/);
  assert.match(stylesheet, /\.message-tail-spinner[\s\S]*animation: message-tail-spin/);
  assert.match(translations, /reconnectingMessages:/);
  assert.doesNotMatch(translations, /catchingUpMessages:|waitingForModelOutput:/);
});

test("initial session loading does not wait for an animation frame", async () => {
  const source = await readFile(new URL("../src/main.js", import.meta.url), "utf8"),
    yieldBody = source.match(/function yieldToBrowser\(\) \{([\s\S]*?)\n\}/)?.[1] || "";
  assert.match(yieldBody, /setTimeout\(resolve, 0\)/);
  assert.doesNotMatch(yieldBody, /requestAnimationFrame/);
});

test("token usage stacks beneath the user prompt while memory stays on the final response", async () => {
  assert.deepEqual(
    memoryCitationModel([
      { source: "MEMORY.md:12-18", note: "first" },
      { source: "MEMORY.md:12-18", note: "first" },
      { source: "skills/demo/SKILL.md:1-4", note: "rules" },
      { source: "archive/MEMORY.md:30-32", note: "second" },
    ]),
    {
      entries: [
        { source: "MEMORY.md:12-18", note: "first" },
        { source: "skills/demo/SKILL.md:1-4", note: "rules" },
        { source: "archive/MEMORY.md:30-32", note: "second" },
      ],
      files: ["MEMORY.md", "SKILL.md"],
    },
  );
  const source = await readFile(mainScriptPath, "utf8"),
    render = source.slice(
      source.indexOf("function messageNode"),
      source.indexOf("function pendingNode"),
    );
  assert.match(render, /for \(const item of usageItems\)[\s\S]*memoryCitationNode\(memoryItems\)/);
  assert.match(source, /node\.classList\.add\("turn-token-usage"\)/);
  assert.match(source, /text\.append\(label\)/);
  assert.match(source, /foldBlock\.replaceChildren\(fold, divider\)/);
  assert.match(source, /usageHost\.append\(tokenUsage\)/);
  assert.match(source, /activity\.turn_token_usage/);
  assert.match(source, /turn-live-usage/);
  assert.match(source, /liveTurnTokenUsageText\(usage\)/);
  assert.match(source, /hitRate: cacheHitPercent\(item\)\.toFixed\(0\)/);
  const [stylesheet, translations] = await Promise.all([
    readFile(stylesheetPath, "utf8"),
    readFile(new URL("../src/i18n.js", import.meta.url), "utf8"),
  ]);
  assert.match(
    stylesheet,
    /\.tool-group-summary\.running \.tool-summary-label,\s*\.turn-live-usage\s*\{[^}]*animation:\s*tool-summary-shimmer/s,
  );
  assert.match(
    stylesheet,
    /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.tool-group-summary\.running \.tool-summary-label,\s*\.turn-live-usage\s*\{[^}]*animation:\s*none/s,
  );
  assert.match(translations, /liveTurnTokenUsage: "\{total\} tokens · \{hitRate\}% cached"/);
  assert.match(translations, /liveTurnTokenUsage: "\{total\} Token · 缓存 \{hitRate\}%"/);
});

test("message copy follows text before tools and completion metadata", async () => {
  const source = await readFile(mainScriptPath, "utf8"),
    stylesheet = await readFile(stylesheetPath, "utf8"),
    render = source.slice(
      source.indexOf("function messageNode"),
      source.indexOf("function pendingNode"),
    );
  assert.match(
    render,
    /for \(const item of ordinaryItems\)[\s\S]*copy = copyText \? messageCopyButton\(copyText\) : null,[\s\S]*tools = toolGroupNode\(m,[\s\S]*toolRow\.appendChild\(tools\)[\s\S]*toolRow\.appendChild\(copy\)[\s\S]*usageItems/,
  );
  const copyStyle = stylesheet.match(/(?:^|\n)\.message-copy\s*\{[^}]*\}/s)?.[0] || "";
  assert.match(copyStyle, /position:\s*absolute/);
  assert.match(copyStyle, /right:\s*0/);
  assert.match(stylesheet, /\.message\.user \.message-body\s*\{[^}]*padding:\s*0 28px 0 0/s);
  assert.match(
    stylesheet,
    /\.message-tool-row > \.tool-message-copy\s*\{[^}]*top:\s*13px;[^}]*right:\s*0;[^}]*bottom:\s*auto;/s,
  );
  assert.match(stylesheet, /\.message-tool-row\s*\{[^}]*display:\s*flow-root;/s);
  assert.match(
    stylesheet,
    /\.message\.user \.message-copy\s*\{[^}]*right:\s*-8px;[^}]*bottom:\s*0/s,
  );
  assert.match(
    stylesheet,
    /\.message\.user\.has-turn-usage > \.message-body > \.message-copy\s*\{[^}]*right:\s*8px;/s,
  );
});

test("completed turn actions offer copy and fork from the selected turn", async () => {
  const [source, html] = await Promise.all([
    readFile(mainScriptPath, "utf8"),
    readFile(new URL("../index.html", import.meta.url), "utf8"),
  ]);
  const layout = source.slice(
    source.indexOf("function layoutTurnGroup"),
    source.indexOf("function messageNode"),
  );
  assert.match(layout, /if \(completed && finalNode && group\.turnId && !silentAssistantFinal/);
  assert.match(layout, /copy\?\.remove\(\)/);
  assert.match(layout, /turnActionMenu\(text, state\.current\?\.id, group\.turnId\)/);
  assert.match(source, /add\("copyMessage"/);
  assert.match(source, /add\("forkSession", \(\) => showForkDialog\(threadId, turnId\)\)/);
  assert.match(source, /command: "thread_fork_start", thread_id: threadId, last_turn_id: turnId/);
  assert.match(
    source,
    /command: "thread_fork_start", thread_id: threadId, last_turn_id: turnId, worktree/,
  );
  assert.match(html, /id="forkCurrentBtn"/);
  assert.match(html, /id="forkWorktreeBtn"/);
});

test("long assistant output collapses by viewport with controls at the message bottom", async () => {
  const [source, stylesheet, translations] = await Promise.all([
    readFile(mainScriptPath, "utf8"),
    readFile(stylesheetPath, "utf8"),
    readFile(new URL("../src/i18n.js", import.meta.url), "utf8"),
  ]);
  assert.equal(shouldCollapseAssistantOutput(700, 600), true);
  assert.equal(shouldCollapseAssistantOutput(600, 600), false);
  assert.equal(shouldCollapseAssistantOutput(319, 200), false);
  assert.equal(shouldCollapseUserMessage(226, 22.5), false);
  assert.equal(shouldCollapseUserMessage(240, 22.5), true);
  assert.match(source, /shouldCollapseAssistantOutput\(output\.scrollHeight/);
  assert.match(source, /shouldCollapseUserMessage\(\s*output\.scrollHeight/);
  assert.match(stylesheet, /max-height:\s*16em/);
  assert.match(stylesheet, /\.user-output\.collapsible:not\(\.expanded\)/);
  assert.match(stylesheet, /max-height:\s*15em/);
  assert.match(source, /body\.appendChild\(toggle\)/);
  assert.ok(
    source.indexOf("body.appendChild(toggle)") < source.indexOf("const copyText = content"),
    "the disclosure belongs directly below the response, before tool activity",
  );
  assert.match(source, /preserveMessageElementPosition\(anchor/);
  assert.match(source, /if \(toggle\.textContent !== label\) toggle\.textContent = label/);
  assert.match(stylesheet, /\.assistant-output\.collapsible:not\(\.expanded\)/);
  assert.match(stylesheet, /\.message-detail-toggle\s*\{[^}]*border-radius:\s*999px/s);
  assert.match(translations, /expandMessageDetails:\s*"展开详情"/);
  assert.match(translations, /collapseMessageDetails:\s*"收起"/);
  assert.match(translations, /expandUserMessage:\s*"展开全文"/);
});

test("view image uses an image tool icon", async () => {
  const [source, stylesheet] = await Promise.all([
    readFile(mainScriptPath, "utf8"),
    readFile(stylesheetPath, "utf8"),
  ]);
  assert.match(source, /"web_search", "view_image"/);
  assert.match(stylesheet, /\.tool-icon\.view_image::before/);
});

test("multi-file tool summaries show compact relative file paths", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  assert.equal(compactToolFilePath("src/components/main.js"), "src/…/main.js");
  assert.equal(compactToolFilePath("/repo/web-ui/src/main.js", "/repo"), "web-ui/…/main.js");
  assert.equal(
    toolFileList(
      [
        { file_paths: ["src/a/main.js", "src/b/state.js"] },
        { file_paths: ["tests/demo.test.js", "docs/guide.md"] },
      ],
      "",
      3,
    ),
    "src/…/main.js, src/…/state.js, tests/demo.test.js +1",
  );
  assert.match(source, /editedFileList \|\| \(editedFiles/);
  assert.match(source, /toolFileList\(tools, state\.current\?\.cwd\)/);
});

test("context compaction renders as a persistent special message", async () => {
  const [source, stylesheet, translations] = await Promise.all([
    readFile(mainScriptPath, "utf8"),
    readFile(stylesheetPath, "utf8"),
    readFile(new URL("../src/i18n.js", import.meta.url), "utf8"),
  ]);
  assert.match(source, /item\.kind === "context_compaction"/);
  assert.match(source, /messagePersistsWhenTurnCollapsed\(group\.messages\[index\]\)/);
  assert.equal(messagePersistsWhenTurnCollapsed({ category: "compaction" }), true);
  assert.match(source, /visibleLeadingNodes/);
  assert.match(stylesheet, /\.context-compaction-notice/);
  assert.match(translations, /contextCompactionComplete:\s*"上下文已压缩"/);
});

test("composer command picker receives skills and starts compaction in the demo", async () => {
  const command = await demoClient();
  const skills = result(command({ command: "skills_list", thread_id: "demo-thread-web-ui" }));
  assert.equal(skills.skills[0].name, "demo");
  const compact = result(command({ command: "thread_compact", thread_id: "demo-thread-web-ui" }));
  assert.equal(compact.status, "started");
});

test("computer-use tool output exposes its latest inline screenshot", () => {
  const first = "data:image/png;base64,YQ==";
  const latest = "data:image/jpeg;base64,Yg==";
  const output = {
    result: {
      contentItems: [
        { type: "image", mimeType: "image/png", data: "YQ==" },
        { output: JSON.stringify({ image_url: latest }) },
      ],
    },
  };
  assert.deepEqual(toolOutputImageUrls(output), [first, latest]);
  assert.equal(toolOutputImageUrl(output), latest);
  assert.equal(
    toolOutputImageUrl({
      content: [{ type: "image", mimeType: "image/png", data: "YQ==" }, { image_url: latest }],
    }),
    latest,
  );
  assert.equal(toolOutputImageUrl(JSON.stringify({ output: { image_url: first } })), first);
  assert.equal(toolOutputImageUrl({ image_url: "https://example.com/tracker.png" }), null);
});

test("live demo exposes a computer-use screenshot while its turn is active", async () => {
  const command = await demoClient(),
    threadId = "demo-thread-web-ui";
  result(command({ command: "send", thread_id: threadId, text: "Take a screenshot" }));
  for (let poll = 0; poll < 4; poll++) result(command({ command: "pending_messages" }));
  for (let poll = 0; poll < 18; poll++)
    result(command({ command: "thread_activity", thread_id: threadId }));
  const page = result(command({ command: "messages", thread_id: threadId, limit: 30 }));
  const message = page.messages.findLast((entry) =>
    entry.tools?.some((tool) => tool.name === "mcp__cua_repl__js" && tool.has_image),
  );
  assert.ok(message);
  const detail = result(
    command({
      command: "tool_content",
      thread_id: threadId,
      message_index: message.message_index,
      tool_index: 0,
    }),
  );
  assert.equal(toolOutputImageUrls(detail.tool.output).length, 2);
  assert.match(toolOutputImageUrl(detail.tool.output), /^data:image\/png;base64,/);
  const source = await readFile(mainScriptPath, "utf8");
  assert.match(source, /list\.appendChild\(toolCallImagesNode\(imageTool, threadId\)\)/);
  assert.match(source, /toolImageGalleryNode\(/);
});

test("session writer ownership drives read-only UI and explicit release", async () => {
  const client = await demoClient();
  const watch = result(await client({ command: "thread_watch", thread_id: "demo-active" }));
  assert.equal(watch.writer_lock.state, "owned");
  assert.equal(watch.writer_lock.read_only, false);
  const released = result(
    await client({ command: "thread_writer_release", thread_id: "demo-active" }),
  );
  assert.equal(released.writer_lock.state, "released");
  assert.equal(released.writer_lock.read_only, true);

  const [source, html, stylesheet, translations] = await Promise.all([
    readFile(mainScriptPath, "utf8"),
    readFile(indexPath, "utf8"),
    readFile(stylesheetPath, "utf8"),
    readFile(new URL("../src/i18n.js", import.meta.url), "utf8"),
  ]);
  assert.match(html, /id="writerLockNotice"/);
  assert.match(html, /id="writerLockBtn"/);
  assert.match(source, /command: releasing \? "thread_writer_release" : "thread_writer_acquire"/);
  assert.match(source, /stateName === "external"\s*\? "sessionInUse"/);
  assert.match(source, /readOnly = !currentThreadWritable\(\)/);
  assert.match(source, /function currentThreadQueueable\(\)/);
  assert.match(source, /submit\.disabled =[^;]*!queueable/);
  assert.doesNotMatch(
    source,
    /if \(name === "steer" && !currentThreadWritable\(\)\) name = "send"/,
  );
  assert.match(source, /queueOnlyPlaceholder/);
  assert.match(stylesheet, /\.composer-shell\.read-only/);
  assert.match(translations, /sessionInUse:\s*"会话已被其他 app-server 使用 · 只读"/);
  assert.match(translations, /queueWithoutLockAria:\s*"加入 queue，不获取会话锁"/);
});

test("queued messages expose withdraw and convert-to-steer actions", async () => {
  const [source, stylesheet, translations] = await Promise.all([
    readFile(mainScriptPath, "utf8"),
    readFile(stylesheetPath, "utf8"),
    readFile(new URL("../src/i18n.js", import.meta.url), "utf8"),
  ]);
  assert.match(source, /function convertPendingToSteer/);
  assert.match(source, /command: "pending_message_delete"/);
  assert.match(source, /command: "steer"/);
  assert.match(source, /className = "outbox-menu"/);
  assert.match(source, /existingById/);
  assert.match(source, /entry\.status !== "failed"/);
  assert.match(source, /entry\.status === "failed" \|\|/);
  assert.match(source, /\["app_server_queue", "demo_wasm"\]\.includes\(entry\.source\)/);
  assert.match(source, /if \(!withdrawable\)/);
  assert.match(source, /signal.className = "delivery-signal"/);
  assert.match(stylesheet, /\.outbox-delete\s*\{[^}]*color:\s*var\(--text\)/s);
  assert.match(translations, /serverAccepted:/);
  const withdrawFlow = source.slice(
    source.indexOf("async function deletePending"),
    source.indexOf("async function convertPendingToSteer"),
  );
  assert.match(withdrawFlow, /refreshPending\(\{ preserveOptimistic: false \}\)/);
  assert.match(
    source,
    /function schedulePendingFallback\(reset = false\)[\s\S]*?state\.eventStreamConnected[\s\S]*?state\.pending\.some\(\(entry\) => entry\.thread_id === state\.current\?\.id && entry\.action !== "draft"\)/,
  );
  const convertFlow = source.slice(
    source.indexOf("async function convertPendingToSteer"),
    source.indexOf("function olderButton"),
  );
  assert.match(convertFlow, /submission_id: submissionId/);
  const acceptedFlow = convertFlow.slice(0, convertFlow.indexOf("} catch (error)"));
  assert.doesNotMatch(acceptedFlow, /preserveOptimistic: false/);
});

test("a queued card renders Steering before Queue without aborting session refresh", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const pendingSource = source.slice(
    source.indexOf("function pendingNode(entry) {"),
    source.indexOf("function renderPending() {"),
  );
  const created = [];
  const document = {
    createElement(tag) {
      const node = {
        tag,
        children: [],
        dataset: {},
        append(...children) {
          this.children.push(...children);
        },
        appendChild(child) {
          this.children.push(child);
        },
        prepend(child) {
          this.children.unshift(child);
        },
        setAttribute() {},
      };
      created.push(node);
      return node;
    },
  };
  const entry = {
    id: "queued-1",
    thread_id: "sample",
    text: "queued prompt\n[Image attachment]",
    action: "queue",
    status: "queued",
    source: "app_server_queue",
  };
  const context = {
    document,
    state: { current: { id: "sample" }, pending: [entry] },
    markdownNode: () => document.createElement("span"),
    markdownOptions: () => ({}),
    currentThreadWritable: () => false,
    tr: (key) => key,
    run: () => {},
  };
  const trayClasses = new Set(["compact"]);
  context.$ = () => ({ classList: { remove: (name) => trayClasses.delete(name) } });
  context.syncOutboxCompactLabel = () => {};
  runInNewContext(`${pendingSource}\npendingNode(${JSON.stringify(entry)})`, context);
  const preview = created.find((node) => node.className === "outbox-preview message-body");
  assert.equal(preview.tag, "button");
  assert.equal(preview.textContent, entry.text);
  preview.onclick({ detail: 1 });
  assert.equal(trayClasses.has("compact"), false);
  const convert = created.find(
    (node) => node.tag === "button" && node.textContent === "convertToSteer",
  );
  assert.ok(convert);
  assert.equal(convert.className, "outbox-steer-action");
  assert.notEqual(convert.disabled, true);
  const meta = created.find((node) => node.className === "outbox-meta");
  assert.deepEqual(
    meta.children.filter((node) => node === convert || node.className === "outbox-mode").map((node) => node.textContent),
    ["convertToSteer", "queue"],
  );
  assert.ok(
    created.some((node) => node.tag === "button" && node.textContent === "dropQueuedMessage"),
  );
});

test("queued Steering action uses the requested English and Chinese labels", async () => {
  const translations = await readFile(new URL("../src/i18n.js", import.meta.url), "utf8");
  assert.match(translations, /convertToSteer: "Steering"/);
  assert.match(translations, /convertToSteer: "转为引导"/);
});

test("notice badge keeps the selected update across arrivals and temporary collapse", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const nodes = new Map();
  const $ = (id) => {
    if (!nodes.has(id)) nodes.set(id, {
      setAttribute(name, value) { this[name] = value; },
      replaceChildren(node) { this.firstChild = node; },
    });
    return nodes.get(id);
  };
  const updates = [{ item_id: "b", text: "Second" }, { item_id: "a", text: "First" }];
  const context = { $,
    markdownOptions: (threadId) => ({ threadId }),
    markdownNode: (source, options) => ({ source, options }),
    state: { current: { id: "test" } }, answeredAsyncQuestions: new Set(),
    asyncNoticesByThread: new Map([["test", updates]]), run: (fn) => fn(), command: async () => ({}) };
  runInNewContext(
    source.slice(source.indexOf("const noticeSelection"), source.indexOf("const answeredAsyncQuestions")) +
    "\nlet asyncQuestionStateVersion = 0;\n" +
    source.slice(source.indexOf('$("asyncNoticeToggle").onclick'), source.indexOf('$("asyncQuestionHideBtn").onclick')) +
    "\nrenderAsyncNotice()", context);
  assert.equal($("asyncNoticeCount").textContent, "2");
  assert.equal($("asyncNoticeText").hidden, true);
  $("asyncNoticeToggle").onclick();
  $("asyncNoticeNext").onclick();
  assert.equal($("asyncNoticeText").firstChild.source, "First");
  const selected = $("asyncNoticeText").firstChild;
  assert.equal(selected.options.threadId, "test");
  $("asyncNoticeText").scrollTop = 42;
  updates.unshift({ item_id: "c", text: "Third" });
  runInNewContext("renderAsyncNotice()", context);
  assert.equal($("asyncNoticePosition").textContent, "3/3");
  assert.equal($("asyncNoticeText").firstChild, selected);
  assert.equal($("asyncNoticeText").scrollTop, 42);
  $("asyncNoticeToggle").onclick();
  $("asyncNoticeToggle").onclick();
  assert.equal($("asyncNoticeText").firstChild.source, "First");
  assert.equal($("asyncNoticeText").firstChild, selected);
  $("asyncNoticePrev").onclick();
  await $("asyncNoticeDismiss").onclick();
  assert.equal($("asyncNoticeCount").textContent, "2");
  assert.equal($("asyncNoticeText").firstChild.source, "First");
  updates[2].text = "**Revised**";
  runInNewContext("renderAsyncNotice()", context);
  assert.equal($("asyncNoticeText").firstChild.source, "**Revised**");
  assert.equal($("asyncNoticeText").scrollTop, 0);
  context.asyncNoticesByThread.set("other", [updates[2]]);
  context.state.current = { id: "other" };
  runInNewContext("renderAsyncNotice()", context);
  $("asyncNoticeToggle").onclick();
  assert.equal($("asyncNoticeText").firstChild.options.threadId, "other");
});

test("async clarification recovers when its live event was missed", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const refreshSource = source.slice(
    source.indexOf("async function refreshAsyncQuestions(threadId) {"),
    source.indexOf("async function submitAsyncQuestion(event) {"),
  );
  let timer;
  const state = { current: { id: "sample" }, activeTurnId: "turn-a" };
  const questions = [{ item_id: "call-1", turn_id: "turn-a", questions: [{ title: "Font?" }] }];
  const stored = new Map();
  let renders = 0;
  const context = {
    state,
    document: { hidden: false },
    pinLayout: { show_priority: true },
    renderProjects() {},
    asyncQuestionsByThread: stored,
    asyncNoticesByThread: new Map(),
    asyncQuestionStateVersion: 0,
    command: async () => ({ questions, notices: [{item_id: "update-1", text: "Progress"}] }),
    snapshotIsCurrent: () => true,
    renderAsyncQuestion: () => renders++,
    setTimeout: (callback, delay) => {
      timer = { callback, delay };
      return 1;
    },
    clearTimeout: () => {},
  };
  runInNewContext(`${refreshSource}\nscheduleAsyncQuestionRefresh()`, context);
  assert.equal(timer.delay, 20_000);
  await timer.callback();
  assert.equal(stored.get("sample")[0].item_id, "call-1");
  assert.equal(context.asyncNoticesByThread.get("sample")[0].text, "Progress");
  assert.equal(renders, 1);
  assert.match(
    source,
    /if \(result\?\.changed\) \{[\s\S]*?refreshAsyncQuestions\(state\.current\.id\)/,
  );
  assert.match(
    source,
    /if \(state\.eventStreamConnected && state\.current\?\.id\)\s*\{\s*refreshAsyncQuestions/,
  );
});

test("discarding one queued message leaves the composer and other queued messages intact", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const dropSource = source.slice(
    source.indexOf("async function dropPending(entry, button) {"),
    source.indexOf("async function convertPendingToSteer(entry, button) {"),
  );
  const entry = { id: "first", thread_id: "sample", action: "queue", status: "queued" };
  const other = { id: "second", thread_id: "sample", action: "queue", status: "queued" };
  const requests = [];
  const state = { current: { id: "sample" }, pending: [entry, other] };
  const context = {
    state,
    command: async (request) => {
      requests.push(request);
      return { deleted: true, discarded: true };
    },
    renderPending: () => {},
    notify: () => {},
    tr: (key) => key,
  };
  await runInNewContext(
    `${dropSource}\ndropPending(${JSON.stringify(entry)}, { disabled: false, isConnected: true })`,
    context,
  );
  assert.equal(requests.length, 1);
  assert.equal(requests[0].command, "pending_message_delete");
  assert.equal(requests[0].id, "first");
  assert.equal(requests[0].discard, true);
  assert.deepEqual(
    state.pending.map((item) => item.id),
    ["second"],
  );
  state.pending = [{ ...entry, status: "unconfirmed" }, other];
  await runInNewContext(dropSource + "\ndropPending(state.pending[0], {})", context);
  assert.equal(requests.length, 1);
  assert.deepEqual(state.pending.map((item) => item.id), ["second"]);
  assert.doesNotMatch(dropSource, /restorePendingDraft|saveDraft|composerAttachments/);
});

test("a merge receipt retires only the replaced local cards before refreshing", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const handler = source.slice(source.indexOf("async function mergePendingMessages("), source.indexOf("function olderButton()"));
  const entry = { thread_id: "thread", id: "a" };
  const state = { current: { id: "thread" }, pending: [
    entry, { ...entry, id: "b" }, { ...entry, id: "new" },
  ] };
  const context = {
    state, entry, pendingSnapshotGeneration: 6, pendingAppliedGeneration: 4,
    command: async () => ({ removed_ids: ["a", "b"], merged_count: 2 }),
    refreshPending: async () => {
      assert.equal(context.pendingAppliedGeneration, 7);
      assert.deepEqual(Array.from(state.pending, (item) => item.id), ["new"]);
    },
    notify() {}, renderPending() {}, tr: (key) => key,
  };
  await runInNewContext(handler + "\nmergePendingMessages(entry, {})", context);
});

test("Queue to Steer rechecks the server writer before withdrawing the queued message", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const convertSource = source.slice(
    source.indexOf("async function convertPendingToSteer(entry, button) {"),
    source.indexOf("async function mergePendingMessages(entry, button) {"),
  );
  const entry = {
    id: "queued-1",
    thread_id: "sample",
    text: "queued prompt\n[Image attachment]",
    action: "queue",
    status: "queued",
  };
  const state = {
    current: { id: "sample" },
    threadWriterLock: { state: "checking" },
    pending: [entry],
    pendingInFlight: new Set(),
    lastMessageIndex: 8,
  };
  const button = { disabled: false, isConnected: true };
  const calls = [];
  const image = { type: "image", url: "data:image/png;base64,AAAA" };
  let steerRequest = null;
  const notices = [];
  const context = {
    state,
    command: async (request) => {
      calls.push(request.command);
      if (request.command === "thread_watch") return { writer_lock: { state: "owned" } };
      if (request.command === "pending_message_delete")
        return { text: "queued prompt", attachments: [image] };
      if (request.command === "steer") {
        steerRequest = request;
        return { status: "steered" };
      }
      throw new Error(`unexpected command: ${request.command}`);
    },
    applyThreadWriterLock: (lock) => (state.threadWriterLock = lock),
    requireCurrentThreadWriter: () => {
      if (state.threadWriterLock.state !== "owned") throw new Error("writer unavailable");
    },
    refreshActivity: async () => ({ activity: { active_turn_id: "active-turn" } }),
    newSubmissionId: () => "converted-steer-1",
    pendingInputSummary,
    renderPending: () => {},
    notify: (message) => notices.push(message),
    openThread: async () => {},
    tr: (key) => key,
  };
  await runInNewContext(
    `${convertSource}\nconvertPendingToSteer(${JSON.stringify(entry)}, button)`,
    {
      ...context,
      button,
    },
  );
  assert.deepEqual(calls, ["thread_watch", "pending_message_delete", "steer"]);
  assert.equal(
    state.pending.some((item) => item.id === entry.id),
    false,
  );
  assert.equal(state.pending[0].action, "steer");
  assert.deepEqual(steerRequest.attachments, [image]);
  assert.equal(steerRequest.text, "queued prompt");
  assert.equal(state.pending[0].text, "queued prompt\n[Image attachment]");
  assert.equal(button.disabled, false);
  assert.deepEqual(notices, ["queueConverted"]);

  state.threadWriterLock = { state: "checking" };
  state.pending = [entry];
  calls.length = 0;
  const blocked = {
    ...context,
    command: async (request) => {
      calls.push(request.command);
      return { writer_lock: { state: "external" } };
    },
  };
  await assert.rejects(
    runInNewContext(`${convertSource}\nconvertPendingToSteer(${JSON.stringify(entry)}, button)`, {
      ...blocked,
      button,
    }),
    /writer unavailable/,
  );
  assert.deepEqual(calls, ["thread_watch"]);
  assert.equal(button.disabled, false);
  assert.equal(state.pending[0].id, entry.id);
});

test("failed Queue to Steer restores the image and prompt to the composer", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const convertSource = source.slice(
    source.indexOf("async function convertPendingToSteer(entry, button) {"),
    source.indexOf("async function mergePendingMessages(entry, button) {"),
  );
  const image = { type: "image", url: "data:image/png;base64,AAAA" };
  const entry = {
    id: "queued-image",
    thread_id: "sample",
    text: "queued prompt\n[Image attachment]",
    action: "queue",
    status: "queued",
  };
  const textarea = { value: "new draft" };
  const state = {
    current: { id: "sample" },
    pending: [entry],
    pendingInFlight: new Set(),
    drafts: new Map(),
    attachmentDrafts: new Map(),
    composerAttachments: [],
    lastMessageIndex: 8,
  };
  const context = {
    state,
    command: async (request) => {
      if (request.command === "thread_watch") return { writer_lock: { state: "owned" } };
      if (request.command === "pending_message_delete")
        return { text: "queued prompt", attachments: [image] };
      if (request.command === "steer") throw new Error("turn ended");
      throw new Error(`unexpected command: ${request.command}`);
    },
    applyThreadWriterLock: () => {},
    requireCurrentThreadWriter: () => {},
    refreshActivity: async () => ({ activity: { active_turn_id: "turn-1" } }),
    newSubmissionId: () => "steer-image",
    pendingInputSummary,
    restorePendingDraft,
    renderPending: () => {},
    refreshPending: async () => {},
    renderComposerAttachments: () => {},
    resizeComposerTextarea: () => {},
    setSendMode: () => {},
    saveDraft: (id, value) => state.drafts.set(id, value),
    $: () => textarea,
    tr: (key) => key,
  };
  await assert.rejects(
    runInNewContext(
      `${convertSource}\nconvertPendingToSteer(${JSON.stringify(entry)}, { disabled: false, isConnected: true })`,
      context,
    ),
    /turn ended/,
  );
  assert.equal(textarea.value, "new draft\n\nqueued prompt");
  assert.deepEqual(state.composerAttachments, [image]);
  assert.equal(state.pending.length, 0);
});

test("queued text messages expose an ordered merge action", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  assert.match(source, /command: "pending_messages_merge"/);
  assert.match(source, /mergeableQueueCount > 1/);
  assert.match(source, /refreshPending\(\{ preserveOptimistic: false \}\)/);
});

test("turn menu opens an identified full-screen temporary conversation", async () => {
  const [source, stylesheet, html] = await Promise.all([
    readFile(mainScriptPath, "utf8"),
    readFile(stylesheetPath, "utf8"),
    readFile(indexPath, "utf8"),
  ]);
  assert.match(
    html,
    /id="temporaryPanelBtn"[\s\S]*class="tool-toggle"/,
    "the temporary entry belongs immediately before Tools",
  );
  assert.match(html, /id="temporaryPanelBtn"[\s\S]*?hidden/);
  assert.match(
    stylesheet,
    /\.head-actions \.temporary-toggle:not\(\[hidden\]\)/,
    "the mobile header must not override an unavailable temporary entry",
  );
  assert.doesNotMatch(html, /temporaryDraftBtn/);
  assert.match(
    html,
    /id="composerStatus"[\s\S]*?id="composerReference"[\s\S]*?class="composer-shell"/,
    "the reference annotation sits between composer status and input",
  );
  const temporaryPanel = html.slice(
    html.indexOf('class="temporary-chat"'),
    html.indexOf('<section class="tools"'),
  );
  assert.match(temporaryPanel, /class="thread-head temporary-head"/);
  assert.match(temporaryPanel, /class="composer-shell temporary-composer-shell"/);
  assert.match(temporaryPanel, /id="temporaryIdBtn"/);
  assert.doesNotMatch(temporaryPanel, /tool-toggle/, "temporary chat has no toolbar action");
  assert.match(html, /id="selectionTemporaryBtn"/);
  assert.match(html, /id="temporaryReference"/);
  assert.match(
    source,
    /add\("temporaryConversation", \(\) => run\(\(\) => createTemporaryThread\(threadId, turnId\)\)\)/,
  );
  assert.match(source, /command: "temporary_thread_create"/);
  assert.match(source, /command: "temporary_turn_start"/);
  assert.match(source, /command: "temporary_turn_interrupt"/);
  assert.match(source, /last_turn_id: turnId/);
  assert.match(source, /state\.temporaryThreads\.set\(key, temporary\)/);
  assert.match(source, /state\.activeTemporaryBySource\.set\(sourceThreadId, key\)/);
  assert.match(source, /createTemporaryThread\(sourceThreadId, selection\.turnId, selection\)/);
  assert.doesNotMatch(source, /mode === "temp"/);
  assert.match(stylesheet, /\.temporary-activity\.running\s*\{/);
  assert.match(stylesheet, /\.composer-shell\.submitting #temporarySendBtn \.submit-spinner/);
  const insertHandler = source.slice(
    source.indexOf('$("selectionInsertBtn").onclick'),
    source.indexOf("function syncScrim()"),
  );
  assert.match(insertHandler, /setComposerReference\(selection\)/);
  assert.doesNotMatch(insertHandler, /insertComposerText/);
  assert.match(stylesheet, /\.temporary-chat\.open\s*\{[\s\S]*?transform:\s*none/);
  assert.match(stylesheet, /\.temporary-chat\s*\{[\s\S]*?inset:\s*0;[\s\S]*?width:\s*100%/);
  assert.match(stylesheet, /\.selection-actions\s*\{[^}]*position:\s*fixed/s);

  const command = await demoClient();
  const temporary = result(
    command({
      command: "temporary_thread_create",
      thread_id: "demo-thread-web-ui",
      last_turn_id: "demo-turn-1",
    }),
  );
  assert.equal(temporary.thread.ephemeral, true);
  assert.equal(temporary.thread.forked_from_id, "demo-thread-web-ui");
  assert.match(temporary.thread.id, /demo-turn-1-1$/);
  const another = result(
    command({
      command: "temporary_thread_create",
      thread_id: "demo-thread-web-ui",
      last_turn_id: "demo-turn-2",
    }),
  );
  assert.notEqual(another.thread.id, temporary.thread.id);
  const sameTurn = result(
    command({
      command: "temporary_thread_create",
      thread_id: "demo-thread-web-ui",
      last_turn_id: "demo-turn-1",
    }),
  );
  assert.notEqual(sameTurn.thread.id, temporary.thread.id);
  const turn = result(
    command({
      command: "temporary_turn_start",
      thread_id: temporary.thread.id,
      text: "Explain this selection",
      submission_id: "temporary-test-1",
      attachments: [],
    }),
  );
  assert.equal(turn.turn_id, "demo-temporary-turn");
  assert.match(turn.demo_reply, /in-memory temporary branch/);
});

test("tool group summary demo returns a concise answer", async () => {
  const command = await demoClient();
  const completed = result(
    command({
      command: "tool_group_summarize",
      thread_id: "demo-thread-web-ui",
      message_index: 2,
    }),
  );
  assert.equal(completed.status, "completed");
  assert.match(completed.text, /inspected the project/);
});

test("failed Temp creation leaves the main composer untouched", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const createSource = source.slice(
    source.indexOf(
      "async function createTemporaryThread(sourceThreadId, turnId, selection = null) {",
    ),
    source.indexOf("async function sendTemporaryMessage() {"),
  );
  const message = { value: "Retry in the main conversation" };
  const temporaryText = { value: "" };
  let panelOpened = false;
  const context = {
    state: {
      current: { id: "sample" },
      temporaryCreating: false,
      temporaryThreads: new Map(),
      activeTemporaryBySource: new Map(),
    },
    $: (id) => ({ messageText: message, temporaryText })[id] || { hidden: true },
    notify: () => {},
    tr: (value) => value,
    renderTemporaryMessages: () => {},
    openTemporaryPanel: () => {
      panelOpened = true;
    },
    command: async () => {
      throw new Error("fork failed");
    },
  };
  await assert.rejects(
    runInNewContext(`${createSource}\ncreateTemporaryThread("sample", "turn-1")`, context),
    /fork failed/,
  );
  assert.equal(message.value, "Retry in the main conversation");
  assert.equal(panelOpened, true);
  assert.equal(context.state.temporaryCreating, false);
  assert.equal(context.state.temporaryThreads.size, 1);
  assert.equal(context.state.temporaryThread.error, "fork failed");
  context.command = async () => ({ thread: { id: "temp-retry" } });
  await runInNewContext(`${createSource}\ncreateTemporaryThread("sample", "turn-1")`, context);
  assert.equal(context.state.temporaryThreads.size, 1);
  assert.equal(context.state.temporaryThread.id, "temp-retry");
  assert.equal(context.state.temporaryThread.error, null);
});

test("Temp opens a creation panel before the fork completes and provides a close control", async () => {
  const [source, markup] = await Promise.all([
    readFile(mainScriptPath, "utf8"),
    readFile(new URL("../index.html", import.meta.url), "utf8"),
  ]);
  const createSource = source.slice(
    source.indexOf(
      "async function createTemporaryThread(sourceThreadId, turnId, selection = null) {",
    ),
    source.indexOf("async function sendTemporaryMessage() {"),
  );
  let finishFork;
  let panelOpened = false;
  const state = {
    current: { id: "sample" },
    temporaryCreating: false,
    temporaryThreads: new Map(),
    activeTemporaryBySource: new Map(),
  };
  const context = {
    state,
    $: () => ({ hidden: true, value: "" }),
    tr: (key) => key,
    renderTemporaryMessages: () => {},
    openTemporaryPanel: () => {
      panelOpened = true;
    },
    command: () => new Promise((resolve) => (finishFork = resolve)),
  };
  const create = runInNewContext(`${createSource}\ncreateTemporaryThread`, context);
  const pending = create("sample", "turn-1");
  assert.equal(panelOpened, true);
  assert.equal(state.temporaryThread.creating, true);
  assert.equal(state.temporaryThread.id, null);
  assert.match(markup, /id="temporaryCloseTextBtn"[^>]*data-i18n="close"/);
  assert.match(source, /\$\("temporaryCloseTextBtn"\)\.onclick = closePanels/);
  finishFork({ thread: { id: "temp-1" } });
  await pending;
  assert.equal(state.temporaryThread.creating, false);
  assert.equal(state.temporaryThread.id, "temp-1");
});

test("temporary conversations retain a separate ID for each source turn", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const createSource = source.slice(
    source.indexOf(
      "async function createTemporaryThread(sourceThreadId, turnId, selection = null) {",
    ),
    source.indexOf("async function sendTemporaryMessage() {"),
  );
  const requests = [];
  const temporaryText = { value: "" };
  const state = {
    current: { id: "sample" },
    temporaryCreating: false,
    temporaryThreads: new Map(),
    activeTemporaryBySource: new Map(),
  };
  const context = {
    state,
    $: (id) => (id === "temporaryText" ? temporaryText : { hidden: true }),
    notify: () => {},
    tr: (value) => value,
    renderTemporaryMessages: () => {},
    openTemporaryPanel: () => {},
    command: async (request) => {
      requests.push(request);
      return { thread: { id: `temp-${requests.length}` } };
    },
  };
  const create = runInNewContext(`${createSource}\ncreateTemporaryThread`, context);
  await create("sample", "turn-1");
  state.temporaryThread.draft = "unfinished turn-1 question";
  await create("sample", "turn-1");
  await create("sample", "turn-2");
  assert.equal(temporaryText.value, "");
  assert.equal(requests.length, 2);
  assert.deepEqual(
    requests.map((request) => request.last_turn_id),
    ["turn-1", "turn-2"],
  );
  assert.equal(state.temporaryThreads.size, 2);
  assert.equal(state.temporaryThread.id, "temp-2");
  assert.equal(state.activeTemporaryBySource.get("sample"), "sample:turn-2");
  await create("sample", "turn-1");
  assert.equal(state.temporaryThread.id, "temp-1");
  assert.equal(temporaryText.value, "unfinished turn-1 question");
});

test("selected text seeds only the first question in its own temporary branch", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const createSource = source.slice(
    source.indexOf(
      "async function createTemporaryThread(sourceThreadId, turnId, selection = null) {",
    ),
    source.indexOf("async function sendTemporaryMessage() {"),
  );
  const sendSource = source.slice(
    source.indexOf("async function sendTemporaryMessage() {"),
    source.indexOf("async function transcribeAudio(audio) {"),
  );
  const textarea = { value: "" },
    requests = [];
  const state = {
    current: { id: "sample" },
    temporaryCreating: false,
    temporaryThreads: new Map(),
    activeTemporaryBySource: new Map(),
  };
  const context = {
    state,
    $: (id) => (id === "temporaryText" ? textarea : { hidden: true }),
    notify: () => {},
    tr: (key) => key,
    newSubmissionId: () => "submission",
    renderTemporaryMessages: () => {},
    openTemporaryPanel: () => {},
    selectedContextPrompt: (selection, text) => `Selected: ${selection.text}\nQuestion: ${text}`,
    command: async (request) => {
      requests.push(request);
      return request.command === "temporary_thread_create"
        ? { thread: { id: `temp-${requests.length}` } }
        : { turn_id: `turn-${requests.length}` };
    },
  };
  const actions = runInNewContext(
    `${createSource}\n${sendSource}\n({ createTemporaryThread, sendTemporaryMessage })`,
    context,
  );
  const selection = { text: "still running", turnId: "active-turn", messageIndex: 7 };
  await actions.createTemporaryThread("sample", "active-turn", selection);
  assert.equal(state.temporaryThread.selection.text, "still running");
  textarea.value = "Why?";
  await actions.sendTemporaryMessage();
  assert.equal(requests[1].text, "Selected: still running\nQuestion: Why?");
  state.temporaryThread.activeTurnId = null;
  textarea.value = "And then?";
  await actions.sendTemporaryMessage();
  assert.equal(requests[2].text, "And then?");
  await actions.createTemporaryThread("sample", "active-turn");
  assert.notEqual(state.temporaryThread.id, "temp-1");
});

test("temporary tool steps count distinct native tool items across start and completion", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const eventSource = source.slice(
    source.indexOf("function handleTemporaryAppServerEvent(method, params, threadId) {"),
    source.indexOf("function handleBridgeEvent(event) {"),
  );
  const temporary = { id: "temp-1", activeTurnId: "turn-1", messages: [], toolSteps: 0 };
  const state = {
    temporaryThreads: new Map([["source:turn", temporary]]),
    temporaryThread: temporary,
  };
  let renders = 0;
  const context = {
    state,
    appServerItemTool: (item) => (item?.type === "commandExecution" ? { id: item.id } : null),
    renderTemporaryMessages: () => {
      renders++;
    },
    temporaryItemText: () => "Done",
  };
  const handle = runInNewContext(`${eventSource}\nhandleTemporaryAppServerEvent`, context);
  const tool = { type: "commandExecution", id: "call-1" };
  assert.equal(handle("item/started", { item: tool }, "temp-1"), true);
  handle("item/completed", { item: tool }, "temp-1");
  handle("item/started", { item: { ...tool, id: "call-2" } }, "temp-1");
  assert.equal(temporary.toolSteps, 2);
  assert.equal(renders, 3);
  handle("turn/completed", {}, "temp-1");
  assert.equal(temporary.activeTurnId, null);
});

test("failed Temp turn keeps its text available for an explicit retry", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const sendSource = source.slice(
    source.indexOf("async function sendTemporaryMessage() {"),
    source.indexOf("async function transcribeAudio(audio) {"),
  );
  const textarea = { value: "Inspect this turn" };
  const temporary = {
    id: "temporary-thread",
    sourceThreadId: "sample",
    messages: [],
    activeTurnId: null,
  };
  const context = {
    state: { current: { id: "sample" }, temporaryThread: temporary },
    $: () => textarea,
    newSubmissionId: () => "temp-submission",
    renderTemporaryMessages: () => {},
    command: async () => {
      throw new Error("turn start failed");
    },
  };
  await assert.rejects(
    runInNewContext(`${sendSource}\nsendTemporaryMessage()`, context),
    /turn start failed/,
  );
  assert.equal(textarea.value, "Inspect this turn");
  assert.equal(temporary.activeTurnId, null);
  assert.equal(temporary.messages.at(-1).running, false);
});

test("failed Temp turn does not overwrite another branch's draft", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const sendSource = source.slice(
    source.indexOf("async function sendTemporaryMessage() {"),
    source.indexOf("async function transcribeAudio(audio) {"),
  );
  const textarea = { value: "First branch question" };
  const first = { id: "temp-1", sourceThreadId: "sample", messages: [], activeTurnId: null };
  const second = { id: "temp-2", sourceThreadId: "sample", draft: "Second branch draft" };
  let rejectRequest;
  const context = {
    state: { current: { id: "sample" }, temporaryThread: first },
    $: () => textarea,
    newSubmissionId: () => "temp-submission",
    renderTemporaryMessages: () => {},
    command: () => new Promise((_, reject) => (rejectRequest = reject)),
  };
  const sending = runInNewContext(`${sendSource}\nsendTemporaryMessage()`, context);
  context.state.temporaryThread = second;
  textarea.value = second.draft;
  rejectRequest(new Error("turn start failed"));
  await assert.rejects(sending, /turn start failed/);
  assert.equal(first.draft, "First branch question");
  assert.equal(textarea.value, "Second branch draft");
});

test("Temp composer sends plain text to its own session ID", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const sendSource = source.slice(
    source.indexOf("async function sendTemporaryMessage() {"),
    source.indexOf("async function transcribeAudio(audio) {"),
  );
  const textarea = { value: "Inspect this turn" };
  const temporary = {
    id: "temp-123",
    sourceThreadId: "sample",
    messages: [],
    activeTurnId: null,
  };
  let sent;
  const context = {
    state: { current: { id: "sample" }, temporaryThread: temporary },
    $: () => textarea,
    newSubmissionId: () => "temp-submission",
    renderTemporaryMessages: () => {},
    command: async (request) => {
      sent = request;
      return { turn_id: "temp-turn" };
    },
  };
  await runInNewContext(`${sendSource}\nsendTemporaryMessage()`, context);
  assert.equal(sent.thread_id, "temp-123");
  assert.equal(sent.text, "Inspect this turn");
  assert.equal(temporary.activeTurnId, "temp-turn");
  assert.equal(textarea.value, "");
});

test("a lost Steer response reconciles server acceptance without trapping the composer", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const writeSource = source.slice(
    source.indexOf("async function write(name) {"),
    source.indexOf("function approval(name) {"),
  );
  const message = { value: "Check the mounting slope" };
  const state = {
    current: { id: "sample" },
    composerAttachments: [],
    composerReference: null,
    pending: [],
    pendingInFlight: new Set(),
    lastMessageIndex: 10,
    drafts: new Map(),
    attachmentDrafts: new Map(),
    referenceDrafts: new Map(),
  };
  const submitting = [];
  const calls = [];
  const context = {
    state,
    $: () => message,
    voiceRecorder: null,
    newSubmissionId: () => "steer-attempt",
    currentThreadWritable: () => true,
    pendingInputSummary: (text) => text,
    renderPending: () => {},
    setComposerSubmitting: (value) => submitting.push(value),
    command: async (request) => {
      calls.push([request.command, request.submission_id]);
      if (calls.length === 1) throw Object.assign(new Error("timeout"), { transport: true });
      return { status: "accepted", replayed: true };
    },
    closeCommandPicker: () => {},
    resizeComposerTextarea: () => {},
    saveDraft: (id, text) => state.drafts.set(id, text),
    refreshPending: async () => {
      state.pending = [{ ...state.pending[0], status: "accepted", source: "app_server_queue" }];
    },
    renderComposerAttachments: () => {},
    setComposerReference: () => {},
    openThread: async () => {},
    notify: () => {},
    tr: (key) => key,
  };
  await runInNewContext(`${writeSource}\nwrite("steer")`, context);
  assert.deepEqual(calls, [["steer", "steer-attempt"], ["steer", "steer-attempt"]]);
  assert.equal(state.pending[0].status, "accepted");
  assert.equal(state.pendingInFlight.size, 0);
  assert.equal(message.value, "");
  assert.equal(submitting.at(-1), false);
});

test("uncertain writes keep one retryable card with the original attachment and ID", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const write = source.slice(source.indexOf("async function write(name) {"), source.indexOf("function approval(name) {"));
  for (const mode of ["steer", "send"]) {
    const state = {
      current: { id: "test" }, composerAttachments: [{ type: "uploaded_image", id: "receipt" }],
      pending: [], pendingInFlight: new Set(), drafts: new Map(), attachmentDrafts: new Map(),
      referenceDrafts: new Map(),
    };
    const input = { value: "Inspect" };
    const context = {
      state, $: () => input, voiceRecorder: null, newSubmissionId: () => "same-id",
      pendingInputSummary, renderPending() {}, setComposerSubmitting() {},
      command: async () => { throw Object.assign(new Error("timeout"), { transport: true }); },
      closeCommandPicker() {}, resizeComposerTextarea() {}, saveDraft() {},
      refreshPending: async () => { state.pending = []; }, renderComposerAttachments() {},
      setComposerReference() {}, openThread: async () => {}, notify() {}, tr: key => key,
    };
    await runInNewContext(write + "\nwrite", context)(mode);
    assert.equal(state.pending.length, 1);
    const [item] = state.pending;
    assert.equal(item.status, "unconfirmed");
    assert.equal(item.retry_request.command, mode);
    assert.equal(item.retry_request.submission_id, "same-id");
    assert.equal(item.retry_request.attachments[0].id, "receipt");
    assert.equal(item.draft_text, "Inspect");
  }
});

test("a matching prompt cannot consume a message still in the native queue", () => {
  const item = { id: "later", action: "queue", source: "app_server_queue", status: "queued",
    after_message_index: 1, text: "again" };
  const history = [{ role: "user", message_index: 2, content: [{ kind: "text", text: "again" }] }];
  assert.deepEqual(reconcilePendingMessages([item], history), [item]);
  assert.deepEqual(reconcilePendingMessages([{ ...item, status: "accepted" }], history), []);
});

test("a stale writer lock cannot silently turn an explicit Steer into Queue", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const writeSource = source.slice(
    source.indexOf("async function write(name) {"),
    source.indexOf("function approval(name) {"),
  );
  const message = { value: "Check the mounting slope" };
  const state = {
    current: { id: "sample" },
    composerAttachments: [],
    composerReference: null,
    pending: [],
    pendingInFlight: new Set(),
    lastMessageIndex: 10,
    drafts: new Map(),
    attachmentDrafts: new Map(),
    referenceDrafts: new Map(),
  };
  const calls = [];
  const notifications = [];
  let finishHistoryRefresh;
  const context = {
    state,
    $: () => message,
    voiceRecorder: null,
    newSubmissionId: () => "steer-with-stale-lock",
    currentThreadWritable: () => false,
    pendingInputSummary: (text) => text,
    renderPending: () => {},
    setComposerSubmitting: () => {},
    command: async (request) => {
      calls.push(request.command);
      return { status: "steered" };
    },
    closeCommandPicker: () => {},
    resizeComposerTextarea: () => {},
    saveDraft: (id, text) => state.drafts.set(id, text),
    renderComposerAttachments: () => {},
    setComposerReference: () => {},
    openThread: () => new Promise((resolve) => (finishHistoryRefresh = resolve)),
    notify: (message) => notifications.push(message),
    tr: (key) => key,
  };
  const writing = runInNewContext(`${writeSource}\nwrite("steer")`, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["steer"]);
  assert.equal(state.pending[0].action, "steer");
  assert.equal(state.pending[0].status, "accepted");
  assert.deepEqual(notifications, []);
  finishHistoryRefresh();
  await writing;
});

test("stale writer status keeps Steer selection and submit controls available", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const lockSource = source.slice(
    source.indexOf("function applyThreadWriterLock(lock) {"),
    source.indexOf("function setComposerSubmitting(active) {"),
  );
  const submitSource = source.slice(
    source.indexOf("function syncSubmitAction() {"),
    source.indexOf("async function interruptCurrentRun("),
  );
  const controls = new Map();
  const element = (id) => {
    if (!controls.has(id))
      controls.set(id, {
        value: id === "sendMode" ? "steer" : "",
        dataset: {},
        classList: { toggle: () => {} },
        setAttribute: () => {},
      });
    return controls.get(id);
  };
  const state = {
    current: { id: "sample" },
    composerAttachments: [],
    threadWriterLock: null,
    activeTurnId: "active-turn",
    composerSubmitting: false,
    interrupting: false,
  };
  const context = {
    state,
    demoMode: false,
    syncApprovalMode() {},
    originalPromptRetry: () => null,
    $: element,
    document: { querySelector: () => element("shell") },
    tr: (key) => key,
    currentThreadWritable: () => state.threadWriterLock?.state === "owned",
    currentThreadQueueable: () => true,
    shouldOfferStop: () => true,
    syncVoiceCapability: () => {},
    syncComposerPlaceholder: () => {},
    renderAsyncQuestion: () => {},
    renderTurnError: () => {},
  };
  runInNewContext(
    `${lockSource}\n${submitSource}\napplyThreadWriterLock({state: "checking", read_only: true})`,
    context,
  );
  assert.equal(element("sendMode").value, "steer");
  assert.equal(element("sendModeToggle").disabled, false);
  assert.equal(element("submitBtn").disabled, false);
  state.activeTurnId = null;
  context.applyThreadWriterLock({ state: "unavailable", read_only: true });
  assert.equal(element("relocateThreadBtn").disabled, false);
  state.current = null;
  context.applyThreadWriterLock({ state: "unavailable", read_only: true });
  assert.equal(element("relocateThreadBtn").disabled, true);
});

test("a command timeout also covers a stalled response body", async () => {
  const source = await readFile(new URL("../src/api.js", import.meta.url), "utf8");
  const sendSource = source.slice(
    source.indexOf("async function sendCommand(request) {"),
    source.indexOf("export function recordPerformance"),
  );
  const context = {
    authenticate: async () => {},
    demoMode: false,
    monitoredJson: (response) => response.json(),
    AbortController,
    window: {
      setTimeout: (callback) => setTimeout(callback, 0),
      clearTimeout,
    },
    fetch: async (_url, options) => ({
      status: 200,
      json: () =>
        new Promise((_resolve, reject) => {
          options.signal.addEventListener("abort", () => reject(new Error("body aborted")));
        }),
    }),
  };
  await assert.rejects(
    runInNewContext(`${sendSource}\nsendCommand({command: "steer"})`, context),
    /request timed out after 30000 ms/,
  );
  await assert.rejects(
    runInNewContext(`${sendSource}\nsendCommand({command: "messages"})`, context),
    /request timed out after 30000 ms/,
  );
});

test("a slow history page does not delay writer or queue state", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const openSource = source.slice(
    source.indexOf("async function openThread("),
    source.indexOf("async function refreshThread() {"),
  );
  const locks = [];
  const state = {
    openToken: 0,
    current: null,
    pending: [],
    messageCache: new Map(),
    initialPageSize: 30,
  };
  const context = {
    state,
    goalStateVersion: 0,
    snapshotIsCurrent,
    $: (id) => ({ textContent: "", id, blur() {}, replaceChildren() {} }),
    syncSessionInstructions() {},
    renderMessageTailStatus() {},
    renderAsyncQuestion: () => {},
    renderTurnError: () => {},
    scheduleActivityFallback: () => {},
    scheduleAsyncQuestionRefresh: () => {},
    applyThreadWriterLock: (lock) => locks.push(lock.state),
    syncTemporaryForCurrent: () => {},
    resetThreadViewState: () => {},
    setTimeout: () => 0,
    refreshComposerStatus: async () => {},
    renderPending: () => {},
    renderProjects: () => {},
    renderRepairHint: () => {},
    renderThreadStatistics: () => {},
    tr: (key) => key,
    setMessageSyncPhase: () => {},
    yieldToBrowser: async () => {},
    refreshActivity: async () => {},
    refreshEditableInterruptedTurn: async () => {},
    refreshAsyncQuestions: async () => {},
    refreshLastTurnError: async () => {},
    fetchMessages: () => new Promise(() => {}),
    command: async (request) => {
      if (request.command === "thread_watch")
        return { writer_lock: { state: "owned" }, thread: { status: { type: "active" } } };
      if (request.command === "pending_messages")
        return { messages: [{ id: "queued-1", thread_id: "sample", status: "queued" }] };
      return { goal: null };
    },
    updateThreadLiveFromStatus: () => {},
    mergePendingResponse: (messages) => messages,
    renderGoalPanel: () => {},
  };
  runInNewContext(
    `${source.slice(source.indexOf("let pendingSnapshotGeneration"), source.indexOf("async function refreshPending("))}\n${openSource}\nopenThread({id: "sample", title: "sample", cwd: "/tmp"}, {quiet: true})`,
    context,
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(locks, ["checking", "owned"]);
  assert.equal(state.pending[0].status, "queued");
});

test("Queue remains actionable while writer status is still loading", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const queueableSource = source.slice(
    source.indexOf("function currentThreadQueueable() {"),
    source.indexOf("function requireCurrentThreadWriter() {"),
  );
  const state = { current: { id: "sample" }, threadWriterLock: { state: "checking" } };
  const context = { state };
  assert.equal(runInNewContext(`${queueableSource}\ncurrentThreadQueueable()`, context), true);
  state.threadWriterLock.state = "unavailable";
  assert.equal(runInNewContext(`${queueableSource}\ncurrentThreadQueueable()`, context), true);
  state.current = null;
  assert.equal(runInNewContext(`${queueableSource}\ncurrentThreadQueueable()`, context), false);
});

test("pending snapshots apply promptly and never overwrite a newer applied result", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const refreshSource = source.slice(
    source.indexOf("let pendingSnapshotGeneration = 0;"),
    source.indexOf("async function deletePending(entry, button) {"),
  );
  const resolvers = [];
  const state = { current: { id: "sample" }, pending: [] };
  const context = {
    state,
    command: () => new Promise((resolve) => resolvers.push(resolve)),
    mergePendingResponse: (messages) => messages,
    renderPending: () => {},
  };
  const { refreshPending } = runInNewContext(`${refreshSource}\n({refreshPending})`, context);
  const first = refreshPending();
  const second = refreshPending();
  resolvers[0]({ messages: [{ id: "older" }] });
  await first;
  assert.equal(state.pending[0].id, "older");
  resolvers[1]({ messages: [{ id: "newer" }] });
  await second;
  assert.equal(state.pending[0].id, "newer");
  const third = refreshPending();
  const fourth = refreshPending();
  resolvers[3]({ messages: [{ id: "latest" }] });
  await fourth;
  resolvers[2]({ messages: [{ id: "stale" }] });
  await third;
  assert.equal(state.pending[0].id, "latest");
});

test("authentication gate serializes concurrent startup requests", async () => {
  let probes = 0;
  let release;
  const gate = createAuthenticationGate(
    () =>
      new Promise((resolve) => {
        probes += 1;
        release = resolve;
      }),
  );
  const first = gate.wait();
  const second = gate.wait();
  await Promise.resolve();
  assert.equal(probes, 1);
  release();
  await Promise.all([first, second]);
  await gate.wait();
  assert.equal(probes, 1);
});

test("a transient auth failure can recover and event stream reconnects after upstream outage", async () => {
  let probes = 0;
  const gate = createAuthenticationGate(async () => {
    if (++probes === 1) throw new Error("bridge restarting");
  });
  await assert.rejects(gate.wait(), /bridge restarting/);
  await gate.wait();
  assert.equal(probes, 2);
  gate.block(new Error("session expired"));
  await assert.rejects(gate.wait(), /session expired/);
  assert.equal(probes, 2);

  const api = await readFile(new URL("../src/api.js", import.meta.url), "utf8");
  const onClose = api.slice(
    api.indexOf("eventSocket.onclose ="),
    api.indexOf("eventSocket.onerror ="),
  );
  assert.match(onClose, /emitEvent\(\{ type: "bridge_event_stream", status: "disconnected" \}\)/);
  assert.match(onClose, /eventRetryTimer = setTimeout\(connectEventStream, eventRetryDelay\)/);
  assert.doesNotMatch(onClose, /eventStreamUnavailable/);
});

test("demo session rename updates subsequent thread reads", async () => {
  const command = await demoClient();
  assert.equal(
    result(
      command({
        command: "thread_rename",
        thread_id: "demo-thread-web-ui",
        name: "Renamed demo session",
      }),
    ).status,
    "renamed",
  );
  const page = result(command({ command: "messages", thread_id: "demo-thread-web-ui", limit: 1 }));
  assert.equal(page.thread.title, "Renamed demo session");
});

test("message cache keeps three recently used sessions", () => {
  const cache = new SessionMessageCache(3);
  cache.set("one", { page: 1 });
  cache.set("two", { page: 2 });
  cache.set("three", { page: 3 });
  assert.equal(cache.get("one").page, 1);
  cache.set("four", { page: 4 });
  assert.equal(cache.get("two"), null);
  assert.equal(cache.get("one").page, 1);
  assert.equal(cache.get("three").page, 3);
  assert.equal(cache.get("four").page, 4);
  assert.equal(cache.delete("three"), true);
  assert.equal(cache.get("three"), null);
});

test("applied receipt clears a local Steer outside loaded history", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const merge = source.slice(source.indexOf("function mergePendingResponse("), source.indexOf("let pendingSnapshotGeneration"));
  const local = { id: "sent", local_submission: true, status: "accepted" };
  const merged = runInNewContext(merge + '\nmergePendingResponse([], true, [], ["sent"])', {
    state: { pending: [local, { ...local, id: "still-pending" }], pendingInFlight: new Set() },
    mergePendingSnapshot, reconcilePendingMessages,
  });
  assert.deepEqual(Array.from(merged, (item) => item.id), ["still-pending"]);
});

test("local prompt bridges the applied receipt until its own prompt appears", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const merge = source.slice(source.indexOf("function mergePendingResponse("), source.indexOf("let pendingSnapshotGeneration"));
  const state = { pending: [{ id: "mine", text: "hello", preview: true, local_submission: true,
    status: "accepted", after_message_index: 7 }], pendingInFlight: new Set() };
  const context = { state, mergePendingSnapshot, reconcilePendingMessages };
  const update = runInNewContext(merge + "\nmergePendingResponse", context);
  state.pending = update([], true, [], ["mine"]);
  assert.equal(state.pending[0].handoff, true);
  const user = (index, text) => ({ role: "user", message_index: index, content: [{ kind: "text", text }] });
  state.pending = update([], true, [user(7, "hello"), user(8, "other")]);
  assert.equal(state.pending.length, 1);
  assert.equal(update([], true, [user(9, "hello")]).length, 0);
});

test("subagent tail preserves live events through stale snapshots and session switches", async () => {
  const { subagentProgress } = await import("../src/subagent-progress.js");
  const view = subagentProgress();
  view.reset("parent");
  const stale = view.request();
  const worker = { type: "subAgentActivity", kind: "started", agentThreadId: "child", agentPath: "/parent/worker", id: "start", startedAtMs: 1000 };
  assert.ok(view.event("parent", worker));
  assert.equal(view.event("parent", worker), false);
  assert.equal(view.snapshot("parent", stale, []), false);
  view.snapshot("parent", view.request(), []);
  assert.equal(view.agents.length, 1);
  assert.ok(view.tracking);
  view.snapshot("parent", view.request(), [{ ...view.agents[0], status: "running", tool: "terminal_wait", tool_running: true }]);
  assert.equal(view.agents[0].tool, "terminal_wait");
  view.event("parent", { ...worker, id: "end", kind: "completed", completedAtMs: 3000 });
  assert.equal(view.tracking, false);
  view.reset("another");
  assert.equal(view.event("parent", worker), false);
  assert.equal(view.agents.length, 0);
});

test("streamed queue wins over old reads and ignores other sessions", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const state = { current: { id: "a" } };
  const apply = runInNewContext(
    source.slice(source.indexOf("let pendingSnapshotGeneration"), source.indexOf("async function refreshPending(")) + "\napplyPendingSnapshot",
    { state, mergePendingResponse: messages => messages, renderPending() {} },
  );
  apply("a", { revision: 2, messages: ["queued"] }, 2);
  apply("b", { revision: 4, messages: [] }, 3);
  apply("a", { revision: 1, messages: [] }, 4);
  assert.deepEqual(state.pending, ["queued"]);
  apply("a", { revision: 5, messages: [] }, 5);
  apply("a", { revision: 3, messages: ["queued"] }, 1);
  assert.deepEqual(state.pending, []);
});

test("Steer acceptance waits for committed input, then stale snapshots cannot resurrect it", async () => {
  const { recordSteerReceipt } = await import("../src/pending-state.js");
  const entry = { action: "steer", thread_id: "t", id: "client", status: "accepted", preview: true };
  const state = { pending: [entry], steerReceipts: new Map(), pendingInFlight: new Set(["client"]) };
  const remote = [{ ...entry }];
  const item = { type: "userMessage", id: "server", clientId: "client" };
  assert.equal(recordSteerReceipt(state, "other", item), false);
  assert.equal(entry.status, "accepted");
  assert.equal(recordSteerReceipt(state, "t", item), true);
  assert.equal(entry.status, "applied");
  assert.equal(recordSteerReceipt(state, "t", item), false);
  const source = await readFile(mainScriptPath, "utf8");
  const merge = source.slice(source.indexOf("function mergePendingResponse("), source.indexOf("let pendingSnapshotGeneration"));
  const update = runInNewContext(merge + "\nmergePendingResponse", { state, mergePendingSnapshot, reconcilePendingMessages });
  state.pending = update(remote, true, []);
  assert.equal(state.pending[0].status, "applied");
  state.pending = update(remote, true, [{ role: "user", id: "server" }]);
  assert.equal(state.pending.length, 0);
  assert.equal(update(remote, true, []).length, 0);
});

test("Steer separates tool groups without completing the protocol turn", async () => {
  const { endsToolPhase } = await import("../src/thread-activity-state.js");
  const state = activeActivityOverlay("turn", "tool", { id: "current" });
  const input = { turnId: "turn", item: { type: "userMessage" } };
  assert.equal(endsToolPhase(state, "item/started", input), false);
  assert.equal(endsToolPhase(state, "item/completed", input), true);
  assert.equal(endsToolPhase(state, "item/completed", { ...input, turnId: "old" }), false);
  assert.equal(endsToolPhase(state, "item/completed", { turnId: "turn" }, "old"), false);
  assert.equal(endsToolPhase(state, "item/completed", { turnId: "turn" }, "current"), true);
  assert.equal(endsToolPhase(state, "item/started", { turnId: "turn", item: { type: "reasoning" } }), true);
  const before = { turn_id: "turn", role: "assistant", tools: [{ call_id: "old" }] };
  const steer = { turn_id: "turn", role: "user" };
  assert.equal(activeToolGroupTarget([before, steer], "turn", "next"), null);
});

test("only explicitly pinned folders move, other projects and native pins remain available", async () => {
  const { pinContents } = await import("../src/pin-layout.js");
  const projects = ["a", "b", "c"].map((path) => ({ path, kind: "project" }));
  const tasks = [{id:"first"}, {id:"second"}];
  const layout = {show_projects:true, show_scheduled:true, pinned_projects:["b"]};
  assert.deepEqual(pinContents([...projects, {kind:"section"}], tasks, layout), {folders:[projects[1]],tasks});
  assert.deepEqual(pinContents(projects, tasks, {}), {folders:[],tasks:[]});
});

test("pull at the history edge starts one visible request even without a scroll event", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const state = { current: { id: "a" }, openToken: 1, hasMore: true, before: 30 };
  const button = { setAttribute(key, value) { this[key] = value; } };
  let top = 400, calls = 0, reject, pending;
  const pull = runInNewContext([
    source.slice(source.indexOf("function setOlderLoading"), source.indexOf("function targetRequest")),
    source.slice(source.indexOf("const markUserMessageScroll ="), source.indexOf("let messageTouchY")),
    '() => markUserMessageScroll("up")',
  ].join("\n"), {
    state, tr: key => key, $: () => ({ querySelector: () => button }),
    messageScrollMetrics: () => ({ top, client: 600 }),
    settleMessageInteraction() {}, messageScrollIntentVersion: 0, messageUserInteracting: false,
    run(action) { pending = action(); },
    fetchMessages() { calls++; return new Promise((_, fail) => { reject = fail; }); },
  });
  pull();
  assert.equal(calls, 0);
  top = 120;
  pull();
  top = 0;
  pull();
  assert.equal(calls, 1);
  assert.equal(button["aria-busy"], "true");
  reject(new Error("offline"));
  await assert.rejects(pending, /offline/);
  assert.equal(button.disabled, false);
  pull();
  assert.equal(calls, 2);
  reject(new Error("offline"));
  await assert.rejects(pending, /offline/);
});

test("saved drafts survive matching history and stay out of queue until explicitly sent", async () => {
  const draft = { id: "draft-1", action: "draft", text: "later", after_message_index: 0 };
  assert.deepEqual(reconcilePendingMessages([draft], [
    { role: "user", text: "later", message_index: 1 },
  ]), [draft]);
});

test("fork opens before a slow sidebar refresh and respects a later session switch", async () => {
  const source = await readFile(mainScriptPath, "utf8");
  const opened = [], state = { current: { id: "parent" } };
  const createFork = () => runInNewContext(
    source.slice(source.indexOf("async function forkThread("), source.indexOf("const MAX_COMPOSER_ATTACHMENTS")) +
      "\nforkThread",
    {
      state, forkSource: { threadId: "parent", turnId: "selected" },
      $: () => ({}), tr: key => key, notify() {},
      pendingForks: new Set(), closeForkDialog() {}, setTimeout: fn => fn(),
      command: async request => {
        if (request.command === "thread_fork_start") {
          assert.equal(request.worktree, false);
          return { job_id: "test" };
        }
        assert.equal(request.job_id, "test");
        return { thread: { id: "child" } };
      },
      openThread: async thread => opened.push(thread.id),
      loadProjects: () => new Promise(() => {}),
    },
  );
  await createFork()(false);
  state.current.id = "another";
  await createFork()(false);
  assert.deepEqual(opened, ["child"]);
});
