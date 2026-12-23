# Releases

This page tells how to release an add-on.
[CONTRIBUTING.md](../CONTRIBUTING.md) has the setup and the coding standards.

## Make a release

Each add-on has its own version (`addons/<addon>/manifest.json`) and its own tags `<addon>-v<version>`.

1. Close all issues of the milestone. Set the version in `addons/<addon>/manifest.json`, and merge the change into
   `main` with a pull request (`chore(talk): release 2.0.1`).
2. Install the build of `main` in your Thunderbird and test it.
3. Push a signed tag `<addon>-v<version>`, for example `talk-v2.0.0`. Push only the tag. The tag version must be the
   manifest version. The workflow makes a draft of the GitHub release, with the XPI.
4. Download the XPI from the draft and sign it: `tools/sign-release.sh talk 2.0.0 ~/Downloads/kingfisher-talk-2.0.0.xpi`.
5. Add the file `.xpi.asc` to the draft, and publish the release. A published release is immutable: nobody can add or
   change its files.

```mermaid
flowchart LR
  tag["Signed tag<br>talk-v2.0.0"] --> ci["CI: make check,<br>XPI, draft release"]
  ci --> sign["Your computer: build again,<br>compare, sign"]
  sign --> publish["Publish the release<br>(immutable)"]
  publish --> site["GitHub Pages: install page<br>and talk/updates.json"]
  site -->|"checks every 24 h"| tb["Thunderbird<br>updates the add-on"]
```

The release notes are the subjects of the `feat`, `fix` and `perf` commits that change `addons/<addon>/`, since the
previous tag of the add-on.

If the workflow fails or the draft is wrong, delete the draft and the tag, and start again with step 3. After you publish,
a fix needs a new version.

## Signature

The OpenPGP key of the developer signs each XPI. The public key is in `KEYS.asc`. The private key stays on the computer of
the developer.

`tools/sign-release.sh` builds the XPI again from the tag and signs only the same file. So the signature also confirms that
the XPI contains the source of the tag. Thunderbird does not check this signature. For updates, it checks the SHA-256 in
the update feed.

Each XPI of a public repository also has a build provenance of GitHub (`gh attestation verify`).

When the key changes, update `KEYS.asc`, `FINGERPRINT` in `tools/release.py` and `addons/talk/README.md`.

## Install page and update feeds

The workflow "Website and update feeds" (`.github/workflows/website.yml`) runs when a release is published. It makes the
install page (`website/`) and the update feeds again from all releases. The page and the feeds contain only immutable
releases, and the workflow fails when a release has no signature. Thunderbird reads the feeds and the XPI files only when
the repository is public.

To see the install page on your computer, with a sample release:

```sh
echo '{"tag_name":"talk-v2.0.0","immutable":true,"assets":[{"name":"kingfisher-talk-2.0.0.xpi","digest":"sha256:'$(printf 'a%.0s' $(seq 64))'"},{"name":"kingfisher-talk-2.0.0.xpi.asc"}]}' |
  GITHUB_REPOSITORY=the-kings-well/Kingfisher python3 -I tools/release.py site /tmp/kingfisher-site
```

`addons/talk/devtest/demo.py` makes the pictures of the page. Copy them into `website/`.

## GitHub settings

Settings in the GitHub repository:

| Setting                                                      | Value                           |
| ------------------------------------------------------------ | ------------------------------- |
| General → Releases → Release immutability                    | On                              |
| Pages → Source                                               | GitHub Actions                  |
| Environments → `github-pages` → Deployment branches and tags | `main`, and the tag rule `*-v*` |

Without Pages, the workflow shows a warning and publishes nothing. After you turn Pages on, run "Website and update feeds"
once by hand.

## Reproducible builds

The same source gives the same XPI, byte for byte: each entry in the XPI has a fixed time and fixed permissions.
`build.py` makes a build code from the content and prints it. The settings page shows this code below the version.

To check the XPI of a release, build it again from the tag in the dev container and compare the SHA-256:

```sh
git checkout talk-v2.0.0
tools/dev.sh run addons/talk/tools/prepare.sh
tools/dev.sh run env GITHUB_REPOSITORY=the-kings-well/Kingfisher python3 -I tools/release.py build talk 2.0.0
sha256sum addons/talk/dist/kingfisher-talk-2.0.0.xpi
```

The SHA-256 must be the digest of the XPI in the GitHub release.
