# Releases

This page tells how to release an add-on, and what the ATN package needs.
[CONTRIBUTING.md](../CONTRIBUTING.md) has the setup and the coding standards.

## Make a release

Each add-on has its own version (`addons/<addon>/manifest.json`) and its own tags `<addon>-v<version>`.

1. Close all issues of the milestone. Set the version in `addons/<addon>/manifest.json`, and merge the change into
   `main` with a pull request (`chore(talk): release 1.0.1`).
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

## Update feeds

The workflow "Update feeds" (`.github/workflows/feeds.yml`) makes the update feeds again from all releases after each
release. A feed contains only immutable releases. Each XPI of a public repository has a build provenance
(`gh attestation verify`). Thunderbird reads the feeds and the XPI files only when the repository is public.

## GitHub settings

Settings in the GitHub repository:

| Setting                                                      | Value                   |
| ------------------------------------------------------------ | ----------------------- |
| General → Releases → Release immutability                    | On                      |
| Pages → Source                                               | GitHub Actions          |
| Environments → `github-pages` → Deployment branches and tags | Add the tag rule `*-v*` |

Without Pages, a release has no feed: the workflow shows a warning. After you turn Pages on, run "Update feeds" once
by hand.

## Reproducible builds

The same source gives the same XPI, byte for byte: each entry in the XPI has a fixed time and fixed permissions.
`build.py` makes a build code from the content and prints it. The settings page shows this code below the version.

To check the XPI of a release, build it again from the tag in the dev container and compare the SHA-256:

```sh
git checkout talk-v1.0.2
tools/dev.sh run addons/talk/tools/prepare.sh
tools/dev.sh run env GITHUB_REPOSITORY=the-kings-well/Kingfisher python3 -I tools/release.py build talk 1.0.2
sha256sum addons/talk/dist/kingfisher-talk-1.0.2.xpi
```

The SHA-256 must be the digest of the XPI in the GitHub release.

## The ATN package

`addons/talk/atn/` has the texts for addons.thunderbird.net (ATN): the listing with the notes to reviewers
(`listing.md`) and the privacy policy (`privacy-policy.md`).

- Change these texts together with each change of the features, the permissions, the hosts or the stored data.
- ATN reviews the files in the XPI. Do not add a build step that changes code.
- `addons/talk/VENDOR.md` is in the XPI. It has the version, the exact file address and the changes of each third-party
  file.
- `privacy-policy.md` is the source of the privacy facts. "Your data" in `listing.md`, the note in the settings page
  (`options/options.html`) and the notes in the picker (`app/pickerMedia.mjs`) are short versions of it. Change them
  together.
- The linter checks for Firefox. `ACCEPTED` in `tools/addons_lint.py` has the findings that do not apply to
  Thunderbird, each with its reason.
- The add-on supports the current Thunderbird ESR (`strict_min_version` in `manifest.json`). CI runs the e2e tests
  with the ESR and with the release version of Thunderbird.
