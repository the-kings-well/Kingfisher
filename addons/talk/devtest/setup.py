"""Prepare the dev test Thunderbird: trust the test certificate, create the Talk test account, open the chat tab.

Run after devtest/tb.sh and devtest/mockserver.py. Safe to run again (the account is made one time).
"""

import base64
import os
import ssl
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from marionette import Marionette

RUN = os.path.join(os.path.dirname(os.path.abspath(__file__)), "run")
SERVER = "https://127.0.0.1:8443"


def trust_certificate(m):
    """Thunderbird accepts the certificate of the fake server."""
    with open(os.path.join(RUN, "cert.pem")) as f:
        der = ssl.PEM_cert_to_DER_cert(f.read())
    m.js(
        """
const certdb = Cc["@mozilla.org/security/x509certdb;1"].getService(Ci.nsIX509CertDB);
const cert = certdb.constructX509FromBase64(args[0]);
const cos = Cc["@mozilla.org/security/certoverride;1"].getService(Ci.nsICertOverrideService);
cos.rememberValidityOverride("127.0.0.1", 8443, {}, cert, false);
resolve(true);
""",
        base64.b64encode(der).decode(),
    )


def prepare(m):
    """Trust the test certificate, create and connect the account, open the chat tab. Returns the connect result."""
    trust_certificate(m)
    return m.js(
        """
const [server] = args;
let acc = IMServices.accounts.getAccounts().find(a => a.protocol.id === "prpl-nctalk");
if (!acc) {
  acc = IMServices.accounts.createAccount("me", "prpl-nctalk");
  acc.password = "test-password-not-real";
  acc.autoLogin = true;
  // As the New Chat Account wizard does: a mail account for it, so Account Settings lists it.
  const { MailServices } = ChromeUtils.importESModule("resource:///modules/MailServices.sys.mjs");
  const inServer = MailServices.accounts.createIncomingServer("me", "prpl-nctalk", "im");
  inServer.wrappedJSObject.imAccount = acc;
  const account = MailServices.accounts.createAccount();
  inServer.valid = false;
  account.incomingServer = inServer;
  inServer.valid = true;
  MailServices.accounts.notifyServerLoaded(inServer);
}
acc.setString("server", server);
acc.setString("sendMode", "all");
acc.setBool("debugLog", true);
if (!acc.connected) { acc.disconnect(); await new Promise(r => setTimeout(r, 300)); acc.connect(); }
const win = Services.wm.getMostRecentWindow("mail:3pane");
win.document.getElementById("tabmail").openTab("chat", {});
// The first-run account dialog (a modal <dialog> in the account-hub-container shadow DOM): close and remove it.
const hubs = [];
const walk = root => { for (const el of root.querySelectorAll("*")) { if (el.localName === "account-hub-container") hubs.push(el); if (el.shadowRoot) walk(el.shadowRoot); } };
for (let i = 0; i < 20 && !hubs.length; i++) { walk(win.document); if (!hubs.length) await new Promise(r => setTimeout(r, 250)); }
for (const hub of hubs) { hub.shadowRoot?.querySelector("dialog")?.close(); hub.remove(); }
for (let i = 0; i < 100 && !acc.connected; i++) await new Promise(r => setTimeout(r, 200));
resolve({ connected: acc.connected, error: acc.connectionErrorReason || "", convs: IMServices.conversations.getUIConversations().length });
""",
        SERVER,
    )


def main():
    print(prepare(Marionette()))


if __name__ == "__main__":
    main()
