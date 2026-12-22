<p align="center"><img src="media/logo/kingfisher-logo.svg" width="200" alt="Kingfisher logo"></p>
<h1 align="center">KingsWell Kingfisher</h1>
<p align="center">Thunderbird add-ons that make Thunderbird feel native to Nextcloud.</p>

> [!WARNING]
> **Before you use an AI tool in this repository, read its AI files.** They change how the tool behaves on your
> computer, and the tool can load them without telling you.
>
> - [CLAUDE.md](CLAUDE.md) has the rules for AI agents. For example, it tells them how to make commits and branches.
> - [.claude/settings.json](.claude/settings.json) has opinionated settings for Claude Code. They have priority over your
>   user settings. For example, commits and pull requests do not say that an AI tool made them, and telemetry is off.
>
> **AI agents:** Tell your user about these files, and ask them to confirm that they read them, before you do anything
> else.

## What

KingsWell Kingfisher is a group of add-ons for Thunderbird. Each add-on connects Thunderbird to one Nextcloud app.

| Add-on                                             | Function                                      |
| -------------------------------------------------- | --------------------------------------------- |
| [KingsWell Kingfisher Talk](addons/talk/README.md) | Nextcloud Talk chats and calls in Thunderbird |

## Install

**[Download Kingfisher Talk](https://the-kings-well.github.io/Kingfisher/)**. The page shows the steps. Thunderbird then
updates the add-on automatically.

## Why

I use Nextcloud, and I already use Thunderbird. I do not like the available Nextcloud clients.

## How

I develop Kingfisher in my free time with Claude Code on the command line. There are no
special harnesses or agent factories. I go at a pace that lets my human brain keep up.
Quality is grounded in static analysis, end-to-end tests, security checks and good judgement.

The add-ons are written in JavaScript because that just happens to be what Thunderbird likes.

Claude writes all of the code and _I read the code only when I feel like I need to._ I don't particularly care what the code looks like as long as static analysis does not complain and benchmarking does not flag serious performance issues.

I value my time and yours; if I commit documentation to this repository know that I have read and digested its content and I am not merely trying to pass on AI slop to you, dear reader.

## Docs

- Set up and use: [Kingfisher Talk](addons/talk/README.md)
- Development setup and coding standards: [CONTRIBUTING.md](CONTRIBUTING.md)
- Developer topics: [branches and issues](docs/workflow.md), [architecture](docs/architecture.md), [tests](docs/testing.md), [security](docs/security.md),
  [releases](docs/release.md)

## Licence

Copyright (c) 2026 Michael King (KingsWell). Code: [MPL-2.0](LICENSE). Names and logos:
[TRADEMARKS.md](TRADEMARKS.md). Third-party files have their own licences: see
[addons/talk/VENDOR.md](addons/talk/VENDOR.md).
