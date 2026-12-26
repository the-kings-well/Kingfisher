# Releases

This page tells how to release an add-on.
[CONTRIBUTING.md](../CONTRIBUTING.md) has the setup and the coding standards.

## Make a release

Each add-on has its own version (`addons/<addon>/manifest.json`) and its own tags `<addon>-v<version>`.

1. Close all issues of the milestone. Set the version in `addons/<addon>/manifest.json`, and merge the change into
   `main` with a pull request (`chore(talk): release 2.0.1`).
2. Install the build of `main` in your Thunderbird and test it.
3. Push a signed tag `<addon>-v<version>`. Push only the tag. The tag version must be the manifest version:

   ```sh
   git tag -s talk-v2.0.0 -m "Kingfisher Talk 2.0.0"
   git push origin talk-v2.0.0
   ```

The workflow "Release" (`.github/workflows/release.yml`) does the rest. A published release is immutable: nobody can add or
change its files.

```mermaid
flowchart LR
  tag["Signed tag<br>talk-v2.0.0"] --> check["check:<br>all checks of CI"]
  check --> build["build:<br>XPI and provenance"]
  build --> publish["publish:<br>signature, GitHub release"]
  publish --> site["website: install page<br>and talk/updates.json"]
  site -->|"checks every 24 h"| tb["Thunderbird<br>updates the add-on"]
```

The release notes are the subjects of the `feat`, `fix` and `perf` commits that change `addons/<addon>/`, since the
previous tag of the add-on.

If the workflow fails before "publish", delete the tag and start again with step 3. After that, a fix needs a new version.

## Signature

CI signs each XPI with the release key, an OpenPGP key only for this purpose. The signature is the file `.xpi.asc` in the
release. The public key is `KEYS.asc`. It is all that a user needs to
[check a download](../addons/talk/README.md#check-a-download-optional).

The private key is the secret `RELEASE_SIGNING_KEY` of the environment `release`. Only the job "publish" gets it, and only
for a release tag. `tools/sign-release.sh` signs the XPI, and stops when the key does not fit `KEYS.asc`.

Thunderbird does not check this signature. For updates, it checks the SHA-256 in the update feed. Each XPI also has a build
provenance of GitHub (`gh attestation verify`).

### Release key

To make the key, or a new one:

```sh
export GNUPGHOME=$(mktemp -d)
gpg --batch --passphrase '' --quick-generate-key 'Kingfisher releases <michael.king@kingswell.dev>' ed25519 sign never
gpg --armor --export > KEYS.asc
gpg --armor --export-secret-keys | gh secret set RELEASE_SIGNING_KEY --env release
gpg --fingerprint
```

GitHub never shows the secret again. Keep a copy of the private key (`gpg --armor --export-secret-keys`) in your password
manager, then delete the folder `$GNUPGHOME`. Put the fingerprint into `FINGERPRINT` in `tools/release.py` and into
`addons/talk/README.md`, and merge it together with `KEYS.asc`.

## Install page and update feeds

The workflow "Website and update feeds" (`.github/workflows/website.yml`) runs after each release. It makes the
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

| Setting                                                      | Value                                               |
| ------------------------------------------------------------ | --------------------------------------------------- |
| General → Releases → Release immutability                    | On                                                  |
| Pages → Source                                               | GitHub Actions                                      |
| Environments → `github-pages` → Deployment branches and tags | `main`, and the tag rule `*-v*`                     |
| Environments → `release` → Deployment branches and tags      | Only the tag rule `*-v*`                            |
| Environments → `release` → Environment secrets               | `RELEASE_SIGNING_KEY` ([release key](#release-key)) |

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
