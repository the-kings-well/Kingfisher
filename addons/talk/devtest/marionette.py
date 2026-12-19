"""Minimal Marionette client (Firefox/Thunderbird remote protocol: "len:json" frames over TCP)."""

import json
import socket
import time


class Marionette:
    def __init__(self, port=2829, host="127.0.0.1", timeout=90):
        end = time.time() + timeout
        while True:
            try:
                self.s = socket.create_connection((host, port), timeout=5)
                break
            except OSError:
                if time.time() > end:
                    raise
                time.sleep(0.5)
        self.s.settimeout(300)
        self.buf = b""
        self.id = 0
        self._read()  # hello
        self.cmd("WebDriver:NewSession", {"capabilities": {}})
        self.script_timeout = 30000  # the WebDriver default
        self.cmd("Marionette:SetContext", {"value": "chrome"})

    def _read(self):
        while b":" not in self.buf:
            self.buf += self.s.recv(65536)
        n, rest = self.buf.split(b":", 1)
        n = int(n)
        while len(rest) < n:
            rest += self.s.recv(65536)
        self.buf = rest[n:]
        return json.loads(rest[:n])

    def cmd(self, name, params=None):
        self.id += 1
        data = json.dumps([0, self.id, name, params or {}]).encode()
        self.s.sendall(str(len(data)).encode() + b":" + data)
        while True:
            msg = self._read()
            if msg[0] == 1 and msg[1] == self.id:
                if msg[2]:
                    raise RuntimeError(
                        f"{name}: {msg[2].get('error')}: {msg[2].get('message')}\n{msg[2].get('stacktrace', '')[:1500]}"
                    )
                return msg[3]

    def js(self, script, *args, timeout=60000):
        """Run async chrome JS. The script gets `args` and must call `resolve(value)`."""
        wrapped = (
            "const [resolve] = [arguments[arguments.length - 1]]; const args = Array.from(arguments).slice(0, -1);\n"
            "(async () => {\n"
            + script
            + "\n})().catch(e => resolve({__error: String(e) + '\\n' + (e && e.stack || '')}));"
        )
        if timeout != self.script_timeout:
            self.cmd("WebDriver:SetTimeouts", {"script": timeout})
            self.script_timeout = timeout
        r = self.cmd("WebDriver:ExecuteAsyncScript", {"script": wrapped, "args": list(args), "sandbox": "system"})
        v = r.get("value") if isinstance(r, dict) else r
        if isinstance(v, dict) and "__error" in v:
            raise RuntimeError(v["__error"])
        return v

    def screenshot(self, path):
        import base64

        r = self.cmd("WebDriver:TakeScreenshot", {"full": False, "hash": False})
        open(path, "wb").write(base64.b64decode(r["value"]))
