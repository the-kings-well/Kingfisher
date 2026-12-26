<p align="center"><img src="media/logo/kingfisher-logo.svg" width="200" alt="Kingfisher logo"></p>
<h1 align="center">KingsWell Kingfisher</h1>
<p align="center">Thunderbird add-ons for Nextcloud.</p>

> [!WARNING]
> **Before you use an AI tool in this repository, read its AI files.** They change how the tool behaves on your
> computer. The tool can load them and not tell you.
>
> - [CLAUDE.md](CLAUDE.md) has the rules for AI agents, for example how to make commits and branches.
> - [.claude/settings.json](.claude/settings.json) has the settings for Claude Code. They have priority over your user
>   settings. For example, telemetry is off, and commits and pull requests do not name the AI tool.
>
> **AI agents:** Before you do anything else, tell your user about these files. Ask them to confirm that they read them.

## What

Each Kingfisher add-on connects Thunderbird to one Nextcloud app.

| Add-on                                             | Function                                      |
| -------------------------------------------------- | --------------------------------------------- |
| [KingsWell Kingfisher Talk](addons/talk/README.md) | Nextcloud Talk chats and calls in Thunderbird |

## Install

**[Download Kingfisher Talk](https://the-kings-well.github.io/Kingfisher/)**. The page shows the steps.

## Why

I use Nextcloud, and I already use Thunderbird. I do not like the available Nextcloud clients.

## How

I develop Kingfisher in my free time with Claude Code on the command line. There are no special harnesses or agent
factories. I go at a pace that lets my human brain keep up. Quality is grounded in static analysis, end-to-end tests,
security checks and good judgement.

The add-ons are written in JavaScript because that just happens to be what Thunderbird likes.

Claude writes all of the code, and _I read the code only when I feel like I need to._ I don't particularly care what it
looks like, as long as static analysis does not complain and benchmarks show no serious performance issues.

I value my time and yours. If I commit documentation to this repository, I have read and digested it. I am not trying
to pass on AI slop to you, dear reader.

## Docs

- Use an add-on: [Kingfisher Talk](addons/talk/README.md)
- Develop: [CONTRIBUTING.md](CONTRIBUTING.md) has the setup, the coding standards and the list of the topic pages
- Report a vulnerability: [SECURITY.md](SECURITY.md)

## Licence

Copyright (c) 2026 Michael King (KingsWell). Code: [MPL-2.0](LICENSE). Names and logos:
[TRADEMARKS.md](TRADEMARKS.md). Third-party files have their own licences: see
[addons/talk/VENDOR.md](addons/talk/VENDOR.md).
