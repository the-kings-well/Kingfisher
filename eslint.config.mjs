// Lint rules for all add-ons. Thunderbird chrome code: ES modules (*.sys.mjs) with Mozilla globals. The core of an
// add-on (core/*.mjs): web-standard modules. The WebExtension pages (background/, app/, options/): web-standard
// modules with the WebExtension API.
import js from "@eslint/js";
import globals from "globals";
import nounsanitized from "eslint-plugin-no-unsanitized";

const mozilla = {
  ChromeUtils: "readonly",
  Components: "readonly",
  Services: "readonly",
  Cc: "readonly",
  Ci: "readonly",
  Cu: "readonly",
  Cr: "readonly",
  IOUtils: "readonly",
  PathUtils: "readonly",
};

export default [
  { ignores: ["**/vendor/**", "**/dist/**", "**/devtest/run/**", "**/logs/**", "**/node_modules/**", ".cache/**"] },
  js.configs.recommended,
  {
    rules: {
      "no-restricted-properties": [
        "error",
        {
          property: "ownerGlobal",
          message: "ownerGlobal does not exist on chrome elements in Thunderbird 162. Use ownerDocument.defaultView.",
        },
      ],
      "no-unused-vars": ["error", { args: "none", caughtErrors: "none" }],
      "no-var": "error",
      "prefer-const": "error",
      eqeqeq: ["error", "smart"],
      curly: ["error", "all"],
      // Find functions that are hard to read. Warnings: split them when you change them.
      complexity: ["warn", 25],
      "max-depth": ["warn", 5],
      "max-lines-per-function": ["warn", { max: 150, skipBlankLines: true, skipComments: true }],
    },
  },
  {
    // Mozilla's rules for chrome code: no HTML from strings into the DOM (innerHTML, insertAdjacentHTML,
    // document.write, ...) unless it is escaped or sanitized. The add-on shows other people's chat content.
    files: [
      "addons/*/modules/**/*.mjs",
      "addons/*/call/**/*.mjs",
      "addons/*/api/**/*.js",
      "addons/*/experiments/**/*.js",
    ],
    plugins: { "no-unsanitized": nounsanitized },
    rules: {
      "no-unsanitized/method": "error",
      "no-unsanitized/property": "error",
    },
  },
  {
    files: ["addons/*/modules/**/*.mjs", "addons/*/call/**/*.mjs", "*.mjs"],
    languageOptions: { ecmaVersion: "latest", sourceType: "module", globals: { ...globals.browser, ...mozilla } },
  },
  {
    // The core (addons/*/core): web-standard JavaScript only, so it runs in Thunderbird's chrome code and in
    // extension pages. The platform comes in as an object: no chrome globals, no Thunderbird modules.
    files: ["addons/*/core/**/*.mjs"],
    plugins: { "no-unsanitized": nounsanitized },
    languageOptions: { ecmaVersion: "latest", sourceType: "module", globals: globals.browser },
    rules: {
      "no-unsanitized/method": "error",
      "no-unsanitized/property": "error",
      "no-restricted-globals": [
        "error",
        ...[...Object.keys(mozilla), "IMServices"].map(name => ({
          name,
          message: "The core is web-standard JavaScript. Give the platform function to the core as a parameter.",
        })),
      ],
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^(resource|chrome|moz-extension):|\\.sys\\.mjs$",
              message: "The core imports only core modules. Give the platform function to the core as a parameter.",
            },
          ],
        },
      ],
    },
  },
  {
    // The WebExtension pages of the Space version (background, Talk page, settings): browser globals and the
    // WebExtension API, no chrome globals, no HTML from strings.
    files: ["addons/*/background/**/*.mjs", "addons/*/app/**/*.mjs", "addons/*/options/**/*.mjs"],
    plugins: { "no-unsanitized": nounsanitized },
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: { ...globals.browser, browser: "readonly", messenger: "readonly" },
    },
    rules: {
      "no-unsanitized/method": "error",
      "no-unsanitized/property": "error",
      "no-restricted-globals": [
        "error",
        ...[...Object.keys(mozilla), "IMServices"].map(name => ({
          name,
          message: "Add-on pages have no chrome rights. Use the WebExtension API.",
        })),
      ],
    },
  },
  {
    // Experiment API scripts run as classic scripts: the API class is a global "var".
    files: ["addons/*/api/**/*.js", "addons/*/experiments/**/*.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "script",
      globals: { ...globals.browser, ...mozilla, ExtensionAPI: "readonly" },
    },
    rules: {
      "no-var": "off",
      "no-redeclare": "off",
      "no-unused-vars": [
        "error",
        { args: "none", caughtErrors: "none", varsIgnorePattern: "^(talkChat|kingfisherSpace)$" },
      ],
    },
  },
  {
    // Thunderbird profile prefs for the devtest profile.
    files: ["addons/*/devtest/user.js"],
    languageOptions: { sourceType: "script", globals: { user_pref: "readonly" } },
  },
  {
    // Unit tests run in Node (node --test, tests/run.sh).
    files: ["addons/*/tests/**/*.mjs"],
    languageOptions: { ecmaVersion: "latest", sourceType: "module", globals: { ...globals.node, ...mozilla } },
  },
];
