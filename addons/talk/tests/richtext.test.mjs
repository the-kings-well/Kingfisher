// The input box (talkRichText): Markdown into the box and back, what Gecko's editor makes of your typing, the
// Markdown that you type, and the keyboard shortcuts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { blockShortcut, fenceOf, inlineShortcut, markdownOf, parseMarkdown } from "../modules/talkRichText.sys.mjs";
import { shortcutOf } from "../modules/talkUiComposer.sys.mjs";
import { E, boxOf, tagsOf } from "./lib/dom.mjs";

const md = (...kids) => markdownOf(E("div", {}, ...kids));

test("shortcuts: Ctrl and a letter, never AltGr", () => {
  const key = (k, mods = {}) => shortcutOf({ key: k, ctrlKey: false, shiftKey: false, altKey: false, ...mods });
  assert.equal(key("b", { ctrlKey: true }), "Ctrl+B");
  assert.equal(key("X", { ctrlKey: true, shiftKey: true }), "Ctrl+Shift+X");
  assert.equal(key("b"), "");
  assert.equal(key("b", { shiftKey: true }), "");
  assert.equal(key("b", { ctrlKey: true, altKey: true }), "", "AltGr is not Ctrl");
  assert.equal(key("Enter", { ctrlKey: true }), "", "Ctrl and a non-letter");
});

for (const text of [
  "plain text",
  "**bold**, *italic*, ~~strike~~ and `code`",
  "***both***",
  "one\ntwo\n\nfour",
  "> a quote\n> **two** lines\nafter it",
  "- one\n- two",
  "1. one\n2. two",
  "3. starts at three",
  "```\nconst a = 1;\n  indented\n```",
  "```python\nprint(1)\n```",
  "a [link](https://example.com/a?b=1) here",
  "Hi @Alex Example, look",
  "2*3*4 and snake_case_name",
]) {
  test(`the box keeps: ${text.split("\n")[0]}`, () => {
    assert.equal(markdownOf(boxOf(text, ["Alex Example"])), text);
  });
}

test("the box: underscore italic, mentions, an empty text", () => {
  assert.equal(markdownOf(boxOf("an _idea_")), "an *idea*");
  assert.ok(tagsOf(parseMarkdown("Hi @Alex Example", ["Alex Example"])).includes("span"), "a mention is one unit");
  assert.ok(!tagsOf(parseMarkdown("Hi @Alex Example", [])).includes("span"), "@Name of nobody picked: text");
  assert.equal(markdownOf(boxOf("")), "");
});

test("lines and spaces of Gecko's editor", () => {
  assert.equal(md("a", E("br"), "b"), "a\nb", "<br> is a line break");
  assert.equal(md("a", E("br")), "a", "the last <br> keeps the line open");
  assert.equal(md(E("br")), "");
  assert.equal(md("a", E("br"), E("br"), "b"), "a\n\nb", "<br><br>: an empty line");
  assert.equal(md(E("div", {}, "a"), E("div", {}, E("br")), E("div", {}, "b")), "a\n\nb", "lines as <div>");
  assert.equal(md("a", E("div", {}, "b")), "a\nb", "text then a <div>");
  assert.equal(md("a\u00a0\u00a0b\u200b"), "a  b", "no-break spaces are spaces");
  assert.equal(md("a ", E("br"), "b"), "a\nb", "spaces at the end of a line go");
  assert.equal(md("a ", E("br"), E("br"), E("br")), "a", "trailing spaces and lines go");
});

test("formats of Gecko's editor and of a paste", () => {
  assert.equal(md(E("b", {}, "bold "), "text"), "**bold** text", "spaces stay outside of the signs");
  assert.equal(md(E("b", {}, "a"), E("strong", {}, "b")), "**ab**", "bold next to bold: one part");
  assert.equal(md(E("strong", {}, "a"), " ", E("em", {}, "b"), " ", E("del", {}, "c")), "**a** *b* ~~c~~");
  assert.equal(md(E("b", {}, "a", E("br"), "b")), "**a**\n**b**", "bold over a line break");
  assert.equal(md("Hi ", E("span", { "data-mention": "Alex Example" }, "@Alex Example"), "!"), "Hi @Alex Example!");
  assert.equal(md(E("span", { "data-mention": "Alex Example" }, "@Alex Ex")), "@Alex Ex", "a changed mention");
  assert.equal(md(E("a", { href: "https://x.example" }, "https://x.example")), "https://x.example");
  assert.equal(md(E("a", { href: "javascript:alert(1)" }, "click")), "click", "a javascript: link is only text");
  assert.equal(md(E("img", { alt: "🙂", src: "x" })), "🙂", "a picture is its alt text");
  assert.equal(md(E("code", {}, "a`b")), "``a`b``", "code with a backtick");
  assert.equal(md(E("pre", {}, "a", E("br"), "  b")), "```\na\n  b\n```", "a code block keeps its lines");
  assert.equal(md(E("pre", { "data-lang": "js" }, "x")), "```js\nx\n```");
  assert.equal(md(E("pre", {}, E("code", { class: "hljs language-rust" }, "x"))), "```rust\nx\n```", "a pasted one");
  assert.equal(md(E("pre", { "data-lang": "a b`" }, "x")), "```\nx\n```", "a bad language goes");
  assert.ok(!parseMarkdown("```a<b\nx\n```")[0].attrs["data-lang"], "```bad language: no language");
  assert.equal(
    md(E("ul", {}, E("li", {}, "a", E("ul", {}, E("li", {}, "b"))), E("li", {}, "c"))),
    "- a\n  - b\n- c",
    "a nested list",
  );
  assert.equal(md(E("blockquote", {}, E("div", {}, "a"), E("div", {}, E("br")))), "> a\n>");
  assert.equal(md(E("h2", {}, "Title"), E("p", {}, "text")), "## Title\ntext", "a heading of a paste");
  assert.equal(md(E("p", {}, "a"), "\n  ", E("p", {}, "b")), "a\nb", "HTML source line breaks between blocks");
  assert.equal(md(E("style", {}, "p{}"), "a", E("script", {}, "x()")), "a", "no text of scripts and styles");
  assert.equal(md(E("table", {}, E("tr", {}, E("td", {}, "x")))), "x", "table cells: their text");
});

test("hostile Markdown: the box makes only its own elements, links only to http(s)", () => {
  const bad = tagsOf(parseMarkdown("<img src=x onerror=alert(1)> [x](javascript:alert(1)) [y](https://ok.example)"));
  assert.deepEqual(bad, ["div", "a:https://ok.example"]);
});

for (const [before, format, text] of [
  ["say **hi**", "b", "hi"],
  ["say *hi*", "i", "hi"],
  ["say _hi_", "i", "hi"],
  ["say ***hi***", "bi", "hi"],
  ["say ~~hi~~", "s", "hi"],
  ["run `a*b*`", "code", "a*b*"],
  ["**two words**", "b", "two words"],
  ["**hi*"],
  ["***hi**"],
  ["** hi**"],
  ["2 * 3 *"],
  ["a*b*"],
  ["snake_case_"],
  ["``"],
  ["```"],
  ["plain text"],
]) {
  test(`typed: ${before}`, () => {
    const m = inlineShortcut(before);
    if (!format) {
      assert.equal(m, null);
      return;
    }
    assert.equal(m?.format, format);
    assert.equal(m.text, text);
    assert.ok(before.slice(m.start).includes(text));
  });
}

test("typed: the start of the signs, lists, quotes and code blocks", () => {
  assert.equal(inlineShortcut("say **hi**").start, 4);
  assert.equal(blockShortcut("- "), "ul");
  assert.equal(blockShortcut("*\u00a0"), "ul");
  assert.equal(blockShortcut("1. "), "ol");
  assert.equal(blockShortcut("> "), "quote");
  assert.equal(blockShortcut("a - "), null, "text and - is no list");
  assert.equal(blockShortcut("-"), null);
  assert.equal(fenceOf("```"), "");
  assert.equal(fenceOf("```python"), "python");
  assert.equal(fenceOf("```a b"), null, "``` with text is no code block");
  assert.equal(fenceOf("a ```"), null);
});
