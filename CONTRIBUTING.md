# Contributing to KingsWell Kingfisher

This page has the setup and the coding standards. Each of these pages has one topic:

| Page                                         | Content                                                   |
| -------------------------------------------- | --------------------------------------------------------- |
| [docs/workflow.md](docs/workflow.md)         | Branches, issues, pull requests and milestones            |
| [docs/architecture.md](docs/architecture.md) | The folders of Kingfisher Talk, and how its parts connect |
| [docs/testing.md](docs/testing.md)           | The steps of `make check`, and the unit tests             |
| [docs/security.md](docs/security.md)         | Security checks, exceptions, pinned dependencies, signing |
| [docs/release.md](docs/release.md)           | Releases, update feeds, and reproducible builds           |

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

`make check` runs all checks that CI runs. [docs/testing.md](docs/testing.md) shows the steps.

The tests use only the fake Nextcloud server. Never test with a real account.

## Coding standards

These rules apply to all changes, also to changes made with AI tools. Review generated text and code, and remove
what is not necessary.

### Code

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

### Experiments and permissions

- **Experiments:** Use an Experiment only when no WebExtension API can do the job. Each one has one function, its own
  namespace and as little code as possible. The logic stays outside. When an Experiment fails, only its function is
  missing: the add-on still works. Remove it when Thunderbird has an API for its function.
- **Permissions:** Ask for as few as possible. Each permission and each Experiment has its reason in
  [docs/architecture.md](docs/architecture.md#permissions).
- **Source:** The XPI contains readable source files. Do not minify, bundle or compile code. `addons/talk/VENDOR.md` is in
  the XPI. It has the version, the exact file address and the changes of each third-party file.
- **Linter:** addons-linter checks for Firefox. `ACCEPTED` in `tools/addons_lint.py` has the findings that do not apply to
  Thunderbird, each with its reason.
- **Privacy:** Change `addons/talk/PRIVACY.md` together with the features, the permissions, the hosts and the stored data.
  The note in the settings page (`options/options.html`) and the notes in the picker (`app/pickerMedia.mjs`) are short
  versions of it.
- **Thunderbird versions:** The add-on supports the current ESR (`strict_min_version` in `manifest.json`). CI runs the e2e
  tests with the ESR and with the release version.

### Tests and logs

- **Tests:** Add a test for each fix. Make sure that the test checks the intended behaviour.
- **Logs:** Never log message text, file names or credentials. Log through a `Logger` (`core/talkLog.mjs`):
  `session.log` or a child of it. Give an error as the second argument, not in the text: the logger writes only its safe part.

### Docs and diagrams

- **Docs:** Write comments and docs in Simplified Technical English (STE). Write only what a reader needs.
- **Diagrams:** Use Mermaid blocks in the Markdown files. Do not add image files.
- **Logo:** The source is `media/logo/kingfisher-logo.svg`. Make the add-on images from it
  (`addons/talk/icons/kingfisher-*.png`, `addons/talk/msgstyle/kingfisher.png`), with a transparent background.

### Commits

- Use [Conventional Commits](https://www.conventionalcommits.org) (`feat(talk): …`, `fix(talk): …`).
- Sign each commit.
- Do not commit on `main`. Use a branch and a pull request ([docs/workflow.md](docs/workflow.md)).
