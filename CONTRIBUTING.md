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
    build --> repro["Reproducible builds: two builds of each version, compared"]
    repro --> e2e["E2E tests: headless Thunderbird and the fake Nextcloud server,<br>hostile content, only the server contacted"]
  end
```

The tests use only the fake Nextcloud server. Never test with a real account.

### Unit tests

`addons/talk/tests/*.test.mjs` has one file for each module or service. Run them with
`sh addons/talk/tests/run.sh [files]` in the container. The tests import the modules directly. `tests/lib/` has the
fakes:

| File         | Function                                                                                               |
| ------------ | ------------------------------------------------------------------------------------------------------ |
| `talk.mjs`   | A fake Talk server behind `fetch()`, with new state for each test and a request log (`talk.requests`). |
| `clock.mjs`  | A fake clock: timers run only at `clock.advance(ms)`. `settle()` lets the open promises finish.        |
| `office.mjs` | Sample rooms and messages, and an account that is connected to the fake server.                        |
| `chrome.mjs` | Fakes for the Thunderbird modules (`resource:` imports) and the chat core.                             |

A new module needs no entry in a list: `build.py` adds every file of its folders to the XPI, and `modules.test.mjs`
loads every module.

## The Space version (2.0)

Kingfisher Talk 2.0 shows Talk in its own Thunderbird space. It is a second build of the same add-on, from the same
folder:

| Path                  | Function                                                                                    |
| --------------------- | ------------------------------------------------------------------------------------------- |
| `manifest.space.json` | The manifest of 2.0. `build.py --space` builds the XPI.                                     |
| `background/`         | The session (`core/talkSession.mjs`), the Space button, the notifications and the settings. |
| `app/`                | The Talk page in the space.                                                                 |
| `options/`            | The setup and options page.                                                                 |
| `experiments/space/`  | An Experiment that hides Thunderbird's address toolbar above the tabs of the add-on.        |
| `devtest/e2e_space/`  | The e2e tests of 2.0. Thunderbird's policies give the organisation settings.                |

The pages use the session of the background page directly: `backgroundApp()` (`app/dom.mjs`) gets the API through
`runtime.getBackgroundPage()`. A page removes its handlers when it closes (`track()`).

Each Experiment of 2.0 has one function and its own namespace in `experiments/`. An Experiment uses Thunderbird
internals: its header comment lists them. Check them after each Thunderbird update with `devtest/e2e_space/`.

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
| addons-linter (`tools/addons_lint.py`)             | Findings of the ATN validator in the Space version                                      |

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
(`listing.md`) and the privacy policy (`privacy-policy.md`). They describe the Space version.

- Change these texts together with each change of the features, the permissions, the hosts or the stored data.
- ATN reviews the files in the XPI. Do not add a build step that changes code.
- `addons/talk/VENDOR.md` is in the XPI. It has the version, the exact file address and the changes of each third-party
  file.
- The settings page lists the data that goes to the server (`options/options.html`).
- The linter checks for Firefox. `ACCEPTED` in `tools/addons_lint.py` has the findings that do not apply to
  Thunderbird, each with its reason.
- The Space version supports the current Thunderbird ESR (`strict_min_version` in `manifest.space.json`).

## Release

Each add-on has its own version (`addons/<addon>/manifest.json`) and its own tags `<addon>-v<version>`.

1. Set the version in `addons/<addon>/manifest.json`. Merge the change into `main`.
2. Install the build of `main` in your Thunderbird and test it.
3. Push a signed tag `<addon>-v<version>`, for example `talk-v1.0.1`. Push only the tag: the workflow makes the
   GitHub release. The tag version must be the manifest version.

```mermaid
flowchart LR
  tag["Tag<br>talk-v1.0.1"] --> ci["CI: make check"]
  ci --> xpi["Generic XPI<br>(no organisation settings)"]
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
- **Core:** `addons/<addon>/core/` is web-standard JavaScript, for Thunderbird's chrome code and for extension
  pages. ESLint stops chrome globals (`Services`, `ChromeUtils`, …) and Thunderbird modules there. Give a platform
  function to the core as a parameter.
- **Add-on pages:** `background/`, `app/` and `options/` have no chrome rights. ESLint stops chrome globals there.
- **Requests:** Each request to the Nextcloud server goes through `TalkClient` (`addons/talk/core/talkClient.mjs`).
- **Services:** A feature of an account is a class with `#private` state (`TalkSync`, `FileService`, …). It gets its
  dependencies in the constructor. The window code uses only the public members of the account, its services and
  its conversations.
- **Module header:** Start each module with a short comment. It tells what the module does and why.
- **Comments:** Tell why. Do not repeat the code. Do not tell its history or the discussions about it.
- **Docs:** Write comments and docs in Simplified Technical English (STE). Write only what a reader needs.
- **Tests:** Add a test for each fix. Make sure that the test checks the intended behaviour.
- **Commits:** Use [Conventional Commits](https://www.conventionalcommits.org) (`feat(talk): …`, `fix(talk): …`).
  Sign each commit.
- **Logs:** Never log message text, file names or credentials. Log through a `Logger` (`core/talkLog.mjs`): the
  account log (`account.log`) or the log of the window code (`log` in `platformChrome.sys.mjs`). Give an error as
  the second argument, not in the text: the logger writes only its safe part.
- **Diagrams:** Use Mermaid blocks in the Markdown files. Do not add image files.
- **Logo:** The source is `media/logo/kingfisher-logo.svg`. Make the add-on images from it
  (`addons/talk/icons/kingfisher-*.png`, `addons/talk/msgstyle/kingfisher.png`), with a transparent background.
