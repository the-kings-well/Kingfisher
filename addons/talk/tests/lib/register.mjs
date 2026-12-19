// Loaded with `node --import` before the tests (tests/run.sh). The add-on imports Thunderbird's modules with
// resource: URLs. This hook gives the fakes of tests/lib/chrome.mjs for them, so the tests import the add-on files
// as they are.
import { registerHooks } from "node:module";

const CHROME = new URL("./chrome.mjs", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("resource:")) {
      return { url: CHROME, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

await import("./globals.mjs");
