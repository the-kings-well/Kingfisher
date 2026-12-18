# KingsWell Kingfisher

KingsWell Kingfisher connects Thunderbird to Nextcloud. Each add-on connects one Nextcloud app.

| Add-on                                             | Function                                         |
| -------------------------------------------------- | ------------------------------------------------ |
| [KingsWell Kingfisher Talk](addons/talk/README.md) | Nextcloud Talk chats in the Thunderbird Chat tab |

The add-ons are not on addons.thunderbird.net (ATN) yet. They are free to use from the GitHub releases. See the
[roadmap](addons/talk/README.md#roadmap).

## Install

1. Download the XPI file of the add-on from the GitHub release `<addon>-v<version>`.
2. In Thunderbird, open **Add-ons and Themes**.
3. Click the gear icon and select **Install Add-on From File**.
4. Select the XPI file.
5. Restart Thunderbird.

Thunderbird installs new releases automatically from the update feed of the add-on.

### Check a download

Each release has a build provenance from GitHub. It shows that the release workflow made the XPI from the tagged
commit of this repository. To check it, use the [GitHub CLI](https://cli.github.com/):

```sh
gh attestation verify kingfisher-talk-1.0.2.xpi --repo the-kings-well/Kingfisher
```

The builds are reproducible: you can build the XPI of a release again and compare it. See
[CONTRIBUTING.md](CONTRIBUTING.md#reproducible-builds).

## Organisation builds

An organisation build contains default settings for all users.

1. Copy `config.mk.example` to `config.mk`.
2. Set the values in `config.mk`.
3. Run `make talk` in the root of the repository.
4. Install the XPI file from `addons/talk/dist/`.

A setting with a value is locked in the account settings. All accounts use this value. An empty setting is a normal
user setting.

| Setting               | With a value                                                    | Empty                                  |
| --------------------- | --------------------------------------------------------------- | -------------------------------------- |
| `TALK_DEFAULT_SERVER` | All accounts use this Nextcloud server.                         | Users type their server.               |
| `TALK_LIBRARY_FOLDER` | The sticker and GIF library, a folder in each user's files.     | No library until a user sets one.      |
| `TALK_EMOJI_FOLDER`   | Custom emoji (experimental), a folder that all users can write. | No custom emoji until a user sets one. |

An organisation build does not update automatically. Install each new version again.

Public releases are generic builds without organisation settings. Never put passwords or API keys into `config.mk`.

## Licence

Copyright (c) 2026 Michael King (KingsWell).

- Code: [Mozilla Public License 2.0](LICENSE).
- Names and logos: see [TRADEMARKS.md](TRADEMARKS.md).
- Third-party files have their own licences: gemoji data (MIT, `addons/talk/vendor/gemoji/LICENSE`) and the Fluent
  Emoji fonts (MIT, `addons/talk/msgstyle/fonts/LICENSE-*`).

## Contributing

Development, checks, security and releases: see [CONTRIBUTING.md](CONTRIBUTING.md).
