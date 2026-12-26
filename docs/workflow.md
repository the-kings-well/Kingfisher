# Branches, issues and pull requests

This page tells how a change gets into `main`.
[CONTRIBUTING.md](../CONTRIBUTING.md) has the setup and the coding standards.

## From an issue to main

`main` is always ready for a release. Each change goes through a pull request.

```mermaid
flowchart LR
  issue["Issue #12"] --> branch["Branch<br>fix/12-thread-sender"]
  branch --> pr["Pull request<br>Closes #12"]
  pr --> ci["CI"]
  ci --> main["Merge<br>into main"]
  main --> closed["GitHub closes<br>issue #12"]
```

1. Open an issue, or use an existing one. A small change needs no issue.
2. Make a branch from `main`: `<type>/<issue>-<short-name>`, for example `fix/12-thread-sender`. The types are the
   types of Conventional Commits. Without an issue, omit the number.
3. Open a pull request. Its title is a Conventional Commit. Write `Closes #<issue>` in its text.
4. When CI passes, merge the pull request. Each commit on `main` has a signature:

   | Method                | Use it for                                 | Signature on `main`             |
   | --------------------- | ------------------------------------------ | ------------------------------- |
   | Create a merge commit | Several commits that each make sense alone | Yours, on each commit           |
   | Squash and merge      | One change, or commits that fix each other | GitHub signs the one new commit |

   Do not use "Rebase and merge": GitHub makes new commits without a signature.

The `feat`, `fix` and `perf` commits on `main` become the [release notes](release.md#make-a-release). For this reason, a
pull request has one purpose. CI checks its title and its commits.

## Release branches

A release is a tag on `main` ([Releases](release.md)). Make a branch `release/<addon>-<major>.<minor>` from the tag only
when a released version needs a fix and `main` has changes that must not go out yet.

1. Merge the fix into `main` first.
2. Cherry-pick it into a branch, and open a pull request to the release branch.
3. Set the new version and push the tag from the release branch.

## GitHub settings

| Setting                                                      | Value                                                                                                                      |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| General → Pull Requests                                      | "Allow merge commits" and "Allow squash merging" (default message: "Pull request title"). "Allow rebase merging" is off    |
| General → Automatically delete head branches                 | On                                                                                                                         |
| Rules → Rulesets, for `main` and `release/*`                 | Require a pull request (0 approvals), the checks `check` and `title`, and signed commits. Block force pushes and deletions |
| General → Releases → Release immutability                    | On                                                                                                                         |
| Advanced Security                                            | Private vulnerability reporting, secret scanning and push protection: on                                                   |
| Pages → Source                                               | GitHub Actions                                                                                                             |
| Environments → `github-pages` → Deployment branches and tags | `main`, and the tag rule `*-v*`                                                                                            |
| Environments → `release` → Deployment branches and tags      | Only the tag rule `*-v*`                                                                                                   |
| Environments → `release` → Environment secrets               | `RELEASE_SIGNING_KEY` ([release key](release.md#release-key))                                                              |
