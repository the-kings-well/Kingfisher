# Privacy policy of KingsWell Kingfisher Talk

This policy applies only to the Thunderbird add-on KingsWell Kingfisher Talk.

## Summary

Kingfisher Talk connects Thunderbird to the Nextcloud server that you set. Your data goes to this server. The
developer gets no data. The add-on has no telemetry, no analytics, no crash reports and no advertising.

In a call, your audio, video and shared screen go to the call servers of your Nextcloud server, or directly to the other
people in the call. Google and GIPHY get data only after you enable their services. Thunderbird gets the updates from GitHub.

## Data that goes to your Nextcloud server

The add-on sends this data to the server address in the settings, only with HTTPS or secure WebSockets (WSS):

| Data                                                                  | Purpose                                                   |
| --------------------------------------------------------------------- | --------------------------------------------------------- |
| Your login name and your app password                                 | To log in                                                 |
| Messages, edits, deletions and reactions                              | To take part in conversations                             |
| Files and pictures that you attach                                    | To share them. They go into a folder of your Nextcloud    |
| The last message that you read in a conversation                      | To show unread messages, and to show others what you read |
| Your status and your status message                                   | To show your status to others, when you set it            |
| "Online" or "away", from the time since the last use of your computer | To show if you are available. You can turn this off       |
| Search words for people, mentions and GIFs                            | To show the results                                       |
| Favourite conversations and new conversations                         | To manage your conversations                              |
| Custom emoji that you add                                             | To share them with the users of the emoji folder          |
| Calls that you start, join or leave, and the call signaling           | To set up the call. It contains your network addresses    |

The add-on reads from the server: your conversations, messages, participants, their status, pictures, files, and the
next meeting of a conversation.

The operator of your Nextcloud server decides how the server uses this data. If the operator installed the GIPHY app
of Nextcloud, the server sends your GIF search words to GIPHY. Ask the operator for the privacy policy of the server.

## Data in a call

You are in a call only after you start it, join it or accept it. The add-on uses the camera and the microphone only
while the call window is open. It shares a screen or a window only after you select it, until you stop. It does not
record. All audio and video is encrypted on the network.

The administrator of your Nextcloud server sets the servers of the calls. They can be on other hosts than your Nextcloud
server.

| Receiver                                           | When                           | Data                                                                                             | Purpose                |
| -------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------ | ---------------------- |
| Signaling server                                   | The administrator installed it | Your IP address, a ticket for the call, the call signaling                                       | To set up the call     |
| Media server                                       | The administrator installed it | Your IP address, your audio, video and shared screen                                             | To send them to others |
| STUN server (default: `stun.nextcloud.com`)        | In each call                   | Your IP address                                                                                  | To find a connection   |
| TURN server                                        | The administrator set one      | Your IP address. When a direct connection fails: your audio, video and shared screen (encrypted) | To pass them on        |
| The other people in the call, without media server | In each such call              | Your IP address, your audio, video and shared screen                                             | To talk to them        |

These servers do not get your app password.

## Data that goes to other services

These services are off by default. The add-on contacts a service only after you enable it in the picker and give
Thunderbird the permission.

| Service                                     | You enable it with                                                                  | Data                                                                | Purpose            |
| ------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ------------------ |
| Google (`fonts.gstatic.com`)                | The setting "GIFs and stickers", then "Enable stickers"                             | Your IP address, and which stickers you look at or send             | To load stickers   |
| GIPHY (`api.giphy.com`, `media*.giphy.com`) | The setting "GIFs and stickers", your own GIPHY API key, then "Enable GIPHY search" | Your IP address, your API key, your search words, the GIFs you view | To search for GIFs |

The add-on sends no cookies and no login to these services. "Turn off" in the picker stops the requests. A sticker or
GIF that you select goes into your upload folder on your Nextcloud at once, before you send it. The other people load it
from there.

Links in messages open in your web browser, only when you click them.

## Updates

Thunderbird, not the add-on, looks for new versions on `the-kings-well.github.io` and downloads them from `github.com`.
GitHub then gets your IP address and the data that Thunderbird sends with each update check, for example its version.
You can turn off automatic updates for the add-on in **Add-ons and Themes**.

## Data on your computer

The add-on keeps this data in your Thunderbird profile:

- the settings, with your login name, your app password and your GIPHY API key. They are not encrypted. You can revoke
  the app password in Nextcloud;
- the numbers and times of the last messages, to find new messages. It keeps no message text;
- the order, the sections and the width of the conversation list;
- the emoji and stickers that you used last, and the services that you enabled;
- the camera, the microphone and the speaker that you selected for calls;
- profile pictures and conversation pictures, for at most 30 days.

Messages and other pictures are only in memory. The Error Console of Thunderbird shows the log of the add-on. The
log has no message text, no file names and no passwords.

## Cookies

The add-on stores no cookies on your computer. During a call, it keeps the session cookies of your Nextcloud server in
memory. It deletes them when you leave the call.

## Your control

- **Stop the connection:** select "Disconnect" in the settings.
- **Delete the data on your computer:** select "Disconnect and delete data" in the settings. It deletes your login, your
  GIPHY API key, the state of the last messages, the pictures, the order of your conversations, the emoji and stickers
  that you used last, the devices for calls, and the permissions of the add-on. Your other settings stay. To delete them
  too, remove the add-on.
- **Delete the data on the server:** use Nextcloud, or ask the operator of the server.
- **Stop the access:** revoke the app password in Nextcloud, and the permissions in the Add-ons Manager.

## Contact

Open an issue at <https://github.com/the-kings-well/Kingfisher/issues>. Issues are public: do not write personal data in
them. To report a vulnerability, use the
[private form](https://github.com/the-kings-well/Kingfisher/security/advisories/new).
