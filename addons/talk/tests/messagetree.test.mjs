// The text of a message as data nodes for the Talk page: parameters, the Markdown subset, links and phrases.
// Text stays text: nothing in a message becomes markup by itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bubbleTree, messageTree, treeText } from "../core/talkMessageTree.mjs";

const t = v => ({ t: "text", v });

test("mentions are bold, files are links with a clip, other parameters are their names", () => {
  const params = {
    "mention-user1": { type: "user", id: "dana", name: "Dana" },
    file0: { type: "file", name: "plan.pdf", link: "https://cloud.example/f/1" },
  };
  assert.deepEqual(messageTree("Hi {mention-user1}, see {file0}", params), [
    t("Hi "),
    { t: "b", c: [t("@Dana")] },
    t(", see 📎 "),
    { t: "a", href: "https://cloud.example/f/1", c: [t("plan.pdf")] },
  ]);
  assert.deepEqual(messageTree("{unknown}", {}), [t("{unknown}")], "a text with braces stays");
});

test("a file with a caption: the file follows the caption on a new line", () => {
  const params = { file0: { type: "file", name: "a.png", link: "" } };
  assert.deepEqual(messageTree("Look", params), [t("Look"), { t: "br" }, t("📎 a.png")]);
});

test("Markdown: code block with line breaks, inline code, bold, strike, and a link that shows its real host", () => {
  const tree = messageTree("```\na\nb\n```\n`x` **y** ~~z~~ [bank.example](https://evil.example/p)", [], true);
  assert.deepEqual(tree, [
    { t: "pre", c: [t("a"), { t: "br" }, t("b")] },
    { t: "br" },
    { t: "code", c: [t("x")] },
    t(" "),
    { t: "b", c: [t("y")] },
    t(" "),
    { t: "del", c: [t("z")] },
    t(" "),
    { t: "a", href: "https://evil.example/p", c: [t("bank.example")] },
    t(" (→ evil.example)"),
  ]);
});

test("plain text: links, phrases with their marks, and line breaks; HTML stays text", () => {
  assert.deepEqual(messageTree("see https://x.example/a). and *this*\n<b>no</b>", []), [
    t("see "),
    { t: "a", href: "https://x.example/a", c: [t("https://x.example/a")] },
    t("). and "),
    { t: "b", c: [{ t: "tag", c: [t("*")] }, t("this"), { t: "tag", c: [t("*")] }] },
    { t: "br" },
    t("<b>no</b>"),
  ]);
  assert.deepEqual(messageTree("sha256sum dist/*.xpi", []), [t("sha256sum dist/*.xpi")], "a path has no phrase");
  assert.equal(messageTree("mail me@example.org", [])[1].href, "mailto:me@example.org");
});

test("phrases: only a whole word or words between two marks", () => {
  const tags = s => messageTree(s, {}).map(n => (n.t === "text" ? n.v : `<${n.t}>${treeText(n.c)}`));
  assert.deepEqual(tags("*a* and /b c/, _d_."), ["<b>*a*", " and ", "<i>/b c/", ", ", "<u>_d_", "."]);
  assert.deepEqual(tags("(*a*)"), ["(", "<b>*a*", ")"]);
  for (const plain of ["2*3*4", "a/b/c", "* a *", "*a *", "*a*b", "**", "snake_case_name", "*open"]) {
    assert.deepEqual(tags(plain), [plain]);
  }
});

test("direction controls are removed: a name cannot reverse what it shows", () => {
  assert.equal(treeText(messageTree("invoice\u202efdp.exe", [])), "invoicefdp.exe");
});

test("a bubble: thread label, quote, deleted text and the edit mark", () => {
  const entry = {
    text: "Yes",
    params: {},
    threadTitle: "",
    quote: { name: "Chris", snippet: "Friday?" },
    edited: true,
  };
  assert.equal(treeText(bubbleTree(entry)), "↳ Chris: Friday?\nYes (edited)");
  const start = { text: "Plan", params: {}, threadTitle: "Release", threadReplies: 3 };
  assert.equal(treeText(bubbleTree(start)), "🧵 Release · 3 replies (right-click: Open thread)\nPlan");
  assert.equal(treeText(bubbleTree({ ...start, deleted: true, threadTitle: "" })), "(message deleted)");
});
