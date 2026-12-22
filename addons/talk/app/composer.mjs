/*
 * The input card of the Talk page, as in Teams: the reply or edit banner, the format row, the input box
 * (app/richbox.mjs) with the @ list (app/mentions.mjs), the files as chips, and the tools (Format, Emoji, GIFs,
 * Stickers, Attach files, Send). Files come from the file picker, a paste or a drop on the card or the messages;
 * GIFs and stickers come from the picker (app/picker.mjs). Send sends them with the text as the caption. Each
 * conversation keeps its own text, files and format row until you send them.
 */
import { FORMATS, shortcutLabel, shortcutOf } from "../core/talkRichText.mjs";
import { ATTACH_MAX, PICTURE_EXT, attachName, onlyNamesFiles, sizeLabel } from "../core/talkFiles.mjs";
import { MEDIA_MAX } from "../core/talkImages.mjs";
import { loadCustomImage } from "./customEmoji.mjs";
import { h } from "./dom.mjs";
import { MentionList } from "./mentions.mjs";
import { Picker } from "./picker.mjs";
import { RichBox } from "./richbox.mjs";

const MAC = navigator.platform.startsWith("Mac");
const plain = e => !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey;
const hasFiles = dt => [...(dt?.types || [])].includes("Files");

/** The files of a drop, without folders (a folder cannot be sent). */
function droppedFiles(dt) {
  const items = [...(dt?.items || [])].filter(i => i.kind === "file");
  if (!items.length) {
    return [...(dt?.files || [])];
  }
  return items
    .filter(i => !i.webkitGetAsEntry?.()?.isDirectory)
    .map(i => i.getAsFile())
    .filter(Boolean);
}

/** One file of the card: {name, size, read}, and the picture of a picture file (a blob: URL of the page). */
function cardFile(file) {
  const thumb = PICTURE_EXT[file.type] && file.size <= MEDIA_MAX ? URL.createObjectURL(file) : "";
  return {
    name: attachName(file),
    size: file.size,
    thumb,
    ownThumb: !!thumb,
    read: async () => new Uint8Array(await file.arrayBuffer()),
  };
}

/**
 * A picture from the picker as a file of the card. Its upload starts now, so that Send only shares it. ready()
 * starts the upload again after a failure. changed(): the chip must show a new state.
 */
function pictureFile(att, changed) {
  let upload = null;
  const f = { name: att.name, title: att.title, thumb: att.thumb, size: 0, done: false, error: "" };
  f.ready = () =>
    (upload ||= att.prepare().then(
      r => {
        Object.assign(f, { size: r.size, done: true, error: "" });
        changed();
        return r;
      },
      e => {
        upload = null;
        f.error = String(e?.message || e).replace(/^Not sent: /, "");
        changed();
        throw e;
      },
    ));
  f.ready().catch(() => {}); // shown on the chip
  return f;
}

export class Composer {
  #root;
  #els;
  #session;
  #confirm;
  #menu;
  #onScrollKey;
  #box;
  #mentions;
  #formatButtons = new Map();
  #picker;
  #conv = null;
  #offs = [];
  #states = new Map(); // conversation key -> {md, files, saved, format, sending}

  /**
   * root: #composer. els: {banner, format, input, chips, formatButton, emojiButton, gifButton, stickerButton,
   * attachButton, sendButton, picker, mentionList}. confirm(title, body): Promise<boolean>. askLink(text): Promise of an address. menu: the page menu.
   * onScrollKey(key): scroll the messages.
   */
  constructor({ root, els, session, confirm, askLink, menu, onScrollKey }) {
    this.#root = root;
    this.#els = els;
    this.#session = session;
    this.#confirm = confirm;
    this.#menu = menu;
    this.#onScrollKey = onScrollKey;
    this.#box = new RichBox(els.input, {
      labels: () => (this.#conv?.pickedMentions || []).map(p => p.label),
      onEnter: () => this.send(),
      onPaste: e => this.#paste(e),
      onScrollKey: key => this.#onScrollKey(key),
      onChange: () => {
        this.#mentions.update();
        this.#showFormats();
      },
      askLink,
      emoji: { known: () => session.emoji?.now() || new Map(), load: img => loadCustomImage(img, session) },
    });
    this.#mentions = new MentionList({
      el: els.mentionList,
      box: this.#box,
      session,
      conv: () => this.#conv,
      keys: root,
    });
    this.#buildFormatRow();
    els.input.addEventListener("keydown", e => this.#key(e));
    els.input.addEventListener("contextmenu", () => this.#menu.hide()); // Thunderbird's menu of a text field
    const tools = [els.formatButton, els.emojiButton, els.gifButton, els.stickerButton, els.attachButton];
    for (const button of [...tools, els.sendButton]) {
      button.addEventListener("mousedown", e => e.preventDefault()); // the box keeps the focus and the cursor
    }
    els.formatButton.addEventListener("click", () => this.#toggleFormatRow());
    this.#picker = new Picker({
      session,
      ask: confirm,
      insert: text => this.#box.insertText(text),
      attach: (conv, att) => this.attach(conv, att),
    });
    // As in Teams, the emoji button opens the picker on All (emoji, GIFs and stickers).
    for (const [button, mode] of [
      [els.emojiButton, "all"],
      [els.gifButton, "gifs"],
      [els.stickerButton, "stickers"],
    ]) {
      const focus = () => this.#box.focus();
      button.addEventListener("click", () => this.#conv && this.#picker.open(button, this.#conv, mode, focus));
    }
    els.attachButton.addEventListener("click", () => els.picker.click());
    els.picker.addEventListener("change", () => {
      this.addFiles([...els.picker.files]);
      els.picker.value = "";
    });
    els.sendButton.addEventListener("click", () => this.send());
    document.addEventListener("selectionchange", () => this.#showFormats());
    this.acceptDrops(root);
  }

  /** The text of the input box (Markdown). */
  get value() {
    return this.#box.value;
  }

  focus() {
    this.#box.focus();
  }

  /** Show the card of a conversation: its text, files, reply or edit. */
  show(conv) {
    if (this.#conv === conv) {
      return;
    }
    this.hide();
    this.#conv = conv;
    const st = this.#state(conv);
    this.#box.value = st.md;
    this.#offs.push(
      conv.on("reply", () => {
        this.#banner();
        if (conv.replyTo) {
          this.#box.focus(); // you reply: you type next
        }
      }),
      conv.on("edit", () => this.#editChanged()),
    );
    this.#els.format.hidden = !st.format;
    this.#els.formatButton.toggleAttribute("selected", st.format);
    this.#root.toggleAttribute("editing", !!conv.editing);
    this.#renderChips();
    this.#banner();
  }

  /** No conversation: its text and files stay for the next show. */
  hide() {
    const conv = this.#conv;
    if (!conv) {
      return;
    }
    this.#state(conv).md = this.#box.value;
    this.#offs.splice(0).forEach(off => off());
    this.#mentions.close();
    this.#picker.close();
    this.#conv = null;
  }

  #state(conv) {
    let st = this.#states.get(conv.key);
    if (!st) {
      st = { md: "", files: [], saved: null, format: false, sending: false };
      this.#states.set(conv.key, st);
    }
    return st;
  }

  // --- send ---

  /** Send: the edit, the files with the text as the caption, or the text. */
  async send() {
    const conv = this.#conv;
    if (!conv) {
      return;
    }
    const st = this.#state(conv);
    if (st.sending) {
      return;
    }
    if (conv.editing) {
      await this.#saveEdit(conv, st);
      return;
    }
    const text = this.#box.value.replace(/\s+$/, "");
    const confirm = this.#confirm;
    if (st.files.length && st.files.every(f => f.ready)) {
      // Only pictures from the picker: the conversation shows them at once, so the card empties at once, as for a
      // text. Not sent: they come back into the card (if you did not start a new message meanwhile).
      const files = st.files.splice(0);
      const md = this.#box.value;
      this.#clearBox(conv, st);
      this.#renderChips();
      const sent = await conv.sendFiles(files, text, { confirm });
      const empty = this.#conv === conv ? !this.#box.value : !st.md;
      if (!sent && !st.files.length && empty) {
        st.files.push(...files);
        if (this.#conv === conv) {
          this.#box.value = md;
          this.#renderChips();
        } else {
          st.md = md;
        }
      }
    } else if (st.files.length) {
      st.sending = true;
      this.#renderChips();
      try {
        const files = st.files.slice();
        if (await conv.sendFiles(files, text, { confirm })) {
          this.#removeFiles(st, files);
          this.#clearBox(conv, st);
        }
      } finally {
        st.sending = false;
        this.#renderChips();
      }
    } else if (text.trim()) {
      this.#box.value = "";
      conv.send(text, { confirm }).catch(e => this.#session.log.error("send", e));
    }
    if (this.#conv === conv) {
      this.#box.focus();
    }
  }

  #clearBox(conv, st) {
    if (this.#conv === conv) {
      this.#box.value = "";
    } else {
      st.md = "";
    }
  }

  // --- edit: the input box shows the text of your message; the text that was there comes back after the edit ---

  #editChanged() {
    const conv = this.#conv;
    const st = this.#state(conv);
    const edit = conv.editing;
    if (edit && st.saved?.id !== edit.id) {
      st.saved = st.saved
        ? { ...st.saved, id: edit.id }
        : { id: edit.id, md: this.#box.value, mentions: conv.pickedMentions };
      conv.pickedMentions = [...edit.mentions];
      this.#setText(edit.text);
    } else if (!edit && st.saved) {
      conv.pickedMentions = st.saved.mentions;
      this.#setText(st.saved.md);
      st.saved = null;
    }
    this.#root.toggleAttribute("editing", !!edit);
    this.#banner();
  }

  #setText(md) {
    this.#box.el.focus();
    this.#box.value = md;
  }

  async #saveEdit(conv, st) {
    st.sending = true;
    try {
      await conv.saveEdit(this.#box.value, conv.pickedMentions, { confirm: this.#confirm });
    } finally {
      st.sending = false;
    }
  }

  // --- the banner: the edit of a message, or else the reply ---

  #banner() {
    const banner = this.#els.banner;
    const conv = this.#conv;
    const reply = conv?.replyTo;
    const edit = conv?.editing;
    if (!reply && !edit) {
      banner.hidden = true;
      banner.replaceChildren();
      return;
    }
    const close = h(
      "span",
      {
        class: "nctalk-reply-close",
        title: edit ? "Cancel the edit (Esc)" : "Cancel the reply",
        role: "button",
        onclick: () => (edit ? conv.endEdit() : conv.clearReply()),
      },
      ["✕"],
    );
    const text = edit
      ? [h("b", {}, ["Edit message"]), ": Enter saves, Esc cancels"]
      : [h("b", {}, [`Replying to ${reply.name}`]), reply.snippet ? `: ${reply.snippet}` : ""];
    banner.replaceChildren(
      h("span", { class: "nctalk-reply-icon" }, [edit ? "✎" : "↩"]),
      h("span", { class: "nctalk-reply-text" }, text),
      close,
    );
    banner.hidden = false;
  }

  // --- keys: format shortcuts, Escape ---

  #key(e) {
    if (e.defaultPrevented || e.isComposing) {
      return;
    }
    const shortcut = shortcutOf(e, MAC);
    const item = shortcut && FORMATS.find(f => f[2] === shortcut);
    if (item) {
      e.preventDefault();
      e.stopPropagation();
      this.#applyFormat(item[1]);
      return;
    }
    const conv = this.#conv;
    if (e.key !== "Escape" || !plain(e) || !conv) {
      return;
    }
    // Escape ends the edit, else the reply of an empty box. Else the page closes the conversation.
    if (conv.editing) {
      e.preventDefault();
      conv.endEdit();
    } else if (conv.replyTo && !this.#box.value) {
      e.preventDefault();
      conv.clearReply();
    }
  }

  // --- the format row: hidden until you select Format; a button of a format that is on at the cursor is selected ---

  #buildFormatRow() {
    for (const [title, kind, shortcut] of FORMATS) {
      const name = shortcut ? `${title} (${shortcutLabel(shortcut, MAC)})` : title;
      const button = h(
        "button",
        {
          type: "button",
          class: `nctalk-fmt ${kind}`,
          title: name,
          "aria-label": name,
          "aria-pressed": "false",
          onmousedown: e => e.preventDefault(), // the box keeps the focus and the selection
          onclick: () => this.#applyFormat(kind),
        },
        [h("span", { class: `nctalk-icon i-fmt-${kind}` })],
      );
      this.#formatButtons.set(kind, button);
      this.#els.format.append(button);
    }
  }

  #toggleFormatRow() {
    const format = this.#els.format;
    format.hidden = !format.hidden;
    this.#els.formatButton.toggleAttribute("selected", !format.hidden);
    if (this.#conv) {
      this.#state(this.#conv).format = !format.hidden;
    }
    this.#box.focus();
  }

  async #applyFormat(kind) {
    await this.#box.format(kind);
    this.#showFormats(); // a format with no selection changes no text and no selection
  }

  #showFormats() {
    const on = this.#box.activeFormats();
    for (const [kind, button] of this.#formatButtons) {
      button.toggleAttribute("selected", on.has(kind));
      button.setAttribute("aria-pressed", String(on.has(kind)));
    }
  }

  // --- files ---

  /** Files from the file picker, a paste or a drop: chips, sent with the next Send. Returns the number added. */
  addFiles(list) {
    const conv = this.#conv;
    const st = conv && this.#state(conv);
    if (!st || st.sending) {
      return 0;
    }
    let n = 0;
    for (const file of list) {
      if (file.size > ATTACH_MAX) {
        conv.systemLine(`«${attachName(file)}» is larger than 100 MB and was not attached.`, { error: true });
        continue;
      }
      st.files.push(cardFile(file));
      n++;
    }
    if (n) {
      this.#renderChips();
    }
    this.#box.focus();
    return n;
  }

  /** A GIF or sticker from the picker into the card of conv (only while the card shows conv). */
  attach(conv, att) {
    const st = this.#state(conv);
    if (conv !== this.#conv || st.sending) {
      return;
    }
    st.files.push(pictureFile(att, () => this.#conv === conv && this.#renderChips()));
    this.#renderChips();
    this.#box.focus();
  }

  #removeFiles(st, files) {
    for (const f of files) {
      const i = st.files.indexOf(f);
      if (i >= 0) {
        st.files.splice(i, 1);
      }
      if (f.ownThumb) {
        URL.revokeObjectURL(f.thumb);
      }
    }
    if (st === (this.#conv && this.#state(this.#conv))) {
      this.#renderChips();
    }
  }

  /**
   * One chip: a file (name and size), or a picture (the picture itself, as in Teams). A picture from the picker
   * shows its upload and a failed upload.
   */
  #chip(st, f) {
    const remove = h("span", {
      class: "nctalk-chip-x",
      title: "Remove",
      role: "button",
      onmousedown: e => e.preventDefault(), // the box keeps the focus
      onclick: () => !st.sending && this.#removeFiles(st, [f]),
    });
    remove.textContent = "✕";
    if (f.thumb) {
      const title = f.error ? `Upload failed: ${f.error} Send tries again.` : f.title || f.name;
      return h(
        "span",
        {
          class: "nctalk-chip nctalk-chip-pic",
          title,
          uploading: !!(f.ready && !f.done && !f.error),
          failed: !!f.error,
        },
        [h("img", { src: f.thumb, alt: f.title || f.name }), remove],
      );
    }
    return h("span", { class: "nctalk-chip", title: f.name }, [
      h("span", { class: "nctalk-chip-name" }, [`${f.ready ? "🖼" : "📄"} ${f.name}`]),
      ...(f.size ? [h("span", { class: "nctalk-chip-size" }, [sizeLabel(f.size)])] : []),
      remove,
    ]);
  }

  #renderChips() {
    const chips = this.#els.chips;
    const st = this.#conv ? this.#state(this.#conv) : null;
    const files = st?.files || [];
    chips.replaceChildren(...files.map(f => this.#chip(st, f)));
    chips.hidden = !files.length;
    chips.toggleAttribute("busy", !!st?.sending);
  }

  /**
   * A paste: files and pictures in the clipboard go into the card. Text first: a copy from a table or a document can
   * carry a picture of it as well. But a file manager, a browser and an image viewer copy a picture or a file with
   * its path or address as text: then the files. Returns true when it took the paste.
   */
  #paste(e) {
    const dt = e.clipboardData;
    const files = [...(dt?.files || [])];
    if (!files.length || !onlyNamesFiles(dt.getData("text/plain") || "", files) || !this.addFiles(files)) {
      return false;
    }
    e.preventDefault();
    return true;
  }

  /** Files dropped on target (the card, or the document of the messages) go into the card. */
  acceptDrops(target) {
    const ok = e => hasFiles(e.dataTransfer) && this.#conv && !this.#state(this.#conv).sending;
    target.addEventListener("dragover", e => {
      if (ok(e)) {
        e.preventDefault(); // allows the drop (and no other drop action, such as opening the file)
        e.dataTransfer.dropEffect = "copy";
        this.#root.setAttribute("drop", "");
      }
    });
    target.addEventListener("dragleave", () => this.#root.removeAttribute("drop"));
    target.addEventListener("drop", e => {
      this.#root.removeAttribute("drop");
      if (ok(e)) {
        e.preventDefault();
        e.stopPropagation();
        this.addFiles(droppedFiles(e.dataTransfer));
      }
    });
  }
}
