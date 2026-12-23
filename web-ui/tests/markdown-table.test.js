import assert from "node:assert/strict";
import test from "node:test";
import MarkdownIt from "markdown-it";
import { markdownNode } from "../src/markdown.js";

function element(tag) {
  return {
    tag,
    children: [],
    style: {},
    appendChild(child) { this.children.push(child); return child; },
  };
}

function withDocument(run) {
  const previous = globalThis.document;
  globalThis.document = {
    createElement: element,
    createTextNode: (text) => ({ text }),
  };
  try { return run(); } finally { globalThis.document = previous; }
}

test("Markdown file preview renders aligned tables and keeps fenced pipes as code", () => withDocument(() => {
  const root = markdownNode(
    "Name | Size\n:--- | ---:\nROM | 128 MiB\n\n```md\na | b\n```",
    { tableParser: new MarkdownIt({ html: false }) },
  );
  const table = root.children[0].children[0];
  assert.equal(table.tag, "table");
  assert.deepEqual(table.children.map((child) => child.tag), ["thead", "tbody"]);
  assert.equal(table.children[0].children[0].children[0].style.textAlign, "left");
  assert.equal(table.children[0].children[0].children[1].style.textAlign, "right");
  assert.equal(table.children[1].children[0].children[0].children[0].text, "ROM");
  assert.equal(root.children[1].tag, "pre");
  assert.equal(root.children[1].children[0].textContent, "a | b");
}));

test("bold links in a list keep angle-wrapped local ZIP destinations clickable", () => withDocument(() => {
  const root = markdownNode(
    "- **[三代 ROM](</example/三代 (V18).zip>)**  \n  说明\n\n- **[二代 ROM](</example/二代.zip>)**",
    { requestLocalFilePreview() {} },
  );
  const links = root.children.filter(node => node.tag === "ul").map(list => {
    const strong = list.children[0].children.find(node => node.tag === "strong");
    return strong.children.find(node => node.tag === "a");
  });
  assert.deepEqual(links.map(link => link.textContent), ["三代 ROM", "二代 ROM"]);
  assert.ok(links.every(link => link.className === "local-file-link" && typeof link.onclick === "function"));
}));

test("cover links accept spaces and tabs around the destination", () => withDocument(() => {
  const root = markdownNode(
    "[P01 魔法书]( /example/covers/P01.png)\n[P02 交战开始](\t</example/covers/P02 cover.png> )",
    { requestLocalFilePreview() {} },
  );
  const links = root.children.flatMap(row => row.children).filter(child => child.tag === "a");
  assert.deepEqual(links.map(link => link.textContent), ["P01 魔法书", "P02 交战开始"]);
  assert.ok(links.every(link => link.className === "local-file-link" && typeof link.onclick === "function"));
}));
