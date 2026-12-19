// The account settings: the New Chat Account wizard (a Server field, no Advanced page) and the organisation
// settings of a build (talkConfig), greyed out in Account Settings.
import { test } from "node:test";
import assert from "node:assert/strict";
import { office } from "./lib/office.mjs";
import { SERVER } from "./lib/talk.mjs";
import { hookAccountWizard } from "../modules/talkUiJoin.sys.mjs";
import { TalkProtocol } from "../modules/talkProtocol.sys.mjs";
import { isLocked, settingValue } from "../modules/talkConfig.sys.mjs";
import { lockOrgFields } from "../modules/talkSettingsUi.sys.mjs";

/** The wizard pages as Thunderbird makes them, with the add-on's hook. defaultServer: the build setting. */
function wizard(defaultServer) {
  const page = id => ({
    id,
    next: id === "accountpassword" ? "accountadvanced" : "",
    on: {},
    addEventListener(t, f) {
      (this.on[t] ||= []).push(f);
    },
  });
  const grid = {
    children: [],
    prepend(...n) {
      this.children.unshift(...n);
    },
  };
  const el = () => ({
    attrs: {},
    classList: { add() {} },
    setAttribute(k, v) {
      this.attrs[k] = v;
    },
    addEventListener(t, f) {
      this.oninput = f;
    },
    focus() {},
  });
  const pages = {
    accountusername: page("accountusername"),
    accountpassword: page("accountpassword"),
    accountsummary: page("accountsummary"),
    userNameBox: grid,
    summaryRows: {},
  };
  const wiz = { canAdvance: false };
  const rows = [];
  const aw = {
    proto: { id: "prpl-nctalk", getOptions: () => [{ name: "server", getString: () => defaultServer }] },
    nameOk: true,
    checkUsername() {
      wiz.canAdvance = this.nameOk;
    },
    createSummaryRow: (l, v) => rows.push([l, v]),
    prefs: [],
  };
  const doc = {
    getElementById: id => pages[id] || grid.children.find(c => c.id === id) || null,
    createXULElement: el,
    createElementNS: el,
    querySelector: () => wiz,
  };
  hookAccountWizard({ setTimeout: f => f(), document: doc, accountWizard: aw });
  const field = () => doc.getElementById("nctalk-server");
  return {
    pages,
    rows,
    aw,
    wiz,
    field,
    show: id => pages[id].on.pageshow.forEach(f => f()),
    type: v => {
      field().value = v;
      field().oninput();
    },
  };
}

test("a source build has no default server and no library folder", () => {
  assert.equal(TalkProtocol.prototype.options.server.default, "");
  assert.equal(TalkProtocol.prototype.options.gifFolder.default, "");
});

test("the wizard with a default server: shown greyed out, Next on, no Advanced page, no pref saved", () => {
  const w = wizard("https://cloud.example.com");
  w.show("accountusername");
  assert.equal(w.field()?.value, "https://cloud.example.com");
  assert.ok(w.field().disabled);
  assert.ok(w.wiz.canAdvance);
  w.show("accountpassword");
  assert.equal(w.pages.accountpassword.next, "accountsummary", "the password page goes to the summary");
  w.show("accountsummary");
  assert.equal(w.rows[0]?.[1], "https://cloud.example.com", "the summary names it");
  assert.equal(w.aw.prefs.length, 0);
  w.aw.proto = { id: "prpl-irc", getOptions: () => [] };
  w.show("accountpassword");
  assert.equal(w.pages.accountpassword.next, "accountadvanced", "other protocols keep Advanced");
});

test("the wizard without a default server: Next waits for a valid https server and the username", () => {
  const w = wizard("");
  w.show("accountusername");
  assert.equal(w.field()?.value, "");
  assert.ok(!w.field().disabled);
  assert.ok(!w.wiz.canAdvance);
  w.type("http://cloud.example.org");
  assert.ok(!w.wiz.canAdvance, "http is refused");
  w.type("cloud.example.org");
  assert.ok(w.wiz.canAdvance);
  w.aw.nameOk = false;
  w.type("cloud.example.org");
  assert.ok(!w.wiz.canAdvance, "Next also needs the username");
  w.show("accountusername");
  assert.equal(w.field().value, "cloud.example.org", "the field is made one time and keeps its value");
  w.show("accountsummary");
  assert.equal(w.rows[0]?.[1], "https://cloud.example.org");
  assert.deepEqual(
    w.aw.prefs.map(p => p.value),
    ["https://cloud.example.org"],
    "the typed server is saved with the account",
  );
});

test("organisation settings: a build value wins and is greyed out in Account Settings", () => {
  const org = { server: "https://cloud.example.com", gifFolder: "", emojiFolder: "Team/Emoji" };
  assert.equal(settingValue("server", "https://other.example", org), "https://cloud.example.com");
  assert.equal(settingValue("gifFolder", "Mine/GIFs", org), "Mine/GIFs", "no build value: the stored value");
  assert.ok(isLocked("server", org));
  assert.ok(!isLocked("gifFolder", org), "locked only with a value");
  const fields = {};
  for (const n of ["server", "gifFolder", "emojiFolder"]) {
    fields[`server.${n}`] = { value: "typed", disabled: false, title: "" };
  }
  lockOrgFields({ getElementById: id => fields[id] || null }, org);
  assert.ok(fields["server.server"].disabled);
  assert.equal(fields["server.server"].value, "https://cloud.example.com");
  assert.ok(fields["server.emojiFolder"].disabled);
  assert.ok(!fields["server.gifFolder"].disabled);
  assert.equal(fields["server.gifFolder"].value, "typed");
});

test("a source build: the account connects to the server of its own setting", async () => {
  const { acc, talk } = await office();
  assert.equal(acc.imAccount.options.server, SERVER);
  assert.ok(acc.connected && talk.requests.length > 0 && talk.requests.every(r => !r.host));
});
