# Contributing to KingsWell Kingfisher

## Development environment

All tools run in a Podman container (`tools/dev.sh`): Thunderbird, Node, Python, make and the Claude CLI. Run the
commands in the root of the repository.

| Command       | Function                                              |
| ------------- | ----------------------------------------------------- |
| `make shell`  | Open a shell in the container.                        |
| `make check`  | Run all checks that CI runs.                          |
| `make claude` | Run the Claude CLI in the repository.                 |
| `make image`  | Build the image again after a change in `container/`. |
| `make talk`   | Build the Kingfisher Talk XPI.                        |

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
    repro --> linter["addons-linter: the validator of ATN"]
    linter --> e2e["E2E tests: headless Thunderbird and the fake Nextcloud server,<br>hostile content, only the server contacted"]
  end
```

The tests use only the fake Nextcloud server. Never test with a real account.

### Unit tests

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

## Structure of Kingfisher Talk

Kingfisher Talk shows Nextcloud Talk in its own Thunderbird space. The folder of the add-on is `addons/talk/`:

| Path           | Function                                                                                                 |
| -------------- | -------------------------------------------------------------------------------------------------------- |
| `core/`        | The logic, as web-standard JavaScript: the session, the server API, the rooms and messages, the calls    |
| `background/`  | The background page: the session, the Space button, the notifications, the settings, the windows         |
| `app/`         | The Talk page in the space. The messages are in an iframe (`view.html`)                                  |
| `call/`        | The call window and the ring window                                                                      |
| `options/`     | The settings page. It is also the setup                                                                  |
| `experiments/` | The Experiments. Each one has one function and its own namespace                                         |
| `msgstyle/`    | The style of the messages, and the emoji fonts                                                           |
| `data/`        | The list of the Google stickers                                                                          |
| `atn/`         | The texts for addons.thunderbird.net                                                                     |
| `tools/`       | Scripts that fetch the third-party files (`VENDOR.md`)                                                   |
| `tests/`       | Unit tests                                                                                               |
| `devtest/`     | The test lab: e2e tests, benchmark, UI parity check ([devtest/README.md](addons/talk/devtest/README.md)) |

```mermaid
flowchart LR
  subgraph pages["Pages"]
    app["Talk page<br>app/"]
    call["Call and ring windows<br>call/"]
    options["Settings page<br>options/"]
  end
  subgraph bg["Background page"]
    platform["Platform, notifications,<br>settings: background/"]
    session["TalkSession<br>core/talkSession.mjs"]
    client["TalkClient<br>core/talkClient.mjs"]
  end
  app --> session
  call --> session
  options --> platform
  platform --> session
  session --> client
  client -->|"HTTPS"| server["Nextcloud"]
```

- The pages use the session of the background page directly: `backgroundApp()` (`app/dom.mjs`) gets the API through
  `runtime.getBackgroundPage()`. A page removes its handlers when it closes (`track()`).
- A call has its own Nextcloud session. Its cookies stay in the `CookieJar` of the call. `background/sessionFetch.mjs`
  puts them into the requests with `webRequest`.

| Experiment        | Function                                                                                  |
| ----------------- | ----------------------------------------------------------------------------------------- |
| `kingfisherSpace` | Hides Thunderbird's address toolbar above the tabs of the add-on                          |
| `kingfisherMedia` | Lets the call window use the camera, the microphone and WebRTC. Thunderbird has no prompt |

An Experiment uses Thunderbird internals: its header comment lists them. Check them after each Thunderbird update with
`devtest/e2e/`.

## Security

A finding from these checks stops `make check` and CI. The weekly job `security.yml` runs `tools/security.sh` again
to find new CVEs.

| Check                                              | Finds                                                                                   |
| -------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Trivy (`tools/security.sh`)                        | HIGH and CRITICAL CVEs with a fix, in the dev tools and the image. Containerfile errors |
| zizmor                                             | Unsafe GitHub workflows                                                                 |
| gitleaks                                           | Secrets in the repository                                                               |
| ESLint `no-unsanitized`                            | HTML from strings into the DOM                                                          |
| Hostile content (`addons/talk/tests/hostile.json`) | Scripts, bad links, HTML and direction overrides in messages, names and reactions       |
| Privacy (e2e `test_zz_…`)                          | Requests to a host other than the Talk server                                           |
| addons-linter (`tools/addons_lint.py`)             | Findings of the ATN validator                                                           |

### Exceptions

Put a Trivy exception into `.trivyignore.yaml`. Each exception needs a reason (`statement`) and an expiry date
(`expired_at`). Update the package if possible.

### Pinned dependencies

| Dependency                     | Pinned by  | File                         |
| ------------------------------ | ---------- | ---------------------------- |
| GitHub Actions                 | Commit SHA | `.github/workflows/*.yml`    |
| Base image                     | Digest     | `container/Containerfile`    |
| Downloads (Thunderbird, tools) | SHA-256    | `container/Containerfile`    |
| Python packages                | Hash       | `container/requirements.txt` |

Dependabot proposes updates after 7 days. To change the Python packages, edit `container/requirements.in` and follow
the instructions at the top of that file.

### Update Trivy

Verify the signature of each new Trivy version before you pin it (advisory GHSA-69fq-xp46-6x23).

1. Download `trivy_<v>_Linux-64bit.tar.gz` and `trivy_<v>_Linux-64bit.tar.gz.sigstore.json` from the Trivy release.
2. Verify the signature:

   ```sh
   cosign verify-blob --bundle trivy_<v>_Linux-64bit.tar.gz.sigstore.json \
     --certificate-oidc-issuer https://token.actions.githubusercontent.com \
     --certificate-identity-regexp '^https://github.com/aquasecurity/trivy/\.github/workflows/.+@refs/tags/v<v>$' \
     trivy_<v>_Linux-64bit.tar.gz
   ```

3. Set `TRIVY_VERSION` and `TRIVY_SHA256` in `container/Containerfile`.

### Signing

Sign commits and tags on your local computer. Never put a private key into CI.

## The ATN package

`addons/talk/atn/` has the texts for addons.thunderbird.net (ATN): the listing with the notes to reviewers
(`listing.md`) and the privacy policy (`privacy-policy.md`).

- Change these texts together with each change of the features, the permissions, the hosts or the stored data.
- ATN reviews the files in the XPI. Do not add a build step that changes code.
- `addons/talk/VENDOR.md` is in the XPI. It has the version, the exact file address and the changes of each third-party
  file.
- The settings page lists the data that goes to the server (`options/options.html`).
- The linter checks for Firefox. `ACCEPTED` in `tools/addons_lint.py` has the findings that do not apply to
  Thunderbird, each with its reason.
- The add-on supports the current Thunderbird ESR (`strict_min_version` in `manifest.json`). CI runs the e2e tests
  with the ESR and with the release version of Thunderbird.

## Release

Each add-on has its own version (`addons/<addon>/manifest.json`) and its own tags `<addon>-v<version>`.

1. Set the version in `addons/<addon>/manifest.json`. Merge the change into `main`.
2. Install the build of `main` in your Thunderbird and test it.
3. Push a signed tag `<addon>-v<version>`, for example `talk-v1.0.1`. Push only the tag: the workflow makes the
   GitHub release. The tag version must be the manifest version.

```mermaid
flowchart LR
  tag["Tag<br>talk-v1.0.1"] --> ci["CI: make check"]
  ci --> xpi["XPI with the<br>update feed"]
  xpi --> rel["GitHub release<br>talk-v1.0.1 (immutable)"]
  rel --> feed["GitHub Pages<br>talk/updates.json"]
  feed -->|"checks every 24 h"| tb["Thunderbird<br>updates the add-on"]
```

The release notes are the subjects of the `feat`, `fix` and `perf` commits that change `addons/<addon>/`, since the
previous tag of the add-on.

The workflow "Update feeds" (`.github/workflows/feeds.yml`) makes the update feeds again from all releases after each
release. A feed contains only immutable releases. Each XPI of a public repository has a build provenance
(`gh attestation verify`). Thunderbird reads the feeds and the XPI files only when the repository is public.

Settings in the GitHub repository:

| Setting                                                      | Value                   |
| ------------------------------------------------------------ | ----------------------- |
| General → Releases → Release immutability                    | On                      |
| Pages → Source                                               | GitHub Actions          |
| Environments → `github-pages` → Deployment branches and tags | Add the tag rule `*-v*` |

Without Pages, a release has no feed: the workflow shows a warning. After you turn Pages on, run "Update feeds" once
by hand.

### Reproducible builds

The same source gives the same XPI, byte for byte: each entry in the XPI has a fixed time and fixed permissions.
`make check` builds each add-on two times and compares the results.

To check the XPI of a release, build it again from the tag in the dev container and compare the SHA-256:

```sh
git checkout talk-v1.0.2
tools/dev.sh run addons/talk/tools/prepare.sh
tools/dev.sh run env GITHUB_REPOSITORY=the-kings-well/Kingfisher python3 -I tools/release.py build talk 1.0.2
sha256sum addons/talk/dist/kingfisher-talk-1.0.2.xpi
```

The SHA-256 must be the digest of the XPI in the GitHub release.

## Coding standards

These rules apply to all changes, also to changes made with AI tools. Review generated text and code, and remove
what is not necessary.

- **Names:** Use clear names. The code is the primary documentation.
- **Core:** `addons/<addon>/core/` is web-standard JavaScript, for all pages of the add-on. ESLint stops chrome globals (`Services`, `ChromeUtils`, …) and Thunderbird modules there. Give a platform
  function to the core as a parameter.
- **Add-on pages:** `background/`, `app/`, `call/` and `options/` have no chrome rights. ESLint stops chrome globals there.
- **Requests:** Each request to the Nextcloud server goes through `TalkClient` (`addons/talk/core/talkClient.mjs`).
- **Services:** A feature of the session is a class with `#private` state (`TalkSync`, `FileService`, …). It gets its
  dependencies in the constructor. The pages use only the public members of the session, its services and its
  conversations.
- **Module header:** Start each module with a short comment. It tells what the module does and why.
- **Comments:** Tell why. Do not repeat the code. Do not tell its history or the discussions about it.
- **Docs:** Write comments and docs in Simplified Technical English (STE). Write only what a reader needs.
- **Tests:** Add a test for each fix. Make sure that the test checks the intended behaviour.
- **Commits:** Use [Conventional Commits](https://www.conventionalcommits.org) (`feat(talk): …`, `fix(talk): …`).
  Sign each commit.
- **Logs:** Never log message text, file names or credentials. Log through a `Logger` (`core/talkLog.mjs`):
  `session.log` or a child of it. Give an error as the second argument, not in the text: the logger writes only its safe part.
- **Diagrams:** Use Mermaid blocks in the Markdown files. Do not add image files.
- **Logo:** The source is `media/logo/kingfisher-logo.svg`. Make the add-on images from it
  (`addons/talk/icons/kingfisher-*.png`, `addons/talk/msgstyle/kingfisher.png`), with a transparent background.
