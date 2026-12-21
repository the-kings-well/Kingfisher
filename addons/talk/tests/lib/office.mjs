// The rooms that most session tests use: a group, the real note to self, a group that looks like a note to self, a
// one-to-one chat and a second group. office() starts a session on them.
import { clock, settle } from "./clock.mjs";
import { connectedSession } from "./session.mjs";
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
 * A fake server with the office rooms and a session connected to it. options: the settings. saved: the state of an
 * earlier start. Other keys go to fakeTalk (rooms and feed replace the office ones). open(key): the conversation,
 * with its history.
 */
export async function office({ options = {}, saved = {}, platform, ...talkOptions } = {}) {
  clock.reset();
  const talk = fakeTalk({
    rooms: officeRooms(),
    feed: officeFeed(),
    users: [{ id: "dave", label: "Dave Doe" }],
    ...talkOptions,
  });
  const s = await connectedSession(options, { saved, ...(platform ? { platform } : {}) });
  const open = async key => {
    const conv = s.session.open(key);
    await conv.load();
    await settle(5);
    return conv;
  };
  return { ...s, talk, open };
}

/** The answer "yes" to each question. */
export const yes = () => Promise.resolve(true);
/** The text of the last line of a conversation. */
export const lastText = conv => conv.entries.at(-1)?.text || "";
