/*
 * The input card: format row, preview, attachments (chips), send button, reply banner.
 * Part of the window integration, see talkUi.sys.mjs.
 */
import { attachMentions } from "./talkUiMention.sys.mjs";
import { acceptFiles } from "./talkUiDrop.sys.mjs";
import { MEDIA_MAX, mediaURL } from "./talkMedia.sys.mjs";
import { diag, layoutReport } from "./talkDiag.sys.mjs";
import { renderText } from "./talkFormat.sys.mjs";
import { cell, h, signalOf, talkConvOf, watchActivity } from "./talkUiCommon.sys.mjs";
import { updateCallBar } from "./talkUiCall.sys.mjs";

const ATTACH_MAX = 100 * 1024 * 1024;

function fireInput(input) {
  input.dispatchEvent(new input.ownerDocument.defaultView.Event("input", { bubbles: true }));
}

/** Wrap the selection in markdown signs (or insert them with a placeholder). Never sends. */
export function wrapSelection(input, before, after = before, placeholder = "text") {
  const s0 = input.selectionStart;
  const e0 = input.selectionEnd;
  const sel = input.value.slice(s0, e0) || placeholder;
  input.setRangeText(before + sel + after, s0, e0, "end");
  input.selectionStart = s0 + before.length;
  input.selectionEnd = s0 + before.length + sel.length;
  fireInput(input);
}

/** Put a prefix in front of each selected line ("> ", "- ", "1. "). */
export function prefixLines(input, prefix) {
  const v = input.value;
  const s0 = v.lastIndexOf("\n", input.selectionStart - 1) + 1;
  let e0 = v.indexOf("\n", input.selectionEnd);
  if (e0 < 0) {
    e0 = v.length;
  }
  const lines = v.slice(s0, e0).split("\n");
  const out = lines.map((l, i) => (typeof prefix === "function" ? prefix(i) : prefix) + l).join("\n");
  input.setRangeText(out, s0, e0, "end");
  fireInput(input);
}

// [label, title, action, class, shortcut]. The shortcuts are the ones of Teams; Ctrl+K stays Thunderbird's search.
const FORMATS = [
  ["B", "Bold", i => wrapSelection(i, "**"), "b", "Ctrl+B"],
  ["I", "Italic", i => wrapSelection(i, "*"), "i", "Ctrl+I"],
  ["S", "Strikethrough", i => wrapSelection(i, "~~"), "s", "Ctrl+Shift+X"],
  ["</>", "Code", i => wrapSelection(i, "`", "`", "code")],
  ["{ }", "Code block", i => wrapSelection(i, "```\n", "\n```", "code")],
  ["❝", "Quote", i => prefixLines(i, "> ")],
  ["•", "Bulleted list", i => prefixLines(i, "- ")],
  ["1.", "Numbered list", i => prefixLines(i, n => `${n + 1}. `)],
  ["🔗", "Link", i => wrapSelection(i, "[", "](https://)", "link text")],
];

/** The shortcut of a key event, in the form of FORMATS ("Ctrl+Shift+X"). Cmd on macOS is Ctrl. */
export function shortcutOf(event) {
  const mac = globalThis.Services?.appinfo?.OS === "Darwin";
  if (!(mac ? event.metaKey : event.ctrlKey) || event.altKey || !/^[a-z]$/i.test(event.key || "")) {
    return "";
  }
  return `Ctrl+${event.shiftKey ? "Shift+" : ""}${event.key.toUpperCase()}`;
}

/** The text of a shortcut for this computer: "Cmd+B" on macOS. */
function shortcutLabel(shortcut) {
  return globalThis.Services?.appinfo?.OS === "Darwin" ? shortcut.replace(/^Ctrl\+/, "Cmd+") : shortcut;
}

// Signs that the text box cannot show. A quote ("> ") is visible in the text box: alone, it opens no preview.
const MD_HINT = /\*\*|~~|`|\[[^\]]+\]\(|^#{1,6} |(^|\s)\*[^*\s]/m;

/** HTML for the format preview: the same renderer as received messages, plus *italic*, quotes and line breaks. */
export function previewHTML(text) {
  if (!MD_HINT.test(text)) {
    return "";
  }
  return renderText(text, {}, true)
    .replace(/(^|[\s>(])\*([^*\n]+)\*(?=$|[\s.,!?:;)<])/g, "$1<i>$2</i>")
    .replace(/^&gt; ?(.*)$/gm, '<span class="q">$1</span>')
    .replace(/\n/g, "<br>");
}

function sizeLabel(n) {
  return n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} kB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * One chip: a file (name and size), or a picture from the picker (the picture itself, as in Teams). While its
 * upload runs the chip is "uploading"; after a failure it is "failed" and Send tries again.
 */
function chipFor(doc, f, remove) {
  const x = cell(doc, "nctalk-chip-x", "Remove", remove, ["✕"]);
  if (f.thumb) {
    const title = f.error ? `Upload failed: ${f.error} Send tries again.` : f.title || f.name;
    const chip = h(doc, "span", { class: "nctalk-chip nctalk-chip-pic", title }, [
      h(doc, "img", { src: f.thumb, alt: f.title || f.name }),
      x,
    ]);
    chip.toggleAttribute("uploading", Boolean(f.ready && !f.done && !f.error));
    chip.toggleAttribute("failed", Boolean(f.error));
    return chip;
  }
  return h(doc, "span", { class: "nctalk-chip", title: f.name }, [
    h(doc, "span", { class: "nctalk-chip-name" }, [`${f.ready ? "🖼" : "📄"} ${f.name}`]),
    ...(f.size ? [h(doc, "span", { class: "nctalk-chip-size" }, [sizeLabel(f.size)])] : []),
    x,
  ]);
}

/**
 * A picture from the picker as an attachment (see _sendFiles). Its upload starts now, so that Send only shares it.
 * ready() starts the upload again after a failure. changed(): the chip must show a new state.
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

const PICTURE_EXT = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

/** A name for a pasted picture: the clipboard calls each one "image.png". */
export function pastedName(type, now = new Date()) {
  const p = n => String(n).padStart(2, "0");
  const day = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
  return `Pasted image ${day} ${p(now.getHours())}.${p(now.getMinutes())}.${p(now.getSeconds())}.${PICTURE_EXT[type] || "png"}`;
}

/**
 * Files from the clipboard or from a drop (DOM File objects) as attachments of a card: files.push, as 📎 does.
 * A picture shows itself in its chip (media cache: a chrome:// URL). changed(): the chips must be drawn again.
 *
 * @returns {number} the number of files attached
 */
function addDomFiles(view, files, list, changed) {
  const conv = talkConvOf(view._conv);
  let n = 0;
  for (const file of list) {
    if (file.size > ATTACH_MAX) {
      conv?._systemLine(`«${file.name}» is larger than 100 MB and was not attached.`, { error: true });
      continue;
    }
    const generic = !file.name || /^image\.(png|jpe?g|gif|webp)$/i.test(file.name);
    const name = generic && PICTURE_EXT[file.type] ? pastedName(file.type) : file.name || "file";
    const entry = { name, size: file.size, read: async () => new Uint8Array(await file.arrayBuffer()) };
    files.push(entry);
    n++;
    if (PICTURE_EXT[file.type] && file.size <= MEDIA_MAX) {
      mediaURL(`attach:${Date.now()}:${Math.random()}`, async () => ({ bytes: await entry.read(), type: file.type }))
        .then(url => {
          entry.thumb = url;
          changed();
        })
        .catch(() => {}); // no preview: the chip shows the name
    }
  }
  if (n) {
    changed();
  }
  return n;
}

/**
 * The edit of a message of yours (conv._editing) in the input box of view: showEdit() puts its text into the box,
 * saveEdit() saves it. The text and the mentions that were in the box come back after the edit.
 */
function editMode(view) {
  const input = view.inputBox;
  let draft = null;
  let saving = false;
  const setInput = text => {
    input.value = text;
    input.selectionStart = input.selectionEnd = text.length;
    fireInput(input);
    input.focus();
  };
  const showEdit = () => {
    const c = talkConvOf(view._conv);
    const edit = c?._editing;
    if (edit && draft?.id !== edit.id) {
      draft = {
        id: edit.id,
        text: draft ? draft.text : input.value,
        mentions: draft ? draft.mentions : c._mentions || [],
      };
      c._mentions = [...edit.mentions];
      setInput(edit.text);
    } else if (!edit && draft) {
      if (c) {
        c._mentions = draft.mentions;
      }
      setInput(draft.text);
      draft = null;
    }
    view.toggleAttribute("nctalk-editing", !!edit);
  };
  const saveEdit = async () => {
    const c = talkConvOf(view._conv);
    const edit = c?._editing;
    if (!edit || saving) {
      return;
    }
    saving = true;
    try {
      if (await c._account._editMessage(c, edit.id, input.value, c._mentions || [])) {
        c._endEdit();
      }
    } finally {
      saving = false;
    }
  };
  return { showEdit, saveEdit };
}

function buildCard(view, st) {
  const doc = view.ownerDocument;
  const win = view.ownerDocument.defaultView;
  const input = view.inputBox;
  const bottom = view.convBottom;
  const files = []; // the chips of this view: [{name, size, read}] or pictures (pictureFile)
  let sending = false;

  const format = h(doc, "div", { class: "nctalk-format", hidden: "true" });
  for (const [label, title, fn, cls, shortcut] of FORMATS) {
    format.append(
      cell(
        doc,
        `nctalk-fmt ${cls || ""}`,
        shortcut ? `${title} (${shortcutLabel(shortcut)})` : title,
        () => {
          fn(input);
          input.focus();
        },
        [label],
      ),
    );
  }
  const chips = h(doc, "div", { class: "nctalk-chips", hidden: "true" });
  const renderChips = () => {
    chips.replaceChildren(
      ...files.map(f =>
        chipFor(doc, f, () => {
          if (!sending && files.includes(f)) {
            files.splice(files.indexOf(f), 1);
            renderChips();
          }
        }),
      ),
    );
    chips.hidden = !files.length;
  };
  /** Pasted or dropped files (talkUiDrop): chips, sent with the next Send. Returns the number attached. */
  const addFiles = list => {
    if (sending) {
      return 0;
    }
    const n = addDomFiles(view, files, list, renderChips);
    input.focus();
    return n;
  };
  /** A GIF or sticker from the picker: into the card, sent with the next Send (st.openPanel). */
  const attach = att => {
    if (!sending) {
      files.push(pictureFile(att, renderChips));
      renderChips();
      input.focus();
    }
  };
  const pick = () => {
    const fp = Cc["@mozilla.org/filepicker;1"].createInstance(Ci.nsIFilePicker);
    fp.init(win.browsingContext, "Attach files", Ci.nsIFilePicker.modeOpenMultiple);
    fp.open(rv => {
      if (rv !== Ci.nsIFilePicker.returnOK) {
        return;
      }
      for (const f of fp.files) {
        const file = f.QueryInterface(Ci.nsIFile);
        if (!file.isFile()) {
          continue;
        }
        if (file.fileSize > ATTACH_MAX) {
          talkConvOf(view._conv)?._systemLine(`«${file.leafName}» is larger than 100 MB and was not attached.`, {
            error: true,
          });
          continue;
        }
        const path = file.path;
        files.push({ name: file.leafName, size: file.fileSize, read: () => IOUtils.read(path) });
      }
      renderChips();
      input.focus();
    });
  };
  const { showEdit, saveEdit } = editMode(view);
  const sendNow = async () => {
    const c = talkConvOf(view._conv); // always the conversation of this view
    if (!c || sending) {
      return;
    }
    if (c._editing) {
      await saveEdit();
      return;
    }
    if (files.length && files.every(f => f.ready)) {
      // Only pictures from the picker: the chat shows them at once (_showPending), so the card empties at once,
      // as for a text. Not sent: they come back into the card (if you did not start a new message meanwhile).
      const list = files.splice(0);
      const text = input.value;
      renderChips();
      view.resetInput();
      updatePreview();
      if (!(await c._account._sendFiles(c, list, text)) && !files.length && !input.value) {
        files.push(...list);
        input.value = text;
        renderChips();
        updatePreview();
      }
    } else if (files.length) {
      sending = true;
      chips.setAttribute("busy", "true");
      try {
        if (await c._account._sendFiles(c, files.slice(), input.value)) {
          files.length = 0;
          renderChips();
          view.resetInput();
          updatePreview();
        }
      } finally {
        sending = false;
        chips.removeAttribute("busy");
      }
    } else if (input.value) {
      view.sendMsg(input.value); // Thunderbird's own send path, the same as Enter
      updatePreview();
    }
    input.focus();
  };
  // Outline icons, as in Teams (ui/icons/*.svg, drawn in the text colour by chatlist.css).
  const tool = (icon, title, fn) =>
    cell(doc, `nctalk-tool ${icon}`, title, fn, [h(doc, "span", { class: `nctalk-icon i-${icon}` })]);
  const fmtBtn = tool("format", "Format", () => {
    format.hidden = !format.hidden;
    fmtBtn.toggleAttribute("selected", !format.hidden);
  });
  const panel = (btn, mode) => st.openPanel(btn, input, talkConvOf(view._conv), mode);
  // As in Teams, the emoji button opens the picker on All (emoji, GIFs and stickers).
  const emojiBtn = tool("emoji", "Emoji", () => panel(emojiBtn, "all"));
  const gifBtn = tool("gif", "GIFs", () => panel(gifBtn, "gifs"));
  const stickerBtn = tool("sticker", "Stickers", () => panel(stickerBtn, "stickers"));
  const attachBtn = tool("attach", "Attach files", pick);
  const sendBtn = tool("send", "Send (Enter)", sendNow);
  // As in Teams: the tools at the right, then a line, then Send.
  const toolbar = h(doc, "div", { class: "nctalk-toolbar" }, [
    h(doc, "span", { class: "nctalk-spacer" }),
    fmtBtn,
    emojiBtn,
    gifBtn,
    stickerBtn,
    attachBtn,
    h(doc, "span", { class: "nctalk-tool-line" }),
    sendBtn,
  ]);
  // The card is three parts: the format row above Thunderbird's input area, the input area itself, and the
  // chips and icon row below it. Thunderbird keeps full control of the input area's height (its resize logic
  // measures that element), so the icon row is never squeezed out of it.
  // Formatting preview: the text box is plain text (Thunderbird's), so bold, strikethrough and code show here.
  // The HTML goes through Gecko's sanitizer (nsIParserUtils), links in it cannot be clicked (CSS).
  const preview = h(doc, "div", { class: "nctalk-md-preview", hidden: "true" });
  const parser = Cc["@mozilla.org/parserutils;1"].getService(Ci.nsIParserUtils);
  let previewPending = false;
  const updatePreview = () => {
    if (previewPending) {
      return;
    }
    previewPending = true;
    win.requestAnimationFrame(() => {
      previewPending = false;
      const html = previewHTML(input.value);
      preview.hidden = !html;
      preview.replaceChildren();
      if (html) {
        preview.append(parser.parseFragment(html, 0, false, null, preview));
      }
    });
  };
  const signal = signalOf(win);
  input.addEventListener("input", updatePreview, { signal });
  const tools = h(doc, "div", { class: "nctalk-card-tools" }, [preview, chips, toolbar]);
  view.insertBefore(format, bottom);
  bottom.after(tools);
  // Enter with attached files sends the files (the text is the caption), and Enter in an edit saves it. Runs
  // before Thunderbird's own handler.
  bottom.addEventListener(
    "keypress",
    event => {
      if (
        event.target === input &&
        event.keyCode === 13 &&
        !event.shiftKey &&
        !event.ctrlKey &&
        !event.altKey &&
        (files.length || talkConvOf(view._conv)?._editing)
      ) {
        event.preventDefault();
        event.stopPropagation();
        sendNow();
      }
    },
    { capture: true, signal },
  );
  input.addEventListener(
    "keydown",
    event => {
      const shortcut = shortcutOf(event);
      const item = shortcut && FORMATS.find(f => f[4] === shortcut);
      if (item) {
        event.preventDefault();
        event.stopPropagation();
        item[2](input);
      }
    },
    { signal },
  );
  // Enter sends through Thunderbird (resetInput, no input event): update the preview after it.
  input.addEventListener(
    "keyup",
    event => {
      if (event.key === "Enter") {
        updatePreview();
      }
    },
    { signal },
  );
  return {
    format,
    chips,
    toolbar,
    tools,
    files,
    renderChips,
    attach,
    addFiles,
    showEdit,
    conv: talkConvOf(view._conv),
  };
}

function updateConvView(view, st) {
  const bottom = view.convBottom;
  const input = view.inputBox;
  if (!bottom || !input) {
    return;
  }
  const c = talkConvOf(view._conv);
  view.toggleAttribute("nctalk-view", !!c);
  if (c && !view._nctalkCard) {
    view._nctalkCard = buildCard(view, st);
    view._nctalkMentions = attachMentions(view); // the @ list
    acceptFiles(view); // paste and drop of files and pictures
    watchActivity(view, view, signalOf(view.ownerDocument.defaultView)); // reading keeps the long poll
    try {
      view.onConvResize(); // the text box height for the new layout (see calculateTextboxDefaultHeight below)
    } catch (e) {
      console.error("nctalk: input size", e);
    }
  }
  const card = view._nctalkCard;
  if (card) {
    card.tools.hidden = !c;
    card.toolbar.hidden = !c;
    if (!c) {
      card.format.hidden = true;
    }
    if (card.conv !== c) {
      view._nctalkMentions?.close();
      // A view shows one conversation. If that ever changes, the chips do not move along.
      card.files.length = 0;
      card.renderChips();
      card.conv = c;
    }
  }
  updateReplyBanner(view);
  try {
    updateCallBar(view);
  } catch (e) {
    console.error("nctalk: call bar", e);
  }
  if (c) {
    const win = view.ownerDocument.defaultView;
    win.requestAnimationFrame(() => diag("view", layoutReport(view)));
    win.setTimeout(() => diag("view+2s", layoutReport(view)), 2000);
  }
}

/** "↩ Replying to Name: snippet ✕" above the input box. The reply belongs to this view's conversation only. */
function updateReplyBanner(view) {
  const doc = view.ownerDocument;
  const c = talkConvOf(view._conv);
  let banner = view.querySelector(":scope > .nctalk-reply-banner");
  if (!banner && c) {
    banner = h(doc, "div", { class: "nctalk-reply-banner", hidden: "true" });
    // Above the card (the format row is the card's first part, if it exists).
    view.insertBefore(banner, view._nctalkCard?.format || view.convBottom);
    view.inputBox.addEventListener(
      "keydown",
      event => {
        const cv = talkConvOf(view._conv);
        if (event.key === "Escape" && cv?._editing) {
          event.preventDefault();
          cv._endEdit();
        } else if (event.key === "Escape" && cv?._replyTo && !view.inputBox.value) {
          event.preventDefault();
          cv._clearReply();
        }
      },
      { signal: signalOf(view.ownerDocument.defaultView) },
    );
  }
  if (!banner) {
    return;
  }
  if (!c) {
    banner.hidden = true;
    return;
  }
  // The banner shows the edit of a message, or else the reply.
  const render = () => {
    const r = c._replyTo;
    const edit = c._editing;
    if ((!r && !edit) || talkConvOf(view._conv) !== c) {
      banner.hidden = true;
      banner.replaceChildren();
      return;
    }
    const cancel = edit ? "Cancel the edit (Esc)" : "Cancel the reply";
    const close = h(doc, "span", { class: "nctalk-reply-close", title: cancel, role: "button" }, ["✕"]);
    close.addEventListener("click", () => (edit ? c._endEdit() : c._clearReply()));
    const text = edit
      ? [h(doc, "b", {}, ["Edit message"]), ": Enter saves, Esc cancels"]
      : [h(doc, "b", {}, [`Replying to ${r.name}`]), r.snippet ? `: ${r.snippet}` : ""];
    banner.replaceChildren(
      h(doc, "span", { class: "nctalk-reply-icon" }, [edit ? "✎" : "↩"]),
      h(doc, "span", { class: "nctalk-reply-text" }, text),
      close,
    );
    banner.hidden = false;
  };
  c._onReplyChange = render;
  c._onEditChange = () => {
    view._nctalkCard?.showEdit();
    render();
  };
  render();
}

export function patchConvViews(win, st) {
  win.customElements
    .whenDefined("chat-conversation")
    .then(() => {
      const proto = win.customElements.get("chat-conversation")?.prototype;
      if (!proto || proto._nctalkOrigInitUI || typeof proto.initConversationUI !== "function") {
        return;
      }
      const orig = proto.initConversationUI;
      proto._nctalkOrigInitUI = orig;
      // Talk views: the empty text box is one line high (Teams style). Thunderbird's own logic still grows it
      // while you type (inputExpand) and shrinks it after sending (resetInput).
      const origCalc = proto.calculateTextboxDefaultHeight;
      if (typeof origCalc === "function") {
        proto._nctalkOrigCalc = origCalc;
        proto.calculateTextboxDefaultHeight = function (...args) {
          const r = origCalc.apply(this, args);
          if (this.hasAttribute("nctalk-view")) {
            const cs = this.ownerDocument.defaultView.getComputedStyle(this.inputBox);
            const line = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2 || 18;
            this.inputBox.defaultHeight = Math.min(this.inputBox.defaultHeight, line);
          }
          return r;
        };
      }
      proto.initConversationUI = function (...args) {
        const r = orig.apply(this, args);
        try {
          updateConvView(this, st);
        } catch (e) {
          console.error("nctalk: emoji button", e);
        }
        return r;
      };
      st.viewProto = proto;
      for (const view of win.document.querySelectorAll("chat-conversation")) {
        updateConvView(view, st);
      }
    })
    .catch(e => console.error("nctalk: conversation view", e));
}

// --- Join Chat dialog: suggestions while typing ---
