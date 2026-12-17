// Lint rules for all add-ons. Thunderbird chrome code: ES modules (*.sys.mjs) with Mozilla globals.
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
    files: ["addons/*/modules/**/*.mjs", "addons/*/call/**/*.mjs", "addons/*/api/**/*.js"],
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
    // Experiment API scripts run as classic scripts: the API class is a global "var".
    files: ["addons/*/api/**/*.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "script",
      globals: { ...globals.browser, ...mozilla, ExtensionAPI: "readonly" },
    },
    rules: {
      "no-var": "off",
      "no-redeclare": "off",
      "no-unused-vars": ["error", { args: "none", caughtErrors: "none", varsIgnorePattern: "^talkChat$" }],
    },
  },
  {
    // Thunderbird profile prefs for the devtest profile.
    files: ["addons/*/devtest/user.js"],
    languageOptions: { sourceType: "script", globals: { user_pref: "readonly" } },
  },
  {
    // Unit tests run in gjs (tests/run.sh).
    files: ["addons/*/tests/**/*.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: { ...globals.browser, ...mozilla, print: "readonly", imports: "readonly" },
    },
  },
];
