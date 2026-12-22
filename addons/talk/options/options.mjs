/*
 * The setup and options page. The account part is the setup: server, login name and app password, then "Connect"
 * asks Thunderbird for the permission to reach the server and connects. The other options are saved at each
 * change, and "Saved" shows next to the option. An option that the organisation sets (policies) shows its value,
 * greyed out. The header shows the version and the build code (build.py).
 */
import { normalizeServer } from "../core/talkApi.mjs";
import { OPTIONS, hostPattern } from "../background/settings.mjs";
import { backgroundApp, h } from "../app/dom.mjs";

const LOCKED_TEXT = "Set by your organisation.";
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
    input = h("input", { id, name, type, min: option.min, max: option.max, spellcheck: "false" });
    input.value = option.type === "password" ? "" : String(value ?? "");
    if (option.type === "password" && value) {
      input.placeholder = "(saved)";
    }
  }
  if (locked) {
    input.disabled = true;
  }
  const label = h("label", { for: id }, [option.label]);
  const children = option.type === "bool" ? [input, label] : [label, input];
  const help = [option.help, locked && LOCKED_TEXT].filter(Boolean).join(" ");
  if (help) {
    input.setAttribute("aria-describedby", `${id}-help`);
    children.push(h("p", { class: "help", id: `${id}-help` }, [help]));
  }
  if (!LOGIN.includes(name)) {
    children.push(h("span", { class: "saved", id: `${id}-saved`, role: "status" }));
  }
  return h("div", { class: option.type === "bool" ? "row check" : "row" }, children);
}

function valueOf(name) {
  const input = $(`opt-${name}`);
  return OPTIONS[name].type === "bool" ? input.checked : input.value;
}

$("version-number").textContent = browser.runtime.getManifest().version;
fetch(browser.runtime.getURL("build.json"))
  .then(res => res.json())
  .then(({ build }) => ($("version-build").textContent = build))
  .catch(() => {}); // the source folder has no build.json

for (const section of document.querySelectorAll("[data-group]")) {
  const names = Object.keys(OPTIONS).filter(name => OPTIONS[name].group === section.dataset.group);
  section.append(...names.map(field));
}

// --- account ---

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
  $("delete-data").hidden = !settings.get("user") && !settings.get("password");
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
$("delete-data").addEventListener("click", () => {
  $("delete-dialog").returnValue = "";
  $("delete-dialog").showModal();
});
$("delete-dialog").addEventListener("close", async () => {
  if ($("delete-dialog").returnValue !== "delete") {
    return;
  }
  try {
    await app.deleteData();
    location.reload(); // the fields show the values of now
  } catch (e) {
    session.log.error("delete data", e);
    problem("Some data could not be deleted. Try again.");
  }
});
track(settings.onChange(showState));
track(session.on("state", showState));
showState();

// --- the options: saved at each change ---

const SAVED_MS = 2500;
const timers = new Map(); // option -> the timer that hides its "Saved"

async function save(name) {
  const mark = $(`opt-${name}-saved`);
  let text;
  try {
    text = (await settings.set({ [name]: valueOf(name) })).length ? "Saved" : "";
  } catch (e) {
    text = "Not saved";
  }
  // The value in use: a number in its limits, the default for an empty folder.
  if (["int", "folder"].includes(OPTIONS[name].type)) {
    $(`opt-${name}`).value = String(settings.get(name));
  }
  mark.textContent = text;
  clearTimeout(timers.get(name));
  timers.set(
    name,
    setTimeout(() => (mark.textContent = ""), SAVED_MS),
  );
}

for (const name of Object.keys(OPTIONS).filter(n => !LOGIN.includes(n))) {
  $(`opt-${name}`).addEventListener("change", () => save(name));
}
document.body.dataset.ready = "1";
