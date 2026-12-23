const terminal = (agent) => ["completed", "interrupted"].includes(agent.status);
export function subagentProgress() {
  let threadId = null,
    sequence = 0,
    agents = [],
    pending = new Map();
  return {
    get agents() {
      return agents;
    },
    get tracking() {
      return agents.some((agent) => !terminal(agent));
    },
    reset(id) {
      threadId = id;
      agents = [];
      pending.clear();
      sequence++;
    },
    request() {
      return ++sequence;
    },
    snapshot(id, version, rows) {
      if (id !== threadId || sequence !== version) return false;
      const merged = new Map(rows.map((agent) => [agent.id, agent]));
      for (const [key, live] of pending) {
        const stored = merged.get(key);
        if (
          stored &&
          (live.event_id === stored.event_id ||
            Date.parse(stored.timestamp) > Date.parse(live.timestamp))
        )
          pending.delete(key);
        else merged.set(key, live);
      }
      const next = [...merged.values()];
      if (JSON.stringify(agents) === JSON.stringify(next)) return false;
      agents = next;
      return true;
    },
    event(id, item) {
      if (
        id !== threadId ||
        item?.type !== "subAgentActivity" ||
        !item.agentThreadId ||
        !item.id ||
        !["started", "interacted", "interrupted", "completed"].includes(item.kind)
      )
        return false;
      const prior = agents.find((agent) => agent.id === item.agentThreadId);
      if (prior?.event_id === item.id) return false;
      const agent = {
        id: item.agentThreadId,
        name: item.agentPath?.split("/").filter(Boolean).pop() || prior?.name || item.agentThreadId,
        event_id: item.id,
        status: item.kind,
        timestamp: new Date(item.completedAtMs || item.startedAtMs || Date.now()).toISOString(),
        tool: null,
        tool_running: false,
      };
      pending.set(agent.id, agent);
      agents = prior
        ? agents.map((row) => (row.id === agent.id ? agent : row))
        : [...agents, agent];
      sequence++;
      return true;
    },
  };
}

export function subagentProgressNode(root, agents, tr, open) {
  const panel = root.querySelector(".subagent-progress") || document.createElement("div");
  panel.className = "subagent-progress";
  panel.setAttribute("role", "group");
  panel.setAttribute("aria-label", tr("subagentCount", { count: agents.length }));
  const old = new Map([...panel.children].map((tag) => [tag.dataset.id, tag]));
  for (const agent of agents) {
    let tag = old.get(agent.id);
    if (!tag) {
      tag = document.createElement("button");
      tag.type = "button";
      tag.className = "subagent-tag";
      tag.dataset.id = agent.id;
      tag.appendChild(document.createElement("span"));
      tag.onclick = () => open({ id: tag.dataset.id, name: tag.textContent });
      panel.appendChild(tag);
    }
    if (tag.firstChild.textContent !== agent.name) tag.firstChild.textContent = agent.name;
    tag.dataset.status = agent.status;
    const status =
      {
        completed: "completed",
        interrupted: "turnInterrupted",
        interacted: "agentContacted",
      }[agent.status] || "running";
    const description = [agent.name, tr(status)];
    if (agent.tool) {
      description.push(
        agent.tool_running && agent.tool === "terminal_wait"
          ? tr("waitingOutput")
          : tr(agent.tool_running ? "agentUsingTool" : "agentLastTool", {
              tool: agent.tool === "terminal_wait" ? "write_stdin" : agent.tool,
            }),
      );
    }
    tag.title = description.join(" · ");
    tag.setAttribute("aria-label", tag.title);
    old.delete(agent.id);
  }
  for (const tag of old.values()) tag.remove();
  return panel;
}

export function renderSubagentPrompts(details, conversation, tr) {
  const prompts = conversation?.parentPrompts || [];
  const threadId = conversation?.id || "";
  const list = details.lastElementChild;
  if (details.dataset.threadId !== threadId) {
    details.dataset.threadId = threadId;
    details.open = false;
    list.replaceChildren();
    list.scrollTop = 0;
  }
  details.hidden = !prompts.length;
  const title = tr("parentPrompts", { count: prompts.length });
  if (details.firstElementChild.textContent !== title) details.firstElementChild.textContent = title;
  const previous = new Map([...list.children].map(row => [row.dataset.id, row]));
  for (const [index, prompt] of prompts.entries()) {
    const label = tr(prompt.kind === "NEW_TASK" ? "parentTask" : "parentFollowup");
    const body = [prompt.text, prompt.encrypted && tr("parentPromptEncrypted")].filter(Boolean).join("\n");
    let row = previous.get(prompt.id);
    if (!row) {
      row = list.ownerDocument.createElement("article");
      row.append(list.ownerDocument.createElement("small"), list.ownerDocument.createElement("div"));
      row.dataset.id = prompt.id;
    }
    previous.delete(prompt.id);
    if (list.children[index] !== row) list.insertBefore(row, list.children[index] || null);
    const heading = [label, prompt.sender].filter(Boolean).join(" · ");
    if (row.firstChild.textContent !== heading) row.firstChild.textContent = heading;
    if (row.lastChild.textContent !== body) row.lastChild.textContent = body;
  }
  for (const row of previous.values()) row.remove();
}
