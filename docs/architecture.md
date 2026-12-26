# Structure of Kingfisher Talk

This page shows the folders of the add-on and how its parts connect.
[CONTRIBUTING.md](../CONTRIBUTING.md) has the setup and the coding standards.

## Folders

The folder of the add-on is `addons/talk/`:

| Path           | Function                                                                                                    |
| -------------- | ----------------------------------------------------------------------------------------------------------- |
| `core/`        | The logic, as web-standard JavaScript: the session, the server API, the rooms and messages, the calls       |
| `background/`  | The background page: the session, the Space button, the notifications, the settings, the windows            |
| `app/`         | The Talk page in the space. The messages are in an iframe (`view.html`)                                     |
| `call/`        | The call window and the ring window                                                                         |
| `options/`     | The settings page. It is also the setup                                                                     |
| `experiments/` | The Experiments. Each one has one function and its own namespace                                            |
| `msgstyle/`    | The style of the messages, and the emoji fonts                                                              |
| `data/`        | The list of the Google stickers                                                                             |
| `tools/`       | Scripts that fetch the third-party files (`VENDOR.md`)                                                      |
| `tests/`       | Unit tests                                                                                                  |
| `devtest/`     | The test lab: e2e tests, benchmark, UI parity check ([devtest/README.md](../addons/talk/devtest/README.md)) |

## Parts and connections

```mermaid
flowchart LR
  subgraph pages["Pages"]
    app["Talk page<br>app/"]
    callwin["Call and ring windows<br>call/"]
    options["Settings page<br>options/"]
  end
  subgraph bg["Background page"]
    platform["Platform, notifications,<br>settings: background/"]
    session["TalkSession<br>core/talkSession.mjs"]
    client["TalkClient<br>core/talkClient.mjs"]
  end
  app --> session
  callwin --> session
  options --> platform
  platform --> session
  session --> client
  client -->|"HTTPS"| server["Nextcloud"]
```

- The pages use the session of the background page directly: `backgroundApp()` (`app/dom.mjs`) gets the API through
  `runtime.getBackgroundPage()`. A page removes its handlers when it closes (`track()`).
- A call has its own Nextcloud session. Its cookies stay in the `CookieJar` of the call. `background/sessionFetch.mjs`
  puts them into the requests with `webRequest`.

## Permissions

| Permission                         | Use                                                                                                                                      |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `storage`                          | Settings, and the settings of an organisation (`storage.managed`)                                                                        |
| `notifications`                    | New messages                                                                                                                             |
| `idle`                             | "Online" or "away" in Nextcloud                                                                                                          |
| `menus`, `menus.overrideContext`   | The context menus of the Talk page                                                                                                       |
| `webRequest`, `webRequestBlocking` | The session cookies of a call, only in requests of this add-on. See below                                                                |
| `https://*/*` (optional)           | The user sets the server. The add-on requests only the host of this server, and the hosts of Google or GIPHY after the user enables them |
| `sensitiveDataUpload` (optional)   | Requested when the user enables Google stickers or the GIPHY search                                                                      |

### The cookies of a call

Talk keeps a call in a Nextcloud session, so the requests of a call need its cookies. `fetch()` cannot
send a `Cookie` header, and the cookie store of Thunderbird must not get these cookies. `background/sessionFetch.mjs`
puts the cookies into the requests of the call and takes them out of the answers. It changes only requests that this
add-on made with its marker header.

## Experiments

An Experiment uses Thunderbird internals: its header comment lists them. Check them after each Thunderbird update with
`devtest/e2e/`. The rules for Experiments are in the
[coding standards](../CONTRIBUTING.md#experiments-and-permissions).

### kingfisherMedia

Thunderbird has no permission prompt for the camera and the microphone, and it refuses WebRTC connections of web
pages: `getUserMedia()` gets no answer. No WebExtension API changes this. `enable()` answers these requests only for
the page that calls it, a page of this add-on in its own window, until the page closes. The call window calls it after
the user starts, joins or accepts a call.

Thunderbird also has no list of screens and windows for `getDisplayMedia()`. `screenSources()` gives the call window
this list after a click on the share button, and `chooseSource()` allows the one source that the user selects. On
systems with their own dialog (Wayland, newer macOS versions), that dialog asks the user. The Experiment refuses all
other requests for a screen.

When Thunderbird quits, it stops the add-on before a request can go out, and no WebExtension API delays this. The others in
the call then see a frozen picture. `untilQuit()` tells the call window that Thunderbird quits. Thunderbird waits until
the call window left the call (`quitReady()`), for at most 3 seconds, and only while a call window is open.

### kingfisherSpace

It hides Thunderbird's address toolbar (back, forward, the `moz-extension:` address)
above the tabs of this add-on. No WebExtension API does this. It has no functions and gets no data. If Thunderbird
changes, the toolbar shows again and the add-on still works.
