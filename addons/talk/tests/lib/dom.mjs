// A small DOM for the input box tests: text nodes and elements, as talkRichText.markdownOf reads them.
import { parseMarkdown } from "../../modules/talkRichText.sys.mjs";

export const T = text => ({ nodeType: 3, nodeValue: text });
export const E = (tag, attrs = {}, ...kids) => ({
  nodeType: 1,
  localName: tag,
  childNodes: kids.map(k => (typeof k === "string" ? T(k) : k)),
  getAttribute: name => attrs[name] ?? null,
});
const domOf = n => (typeof n === "string" ? T(n) : E(n.tag, n.attrs, ...n.children.map(domOf)));

/** The input box after parseMarkdown(md): a div with the nodes. */
export const boxOf = (md, labels = []) => E("div", {}, ...parseMarkdown(md, labels).map(domOf));

/** The tags and links of a tree of parseMarkdown. */
export function tagsOf(trees, out = []) {
  for (const n of trees) {
    if (typeof n !== "string") {
      out.push(n.attrs.href ? `${n.tag}:${n.attrs.href}` : n.tag);
      tagsOf(n.children, out);
    }
  }
  return out;
}
