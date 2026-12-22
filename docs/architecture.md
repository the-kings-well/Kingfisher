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
| `atn/`         | The texts for addons.thunderbird.net                                                                        |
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

## Experiments

The [notes to reviewers](../addons/talk/atn/listing.md#notes-to-reviewers) explain each Experiment. An Experiment uses
Thunderbird internals: its header comment lists them. Check them after each Thunderbird update with `devtest/e2e/`.
