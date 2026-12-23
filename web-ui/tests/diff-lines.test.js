import assert from "node:assert/strict";
import test from "node:test";
import { diffLineKind } from "../src/diff-lines.js";

test("new file content stays added even when its text begins with a minus", () => {
  for (const line of ["# heading", "- bullet", "+ literal plus", "ordinary"]) {
    assert.equal(diffLineKind(line, "add"), "add");
  }
});

test("deleted file content stays deleted regardless of its text", () => {
  for (const line of ["+ literal plus", "- bullet", "ordinary"]) {
    assert.equal(diffLineKind(line, "delete"), "delete");
  }
});

test("update diffs use line markers while patch headers remain neutral", () => {
  assert.equal(diffLineKind("+++ b/file", "update"), "file");
  assert.equal(diffLineKind("@@ -1 +1 @@", "update"), "hunk");
  assert.equal(diffLineKind("+new", "update"), "add");
  assert.equal(diffLineKind("-old", "update"), "delete");
  assert.equal(diffLineKind("+++two", "apply_patch"), "add");
});
