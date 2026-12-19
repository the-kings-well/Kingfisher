// A Talk account on the fake server (talk.mjs), started as Thunderbird starts it: connect() with the account
// settings. The tests find its conversations by name (the room token, or token/threadId) as the chat core does.
import { IMServices } from "./chrome.mjs";
import { settle } from "./clock.mjs";
import { SERVER } from "./talk.mjs";
import { TalkProtocol } from "../../modules/talkProtocol.sys.mjs";

/** The account prefs of the chat core (the add-on keeps its state there). */
function prefBranch() {
  const values = new Map();
  return {
    values,
    getStringPref: (k, d) => (values.has(k) ? values.get(k) : d),
    setStringPref: (k, v) => void values.set(k, v),
    clearUserPref: k => void values.delete(k),
  };
}

const live = new Set(); // the accounts of the test that runs now

/**
 * A new account, not connected. options: the account settings (as in Account Settings). state: the saved state
 * of an earlier start ({lastSeen: {token: id}}). The accounts of earlier calls stop: each test talks only to its
 * own fake server.
 */
export function newAccount({ options = {}, state = null, name = "me" } = {}) {
  for (const a of live) {
    a.unInit();
  }
  live.clear();
  const prefs = prefBranch();
  if (state) {
    prefs.setStringPref("nctalkState", JSON.stringify(state));
  }
  const imAccount = {
    id: "account1",
    name,
    password: "app-password",
    prefs,
    events: [],
    options: { server: SERVER, ...options },
  };
  const account = new TalkProtocol().getAccount(imAccount);
  live.add(account);
  return account;
}

/** A new account that connected to the fake server and loaded its rooms. */
export async function connectedAccount(opts = {}) {
  const account = newAccount(opts);
  account.connect();
  await settle(100);
  if (!account.connected) {
    throw new Error(`the test account did not connect: ${account.imAccount.events.join(", ")}`);
  }
  return account;
}

/** The conversation of the account with this name (token, or token/threadId), or null. */
export function conversation(account, name) {
  return IMServices.conversations.getConversations().find(c => c._account === account && c.name === name) || null;
}

/** All conversations of the account. */
export function conversations(account) {
  return IMServices.conversations.getConversations().filter(c => c._account === account);
}

/** Send a text as the input box does, and wait for the answer of the server. */
export async function send(conv, text) {
  conv.dispatchMessage(text);
  await settle(50);
}

/** The texts that the account wrote as new messages into a conversation (log entries "new"). */
export function written(conv) {
  return conv.log.filter(e => e.op === "new");
}
