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
  hpb["Signaling server and<br>media server (optional)"]
  stun["STUN and TURN servers"]
  peers["Other people in the call"]
  space --> session
  callwin --> session
  session -->|"HTTPS, app password"| talk
  session --> files
  session --> presence
  session --> giphyapp
  session --> google
  session --> giphy
  callwin -->|"WSS, ticket"| hpb
  callwin -->|"WebRTC"| stun
  callwin -->|"WebRTC (without a media server)"| peers
```

## Privacy

The add-on connects only to your Nextcloud server. It connects to Google or GIPHY only after
you enable them, and to the servers of a call only in a call.

| Service                    | When                                                 | Data sent                                                    |
| -------------------------- | ---------------------------------------------------- | ------------------------------------------------------------ |
| Your Nextcloud server      | Always                                               | Messages, files, status, searches, call signaling            |
| Google (fonts.gstatic.com) | After **Enable stickers**                            | The sticker images that you look at or send, your IP address |
| GIPHY                      | With your own API key, after **Enable GIPHY search** | Your search words, your IP address                           |
| Signaling server (HPB)     | In a call, when the admin installed an HPB           | A ticket from your server, call signaling, your IP address   |
| Media server (HPB)         | In a call, when the HPB has a media server           | Your audio and video, your IP address                        |
| STUN and TURN servers      | In a call                                            | Your IP address. TURN: your audio and video, encrypted       |
| Other people in the call   | In a call without a media server                     | Your audio and video, your IP address                        |

When the admin installs the GIPHY app on Nextcloud, the server sends the GIF searches to GIPHY with the admin's key.

The admin sets the signaling, media, STUN and TURN servers in the Talk settings. They can be other hosts than your
Nextcloud server. The default STUN server of Nextcloud is `stun.nextcloud.com`. The add-on sends your app password
only to your Nextcloud server, never to these servers.

A sticker or GIF that you send goes into your private attachment folder first. The other people load it from
Nextcloud only.

The full text is in the [privacy policy](atn/privacy-policy.md).

## Safety

- **Sending:** These messages need a confirmation: messages to public rooms, long text, text that looks like a
  secret, and text pasted from another chat. The setting **Sending** can limit sending to **Note to self**.
- **Attachments:** The add-on uploads only to a private folder (default `Chat attachments`). It refuses a shared
  folder and never uploads to `Talk/`. It never overwrites a file.
- **App password:** It is in your Thunderbird profile, not encrypted. You can revoke it in Nextcloud at any time.
- **Logs:** Logs never contain message text, file names or credentials. The setting **Debug log** adds only counts and
  times.
- **Pictures:** Profile pictures and conversation pictures stay in the profile for at most 30 days. Pictures in
  messages are only in memory.
- **Camera and microphone:** The add-on uses them only while the call window is open. Closing the call window leaves
  the call.
- **Call session:** The cookies of a call stay in memory. The add-on deletes them when you leave the call.

## Roadmap

The goal is a listing on addons.thunderbird.net (ATN). Until then, the GitHub releases are the distribution channel.

## Risk

An update of Thunderbird or of its APIs can break the add-on.

## Install

1. Download the XPI file of the add-on from the GitHub release `talk-v<version>`.
2. In Thunderbird, open **Add-ons and Themes**.
3. Click the gear icon and select **Install Add-on From File**.
4. Select the XPI file.

Thunderbird installs new releases automatically from the update feed of the add-on.

### Check a download (optional)

Each release has a build provenance from GitHub. It shows that the release workflow made the XPI from the tagged
commit of this repository. To check it, use the [GitHub CLI](https://cli.github.com/):

```sh
gh attestation verify kingfisher-talk-1.0.2.xpi --repo the-kings-well/Kingfisher
```

The builds are reproducible: you can build the XPI of a release again and compare it. See
[CONTRIBUTING.md](../../CONTRIBUTING.md#reproducible-builds).

## Set up

1. In Nextcloud, make an app password: **Settings > Security > Devices & sessions**.
2. After the installation, the settings of Kingfisher Talk open. You can also open them with **Settings** in the
   Kingfisher space.
3. Type the server address (`https://…`), your login name and the app password.
4. Click **Connect** and allow the access to your server.
5. Click the Kingfisher button in the Spaces toolbar.

### Update from version 1

Version 1 used a chat account in the Thunderbird Chat tab. Version 2 cannot read its login.

1. Set up the add-on again, as above.
2. Open **Account Settings** and select the old account. Its name starts with `prpl-nctalk`.
3. Click **Delete**. This also deletes its app password from Thunderbird.

Deleting the account does not change your chats on the server.

## Settings for an organisation

An organisation can set these values for all users with
[Thunderbird's policies](https://thunderbird.github.io/policy-templates/). A value that a policy sets is locked in the
settings of the add-on.

| Setting         | Function                                                                                  |
| --------------- | ----------------------------------------------------------------------------------------- |
| `server`        | The Nextcloud server.                                                                     |
| `libraryFolder` | The sticker and GIF library, a folder in each user's Nextcloud files.                     |
| `customEmoji`   | `true`: custom emoji are on (experimental).                                               |
| `emojiFolder`   | The custom emoji folder in each user's Nextcloud files. All users must have write access. |

Example of a `policies.json`:

```json
{
  "policies": {
    "3rdparty": {
      "Extensions": {
        "talk@kingfisher": {
          "server": "https://cloud.example.com",
          "libraryFolder": "Talk/GIFs",
          "customEmoji": true,
          "emojiFolder": "Kingfisher/Emoji"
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

- **Stickers:** the Noto animated emoji (Google, CC BY 4.0). Enable them with **Enable stickers**.
- **GIF search:** through your Nextcloud server, when the admin installs the GIPHY app (`integration_giphy`).
  Without the app, set your own GIPHY API key in the settings of the add-on.
- **Library (optional):** your own stickers and GIFs, in a folder in your Nextcloud files.

To make a library:

1. Add GIFs to the folder in your local Nextcloud sync folder:

   ```sh
   python3 -I gifs/gifkit.py --library ~/Nextcloud/Talk/GIFs add FILE.gif
   ```

2. In the settings of the add-on, set **GIF and sticker library** to the folder.

## Custom emoji (experimental)

Custom emoji are off by default. The emoji picker shows "Coming soon".

1. Make a folder that all users can write, for example the Team folder `Kingfisher/Emoji`.
2. In the settings of the add-on, set **Custom emoji folder** to the folder.
3. Select **Custom emoji (experimental)**.
4. In the emoji picker, open the ★ tab and click **＋**. Select an image and type a name.

All users of the same folder see the same emoji. Messages and reactions contain the text `:name:`. Kingfisher shows
the image. Other Talk apps show `:name:`. To delete an emoji that you added, right-click it in the ★ tab.

## Development

- Test environment and fake server: [devtest/README.md](devtest/README.md)
- Checks, security and releases: [CONTRIBUTING.md](../../CONTRIBUTING.md)
