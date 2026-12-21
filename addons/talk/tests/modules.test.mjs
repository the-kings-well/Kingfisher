// Every module of the core and the background page loads outside Thunderbird: its imports resolve, and its top-level
// code needs no browser API. background.mjs is the start of the add-on.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";

for (const folder of ["core", "background"]) {
  const names = readdirSync(new URL(`../${folder}/`, import.meta.url)).filter(
    f => f.endsWith(".mjs") && f !== "background.mjs",
  );
  assert.ok(names.length > 0, folder);
  for (const name of names) {
    test(`${folder}/${name} loads`, async () => {
      await import(`../${folder}/${name}`);
    });
  }
}
