# Security

This page tells how the repository finds vulnerabilities and pins its dependencies.
[CONTRIBUTING.md](../CONTRIBUTING.md) has the setup and the coding standards.

## Security checks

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

## Exceptions

Put a Trivy exception into `.trivyignore.yaml`. Each exception needs a reason (`statement`) and an expiry date
(`expired_at`). Update the package if possible.

## Pinned dependencies

| Dependency                     | Pinned by  | File                         |
| ------------------------------ | ---------- | ---------------------------- |
| GitHub Actions                 | Commit SHA | `.github/workflows/*.yml`    |
| Base image                     | Digest     | `container/Containerfile`    |
| Downloads (Thunderbird, tools) | SHA-256    | `container/Containerfile`    |
| Python packages                | Hash       | `container/requirements.txt` |

Dependabot proposes updates after 7 days. To change the Python packages, edit `container/requirements.in` and follow
the instructions at the top of that file.

## Update Trivy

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

## Signing

Sign commits and tags on your local computer. Never put a private key into CI.
