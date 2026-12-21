/*
 * The card of a Talk chat in the conversation list (Thunderbird's chat tooltip, imTooltip): the Nextcloud status,
 * the last message, unread messages and, for groups, members, a running call and the next meeting. The texts are in
 * core/talkCard.mjs. Part of the window integration, see talkUi.sys.mjs.
 */
import { IMServices } from "resource:///modules/IMServices.sys.mjs";
import { cardFor } from "../core/talkCard.mjs";
import { PRPL, signalOf, talkConvOf } from "./talkUiCommon.sys.mjs";

/** The card for one Talk conversation, from the data in memory. No request to the server. */
function cardOfConv(c) {
  const acc = c.talkAccount;
  const room = acc.rooms?.get(c.token) || c.room || {};
  const talkAccounts = IMServices.accounts.getAccounts().filter(a => a.protocol?.id === PRPL);
  return cardFor(room, {
    thread: c.threadId ? c.title || "Thread" : "",
    partList: acc.sync?.participantsOf(c.token) || null,
    event: acc.events?.cached(c.token) || null,
    myId: acc.myId,
    account: talkAccounts.length > 1 ? acc.imAccount?.name || "" : "",
  });
}

/**
 * Talk chats in the conversation list get the Talk card in Thunderbird's chat tooltip. It keeps the look of the
 * tooltip and fills it with the tooltip's own methods. Thunderbird's card for them has no status and no details.
 */
export function setupChatCard(win) {
  const doc = win.document;
  const tip = doc.getElementById("imTooltip");
  if (!tip) {
    return;
  }
  const onShowing = e => {
    if (e.target !== tip) {
      return;
    }
    const node = tip.triggerNode;
    const item = (node?.nodeType === node?.TEXT_NODE ? node.parentElement : node)?.closest?.(
      'richlistitem[is="chat-imconv-richlistitem"]',
    );
    const c = talkConvOf(item?.conv);
    if (!c || item.hasAttribute("is-search-result")) {
      return;
    }
    e.stopPropagation(); // the chat tooltip's own handler must not fill it
    const card = cardOfConv(c);
    tip.removeAttribute("label");
    tip.querySelector(".htmlTooltip").hidden = true;
    tip.querySelector(".largeTooltip").hidden = false;
    tip.hasBestAvatar = false;
    tip.reset();
    tip.setAttribute("displayname", item.conv.title || c.title || "");
    tip.setProtocolIcon(c.talkAccount.imAccount?.protocol || item.conv.account?.protocol);
    tip.setUserIcon(c.convIconFilename || "", !c.isChat);
    tip.setStatusIcon(card.status);
    tip.setMessage(card.message);
    for (const [label, value] of card.rows) {
      tip.addRow(label, value);
    }
  };
  doc.addEventListener("popupshowing", onShowing, { capture: true, signal: signalOf(win) });
}
