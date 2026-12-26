# KingsWell Kingfisher Talk

Kingfisher Talk shows Nextcloud Talk in its own space in Thunderbird: chats, threads, files, reactions, stickers and
calls. The Kingfisher button in the Spaces toolbar opens it and shows the number of unread messages.

It requires Thunderbird 153 or later, and a Nextcloud server with the Talk app.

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

- **Sending:** The add-on asks you before it sends a message to a public room, a long text, a text that looks like a
  secret, or a text from another chat. The setting **Where you can send messages** can limit sending to **Note to
  self**.
- **Attachments:** The add-on uploads only to a private folder (default: `Chat attachments`). It refuses a shared
  folder and the folder `Talk`. It never overwrites a file.
- **Calls:** When you close the call window, you leave the call. You select the screen or the window that you share. The
  share button is blue while you share.

## Risk

An update of Thunderbird can break the add-on. Calls and the hidden address toolbar use Experiments: code that works
with Thunderbird internals. Thunderbird can block Experiments in its monthly versions in the future. Thunderbird ESR is
the safest choice.

## Install and set up

The **[install page](https://the-kings-well.github.io/Kingfisher/)** has the download and the steps. It also tells how to
check the download, and why Thunderbird shows a warning.

To open the settings later, click **Settings** in the Kingfisher space.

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
row. Text that you paste from other programs keeps its formatting.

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

To edit your message, point to it and select **⋯ > Edit message**. Talk allows edits for 24 hours. **Note to self** has
no time limit.

## Stickers and GIFs

GIFs and stickers are off by default. To use them, select **GIFs and stickers** in the settings of the add-on.

- **Stickers:** the Noto animated emoji (Google, CC BY 4.0). Enable them with **Enable stickers**.
- **GIF search:** through your Nextcloud server, when the admin installs the GIPHY app (`integration_giphy`).
  Without the app, set your own **GIPHY API key** in the settings of the add-on.
- **Library (optional):** your own stickers and GIFs, in a folder in your Nextcloud files.

To make a library, you need Python 3, `ffmpeg` and the Nextcloud desktop client:

1. Download the script [gifkit.py](gifs/gifkit.py).
2. Add each GIF to the folder in your local Nextcloud sync folder:

   ```sh
   python3 -I gifkit.py --library ~/Nextcloud/Talk/GIFs add cat.gif --title "Happy cat" --tags cat,happy
   ```

3. If the folder is not `Talk/GIFs`, set **GIF and sticker library** in the settings of the add-on.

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

[CONTRIBUTING.md](../../CONTRIBUTING.md) has the setup, the coding standards and the list of the topic pages.
