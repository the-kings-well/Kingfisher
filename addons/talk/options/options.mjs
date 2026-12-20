/*
 * The setup and options page. The account part is the setup: server, login name and app password, then "Connect"
 * asks Thunderbird for the permission to reach the server and connects. The other options are saved at each
 * change. An option that the organisation sets (policies) shows its value, greyed out.
 */
import { normalizeServer } from "../core/talkApi.mjs";
import { OPTIONS, hostPattern } from "../background/settings.mjs";
import { backgroundApp, h } from "../app/dom.mjs";

const LOCKED_TITLE = "Set by your organisation";
const LOGIN = ["server", "user", "password"];
const STATE_TEXT = {
  offline: "Not connected.",
  connecting: "Connecting…",
};

const { app, track } = await backgroundApp();
const { settings, session } = app;
const $ = id => document.getElementById(id);

/** The input of one option. */
function field(name) {
  const option = OPTIONS[name];
  const id = `opt-${name}`;
  const value = settings.get(name);
  const locked = settings.locked(name);
  let input;
  if (option.type === "bool") {
    input = h("input", { id, type: "checkbox", name });
    input.checked = !!value;
  } else if (option.type === "list") {
    input = h(
      "select",
      { id, name },
      Object.entries(option.values).map(([v, text]) => h("option", { value: v }, [text])),
    );
    input.value = value;
  } else {
    const type = option.type === "int" ? "number" : option.type === "password" ? "password" : "text";
    input = h("input", { id, name, type, min: option.type === "int" ? "0" : null, spellcheck: "false" });
    input.value = option.type === "password" ? "" : String(value ?? "");
    if (option.type === "password" && value) {
      input.placeholder = "(saved)";
    }
  }
  if (locked) {
    input.disabled = true;
    input.title = LOCKED_TITLE;
  }
  const label = h("label", { for: id }, [option.label]);
  return option.type === "bool"
    ? h("div", { class: "row check" }, [input, label])
    : h("div", { class: "row" }, [label, input]);
}

function valueOf(name) {
  const input = $(`opt-${name}`);
  return OPTIONS[name].type === "bool" ? input.checked : input.value;
}

function fill(containerId, group, skip = []) {
  const names = Object.keys(OPTIONS).filter(name => OPTIONS[name].group === group && !skip.includes(name));
  $(containerId).append(...names.map(field));
  return names;
}

// --- account ---

fill("account-fields", "account", ["autoConnect"]);
fill("account-fields", "account", LOGIN);
if (settings.locked("server")) {
  $("opt-server").placeholder = "";
} else {
  $("opt-server").placeholder = "https://cloud.example.com";
}

function showState() {
  const state = session.state;
  let text = STATE_TEXT[state] || "";
  if (state === "connected") {
    text = `Connected as ${session.myName}.`;
  } else if (state === "error") {
    text = session.error?.message || "Not connected.";
  }
  $("state").textContent = text;
  $("state").dataset.state = state;
  $("disconnect").hidden = state === "offline";
}

function problem(text) {
  $("state").textContent = text;
  $("state").dataset.state = "problem";
}

$("login").addEventListener("submit", event => {
  event.preventDefault();
  const server = normalizeServer(valueOf("server"));
  const user = valueOf("user").trim();
  const password = valueOf("password");
  if (!server) {
    problem("Enter the https address of your Nextcloud server.");
    return;
  }
  if (!user || !(password || settings.get("password"))) {
    problem("Enter your login name and an app password.");
    return;
  }
  // The permission prompt needs the click: request it before any other wait.
  const allowed = browser.permissions.request({ origins: [hostPattern(server)] });
  connect(allowed, { server, user, ...(password ? { password } : {}) });
});

async function connect(allowed, values) {
  if (!(await allowed.catch(() => false))) {
    problem(`Thunderbird needs your permission to connect to ${new URL(values.server).host}.`);
    return;
  }
  await settings.set(values);
  $("opt-password").value = "";
  $("opt-password").placeholder = "(saved)";
  if (!settings.locked("server")) {
    $("opt-server").value = settings.get("server");
  }
  session.connect();
}

$("disconnect").addEventListener("click", () => session.disconnect());
track(session.on("state", showState));
showState();

// --- notifications and options: saved at each change ---

const saved = [...fill("notifications-fields", "notifications"), ...fill("options-fields", "options")];
for (const name of ["autoConnect", ...saved]) {
  $(`opt-${name}`).addEventListener("change", () => settings.set({ [name]: valueOf(name) }));
}
document.body.dataset.ready = "1";
