# Test environment

The test environment uses a separate Thunderbird profile and a fake Talk server. It never uses your Thunderbird
profile or a real Nextcloud account.

| File            | Function                                                                                                            |
| --------------- | ------------------------------------------------------------------------------------------------------------------- |
| `e2e/`          | Regression tests. Each run makes a new profile in `run/e2e/` and starts the fake server and a headless Thunderbird. |
| `mockserver.py` | The fake Talk server on `https://127.0.0.1:8443`, with test people, rooms and messages.                             |
| `tb.sh`         | Starts a test Thunderbird (profile `run/profile`, Marionette port 2829).                                            |
| `stop.sh`       | Stops the test Thunderbird.                                                                                         |
| `setup.py`      | Trusts the test certificate, makes the test account and opens the Chat tab.                                         |
| `measure.py`    | Probes that print times and counts: `picker`, `thread`, `load`, `start`, `open TOKEN`, `shot NAME`.                 |

## Run the e2e tests

```sh
pytest addons/talk/devtest/e2e
```

`make check` also runs these tests.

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
