# Kingfisher Talk

Kingfisher Talk shows Nextcloud Talk chats in the Thunderbird Chat tab.

- Rooms, one-to-one chats and threads. A thread opens as its own chat.
- A message style like Teams: bubbles, reactions, replies, pictures, delivery ticks.
- An input card: formatting, emoji, stickers, GIF search, @mentions, attachments. Paste a picture or a file, or
  drop files on the chat.
- New messages and reactions at once, where the server has Client Push (see [New messages](#new-messages)).
- Your Nextcloud status, and the status of other people.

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

The add-on connects to your own Nextcloud server. It connects to another service only after you enable it:

```mermaid
flowchart LR
  tb["Kingfisher Talk<br>in Thunderbird"]
  nc["Your Nextcloud server"]
  google["Google<br>fonts.gstatic.com"]
  giphy["GIPHY<br>(Shutterstock)"]
  tb -->|"messages, files, status, push,<br>GIF search (GIPHY app)"| nc
  nc -.->|"GIF search and images,<br>with the admin's key"| giphy
  tb -.->|"sticker images and your IP address<br>(only after Enable stickers)"| google
  tb -.->|"search words and your IP address<br>(only with your own key,<br>after Enable GIPHY search)"| giphy
```

Sent stickers and GIFs go to your private attachment folder first. The other people load them from Nextcloud only.

| Service                    | When                                                      | What it gets                                                 |
| -------------------------- | --------------------------------------------------------- | ------------------------------------------------------------ |
| Your Nextcloud server      | always                                                    | messages, files, status, GIF searches (GIPHY app), push      |
| Google (fonts.gstatic.com) | after **Enable stickers**                                 | the sticker images that you look at or send, your IP address |
| GIPHY                      | only with your own API key, after **Enable GIPHY search** | your search words, your IP address                           |

## Set up

1. Make an app password in Nextcloud: **Settings > Security > Devices & sessions**.
2. In Thunderbird, select **File > New > Chat Account**, then **Nextcloud Talk**.
3. Type the server address (`https://…`) and your login name. A build with a default server shows the server
   greyed out.
4. Type the app password.

## Safety

- **Sending:** public rooms, long text, text that looks like a secret and text pasted from another chat need a
  confirmation. The account setting **Sending** can limit sending to **Note to self** only.
- **Attachments:** the add-on uploads only to a private folder (default `Chat attachments`). It refuses a folder
  that is shared, and it never uploads to `Talk/`. It never overwrites a file.
- **Logs:** never contain message text, file names or credentials. **Debug log** (account setting) adds counts and
  times only.
- **Cache:** chat pictures are in `<profile>/nctalk-media`. The add-on empties this folder at each start and stop.

## New messages

- **The chat that you use** (open, and you read or type in it during the last 10 minutes): a long poll. New
  messages, edits and reactions show at once.
- **Other chats, with Client Push** (the Nextcloud app `notify_push`, which the Nextcloud desktop client also uses):
  Talk makes a notification for a message in a one-to-one chat, a mention, a reply or a reaction to you. The server
  pushes it, and the add-on checks that chat at once. The add-on opens the push websocket (`wss`) only on the host
  of your server. It sends your login name and app password on it, as notify_push requires.
- **Other chats, always:** the room list every 10 seconds (account setting **Check for new messages every**). Each
  open chat once a minute, for edits and reactions that Talk does not show in the room list.

## Custom emoji (coming soon)

Custom emoji are not ready yet. They are off, and the emoji picker shows "Coming soon". To try them, set
`extensions.nctalk.customEmoji` to `true` in the Config Editor. Everyone who uses the same folder sees them.

1. Make a folder that all users can write, for example a Team folder `Kingfisher/Emoji`.
2. In Account Settings, set **Custom emoji** to the folder. A build can set it (`TALK_EMOJI_FOLDER`).
3. In the emoji picker, open the ★ tab and click **＋**. Choose an image and a name.

Messages and reactions carry the text `:name:`. Kingfisher shows the image. Other Talk apps show `:name:`.
To delete an emoji that you added, right-click it in the ★ tab.

## Stickers and GIFs

- **Stickers:** the Noto animated emoji (Google, CC BY 4.0), after **Enable stickers**.
- **GIF search:** through your Nextcloud server when the admin installed the GIPHY app (`integration_giphy`).
  Without it, you can set your own GIPHY API key in Account Settings.
- A sent sticker or GIF goes to your private attachment folder first. The other people load it from Nextcloud.
- **Own library (optional):** a folder in your Nextcloud files. `gifs/gifkit.py` makes it in the local sync folder:

  ```sh
  python3 -I gifs/gifkit.py --library ~/Nextcloud/Talk/GIFs add FILE.gif   # your own GIFs
  ```

  In Account Settings, set **GIF and sticker library** to the folder. A build can set it (`TALK_LIBRARY_FOLDER`).

## Develop

See the [root README](../../README.md). The fake server and the e2e tests are in `devtest/`.
