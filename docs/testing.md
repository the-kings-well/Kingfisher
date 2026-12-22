# Checks and tests

This page shows the steps of `make check` and the parts of the unit tests.
[CONTRIBUTING.md](../CONTRIBUTING.md) has the setup and the coding standards.

## Checks

`make check` and CI run these steps:

```mermaid
flowchart TD
  lint["Lint: ESLint (with no-unsanitized), Prettier, ruff, shellcheck"] --> secrets["Secret scan: gitleaks"]
  secrets --> security["Security: Trivy (CVEs, Containerfile), zizmor (workflows)"]
  security --> tools["Tool tests: pytest"]
  tools --> unit
  subgraph addon["Each add-on"]
    unit["Unit tests: node --test"] --> build["Build the XPI"]
    build --> repro["Reproducible build: two builds, compared"]
    repro --> linter["addons-linter: manifest and unsafe code"]
    linter --> e2e["E2E tests: headless Thunderbird and the fake Nextcloud server,<br>hostile content, only the server contacted"]
  end
```

The tests use only the fake Nextcloud server. Never test with a real account.

## Unit tests

`addons/talk/tests/*.test.mjs` has one file for each module or service. Run them with
`sh addons/talk/tests/run.sh [files]` in the container. The tests import the modules directly. `tests/lib/` has the
fakes:

| File          | Function                                                                                               |
| ------------- | ------------------------------------------------------------------------------------------------------ |
| `talk.mjs`    | A fake Talk server behind `fetch()`, with new state for each test and a request log (`talk.requests`). |
| `clock.mjs`   | A fake clock: timers run only at `clock.advance(ms)`. `settle()` lets the open promises finish.        |
| `session.mjs` | A `TalkSession` with a fake platform (preferences, windows, idle time).                                |
| `office.mjs`  | Sample rooms and messages, and a session that is connected to the fake server.                         |
| `sockets.mjs` | A fake WebSocket, for push and the signaling server.                                                   |
| `dom.mjs`     | The parts of the DOM that the modules of the pages use in the tests.                                   |

A new module needs no entry in a list: `build.py` adds every file of its folders to the XPI, and `modules.test.mjs`
loads every module.
