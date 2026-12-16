# devtest: a test Thunderbird and a fake Talk server

Nothing here uses your Thunderbird profile or a real Nextcloud account.

- `e2e/`: the regression tests. Run them with `pytest addons/talk/devtest/e2e` (or `tools/dev.sh check`). Each run
  makes a new profile in `run/e2e/` and starts the fake server and a headless Thunderbird.
- `mockserver.py`: the fake Talk server on `https://127.0.0.1:8443`, with made-up people, rooms and messages.
- `tb.sh` / `stop.sh`: start and stop a test Thunderbird (profile `run/profile`, Marionette port 2829).
- `setup.py`: trust the test certificate, make the test account, open the Chat tab.
- `measure.py`: probes that print times and counts (`picker`, `thread`, `load`, `start`, `open TOKEN`, `shot NAME`).

To look at the add-on by hand:

```sh
python3 -I addons/talk/build.py
mkdir -p addons/talk/devtest/run/profile/extensions
cp addons/talk/devtest/user.js addons/talk/devtest/run/profile/
cp addons/talk/dist/kingfisher-talk-*.xpi addons/talk/devtest/run/profile/extensions/talk@kingfisher.xpi
python3 -I addons/talk/devtest/mockserver.py &   # the e2e tests make the certificate in run/ the first time
addons/talk/devtest/tb.sh --window &
python3 -I addons/talk/devtest/setup.py
```
