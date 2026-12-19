// Every module of the add-on loads: its imports resolve and its top-level code runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";

const folder = new URL("../modules/", import.meta.url);
const modules = readdirSync(folder).filter(f => f.endsWith(".sys.mjs"));

test("the modules folder has modules", () => {
  assert.ok(modules.length > 0);
});

for (const name of modules) {
  test(`${name} loads`, async () => {
    await import(new URL(name, folder));
  });
}
