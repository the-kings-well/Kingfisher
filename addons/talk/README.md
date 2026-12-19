# KingsWell Kingfisher Talk (KKT)

KKT requires Thunderbird 162 or later.

KKT shows Nextcloud Talk chats in the Thunderbird Chat tab.

```mermaid
flowchart LR
  subgraph thunderbird["Thunderbird"]
    ui["Chat tab UI<br>talkUi…"]
    account["Account<br>talkAccount, talkStatus,<br>talkFiles, talkCustomEmoji,<br>talkStickers, talkGifs"]
    api["HTTP<br>talkApi"]
    cache["Image cache<br>talkMedia"]
    callwin["Call and ring windows<br>talkCall, talkCallEngine,<br>talkCallSignaling"]
  end
  subgraph nextcloud["Your Nextcloud server"]
    talk["Talk"]
    files["Files (WebDAV)<br>attachments, emoji folder,<br>library"]
    presence["Status, avatars"]
    giphyapp["GIPHY app<br>(optional)"]
  end
  hpb["Signaling server (HPB)<br>and media server (optional)"]
  stun["STUN and TURN servers"]
  peers["Other people in the call"]
  ui --> account
  ui --> callwin
  callwin --> api
  callwin -->|"wss, ticket"| hpb
  callwin -->|"WebRTC"| stun
  callwin -->|"WebRTC (without a media server)"| peers
  account --> api
  ui --> cache
  api -->|"HTTPS, app password"| talk
  api --> files
  api --> presence
  api --> giphyapp
```

## Privacy

The add-on connects only to your Nextcloud server. It connects to other services only after you enable them.

| Service                    | When                                                 | Data sent                                                    |
| -------------------------- | ---------------------------------------------------- | ------------------------------------------------------------ |
| Your Nextcloud server      | Always                                               | Messages, files, status, push, GIF searches (GIPHY app)      |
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

## Safety

- **Sending:** These messages need a confirmation: messages to public rooms, long text, text that looks like a
  secret, and text pasted from another chat. The account setting **Sending** can limit sending to **Note to self**.
- **Attachments:** The add-on uploads only to a private folder (default `Chat attachments`). It refuses a shared
  folder and never uploads to `Talk/`. It never overwrites a file.
- **Logs:** Logs never contain message text, file names or credentials. The account setting **Debug log** adds only
  counts and times.
- **Cache:** Chat pictures are in `<profile>/nctalk-media`. The add-on empties this folder at each start and stop.
- **Camera and microphone:** The add-on uses them only while the call window is open. Closing the call window leaves
  the call.
- **Call session:** The cookies of a call stay in memory. The add-on deletes them when you leave the call.

## Roadmap

The goal is a listing on addons.thunderbird.net (ATN). I submit the add-on only when it meets the
[ATN policies](https://thunderbird.github.io/atn-review-policy/). This saves time for the reviewers. Until then, the
GitHub releases are the distribution channel.

Open work:

- Move the logic out of the Experiment into WebExtension code. ATN accepts an Experiment only where no WebExtension
  API exists, and each Experiment must have one purpose.
- Use the standard WebExtension entry points for the UI and the settings.
- Add a `VENDOR.md` for the third-party files.
- Write the privacy text for the ATN listing.
- Find out if chats must use the signaling server (HPB) outside calls, for typing indicators and faster
  messages. First, list the advantages and the disadvantages, and decide if it is useful.

## Risk

An update of Thunderbird or of its APIs can break the add-on.

## Install

1. Download the XPI file of the add-on from the GitHub release `talk-v<version>`.
2. In Thunderbird, open **Add-ons and Themes**.
3. Click the gear icon and select **Install Add-on From File**.
4. Select the XPI file.
5. Restart Thunderbird.

Thunderbird installs new releases automatically from the update feed of the add-on.

### Check a download (optional)

Each release has a build provenance from GitHub. It shows that the release workflow made the XPI from the tagged
commit of this repository. To check it, use the [GitHub CLI](https://cli.github.com/):

```sh
gh attestation verify kingfisher-talk-1.0.2.xpi --repo the-kings-well/Kingfisher
```

The builds are reproducible: you can build the XPI of a release again and compare it. See
[CONTRIBUTING.md](../../CONTRIBUTING.md#reproducible-builds).

### Organisation builds

An organisation build contains default settings for all users. Build it yourself. Do not use the XPI of a GitHub
release.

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

## Set up

1. In Nextcloud, make an app password: **Settings > Security > Devices & sessions**.
2. In Thunderbird, select **File > New > Chat Account**, then **Nextcloud Talk**.
3. Type the server address (`https://…`) and your login name. In an organisation build, the server is set and
   locked.
4. Type the app password.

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
  Without the app, set your own GIPHY API key in Account Settings.
- **Library (optional):** your own stickers and GIFs, in a folder in your Nextcloud files.

To make a library:

1. Add GIFs to the folder in your local Nextcloud sync folder:

   ```sh
   python3 -I gifs/gifkit.py --library ~/Nextcloud/Talk/GIFs add FILE.gif
   ```

2. In Account Settings, set **GIF and sticker library** to the folder. An organisation build can set it
   (`TALK_LIBRARY_FOLDER`).

## Custom emoji (experimental)

Custom emoji are off by default. The emoji picker shows "Coming soon".

1. In the Config Editor, set `extensions.nctalk.customEmoji` to `true`.
2. Make a folder that all users can write, for example the Team folder `Kingfisher/Emoji`.
3. In Account Settings, set **Custom emoji** to the folder. An organisation build can set it (`TALK_EMOJI_FOLDER`).
4. In the emoji picker, open the ★ tab and click **＋**. Select an image and type a name.

All users of the same folder see the same emoji. Messages and reactions contain the text `:name:`. Kingfisher shows
the image. Other Talk apps show `:name:`. To delete an emoji that you added, right-click it in the ★ tab.

## Development

- Test environment and fake server: [devtest/README.md](devtest/README.md)
- Checks, security and releases: [CONTRIBUTING.md](../../CONTRIBUTING.md)
