# KingsWell Kingfisher Talk (KKT)

KKT shows Nextcloud Talk in its own space in Thunderbird: chats, threads, files, reactions, stickers and calls. The
Kingfisher button in the Spaces toolbar opens it and shows the number of unread messages.

KKT requires Thunderbird 153 or later, and a Nextcloud server with the Talk app.

```mermaid
flowchart LR
  subgraph thunderbird["Thunderbird"]
    space["Kingfisher space<br>and settings"]
    callwin["Call window"]
    session["Session<br>(in the background)"]
  end
  subgraph nextcloud["Your Nextcloud server"]
    talk["Talk"]
    files["Files<br>attachments, emoji folder,<br>library"]
    presence["Status, profile pictures"]
    giphyapp["GIPHY app<br>(optional)"]
  end
  google["Google stickers<br>(optional)"]
  giphy["GIPHY<br>(optional)"]
  signaling["Signaling server<br>(optional)"]
  media["Media server<br>(optional)"]
  stun["STUN and TURN servers"]
  peers["Other people in the call"]
  space --> session
  callwin --> session
  session -->|"HTTPS and WSS, app password"| nextcloud
  session -->|"HTTPS"| google
  session -->|"HTTPS, your own API key"| giphy
  giphyapp -->|"the admin's API key"| giphy
  session -->|"WSS, ticket"| signaling
  callwin -->|"WebRTC"| media
  callwin -->|"WebRTC"| stun
  callwin -->|"WebRTC (without a media server)"| peers
```

## Privacy

The add-on connects only to your Nextcloud server. It connects to Google or GIPHY only after you enable them, and to
the servers of a call only in a call. Only your Nextcloud server gets your app password.

The [privacy policy](PRIVACY.md) lists the data that each service gets and the data on your computer.

## Safety

- **Sending:** These messages need a confirmation: messages to public rooms, long text, text that looks like a
  secret, and text pasted from another chat. The setting **Where you can send messages** can limit sending to **Note to self**.
- **Attachments:** The add-on uploads only to a private folder (default `Chat attachments`). It refuses a shared
  folder and never uploads to `Talk/`. It never overwrites a file.
- **Calls:** Closing the call window leaves the call. You select the screen or the window that you share. The button with the
  screen is blue while you share.

## Risk

An update of Thunderbird or of its APIs can break the add-on. Calls and the hidden address toolbar use Experiments: code that
works with Thunderbird internals. Thunderbird can block Experiments in its monthly versions in the future. Thunderbird ESR
is the safest choice.

## Install

**[Open the install page](https://the-kings-well.github.io/Kingfisher/)** and download the add-on. Then:

1. In Thunderbird, open **Add-ons and Themes**.
2. Click the gear icon and select **Install Add-on From File**.
3. Select the XPI file.

Thunderbird shows a warning about full access to your computer. It shows this text for each add-on that uses an
Experiment. See [what the Experiments do](../../docs/architecture.md#experiments).

Thunderbird installs new versions automatically.

### Check a download (optional)

Each version has an OpenPGP signature of the release key. Download the XPI file and its signature (`.xpi.asc`) from the
[release](https://github.com/the-kings-well/Kingfisher/releases), and the public key [KEYS.asc](../../KEYS.asc). Then:

```sh
gpg --import KEYS.asc
gpg --verify kingfisher-talk-2.0.0.xpi.asc kingfisher-talk-2.0.0.xpi
```

The result must be "Good signature", with this fingerprint:

```text
3376 59AE 89D4 E5AF 484A  6A68 1408 47D8 EA62 60CD
```

`gpg` also tells you that the key is not certified. This means only that you did not mark the key as trusted.

You can also check that GitHub made the file from this repository, with the [GitHub CLI](https://cli.github.com/), or
[build the file again](../../docs/release.md#reproducible-builds) and compare it:

```sh
gh attestation verify kingfisher-talk-2.0.0.xpi --repo the-kings-well/Kingfisher
```

## Set up

1. In Nextcloud, make an app password: **Settings > Security > Devices & sessions**.
2. After the installation, the settings of Kingfisher Talk open. You can also open them with **Settings** in the
   Kingfisher space.
3. Type the server address (`https://…`), your login name and the app password.
4. Click **Connect** and allow the access to your server.
5. Click the Kingfisher button in the Spaces toolbar.

## Settings for an organisation

An organisation can set these values for all users with
[Thunderbird's policies](https://thunderbird.github.io/policy-templates/). A value that a policy sets is locked in the
settings of the add-on.

| Setting         | Function                                                                                                                |
| --------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `server`        | The Nextcloud server.                                                                                                   |
| `gifsStickers`  | `true`: GIFs and stickers are on.                                                                                       |
| `libraryFolder` | The sticker and GIF library, a folder in each user's Nextcloud files. Default: `Talk/GIFs`.                             |
| `customEmoji`   | `true`: custom emoji are on.                                                                                            |
| `emojiFolder`   | The custom emoji folder in each user's Nextcloud files. All users must have write access. Default: `Talk/CustomEmojis`. |

Example of a `policies.json`:

```json
{
  "policies": {
    "3rdparty": {
      "Extensions": {
        "talk@kingfisher": {
          "server": "https://cloud.example.com",
          "gifsStickers": true,
          "libraryFolder": "Talk/GIFs",
          "customEmoji": true,
          "emojiFolder": "Talk/CustomEmojis"
        }
      }
    }
  }
}
```

Never put passwords or API keys into the policies.

## Write messages

The input box shows the formatting of your message. To format text, select **Format** (the pen icon) and use the format
row: bold, italic, strikethrough, code, code block, quote, bulleted list, numbered list and link. Text that you paste
from other programs keeps this formatting. Other Talk apps show the same formatting.

You can also type Markdown. The box formats it at once and removes the signs:

| You type                             | Result                        |
| ------------------------------------ | ----------------------------- |
| `**text**`                           | **Bold**                      |
| `*text*` or `_text_`                 | _Italic_                      |
| `***text***`                         | Bold and italic               |
| `~~text~~`                           | Strikethrough                 |
| `` `text` ``                         | Code                          |
| `- ` or `* ` at the start of a line  | Bulleted list                 |
| `1. ` at the start of a line         | Numbered list                 |
| `> ` at the start of a line          | Quote                         |
| ` ``` ` or ` ```python `, then Enter | Code block, with the language |

To get the signs back, press Ctrl+Z.

| Key                          | Function                                                                            |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| Enter                        | Send the message. During an edit: save the edit. In a list or code block: new line. |
| Shift+Enter                  | Start a new line.                                                                   |
| Ctrl+B, Ctrl+I, Ctrl+Shift+X | Bold, italic, strikethrough (on macOS: Cmd).                                        |
| Esc                          | Cancel the edit. Cancel the reply when the input box is empty.                      |
| @                            | Mention a person.                                                                   |

To end a list, press Enter in an empty list item. To end a code block, press Enter in its empty last line.

To edit a message of yours, point to it and select **⋯ > Edit message**. The text goes into the input box. Talk
allows edits for 24 hours after the message was sent. In **Note to self**, there is no time limit.

## Stickers and GIFs

GIFs and stickers are off by default. To use them, select **GIFs and stickers** in the settings of the add-on.

- **Stickers:** the Noto animated emoji (Google, CC BY 4.0). Enable them with **Enable stickers**.
- **GIF search:** through your Nextcloud server, when the admin installs the GIPHY app (`integration_giphy`).
  Without the app, set your own GIPHY API key in the settings of the add-on.
- **Library (optional):** your own stickers and GIFs, in a folder in your Nextcloud files.

To make a library:

1. Add GIFs to the folder in your local Nextcloud sync folder:

   ```sh
   python3 -I gifs/gifkit.py --library ~/Nextcloud/Talk/GIFs add FILE.gif
   ```

2. If the folder is not `Talk/GIFs`, set **GIF and sticker library** in the settings of the add-on.

## Custom emoji

Custom emoji are off by default.

1. In your Nextcloud files, make the folder `Talk/CustomEmojis`. Share it with the people who use the emoji, with write
   access.
2. In the settings of the add-on, select **Custom emoji**. For another folder, set **Custom emoji folder**.
3. In the emoji picker, open the ★ tab and click **＋**. Select an image and type a name.

You can also copy images into the folder. The file name is the name of the emoji: 2 to 30 letters, digits, `_` and `-`,
with the extension `.png`, `.gif`, `.webp` or `.jpg`. The maximum size of a GIF is 8 MB.

All users of the same folder see the same emoji. In other Talk apps:

- **Messages:** Talk in the browser shows the image to people who can open the folder. A GIF does not move.
  Notifications and phone apps may show a link.
- **Reactions:** Talk shows 🦩.

To delete an emoji that you added, right-click it in the ★ tab.

## Development

- Test environment and fake server: [devtest/README.md](devtest/README.md)
- Setup and coding standards: [CONTRIBUTING.md](../../CONTRIBUTING.md)
- Structure of the add-on: [docs/architecture.md](../../docs/architecture.md)
- Checks, security and releases: [testing](../../docs/testing.md), [security](../../docs/security.md),
  [releases](../../docs/release.md)
