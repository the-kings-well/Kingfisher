/*
 * Your Nextcloud status in the toolbar of the Talk page, as in the Chat tab: a button with the status dot and the
 * message (else the status name). A click opens the status menu, as on the Nextcloud web page: the statuses, "Back
 * to …", the predefined messages, "Set a custom message…" and "Clear status message". The custom message is a panel
 * under the button: one emoji, the text (at most 80 characters) and when it clears. "Do not disturb" mutes the
 * notifications and the sound (background/alerts.mjs). The requests are in StatusService (core/talkStatus.mjs).
 *
 * The menu works with the keyboard: Up and Down move, Enter and Space choose, Escape closes it. A click outside
 * closes the menu and the panel.
 */
import {
  CLEAR_AFTER,
  MESSAGE_MAX,
  QUICK_EMOJI,
  STATUS_MENU,
  STATUS_TYPES,
  backupText,
  clearAtLabel,
  statusText,
} from "../core/talkStatus.mjs";
import { h } from "./dom.mjs";

const ERROR_MS = 4000;
const GAP = 2; // px between the button and the menu, on whole pixels as Thunderbird's menus

/** The text of a refused change: the reason that the add-on gives, else a general text. */
function errorText(e, general) {
  return e?.kind === "client" && e?.message ? e.message : general;
}

export class StatusButton {
  #button;
  #session;
  #log;
  #menu = null;
  #panel = null;
  #errorTimer = null;

  /** button: the #status element. track(off): removes the handlers when the page closes. */
  constructor({ button, session, track }) {
    this.#button = button;
    this.#session = session;
    this.#log = session.log;
    button.addEventListener("click", () => (this.#menu ? this.closeMenu() : this.openMenu()));
    button.addEventListener("keydown", e => {
      if (e.key === "ArrowDown" && !this.#menu) {
        e.preventDefault();
        this.openMenu();
      }
    });
    const outside = e => {
      if (this.#menu && !this.#menu.contains(e.target) && !button.contains(e.target)) {
        this.closeMenu();
      }
      if (this.#panel && !this.#panel.contains(e.target)) {
        this.closePanel();
      }
    };
    document.addEventListener("mousedown", outside, true);
    window.addEventListener("blur", () => this.closeMenu());
    track(session.on("own-status", () => this.update()));
    track(session.on("state", () => this.update()));
    this.update();
  }

  get #status() {
    const s = this.#session.userStatus;
    return this.#session.connected && s?.on ? s : null;
  }

  /** Draw the button: hidden without a connection or without Nextcloud's user status app. */
  update() {
    const status = this.#status;
    this.#button.hidden = !status;
    if (!status) {
      this.closeMenu();
      this.closePanel();
      return;
    }
    if (this.#errorTimer) {
      return; // the error stays for its time
    }
    const own = status.own;
    const { label, title } = statusText(own);
    this.#button.querySelector(".label").textContent = label;
    this.#button.title = `${title || "Your Nextcloud status"}\nClick to change`;
    this.#button.querySelector(".nctalk-presence").dataset.status = own?.status || "offline";
  }

  #flashError(e) {
    this.#log.error("status", e);
    clearTimeout(this.#errorTimer);
    this.#button.classList.add("error");
    this.#button.querySelector(".label").textContent = errorText(e, "Could not change the status");
    this.#errorTimer = setTimeout(() => {
      this.#errorTimer = null;
      this.#button.classList.remove("error");
      this.update();
    }, ERROR_MS);
  }

  /** Run a change of the status; the button shows the new status, or the error. */
  #run(action) {
    this.closeMenu();
    action().then(
      () => this.update(),
      e => this.#flashError(e),
    );
  }

  // --- the menu ---

  /** The items of the menu: {type, label, accel, checked, disabled, run}. type: "radio", "item" or "separator". */
  #items() {
    const status = this.#status;
    const own = status.own || {};
    const items = [];
    for (const type of STATUS_TYPES) {
      if (type === "busy" && !status.supportsBusy) {
        continue;
      }
      const [sym, text] = STATUS_MENU[type];
      items.push({
        type: "radio",
        id: type,
        label: `${sym}  ${text}`,
        checked: own.status === type,
        run: () => this.#run(() => status.setType(type)),
      });
    }
    items.push({ type: "separator" });
    if (own.backup) {
      items.push({
        id: "revert",
        label: `↩  Back to: ${backupText(own.backup)}`,
        run: () => this.#run(() => status.revert()),
      });
    }
    for (const p of status.predefined || []) {
      items.push({
        id: `pre:${p.id}`,
        label: `${p.icon}  ${p.message}`,
        accel: clearAtLabel(p.clearAt),
        run: () => this.#run(() => status.setPredefinedMessage(p.id)),
      });
    }
    if (!status.predefined) {
      status.loadPredefined(); // for the next time
    }
    items.push({ type: "separator" });
    items.push({
      id: "custom",
      label: "✏️  Set a custom message…",
      run: () => {
        this.closeMenu();
        this.openPanel();
      },
    });
    items.push({
      id: "clear",
      label: "Clear status message",
      disabled: !own.message && !own.icon,
      run: () => this.#run(() => status.clearMessage()),
    });
    return items;
  }

  openMenu() {
    if (!this.#status) {
      return;
    }
    this.closePanel();
    const menu = h("div", { id: "statusMenu", class: "page-menu", role: "menu", tabindex: "-1" });
    for (const item of this.#items()) {
      if (item.type === "separator") {
        menu.append(h("div", { class: "menu-separator", role: "separator" }));
        continue;
      }
      const el = h(
        "div",
        {
          class: "menu-item",
          role: item.type === "radio" ? "menuitemradio" : "menuitem",
          "data-item": item.id,
          "aria-checked": item.type === "radio" ? String(item.checked) : null,
          "aria-disabled": item.disabled ? "true" : null,
          tabindex: "-1",
        },
        [
          h("span", { class: "menu-check" }),
          h("span", { class: "menu-label" }, [item.label]),
          h("span", { class: "menu-accel" }, [item.accel || ""]),
        ],
      );
      if (!item.disabled) {
        el.addEventListener("click", item.run);
        el.addEventListener("mouseenter", () => el.focus());
      }
      menu.append(el);
    }
    menu.addEventListener("keydown", e => this.#menuKey(e));
    document.body.append(menu);
    const r = this.#button.getBoundingClientRect();
    menu.style.left = `${Math.round(r.left)}px`;
    menu.style.top = `${Math.round(r.bottom + GAP)}px`;
    this.#menu = menu;
    this.#button.setAttribute("aria-expanded", "true");
    menu.focus();
  }

  closeMenu() {
    if (!this.#menu) {
      return;
    }
    const hadFocus = this.#menu.contains(document.activeElement);
    this.#menu.remove();
    this.#menu = null;
    this.#button.setAttribute("aria-expanded", "false");
    if (hadFocus) {
      this.#button.focus();
    }
  }

  #menuKey(e) {
    const items = [...this.#menu.querySelectorAll(".menu-item:not([aria-disabled])")];
    const at = items.indexOf(document.activeElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const step = e.key === "ArrowDown" ? 1 : -1;
      items[(at + step + items.length) % items.length]?.focus();
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      items.at(e.key === "Home" ? 0 : -1)?.focus();
    } else if ((e.key === "Enter" || e.key === " ") && at >= 0) {
      e.preventDefault();
      items[at].click();
    } else if (e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      e.stopPropagation(); // Escape must not close the conversation
      this.closeMenu();
    }
  }

  // --- the custom message ---

  openPanel() {
    const status = this.#status;
    if (!status) {
      return;
    }
    this.closePanel();
    const own = status.own || {};
    const icon = h("input", {
      class: "sp-icon",
      type: "text",
      maxlength: "16",
      placeholder: "😀",
      "aria-label": "Emoji",
    });
    icon.value = own.icon || "";
    const text = h("input", {
      class: "sp-text",
      type: "text",
      maxlength: String(MESSAGE_MAX),
      placeholder: "What is your status?",
      "aria-label": "Status message",
    });
    text.value = own.message || "";
    const count = h("span", { class: "sp-count" });
    const quick = h(
      "div",
      { class: "sp-quick" },
      QUICK_EMOJI.map(emoji =>
        h(
          "button",
          {
            type: "button",
            class: "sp-emoji",
            title: emoji,
            onclick: () => {
              icon.value = emoji;
              text.focus();
            },
          },
          [emoji],
        ),
      ),
    );
    const clearAfter = h(
      "select",
      { class: "sp-clear", "aria-label": "Clear after" },
      CLEAR_AFTER.map(([key, label]) => h("option", { value: key }, [label])),
    );
    clearAfter.value = "none";
    const error = h("div", { class: "sp-error", role: "alert" });
    const setButton = h("button", { type: "button", class: "sp-set" }, ["Set"]);
    const cancel = h("button", { type: "button", class: "sp-cancel", onclick: () => this.closePanel() }, ["Cancel"]);
    const updateCount = () => (count.textContent = `${[...text.value].length}/${MESSAGE_MAX}`);
    text.addEventListener("input", updateCount);
    updateCount();
    const submit = () => {
      error.textContent = "";
      setButton.disabled = true;
      status.setCustomMessage(icon.value, text.value, clearAfter.value || "none").then(
        () => {
          this.closePanel();
          this.update();
        },
        e => {
          setButton.disabled = false;
          error.textContent = errorText(e, "Could not set the message.");
          this.#log.error("status message", e);
        },
      );
    };
    setButton.addEventListener("click", submit);
    text.addEventListener("keydown", e => {
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        submit();
      }
    });
    const panel = h("div", { id: "statusPanel", role: "dialog", "aria-label": "Status message" }, [
      h("div", { class: "sp-title" }, ["Status message"]),
      h("div", { class: "sp-row" }, [icon, text]),
      quick,
      h("div", { class: "sp-row" }, [h("span", { class: "sp-label" }, ["Clear after"]), clearAfter, count]),
      error,
      h("div", { class: "sp-buttons" }, [cancel, setButton]),
    ]);
    panel.addEventListener("keydown", e => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        this.closePanel();
      }
    });
    document.body.append(panel);
    const r = this.#button.getBoundingClientRect();
    panel.style.left = `${r.left}px`;
    panel.style.top = `${r.bottom + GAP}px`;
    this.#panel = panel;
    text.focus();
  }

  closePanel() {
    if (!this.#panel) {
      return;
    }
    const hadFocus = this.#panel.contains(document.activeElement);
    this.#panel.remove();
    this.#panel = null;
    if (hadFocus) {
      this.#button.focus();
    }
  }
}
