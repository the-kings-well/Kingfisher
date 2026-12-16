# Kingfisher

Kingfisher connects Thunderbird to Nextcloud. Each add-on connects one Nextcloud app.

| Add-on                                   | What it does                                     |
| ---------------------------------------- | ------------------------------------------------ |
| [Kingfisher Talk](addons/talk/README.md) | Nextcloud Talk chats in the Thunderbird Chat tab |

## Install and update

1. Get the XPI file of the add-on from the GitHub releases (`<addon>-v<version>`).
2. In Thunderbird, open **Add-ons and Themes**, click the gear icon, and select **Install Add-on From File**.
3. Restart Thunderbird.

TODO - Move this to it's own section.

## Build

Run the follwing from the root of this repo.

```sh
make talk
```

Build settings for your organisation go into `config.mk`.

Copy `config.mk.example` and set the values.

A value is greyed out in the account settings, and the account always uses it.

An empty value is a normal setting.

| Setting               | With a value                                                          | Empty                                  |
| --------------------- | --------------------------------------------------------------------- | -------------------------------------- |
| `TALK_DEFAULT_SERVER` | All accounts use this Nextcloud server.                               | Users type their server.               |
| `TALK_LIBRARY_FOLDER` | Your own sticker and GIF library, in each user's files.               | No library until a user sets one.      |
| `TALK_EMOJI_FOLDER`   | Custom emoji (coming soon): a shared folder that all users can write. | No custom emoji until a user sets one. |

Public releases are always generic builds. Never put passwords or API keys into `config.mk`.

## Develop

All tools are in a Podman container: Thunderbird, Node, gjs, Python, make and the Claude CLI.

```sh
make shell              # a shell in the container (tools/dev.sh)
make check              # all checks that CI runs
make claude             # the Claude CLI in the repo
```

```mermaid
flowchart TD
  lint["Lint: ESLint (with no-unsanitized), Prettier, ruff, shellcheck"] --> secrets["Secret scan: gitleaks"]
  secrets --> security["Security: Trivy (CVEs, Containerfile), zizmor (workflows)"]
  security --> tools["Tool tests: pytest"]
  tools --> unit
  subgraph addon["Each add-on"]
    unit["Unit tests: gjs"] --> build["Build the XPI"]
    build --> e2e["E2E tests: headless Thunderbird and the fake Nextcloud server,<br>hostile content, only the server contacted"]
  end
```

The tests use a fake Nextcloud server only. Never test with a real account.

## Security

`make check` and CI fail on these findings. A weekly CI job (`security.yml`) runs `tools/security.sh` again, because
new CVEs appear without a change in the repo.

| Check                                       | What it finds                                                                          |
| ------------------------------------------- | -------------------------------------------------------------------------------------- |
| Trivy (`tools/security.sh`)                 | HIGH and CRITICAL CVEs with a fix in the dev tools and the image; Containerfile errors |
| zizmor                                      | unsafe GitHub workflows                                                                |
| gitleaks                                    | secrets in the repo                                                                    |
| ESLint `no-unsanitized`                     | HTML from strings into the DOM                                                         |
| Hostile content (`talk/tests/hostile.json`) | script, bad links, HTML and direction overrides in messages, names and reactions       |
| Privacy (e2e `test_zz_…`)                   | a request to any host other than the Talk server                                       |

- **Exceptions:** `.trivyignore.yaml`. Each one needs a reason (`statement`) and an expiry date (`expired_at`).
  Prefer an update.
- **Pins:** actions by commit SHA, the base image by digest, downloads by SHA-256, Python packages by hash
  (`container/requirements.in`, see there). Dependabot proposes updates after a 7-day cooldown.
- **New Trivy version:** its release channel was compromised in March 2026. Check the signature once, then pin the
  SHA-256 in `container/Containerfile`:

  ```sh
  cosign verify-blob --bundle trivy_<v>_Linux-64bit.tar.gz.sigstore.json \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com \
    --certificate-identity-regexp '^https://github.com/aquasecurity/trivy/\.github/workflows/.+@refs/tags/v<v>$' \
    trivy_<v>_Linux-64bit.tar.gz
  ```

- **Signing:** Thunderbird checks updates with the SHA-256 in the update feed, not with GPG. Sign commits and tags
  on your own computer. Never put a private key into CI.

## Release

1. Set the version in `addons/<addon>/manifest.json`. Merge the change to `main`.
2. Check the build of `main` in your own Thunderbird.
3. Push the tag `<addon>-v<version>`, for example `talk-v1.0.1`.

```mermaid
flowchart LR
  tag["Tag<br>talk-v1.0.1"] --> ci["CI: make check"]
  ci --> xpi["Generic XPI<br>(no organisation settings)"]
  xpi --> rel["GitHub release<br>talk-v1.0.1"]
  xpi --> feed["GitHub release talk-updates<br>updates.json"]
  feed -->|"checks every 24 h<br>(public repo only)"| tb["Thunderbird<br>updates the add-on"]
```

Releases contain no organisation settings. Build your organisation's XPI with `make talk` and your `config.mk` locally if you want default settings.

## Coding standards

The following applies to humans and any AI coding tools. Your time is valuable and so is the time of other people,
do not contamintate the repo with huge amounts of text you would not bother to read yourself.

- The code is the documentation. Use clear names. Each module starts with a short comment that tells what the
  module does and why. If you did not write the code don't let AI create copius amounts of documentation for the code it wrote, nobody will read it.
- Comments tell why. They do not repeat the code and do not tell its history. AI does this a lot and your conversations usually end up embedded in comments and code.
- Write comments and docs in Simplified Technical English (STE).
- Add a test for each fix. This is for AI, I know you probably wont write your own tests but remember, AI will test want it understood, not what you meant.
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org) (`feat(talk): …`,
  `fix(talk): …`). The release notes come from them.
- Sign your commits.
- Never log message text, file names or credentials. Obviously.
- Diagrams are Mermaid blocks in the README files. GitHub shows them: no image files, no build step.
