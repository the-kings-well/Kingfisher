// The rooms that most account tests use: a group with a confidential message, the real note to self, a group that
// looks like a note to self, a one-to-one chat and a second group. office() starts an account on them.
import { connectedAccount, conversation } from "./account.mjs";
import { dialogs, focused, windows } from "./globals.mjs";
import { clock } from "./clock.mjs";
import { fakeTalk, message, room } from "./talk.mjs";

export const FIN = "aB3dEf7H";
export const NOTE = "Nt8sELf2";
export const FAKE_NOTE = "fAk3n0Te";
export const CAROL = "DmCa7r0L";
export const TEAM = "Fn4nT3aM";
export const SALARY = "The Q3 salary figures are attached in the usual folder";

export function officeRooms() {
  return [
    room(FIN, 2, "Finance", { lastMessage: { id: 10 } }),
    room(NOTE, 6, "Notiz an mich", { lastMessage: { id: 20 } }),
    room(FAKE_NOTE, 2, "📝 Notiz an mich", { lastMessage: { id: 30 }, isFavorite: true }),
    room(CAROL, 1, "Carol", { name: "carol", lastMessage: { id: 40 }, status: "away", statusMessage: "lunch" }),
    room(TEAM, 2, "Finance team", { lastMessage: { id: 50 } }),
  ];
}

export function officeFeed() {
  return {
    [FIN]: [message(10, SALARY)],
    [NOTE]: [message(20, "note")],
    [FAKE_NOTE]: [message(30, "hi")],
    [CAROL]: [message(40, "hello", { actorId: "carol", actorDisplayName: "Carol" })],
    [TEAM]: [message(50, "team")],
  };
}

/**
 * A fake server with the office rooms and an account connected to it. options: the account settings. Other keys
 * go to fakeTalk (rooms and feed replace the office ones). The dialogs answer Cancel; `focused` and `windows` start empty.
 */
export async function office({ options = {}, state = null, ...talkOptions } = {}) {
  clock.reset();
  dialogs.list.length = 0;
  dialogs.confirm = 1;
  dialogs.select = null;
  dialogs.prompt = null;
  focused.length = 0;
  windows.length = 0;
  const talk = fakeTalk({
    rooms: officeRooms(),
    feed: officeFeed(),
    users: [{ id: "dave", label: "Dave Doe" }],
    ...talkOptions,
  });
  const acc = await connectedAccount({ options, state });
  return { talk, acc, conv: name => conversation(acc, name) };
}
