# Kingfisher Talk

Kingfisher Talk shows Nextcloud Talk chats in the Thunderbird Chat tab.

- **Chats:** rooms, one-to-one chats and threads. A thread opens as a separate chat.
- **Messages:** bubbles, reactions, replies, pictures and delivery ticks.
- **Input:** formatting, emoji, stickers, GIF search, @mentions and attachments. Paste a picture or a file, or drop
  files on the chat.
- **Live updates:** new messages and reactions show immediately when the server has Client Push. See
  [New messages](#new-messages).
- **Status:** your Nextcloud status and the status of other people.

```mermaid
flowchart LR
  subgraph thunderbird["Thunderbird"]
    ui["Chat tab UI<br>talkUi…"]
    account["Account<br>talkAccount, talkStatus,<br>talkFiles, talkCustomEmoji,<br>talkStickers, talkGifs"]
    api["HTTP<br>talkApi"]
    cache["Image cache<br>talkMedia"]
  end
  subgraph nextcloud["Your Nextcloud server"]
    talk["Talk"]
    files["Files (WebDAV)<br>attachments, emoji folder,<br>library"]
    presence["Status, avatars"]
    giphyapp["GIPHY app<br>(optional)"]
  end
  ui --> account
  account --> api
  ui --> cache
  api -->|"HTTPS, app password"| talk
  api --> files
  api --> presence
  api --> giphyapp
```

## Set up

1. In Nextcloud, make an app password: **Settings > Security > Devices & sessions**.
2. In Thunderbird, select **File > New > Chat Account**, then **Nextcloud Talk**.
3. Type the server address (`https://…`) and your login name. In an organisation build, the server is set and
   locked.
4. Type the app password.

## Privacy

The add-on connects only to your Nextcloud server. It connects to other services only after you enable them.

| Service                    | When                                                 | Data sent                                                    |
| -------------------------- | ---------------------------------------------------- | ------------------------------------------------------------ |
| Your Nextcloud server      | Always                                               | Messages, files, status, push, GIF searches (GIPHY app)      |
| Google (fonts.gstatic.com) | After **Enable stickers**                            | The sticker images that you look at or send, your IP address |
| GIPHY                      | With your own API key, after **Enable GIPHY search** | Your search words, your IP address                           |

When the admin installs the GIPHY app on Nextcloud, the server sends the GIF searches to GIPHY with the admin's key.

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

## New messages

| Chat                                  | Method                        | Delay                                           |
| ------------------------------------- | ----------------------------- | ----------------------------------------------- |
| Active chat (used in the last 10 min) | Long poll                     | None. Messages, edits and reactions.            |
| Other chats, server with Client Push  | Push notification, then check | None, for the events that Talk pushes           |
| All chats                             | Room list                     | 10 s (setting **Check for new messages every**) |
| Open chats                            | Chat check                    | 60 s, for edits and reactions                   |

- **Active chat:** a chat that is open, where you read or typed in the last 10 minutes.
- **Client Push:** the Nextcloud app `notify_push`. Talk pushes a notification for a one-to-one message, a mention,
  a reply or a reaction to you. The add-on then checks that chat immediately.
- **Push connection:** The add-on opens the push websocket (`wss`) only to the host of your server. It sends your
  login name and app password on this connection, because `notify_push` requires them.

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
