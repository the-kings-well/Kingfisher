# Instructions for Claude

Kingfisher is a set of Thunderbird add-ons for Nextcloud. Read [CONTRIBUTING.md](CONTRIBUTING.md) before you change
code. Its coding standards apply to all changes.

## Commands

The tools are in the dev container (`tools/dev.sh`). `make claude` starts Claude in this container. On the host, run
a tool with `tools/dev.sh run CMD`.

| On the host  | In the container | Function                                                                  |
| ------------ | ---------------- | ------------------------------------------------------------------------- |
| `make check` | `tools/check.sh` | All checks that CI runs. Run them before you say that a change is done.   |
| `make talk`  | `make talk`      | The Kingfisher Talk XPI, with the organisation settings from `config.mk`. |

## Rules

- **Builds for the user:** Build an XPI for the user with `make talk`. `addons/talk/build.py` alone writes the same
  file name without the organisation settings. Put other builds in a temporary folder, not in `addons/talk/dist/`.
- **Tests:** Use only the fake Nextcloud server in `addons/talk/devtest/`. Never use a real account or a real
  Thunderbird profile.
- **Secrets:** Ask before you read `.env` files or keys. Never put passwords or API keys into the repository or into
  `config.mk`.
- **Logs:** Never log message text, file names or credentials.
- **Docs, comments and commit messages:** Write in Simplified Technical English. State the current facts and rules
  only. For each sentence, ask: does a reader who never saw the conversation need it? If not, remove it. Remove:
  - answers to questions from the conversation, and explanations that the reader did not ask for (a code comment
    still says why the code is as it is);
  - history, fixes made during the work, and options that were not used ("not X", "instead of Y");
  - implementation details in user docs.

  User docs go into `README.md`. Developer docs go into `CONTRIBUTING.md`.

- **Commits:** Use Conventional Commits (`feat(talk): …`). The body lists only what the commit adds or changes, in
  short items. Do not add AI attribution. Commits are signed on the host, so commit only when the user asks. Commit
  on `main`.
- **Releases:** A pushed tag `<addon>-v<version>` starts a release. Push and tag only when the user asks.
