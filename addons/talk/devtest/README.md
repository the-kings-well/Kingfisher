# Test environment

The test environment uses a separate Thunderbird profile and a fake Talk server. It never uses your Thunderbird
profile or a real Nextcloud account.

| File            | Function                                                                                                             |
| --------------- | -------------------------------------------------------------------------------------------------------------------- |
| `e2e/`          | Regression tests. Each run makes a new profile in `run/e2e/` and starts the fake server and a headless Thunderbird.  |
| `e2e_space/`    | Regression tests of the Space version (2.0), with a profile in `run/e2e-space/`.                                     |
| `space.py`      | The lab of the Space version: the policies, scripts in the add-on pages, clicks, the badge and the notifications.    |
| `mockserver.py` | The fake Talk server on `https://127.0.0.1:8443`, with test people, rooms and messages.                              |
| `mockcall.py`   | Calls in the fake server: conversation sessions, call flags, Talk signaling and a fake HPB with a fake media server. |
| `tb.sh`         | Starts a test Thunderbird (profile `run/profile`, Marionette port 2829).                                             |
| `stop.sh`       | Stops the test Thunderbird.                                                                                          |
| `setup.py`      | Trusts the test certificate, makes the test account and opens the Chat tab.                                          |
| `measure.py`    | Probes that print times and counts: `picker`, `thread`, `load`, `start`, `open TOKEN`, `shot NAME`.                  |
| `lab.py`        | The test lab of the e2e tests, `bench.py` and `parity.py`: build (also of a git ref), profile, server, Thunderbird.  |
| `bench.py`      | The benchmark: start, open, send, receive, idle cost, load, memory and draw time. See below.                         |
| `parity.py`     | The UI parity check: pictures and a layout record of fixed UI states, and the comparison of two records.             |

## Run the e2e tests

```sh
pytest addons/talk/devtest/e2e
```

`make check` also runs these tests. The tests of the Space version:

```sh
pytest addons/talk/devtest/e2e_space
```

They write the organisation settings to `/opt/thunderbird/distribution/policies.json`, so they run only in the dev
container. The tests in `test_space.py` set up the account: a run of other tests with `-k` must include them, for
example `-k "after_the_install or connect_asks or click_opens or send"`.

`POST /_test/fail {"method", "path", "status", "count"}` makes the fake server answer the next `count` requests of
that method and path with the status (a failed send, for example). `POST /_test/reset` clears it.

## Call tests

`e2e/test_calls.py` makes a call between two logins in the same test Thunderbird: the account of "me" and a call
window with the login "alex". The test profile uses fake media devices (`media.navigator.streams.fake`) and ICE on
127.0.0.1 (`media.peerconnection.ice.loopback`), so real audio and video flow between the two windows.

The fake server has these controls for calls:

| Request                                   | Function                                                                        |
| ----------------------------------------- | ------------------------------------------------------------------------------- |
| `POST /_test/signaling-mode {"mode": …}`  | `internal` (Talk signaling), `hpb` (fake HPB) or `hpb-mcu` (with media server). |
| `POST /_test/ring {"token", "actor"}`     | The actor starts a call: a call notification for "me" and a push.               |
| `POST /_test/endcall {"token"}`           | The call ends for all people.                                                   |
| `GET /_test/call?token=…`                 | Who is in the call, with the call flags.                                        |
| `POST /_test/displayname {"uid", "name"}` | Another display name (hostile names).                                           |

The fake media server works for two people only.

## Benchmark and parity check

Both scripts build the add-on of a git ref and measure it with the lab of the working tree, so two refs are measured
in the same way. The ref `worktree` is the add-on of the working tree, with the changes that are not committed. The fake server runs with `--bench`: fixed message times and "Bench Room" (200 messages with a quote,
code, reactions and a thread). Run them in the dev container, with no other lab running.

```sh
python3 -I addons/talk/devtest/bench.py --ref 9256572
python3 -I addons/talk/devtest/parity.py record --ref 9256572
python3 -I addons/talk/devtest/parity.py record --ref HEAD
python3 -I addons/talk/devtest/parity.py compare 9256572 HEAD
python3 -I addons/talk/devtest/parity.py record --ref worktree --space
python3 -I addons/talk/devtest/parity.py compare 2220a5a worktree-space
```

`bench.py` makes 3 runs (`--runs`), each with a new profile and server, and writes the medians to `run/bench/`. One run
takes about 8 minutes: 5 minutes idle (`--idle`) and 1 minute of scripted load (`--load`).

| Value           | Measurement                                                                                         |
| --------------- | --------------------------------------------------------------------------------------------------- |
| `start`         | After a restart: from `connect()` to connected, to all list items, and to the end of the start.     |
| `open`          | From the click to the last message drawn: Bench Room (history loaded) and an old chat (not loaded). |
| `sendMs`        | From Enter in the composer to the bubble.                                                           |
| `receiveOpenMs` | From a message on the server to the bubble in the open chat.                                        |
| `receivePushMs` | From a direct message and its push to the unread count in the list.                                 |
| `draw500`       | 500 messages of "Big Room" into the open view: fetch, draw and the longest frame.                   |
| `idle`, `load`  | Requests, kB in and out, and the CPU time of the Thunderbird processes, with a breakdown.           |
| `memoryMB`      | After the load and a garbage collection: RSS of the main process, PSS of all processes.             |

The probes (the JavaScript in the scripts) use the public names of the add-on first, and the old private names for
older refs. `parity.py record` writes `run/parity/<commit>/` (or `run/parity/worktree/`). `compare` writes a difference picture of each state and
`report.json`. Record both refs on the same day. `--space` records the Space version (2.0) in
`run/parity/<commit>-space/`, with the states that it has. A comparison with a 1.x record accepts a pixel that matches
the pixel above or below it.

## Run Thunderbird manually

Run the e2e tests once before you start. The first run makes the test certificate in `run/`.

1. Build the add-on:

   ```sh
   python3 -I addons/talk/build.py
   ```

2. Install the add-on into the test profile:

   ```sh
   mkdir -p addons/talk/devtest/run/profile/extensions
   cp addons/talk/devtest/user.js addons/talk/devtest/run/profile/
   cp addons/talk/dist/kingfisher-talk-*.xpi addons/talk/devtest/run/profile/extensions/talk@kingfisher.xpi
   ```

3. Start the fake server and Thunderbird:

   ```sh
   python3 -I addons/talk/devtest/mockserver.py &
   addons/talk/devtest/tb.sh --window &
   ```

4. Make the test account:

   ```sh
   python3 -I addons/talk/devtest/setup.py
   ```

5. To stop the test Thunderbird, run `addons/talk/devtest/stop.sh`.
