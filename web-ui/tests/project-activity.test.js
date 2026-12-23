import assert from "node:assert/strict";
import test from "node:test";
import { hasNewActiveThreads } from "../src/project-state.js";

test("newly active sessions refresh the project catalog once", () => {
  const previous = new Map([["existing", "active"], ["restarted", "completed"]]);
  assert.equal(hasNewActiveThreads(previous, ["existing"]), false);
  assert.equal(hasNewActiveThreads(previous, ["existing", "restarted"]), true);
  assert.equal(hasNewActiveThreads(previous, ["existing", "new-session"]), true);
  assert.equal(hasNewActiveThreads(previous, ["", null]), false);
});
