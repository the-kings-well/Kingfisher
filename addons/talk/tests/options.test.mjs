// The settings: values of the right type, the organisation settings of the policies, and
// the host permission of the server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { OPTIONS, Settings, coerce, hostPattern, managedValues } from "../background/settings.mjs";

function fakeStorage({ local = {}, policy = null } = {}) {
  const data = structuredClone(local);
  return {
    data,
    local: {
      get: async key => (key in data ? { [key]: structuredClone(data[key]) } : {}),
      set: async values => Object.assign(data, structuredClone(values)),
    },
    managed: {
      get: async () => {
        if (!policy) {
          throw new Error("Managed storage manifest not found");
        }
        return structuredClone(policy);
      },
    },
  };
}

test("values of the right type only", () => {
  assert.equal(coerce("pollSeconds", "15"), 15);
  assert.equal(coerce("pollSeconds", "-3"), undefined);
  assert.equal(coerce("pollSeconds", "x"), undefined);
  assert.equal(coerce("pollSeconds", "1"), 5, "the minimum");
  assert.equal(coerce("historyCount", "5000"), 1000, "the maximum");
  assert.equal(coerce("allDirect", 0), false);
  assert.equal(coerce("sendMode", "note-to-self"), "note-to-self");
  assert.equal(coerce("sendMode", "everything"), undefined);
  assert.equal(coerce("server", "  https://cloud.example  "), "https://cloud.example");
  assert.equal(coerce("unknown", "x"), undefined);
});

test("the policy: only the options that an organisation can set, with a value", () => {
  const policy = { server: "https://cloud.example", libraryFolder: "", emojiFolder: "Team/Emoji", password: "x" };
  assert.deepEqual(managedValues(policy), { server: "https://cloud.example", emojiFolder: "Team/Emoji" });
  assert.deepEqual(
    Object.keys(OPTIONS).filter(name => OPTIONS[name].managed),
    ["server", "gifsStickers", "libraryFolder", "customEmoji", "emojiFolder"],
  );
});

test("without a policy, every option is the user's; defaults until the user sets a value", async () => {
  const storage = fakeStorage();
  const settings = await Settings.load(storage);
  assert.equal(settings.get("pollSeconds"), 10);
  assert.equal(settings.locked("server"), false);
  const changes = [];
  settings.onChange(names => changes.push(names));
  assert.deepEqual(await settings.set({ server: "https://cloud.example", pollSeconds: "20", nonsense: 1 }), [
    "server",
    "pollSeconds",
  ]);
  assert.deepEqual(storage.data.settings, { server: "https://cloud.example", pollSeconds: 20 });
  assert.deepEqual(await settings.set({ pollSeconds: 20 }), [], "no change: nothing saved");
  assert.deepEqual(changes, [["server", "pollSeconds"]]);
  const again = await Settings.load(storage);
  assert.equal(again.get("pollSeconds"), 20, "the values stay");
});

test("a policy value is locked: the add-on uses it, and the user cannot change it", async () => {
  const storage = fakeStorage({
    local: { settings: { server: "https://mine.example", emojiFolder: "Mine" } },
    policy: { server: "https://org.example", emojiFolder: "Org/Emoji" },
  });
  const settings = await Settings.load(storage);
  assert.equal(settings.get("server"), "https://org.example");
  assert.equal(settings.locked("server"), true);
  assert.equal(settings.locked("libraryFolder"), false);
  assert.deepEqual(await settings.set({ server: "https://other.example", emojiFolder: "x" }), []);
  assert.equal(settings.get("emojiFolder"), "Org/Emoji");
});

test("the host permission of the server: its host on any port, none for a bad address", () => {
  assert.equal(hostPattern("https://cloud.example:8443/nextcloud"), "https://cloud.example/*");
  assert.equal(hostPattern("cloud.example"), "https://cloud.example/*");
  assert.equal(hostPattern("http://cloud.example"), "");
  assert.equal(hostPattern("https://user@evil.example"), "");
  assert.equal(hostPattern(""), "");
});

test("the settings page has a section for each group of options, and no empty section", () => {
  const html = readFileSync(new URL("../options/options.html", import.meta.url), "utf8");
  const sections = [...html.matchAll(/data-group="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(sections, [...new Set(Object.values(OPTIONS).map(o => o.group))]);
});

test("an empty folder is the default folder", async () => {
  const settings = await Settings.load(fakeStorage());
  await settings.set({ libraryFolder: "My GIFs" });
  assert.equal(settings.get("libraryFolder"), "My GIFs");
  await settings.set({ libraryFolder: " " });
  assert.equal(settings.get("libraryFolder"), "Talk/GIFs");
});

test("clear deletes values of the user; the organisation's values stay", async () => {
  const storage = fakeStorage({
    local: { settings: { user: "me", password: "x", pollSeconds: 20 } },
    policy: { server: "https://org.example" },
  });
  const settings = await Settings.load(storage);
  const changes = [];
  settings.onChange(names => changes.push(names));
  await settings.clear(["server", "user", "password", "giphyKey"]);
  assert.deepEqual(storage.data.settings, { pollSeconds: 20 });
  assert.deepEqual(changes, [["user", "password"]]);
  assert.equal(settings.get("password"), "");
  assert.equal(settings.get("server"), "https://org.example");
});
