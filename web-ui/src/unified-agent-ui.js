export function initUnifiedAgentUi({ command, openSession, run, tr, notify, demoMode }) {
  const get = (id) => document.getElementById(id);
  if (demoMode) {
    get("unifiedAgentBtn").hidden = true;
    return { onEvent() {} };
  }
  const dialog = get("unifiedAgentDialog");
  let status = null;
  let refreshTimer = null;

  async function refresh() {
    status = await command({ command: "unified_status" }, false);
    const taskIndex = status.thread_id
      ? await command({ command: "unified_tasks" }, false)
      : { ready: false, tasks: [] };
    get("unifiedAgentSetup").hidden = Boolean(status.thread_id);
    get("unifiedAgentControls").hidden = !status.thread_id;
    get("unifiedAgentToggle").textContent = tr(
      status.enabled ? "unifiedAgentPause" : "unifiedAgentResume",
    );
    get("unifiedAgentWorkdir").placeholder = status.default_workdir || "";
    get("unifiedAgentCounts").textContent = tr("unifiedAgentCounts", {
      pending: status.pending_events || 0,
      delivered: status.delivered_events || 0,
    });
    const taskList = get("unifiedAgentTasksList");
    taskList.replaceChildren();
    if (!taskIndex.ready || !taskIndex.tasks?.length) {
      const empty = document.createElement("p");
      empty.textContent = tr("unifiedAgentNoTasks");
      taskList.appendChild(empty);
    }
    const taskStatus = {
      active: "unifiedTaskActive",
      waiting_user: "unifiedTaskWaitingUser",
      blocked: "unifiedTaskBlocked",
      completed: "unifiedTaskCompleted",
      parked: "unifiedTaskParked",
      unknown: "unifiedTaskUnknown",
    };
    for (const task of taskIndex.tasks || []) {
      const owner =
        task.sessions?.find((session) => session.role === "owner") || task.sessions?.[0];
      const row = document.createElement("button");
      row.type = "button";
      row.className = "unified-agent-thread";
      row.disabled = !owner?.thread_id;
      const name = document.createElement("strong");
      name.textContent = `${task.attention ? "● " : ""}${task.code || "?"} · ${task.name || ""}`;
      const details = document.createElement("small");
      details.textContent = `${tr(taskStatus[task.status] || "unifiedTaskUnknown")} · ${owner?.alias || "—"}`;
      row.append(name, details);
      if (task.next_action) {
        const next = document.createElement("small");
        next.textContent = task.next_action;
        row.appendChild(next);
      }
      if (owner?.thread_id)
        row.onclick = () =>
          run(async () => {
            dialog.close();
            await openSession(owner.thread_id);
          });
      taskList.appendChild(row);
    }
    const list = get("unifiedAgentList");
    list.replaceChildren();
    const threads = status.active_threads || [];
    if (!threads.length) {
      const empty = document.createElement("p");
      empty.textContent = tr("unifiedAgentNoActive");
      list.appendChild(empty);
    }
    for (const thread of threads) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "unified-agent-thread";
      const name = document.createElement("strong");
      name.textContent = thread.title || thread.id;
      const path = document.createElement("small");
      path.textContent = thread.cwd || thread.id;
      row.append(name, path);
      row.onclick = () =>
        run(async () => {
          dialog.close();
          await openSession(thread.id);
        });
      list.appendChild(row);
    }
  }

  get("unifiedAgentBtn").onclick = () =>
    run(async () => {
      dialog.showModal();
      try {
        await refresh();
      } catch (error) {
        dialog.close();
        throw error;
      }
    });
  get("unifiedAgentClose").onclick = () => dialog.close();
  dialog.onclick = (event) => {
    if (event.target === dialog) dialog.close();
  };
  get("unifiedAgentRefresh").onclick = () => run(refresh);
  get("unifiedAgentOpen").onclick = () =>
    run(async () => {
      const workdir = get("unifiedAgentWorkdir").value.trim();
      const result = await command({ command: "unified_open", workdir: workdir || null }, false);
      status = result;
      await refresh();
      dialog.close();
      await openSession(result.thread_id);
      notify(tr("unifiedAgentStarted"));
    });
  get("unifiedAgentChat").onclick = () =>
    run(async () => {
      if (!status?.thread_id) return;
      dialog.close();
      await openSession(status.thread_id);
    });
  get("unifiedAgentToggle").onclick = () =>
    run(async () => {
      if (!status) return;
      await command({ command: "unified_enable", enabled: !status.enabled }, false);
      await refresh();
    });

  return {
    onEvent(event) {
      if (!dialog.open || !event?.message?.method || refreshTimer !== null) return;
      if (!/^(turn|item)\//.test(event.message.method)) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        refresh().catch(() => {});
      }, 500);
    },
  };
}
