/*
 * The Emoji mode of the picker: the emoji list (talkUiEmojiList: all emoji in one list that scrolls, the category
 * bar, search) with "Add" and "Delete" for custom emoji, and the emoji row of the All tab. A click on an emoji puts
 * it into the input field at the cursor.
 */
import { emojiList } from "./talkUiEmojiList.sys.mjs";
import { loadEmoji } from "../core/talkEmojiData.mjs";
import { addRecent, recentEmoji } from "./talkUiCommon.sys.mjs";
import { insertText } from "./talkUiRichBox.sys.mjs";
import { addEmojiForm } from "./talkUiCustomEmoji.sys.mjs";
import { log } from "./platformChrome.sys.mjs";

export function emojiMode(ui) {
  const { doc, grid, tabs } = ui;

  const insert = value => {
    if (ui.st.target?.isConnected) {
      insertText(ui.st.target, value);
      addRecent(value);
    }
    ui.close();
  };
  const deleteEmoji = async item => {
    const ok = Services.prompt.confirm(
      ui.win,
      "Delete custom emoji",
      `Delete :${item.name}: for everyone? Messages keep the text :${item.name}:.`,
    );
    if (ok) {
      await ui.acc().emoji.remove(item.name);
      await list.showList("custom");
    }
  };
  const showAdd = () => {
    const acc = ui.acc();
    grid.className = "nctalk-emoji-grid";
    // The file picker takes the focus: the panel must stay open meanwhile.
    ui.panel.setAttribute("noautohide", "true");
    const done = () => {
      ui.panel.removeAttribute("noautohide");
      list.showList("custom").catch(e => log.error("emoji list", e));
    };
    grid.replaceChildren(addEmojiForm(ui.win, acc, done));
  };
  const list = emojiList({
    doc,
    grid,
    tabs,
    acc: ui.acc,
    pick: insert,
    clearSearch: () => (ui.search.value = ""),
    onAdd: showAdd,
    onDelete: deleteEmoji,
  });
  const search = q => {
    grid.className = "nctalk-emoji-grid";
    return list.search(q);
  };

  return {
    placeholder: "Search emoji",
    async show(q = "") {
      await list.buildTabs();
      await search(q);
    },
    search,
    /** One row for the All tab: the recent emoji (else the first smileys), or the emoji that match the query. */
    async preview(q, count) {
      if (q) {
        return (await list.found(q)).slice(0, count);
      }
      const data = await loadEmoji();
      const byEmoji = new Map(data.list.map(e => [e.emoji, e]));
      const recent = recentEmoji().map(e => byEmoji.get(e) || { emoji: e, name: e });
      const more = data.list.filter(e => e.cat === 0 && !recent.some(r => r.emoji === e.emoji));
      return list.cells([...recent, ...more].slice(0, count));
    },
  };
}
