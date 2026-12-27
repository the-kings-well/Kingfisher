# Releases

This page tells how to release an add-on.
[CONTRIBUTING.md](../CONTRIBUTING.md) has the setup and the coding standards.

## Make a release

Each add-on has its own version (`addons/<addon>/manifest.json`) and its own tags `<addon>-v<version>`.

1. Set the version in `addons/<addon>/manifest.json`. Merge the change into `main` with a pull request, for example
   `chore(talk): release 2.0.1`.
2. Install the build of `main` in your Thunderbird and test it.
3. Push a signed tag `<addon>-v<version>`. Push only the tag. The tag version must be the manifest version:

   ```sh
   git tag -s talk-v2.0.0 -m "Kingfisher Talk 2.0.0"
   git push origin talk-v2.0.0
   ```

The workflow "Release" (`.github/workflows/release.yml`) does the rest. A published release is immutable: nobody can add
or change its files.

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

If the workflow fails before "publish", delete the tag and start again with step 3. After that, a fix needs a new
version.

## Signature

CI signs each XPI with the release key, an OpenPGP key only for this purpose. The signature is the file `.xpi.asc` in
the release. The public key is [KEYS.asc](../KEYS.asc). The
[install page](https://the-kings-well.github.io/Kingfisher/) tells how to check a download.

The private key is the secret `RELEASE_SIGNING_KEY` of the environment `release`. Only the job "publish" gets it, and
only for a release tag. `tools/sign-release.sh` signs the XPI. It stops when the key is not the key in `KEYS.asc`.

Thunderbird does not check this signature. For an update, Thunderbird checks the SHA-256 in the update feed.

### Release key

To make the key, or a new one:

```sh
export GNUPGHOME=$(mktemp -d)
gpg --batch --passphrase '' --quick-generate-key 'Kingfisher releases <michael.king@kingswell.dev>' ed25519 sign never
gpg --armor --export > KEYS.asc
gpg --armor --export-secret-keys | gh secret set RELEASE_SIGNING_KEY --env release
gpg --fingerprint
```

GitHub never shows the secret again. Save the private key (`gpg --armor --export-secret-keys`) in your password manager.
Then delete the folder `$GNUPGHOME`. Put the fingerprint into `FINGERPRINT` in `tools/release.py`, and merge it together
with `KEYS.asc`.

## Install page and update feeds

The workflow "Website and update feeds" (`.github/workflows/website.yml`) runs after each release. It makes the install
page (`website/`) and the update feeds from all immutable releases. It fails when a release has no signature. After a
change of `website/`, start it by hand.

The page has a copy of the newest XPI and its signature, because Firefox does not save an XPI from GitHub: it tries to
install it. The update feeds link to the files on GitHub.

To make the site on your computer, with the [GitHub CLI](https://cli.github.com/):

```sh
export GITHUB_REPOSITORY=the-kings-well/Kingfisher
gh api --paginate "repos/$GITHUB_REPOSITORY/releases" --jq '.[]' | python3 -I tools/release.py site /tmp/kingfisher-site
```

`addons/talk/devtest/demo.py` makes the pictures of the page. Copy them into `website/`.

## Reproducible builds

The same source gives the same XPI, byte for byte. `build.py` calculates a build code from the content and prints it.
The settings page shows this code next to the version.

To check the XPI of a release, build it again from the tag and compare the SHA-256 with the release on GitHub:

```sh
git checkout talk-v2.0.0
tools/dev.sh run addons/talk/tools/prepare.sh
tools/dev.sh run env GITHUB_REPOSITORY=the-kings-well/Kingfisher python3 -I tools/release.py build talk 2.0.0
sha256sum addons/talk/dist/kingfisher-talk-2.0.0.xpi
```

Each XPI also has a build provenance: GitHub's statement that this repository made the file. To check it with the
[GitHub CLI](https://cli.github.com/):

```sh
gh attestation verify kingfisher-talk-2.0.0.xpi --repo the-kings-well/Kingfisher
```
