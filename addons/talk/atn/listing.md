# The ATN listing

The texts for the page of Kingfisher Talk on addons.thunderbird.net (ATN). ATN does not allow external links in the
description.

| Field          | Value                                                               |
| -------------- | ------------------------------------------------------------------- |
| Name           | KingsWell Kingfisher Talk                                           |
| Summary        | Nextcloud Talk in its own space in Thunderbird.                     |
| Licence        | Mozilla Public License 2.0                                          |
| Homepage       | `https://github.com/the-kings-well/Kingfisher`                      |
| Support site   | `https://github.com/the-kings-well/Kingfisher/issues`               |
| Payment        | Not required                                                        |
| Privacy policy | The full text of [privacy-policy.md](privacy-policy.md), not a link |

## Description

Kingfisher Talk shows your Nextcloud Talk conversations in Thunderbird. It adds a Kingfisher button to the Spaces
toolbar, with the number of your unread messages.

What you need: an account on a Nextcloud server with the Talk app.

What you can do:

- Read and write messages in one-to-one conversations, groups and threads.
- Format text, reply, edit, delete, mention people and react with emoji.
- Send files and pictures.
- Send GIFs and stickers (optional).
- Sort your conversations and mark favourites.
- See who is available, and set your own status.
- Get a notification and a sound for new messages.

How to start:

1. In Nextcloud, open Settings, then Security, and create an app password.
2. In Thunderbird, the settings of Kingfisher Talk open after the installation. Enter your server, your login name and
   the app password.
3. Select "Connect" and allow the access to your server.
4. Select the Kingfisher button in the Spaces toolbar.

Your data:

- Your login, messages, files, reactions, searches and status go to your Nextcloud server, and only with encryption.
- The developer gets no data. There is no telemetry.
- Stickers come from Google, and the GIF search with your own key uses GIPHY. Both are off until you enable them. They
  then see your IP address, and GIPHY also sees your search words.
- The app password is in your Thunderbird profile, not encrypted.

The add-on hides the address toolbar above its own tabs. It does not change other tabs.

Kingfisher Talk is not a product of Nextcloud GmbH or of the Thunderbird project.

## Notes to reviewers

Test account: put the server, the login name and the app password only into the Whiteboard field of ATN, never into
this repository.

**Source.** The XPI contains the source files. The build copies them: it does not minify, bundle or compile code. Two
parts differ from their source: the manifest is `manifest.space.json` in the repository, and the emoji fonts are
smaller copies of a published release. `VENDOR.md` in the add-on lists each third-party file, with its source and its
changes. All of them are data, fonts and images. There is no third-party code.

**Permissions.**

| Permission                       | Use                                                                                                                                      |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `storage`                        | Settings, and the settings of an organisation (`storage.managed`)                                                                        |
| `notifications`                  | New messages                                                                                                                             |
| `idle`                           | "Online" or "away" in Nextcloud                                                                                                          |
| `menus`, `menus.overrideContext` | The context menus of the Talk page                                                                                                       |
| `https://*/*` (optional)         | The user sets the server. The add-on requests only the host of this server, and the hosts of Google or GIPHY after the user enables them |
| `sensitiveDataUpload` (optional) | Requested when the user enables Google stickers or the GIPHY search                                                                      |

**Experiment `kingfisherSpace`.** It hides Thunderbird's address toolbar (back, forward, the `moz-extension:` address)
above the tabs of this add-on. No WebExtension API does this. It has no functions and gets no data. If Thunderbird
changes, the toolbar shows again and the add-on still works.

**Quick test.**

1. Install the add-on. The settings open. Enter the test account and select "Connect".
2. Select the Kingfisher button in the Spaces toolbar, then a conversation. Send a message.
3. Point to a message to reply or react.
4. Select the sticker button. The add-on contacts Google only after "Enable stickers".
