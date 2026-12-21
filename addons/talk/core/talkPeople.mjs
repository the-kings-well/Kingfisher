/*
 * The participants of a group as the participants pane shows them, for both versions (modules/talkAccount.sys.mjs,
 * app/pane.mjs): the names, the order and the Nextcloud status. The list comes from TalkSync.participantsOf().
 */
import { stripBidi } from "./talkFormat.mjs";

/** The name of a participant in the chat core: the user id, else "actorType/actorId". */
export const participantName = p => (p.actorType === "users" ? p.actorId : `${p.actorType}/${p.actorId}`);

/** The name that the pane shows: the display name, with "(guest)" or "(federated)". */
export function participantAlias(p) {
  let a = stripBidi(p.displayName || p.actorId || "?");
  if (p.actorType === "guests" || p.actorType === "emails") {
    a += " (guest)";
  } else if (p.actorType === "federated_users") {
    a += " (federated)";
  }
  return a;
}

/** The Nextcloud status of a participant (includeStatus: only users, and only below the server's limit), or "". */
export function participantStatus(p) {
  const status = p.actorType === "users" && typeof p.status === "string" ? p.status : "";
  return { status, statusIcon: status ? p.statusIcon || "" : "", statusMessage: status ? p.statusMessage || "" : "" };
}

/**
 * The rows of the participants pane, in the order of Thunderbird's participant list: by name (participantName,
 * without case). Each row: {name, alias, actorType, actorId, status, statusIcon, statusMessage}.
 */
export function paneRows(list) {
  const rows = (Array.isArray(list) ? list : [])
    .filter(p => p?.actorId)
    .map(p => ({
      name: participantName(p),
      alias: participantAlias(p),
      actorType: p.actorType,
      actorId: String(p.actorId),
      ...participantStatus(p),
    }));
  const key = r => r.name.toLowerCase();
  return rows.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}
