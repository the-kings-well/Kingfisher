import { GenericProtocolPrototype } from "resource:///modules/jsProtoHelper.sys.mjs";
import { TalkAccount } from "./talkAccount.sys.mjs";
import { DEFAULT_SERVER, EMOJI_FOLDER, LIBRARY_FOLDER } from "./talkConfig.sys.mjs";

export function TalkProtocol() {}

TalkProtocol.prototype = {
  __proto__: GenericProtocolPrototype,
  get normalizedName() {
    return "nctalk";
  },
  get name() {
    return "Nextcloud Talk";
  },
  get iconBaseURI() {
    return "resource://nctalk/icons/";
  },
  get usernameEmptyText() {
    return "Nextcloud login name";
  },
  getAccount(imAccount) {
    return new TalkAccount(this, imAccount);
  },
  get chatHasTopic() {
    return true;
  },
  get passwordOptional() {
    return false;
  },
  options: {
    server: { label: "Server (https://…)", default: DEFAULT_SERVER },
    sendMode: {
      label: "Sending",
      default: "all",
      listValues: {
        all: "All conversations",
        "note-to-self": "Note to self only (safe mode)",
      },
    },
    quickReactions: { label: "Quick reactions", default: "👍 ❤️ 😂 😮 😢 🎉 👀 ✅" },
    historyCount: { label: "Messages to show per conversation", default: 100 },
    activeDays: { label: "Open conversations active in the last days", default: 30 },
    allDirect: { label: "List every one-to-one chat under Direct messages", default: true },
    reportPresence: { label: "Show me as online in Nextcloud while Thunderbird is open", default: true },
    pollSeconds: { label: "Check for new messages every (s)", default: 10 },
    showChangelog: { label: "Show the Talk updates conversation", default: false },
    attachmentFolder: {
      label: "Folder for attachments you send (private, never Talk)",
      default: "Chat attachments",
    },
    gifFolder: { label: "GIF and sticker library (folder in your Nextcloud)", default: LIBRARY_FOLDER },
    emojiFolder: { label: "Custom emoji folder (coming soon)", default: EMOJI_FOLDER },
    giphyKey: { label: "GIPHY API key for GIF search (optional, your own key)", default: "" },
    giphyRating: {
      label: "GIPHY content rating",
      default: "g",
      listValues: { g: "G", pg: "PG", "pg-13": "PG-13", r: "R" },
    },
    debugLog: { label: "Debug log in the Error Console (no message text)", default: false },
  },
};
