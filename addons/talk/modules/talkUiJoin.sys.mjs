/*
 * The Join Chat dialog: suggestions while typing. The New Chat Account wizard: a server field, no "Advanced" page.
 * Part of the window integration, see talkUi.sys.mjs.
 */
import { normalizeServer } from "../core/talkApi.mjs";
import { talkAccountOf } from "./talkAccount.sys.mjs";
import { PRPL, h } from "./talkUiCommon.sys.mjs";

const SERVER_FIELD = "nctalk-server";
const HTML_NS = "http://www.w3.org/1999/xhtml";

/**
 * New Chat Account wizard for Talk: the first page shows Server, Username; the next page shows Password.
 * - A build with a default server (talkConfig) shows that server, greyed out. Without one, the user types it.
 * - "Next" stays off until the server is a valid https address.
 * - The wizard skips "Advanced": it holds only the local alias and the add-on options, and their defaults fit.
 *   All options stay in Account Settings.
 * - The summary names the server. A server that is not the default is saved with the account.
 * Other protocols are not changed.
 */
export function hookAccountWizard(win) {
  const doc = win.document;
  const usernamePage = doc.getElementById("accountusername");
  const passwordPage = doc.getElementById("accountpassword");
  const summaryPage = doc.getElementById("accountsummary");
  if (!usernamePage || !passwordPage || !summaryPage) {
    return;
  }
  const wizard = () => win.accountWizard;
  const isTalk = () => wizard()?.proto?.id === PRPL;
  const serverOption = () =>
    wizard()
      .proto.getOptions()
      .find(o => o.name === "server");
  const server = () => normalizeServer(doc.getElementById(SERVER_FIELD)?.value);
  // The wizard's username check sets "Next" and does not know the server: "Next" needs both.
  const check = () => {
    wizard().checkUsername();
    if (!server()) {
      doc.querySelector("wizard").canAdvance = false;
    }
  };
  const addServerField = () => {
    const grid = doc.getElementById("userNameBox");
    if (!isTalk() || !grid) {
      return;
    }
    // The wizard empties the grid when the protocol changes. Else the field and its value stay.
    if (!doc.getElementById(SERVER_FIELD)) {
      const fixed = serverOption()?.getString() || "";
      const label = doc.createXULElement("label");
      label.setAttribute("value", "Server:");
      label.setAttribute("control", SERVER_FIELD);
      label.classList.add("label-inline");
      const input = doc.createElementNS(HTML_NS, "input");
      input.id = SERVER_FIELD;
      input.classList.add("input-inline");
      input.value = fixed;
      input.disabled = Boolean(fixed);
      input.placeholder = "https://cloud.example.com";
      input.addEventListener("input", check);
      grid.prepend(label, input);
      if (!fixed) {
        input.focus();
      }
    }
    check();
  };
  // The wizard's own pageshow listeners run first: they build the username fields and the summary rows.
  usernamePage.addEventListener("pageshow", () => win.setTimeout(addServerField, 0));
  passwordPage.addEventListener("pageshow", () => {
    passwordPage.next = isTalk() ? "accountsummary" : "accountadvanced";
  });
  const addServerRow = () => {
    const w = wizard();
    const rows = doc.getElementById("summaryRows");
    const value = server();
    if (!isTalk() || !rows || !value || typeof w.createSummaryRow !== "function") {
      return;
    }
    w.createSummaryRow("Server:", value, rows);
    // createAccount saves wizard.prefs. The default server needs no pref: the account then follows the default.
    const opt = serverOption();
    w.prefs = (w.prefs || []).filter(p => p.name !== "server");
    if (opt && value !== opt.getString()) {
      w.prefs.push({ opt, name: "server", value });
    }
  };
  summaryPage.addEventListener("pageshow", () => win.setTimeout(addServerRow, 0));
}

export function hookJoinDialog(win) {
  const doc = win.document;
  const grid = doc.getElementById("joinChatGrid");
  if (!grid) {
    return;
  }
  const attach = () => {
    const input = doc.getElementById("field-target");
    const acc = win.joinChat?._account;
    const talk = acc?.protocol?.id === PRPL ? talkAccountOf(acc) : null;
    if (!input || !talk || input._nctalk) {
      return;
    }
    input._nctalk = true;
    input.setAttribute("placeholder", "Type a name: person or conversation");
    input.setAttribute("autocomplete", "off");
    const box = h(doc, "div", {
      class: "nctalk-suggest",
      style: "grid-column: 1 / -1; display: flex; flex-direction: column; max-height: 22em; overflow-y: auto;",
    });
    grid.append(box);
    let items = [];
    let active = -1;
    let seq = 0;
    let timer = null;
    const render = () => {
      box.replaceChildren(
        ...items.map((it, i) =>
          h(
            doc,
            "button",
            {
              type: "button",
              style: `text-align: start; padding: 4px 8px; border: none; border-radius: 4px; background: ${
                i === active ? "SelectedItem" : "transparent"
              }; color: ${i === active ? "SelectedItemText" : "inherit"};`,
              onmousedown: event => event.preventDefault(),
              onclick: () => choose(i),
            },
            [h(doc, "b", {}, [it.label]), ` — ${it.detail}`],
          ),
        ),
      );
      win.sizeToContent?.();
    };
    const choose = i => {
      const it = items[i];
      if (!it) {
        return;
      }
      input.value = it.fill;
      items = [];
      render();
      doc.querySelector("dialog")?.acceptDialog(); // opens the chat. A new one-to-one still asks first.
    };
    input.addEventListener("input", () => {
      win.clearTimeout(timer);
      const q = input.value;
      timer = win.setTimeout(async () => {
        const my = ++seq;
        let res;
        try {
          res = await talk.suggest(q);
        } catch (e) {
          res = [];
        }
        if (my !== seq) {
          return; // a newer query is running
        }
        items = res;
        active = items.length ? 0 : -1;
        render();
      }, 250);
    });
    input.addEventListener(
      "keydown",
      event => {
        if (!items.length) {
          return;
        }
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          active = (active + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
          render();
        } else if (event.key === "Enter" && active >= 0) {
          choose(active);
        } else if (event.key === "Escape") {
          items = [];
          render();
        } else {
          return;
        }
        event.preventDefault();
        event.stopPropagation(); // Enter and Escape must not close the dialog here
      },
      true,
    );
  };
  new win.MutationObserver(attach).observe(grid, { childList: true });
  attach();
}
