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
  ci --> main["Squash merge<br>into main"]
  main --> closed["GitHub closes<br>issue #12"]
```

1. Open an issue, or take an existing one. A small change to the docs or the tools needs no issue.
2. Make a branch from `main`: `<type>/<issue>-<short-name>`, for example `fix/12-thread-sender`. The types are the
   types of Conventional Commits. Without an issue, leave out the number.
3. Open a pull request. Its title is a Conventional Commit. Write `Closes #<issue>` in its text.
4. When CI passes, merge with "Squash and merge". The title becomes the commit on `main` and, for `feat`, `fix` and
   `perf`, a line in the release notes. So a pull request has one purpose.

## Milestones

Each release has a milestone, for example `talk 2.0.0`. The issues in it must be closed before the release.

## Release branches

A release is a tag on `main` ([Releases](release.md)). Make a branch `release/<addon>-<major>.<minor>` from the tag only
when a released version needs a fix and `main` has changes that must not go out yet.

1. Merge the fix into `main` first.
2. Cherry-pick it into a branch, and open a pull request to the release branch.
3. Set the new version and push the tag from the release branch.

## GitHub settings

| Setting                                      | Value                                                                                                                      |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| General → Pull Requests                      | Only "Allow squash merging", with the default message "Pull request title"                                                 |
| General → Automatically delete head branches | On                                                                                                                         |
| Rules → Rulesets, for `main` and `release/*` | Require a pull request (0 approvals), the checks `check` and `title`, and signed commits. Block force pushes and deletions |

GitHub applies rulesets to a private repository only with a paid plan.
