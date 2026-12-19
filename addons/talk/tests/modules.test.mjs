// Every module of the add-on loads: its imports resolve and its top-level code runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";

const folders = [new URL("../modules/", import.meta.url), new URL("../core/", import.meta.url)];
const modules = folders.flatMap(folder =>
  readdirSync(folder)
    .filter(f => f.endsWith(".mjs"))
    .map(name => new URL(name, folder)),
);

test("the modules and core folders have modules", () => {
  assert.ok(modules.some(u => u.pathname.includes("/modules/")));
  assert.ok(modules.some(u => u.pathname.includes("/core/")));
});

for (const url of modules) {
  test(`${url.pathname.split("/").slice(-2).join("/")} loads`, async () => {
    await import(url);
  });
}
