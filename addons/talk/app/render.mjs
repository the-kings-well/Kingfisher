/*
 * DOM nodes from the message trees of core/talkMessageTree.mjs. Text goes in as text nodes only. The elements and
 * classes are those of the message view of the Chat tab, so that msgstyle/main.css applies.
 */
const ELEMENTS = {
  b: ["b"],
  i: ["i"],
  u: ["span", "moz-txt-underscore"],
  del: ["del"],
  code: ["code"],
  pre: ["pre"],
  tag: ["span", "moz-txt-tag"],
  quote: ["i", "nctalk-quote"],
};
const LINK_RE = /^(https?|ftp|mailto):/i;

/** The DOM nodes of a tree, in the document doc. */
export function renderTree(doc, nodes) {
  const out = [];
  for (const n of nodes || []) {
    if (n.t === "text") {
      out.push(doc.createTextNode(n.v));
    } else if (n.t === "br") {
      out.push(doc.createElement("br"));
    } else if (n.t === "a") {
      const a = doc.createElement("a");
      if (LINK_RE.test(n.href || "")) {
        a.href = n.href;
      }
      a.append(...renderTree(doc, n.c));
      out.push(a);
    } else if (ELEMENTS[n.t]) {
      const [tag, cls] = ELEMENTS[n.t];
      const el = doc.createElement(tag);
      if (cls) {
        el.className = cls;
      }
      el.append(...renderTree(doc, n.c));
      out.push(el);
    }
  }
  return out;
}
