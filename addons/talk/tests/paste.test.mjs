// Paste into the input box: a picture goes into the card as a file; text stays text.
import { test } from "node:test";
import assert from "node:assert/strict";
import { pastedName } from "../modules/talkUiComposer.sys.mjs";
import { onlyPathsOf, pasteFiles } from "../modules/talkUiDrop.sys.mjs";

test("the name of a pasted picture", () => {
  const at = new Date(2026, 11, 16, 9, 5, 7);
  assert.equal(pastedName("image/png", at), "Pasted image 2026-12-16 09.05.07.png");
  assert.ok(pastedName("image/jpeg", at).endsWith(".jpg"));
});

test("a copied file: its path or URI is not pasted as text", () => {
  const files = [{ name: "notes.txt" }, { name: "my pic.png" }];
  assert.ok(onlyPathsOf("/home/me/notes.txt", files));
  assert.ok(onlyPathsOf("file:///home/me/notes.txt\r\nfile:///home/me/my%20pic.png\n", files));
  assert.ok(onlyPathsOf("C:\\Users\\me\\notes.txt", files), "a Windows path");
  assert.ok(!onlyPathsOf("Total: 12 notes.txt", files), "other text stays text");
  assert.ok(!onlyPathsOf("/home/me/other.txt", files), "the path of another file stays text");
});

test("which paste goes into the card as a picture, and which stays text", () => {
  const pasteInto = data => {
    const added = [];
    const view = {
      _conv: { account: { protocol: { id: "prpl-nctalk" } }, target: { _token: "t1" } },
      _nctalkCard: { addFiles: f => (added.push(...f), true) },
    };
    const event = {
      clipboardData: { files: [{ name: "image.png", type: "image/png" }], getData: t => data[t] || "" },
      taken: false,
      preventDefault() {
        this.taken = true;
      },
    };
    pasteFiles(view, event);
    return event.taken && added.length === 1;
  };
  assert.ok(pasteInto({}), "a picture alone");
  assert.ok(pasteInto({ "text/plain": "https://example.org/a/cat.png" }), "from a browser (its address)");
  assert.ok(pasteInto({ "text/plain": "/home/me/Pictures/cat.png\n" }), "from an image viewer (its path)");
  assert.ok(pasteInto({ "text/plain": '<meta charset="utf-8"><img src="https://x.org/c.png">' }), "an <img> tag");
  assert.ok(pasteInto({ "text/plain": "data:image/png;base64,AAAA" }), "a data address");
  assert.ok(!pasteInto({ "text/plain": "Total\t12\nNet\t10" }), "text from an office program stays text");
  assert.ok(!pasteInto({ "text/plain": "see https://example.org" }), "text with an address stays text");
});
