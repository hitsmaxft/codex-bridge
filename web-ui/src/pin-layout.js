export function pinContents(projects, automations, layout) {
  const paths = new Set(layout.pinned_projects);
  return {
    folders: layout.show_projects ? projects.filter((p) => p.kind === "project" && paths.has(p.path)) : [],
    tasks: layout.show_scheduled ? automations : [],
  };
}

export function editPins({ layout, tr, save }) {
  const dialog = document.createElement("dialog");
  dialog.className = "pin-editor";
  dialog.setAttribute("aria-label", tr("editPins"));
  dialog.innerHTML = `<header><strong></strong><button type="button" autofocus>×</button></header>
    <div class="pin-body"></div>
    <footer><span role="status"></span><button class="primary"></button></footer>`;
  const find = (selector) => dialog.querySelector(selector);
  find("strong").textContent = tr("editPins");
  find("header button").setAttribute("aria-label", tr("close"));
  find("header button").onclick = () => dialog.close();
  const draft = { ...layout };
  for (const [key, title] of [
    ["hide_pinned", "pinnedSessions"], ["show_priority", "pinPriority"],
    ["show_unread", "pinUnread"], ["show_scheduled", "pinTasks"], ["show_projects", "pinFolders"],
  ]) {
    const label = document.createElement("label"), check = document.createElement("input");
    check.type = "checkbox";
    check.checked = key === "hide_pinned" ? !draft[key] : Boolean(draft[key]);
    check.onchange = () => { draft[key] = key === "hide_pinned" ? !check.checked : check.checked; };
    label.append(tr(title), check);
    find(".pin-body").append(label);
  }
  const submit = find("footer button"), status = find("footer span");
  submit.textContent = tr("savePins");
  submit.onclick = async () => {
    submit.disabled = true;
    status.textContent = tr("savingPins");
    try {
      await save(draft);
      dialog.close();
    } catch (error) {
      status.textContent = error.message;
      submit.disabled = false;
    }
  };
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
}

export function projectPinMenu(anchor, project, pinned, tr, save) {
  const dialog = document.createElement("dialog"), action = document.createElement("button");
  const bounds = anchor.getBoundingClientRect();
  dialog.className = "project-pin-menu";
  dialog.setAttribute("aria-label", project.name);
  action.textContent = tr(pinned ? "unpinProject" : "pinProject");
  dialog.append(action);
  dialog.onclick = (e) => { if (e.target === dialog) dialog.close(); };
  dialog.onclose = () => dialog.remove();
  action.onclick = async () => {
    action.disabled = true;
    action.textContent = tr("savingPins");
    try {
      await save(!pinned);
      dialog.close();
    } catch (error) {
      action.textContent = error.message + " · " + tr(pinned ? "unpinProject" : "pinProject");
      action.disabled = false;
    }
  };
  document.body.append(dialog);
  dialog.showModal();
  const width = dialog.offsetWidth, height = dialog.offsetHeight;
  dialog.style.left = Math.max(8, bounds.right - width) + "px";
  dialog.style.top = (bounds.bottom + height + 8 < window.innerHeight
    ? bounds.bottom : Math.max(8, bounds.top - height)) + "px";
}
