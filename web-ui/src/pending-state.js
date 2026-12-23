const attachmentLabels = new Map([
  ["Image attachment", "image"],
  ["Audio attachment", "audio"],
  ["Pasted text attachment", "pasted_text"],
  ["File attachment", "file"],
]);

function inputFingerprint(textParts, attachments) {
  return JSON.stringify({
    text: textParts.join("\n"),
    image: attachments.filter((kind) => kind === "image").length,
    audio: attachments.filter((kind) => kind === "audio").length,
    pastedText: attachments.filter((kind) => kind === "pasted_text").length,
    file: attachments.filter((kind) => kind === "file").length,
  });
}

function pendingFingerprint(entry) {
  const textParts = [],
    attachments = [];
  for (const line of String(entry?.text || "").split("\n")) {
    const match =
      /^\[(Image attachment|Audio attachment|Pasted text attachment|File attachment)\]$/.exec(
        line.trim(),
      );
    if (match) attachments.push(attachmentLabels.get(match[1]));
    else textParts.push(line);
  }
  return inputFingerprint(textParts, attachments);
}

function messageFingerprint(message) {
  const textParts = [],
    attachments = [];
  for (const item of message?.content || []) {
    if (item.kind === "text" && typeof item.text === "string") textParts.push(item.text);
    else if (item.kind === "pasted_text") attachments.push("pasted_text");
    else if (item.kind === "uploaded_file") attachments.push("file");
    else if (item.kind === "context" && item.label === "Attached-file context")
      attachments.push("file");
    else if (item.kind === "context" && attachmentLabels.has(item.label)) {
      attachments.push(attachmentLabels.get(item.label));
    }
  }
  return inputFingerprint(textParts, attachments);
}

export function pendingInputSummary(text, attachments) {
  const parts = [];
  if (text.trim()) parts.push(text);
  for (const attachment of attachments) {
    parts.push(
      attachment.type === "audio"
        ? "[Audio attachment]"
        : attachment.type === "pasted_text"
          ? "[Pasted text attachment]"
          : attachment.type === "file"
            ? "[File attachment]"
            : "[Image attachment]",
    );
  }
  return parts.join("\n");
}

export function mergePendingSnapshot(remote, local, inFlightIds) {
  const entries = Array.isArray(remote) ? remote : [],
    localById = new Map(local.map((entry) => [entry.id, entry])),
    ids = new Set(entries.map((entry) => entry.id));
  return [
    ...entries.map((entry) => {
      const previous = localById.get(entry.id);
      return {
        ...entry,
        ...(previous?.preview ? { preview: true } : {}),
        ...(previous?.local_submission ? { local_submission: true } : {}),
        ...(previous && Object.hasOwn(previous, "draft_text")
          ? { draft_text: previous.draft_text, attachments: previous.attachments }
          : {}),
        ...(previous?.status === "accepted" && ["queueing", "steering"].includes(entry.status)
          ? { status: "accepted" }
          : {}),
      };
    }),
    ...local
      .filter(
        (entry) =>
          !ids.has(entry.id) &&
          (inFlightIds.has(entry.id) || (entry.local_submission && entry.status !== "failed")),
      )
      .map((entry) => {
        if (!entry.local_submission || inFlightIds.has(entry.id)) return entry;
        return { ...entry, status: "unconfirmed" };
      }),
  ];
}

export function restorePendingDraft(currentText, currentAttachments, text, attachments, limit) {
  const restored = Array.isArray(attachments) ? attachments : [];
  if (currentAttachments.length + restored.length > limit) return null;
  return {
    text: [currentText.trim(), String(text || "").trim()].filter(Boolean).join("\n\n"),
    attachments: [...currentAttachments, ...restored],
  };
}

export function reconcilePendingMessages(entries, authoritativeMessages) {
  const claimed = new Set(),
    messages = Array.isArray(authoritativeMessages) ? authoritativeMessages : [];
  return entries.filter((entry) => {
    if (entry.action === "draft" ||
        (entry.status === "queued" && entry.source === "app_server_queue")) return true;
    const fingerprint = pendingFingerprint(entry);
    const landedAt = messages.findIndex((message, index) => {
      if (claimed.has(index) || message.role !== "user") return false;
      if (message.id && (message.id === entry.id || message.id === entry.landedMessageId)) return true;
      if (!Number.isSafeInteger(entry.after_message_index)) return false;
      if (message.message_index <= entry.after_message_index) return false;
      return messageFingerprint(message) === fingerprint;
    });
    if (landedAt < 0) return true;
    claimed.add(landedAt);
    return false;
  });
}

// Keep receipts across late HTTP acknowledgements and older queue snapshots.
export function recordSteerReceipt(state, threadId, item) {
  if (item?.type !== "userMessage" || !item.clientId || !item.id) return false;
  const key = threadId + "/" + item.clientId;
  if (state.steerReceipts.has(key)) return false;
  state.steerReceipts.set(key, item.id);
  if (state.steerReceipts.size > 256)
    state.steerReceipts.delete(state.steerReceipts.keys().next().value);
  const entry = state.pending.find((e) =>
    e.action === "steer" && e.thread_id === threadId && e.id === item.clientId);
  if (!entry) return false;
  Object.assign(entry, { status: "applied", handoff: true, landedMessageId: item.id });
  return true;
}
