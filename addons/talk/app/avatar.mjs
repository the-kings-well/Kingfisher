/*
 * The avatar of a person or a room: the initials, and the picture from the server over them when there is one. The
 * presence dot next to it.
 */
import { presenceTitle } from "../core/talkStatus.mjs";

const PRESENCES = new Set(["online", "away", "busy", "dnd"]);
const NEAR = "300px"; // pictures load before you scroll to them

/** "AE" for "Alex Example", "PR" for "Project". */
export function initials(name) {
  const words = String(name || "?")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const letters = words.length > 1 ? words[0][0] + words[1][0] : (words[0] || "?").slice(0, 2);
  return letters.toUpperCase();
}

/**
 * Show an avatar in el: the label, and over it the picture of load() (a Promise of its URL). who: the person or the
 * version of the picture: the picture loads one time for each. keep: the old picture stays until the new one is there.
 */
export function showAvatar(el, { label, who, load, keep = false }) {
  if (el.dataset.label !== label) {
    el.dataset.label = label;
    if (el.firstChild?.nodeType === Node.TEXT_NODE) {
      el.firstChild.data = label;
    } else {
      el.prepend(label);
    }
  }
  if (!load || el.dataset.who === who) {
    return;
  }
  el.dataset.who = who;
  if (!keep) {
    el.querySelector("img")?.remove();
  }
  load()
    .then(url => {
      if (el.dataset.who === who) {
        const img = el.querySelector("img") || el.appendChild(el.ownerDocument.createElement("img"));
        img.alt = "";
        img.src = url;
      }
    })
    .catch(() => {}); // the initials stay
}

/** Show the person in the avatar element el. images: the ImageService (the initials stay without it). */
export function fillAvatar(el, images, actorType, actorId, name) {
  showAvatar(el, {
    label: initials(name),
    who: `${actorType}/${actorId}`,
    load: images && (() => images.userAvatar(actorType, actorId)),
  });
}

/** The presence dot in el. person: {status, statusIcon, statusMessage}, or null for no dot. */
export function showPresence(el, person) {
  let dot = el.querySelector(".nctalk-presence");
  if (!person) {
    dot?.remove();
    return;
  }
  if (!dot) {
    dot = el.ownerDocument.createElement("span");
    dot.className = "nctalk-presence";
    el.append(dot);
  }
  const presence = PRESENCES.has(person.status) ? person.status : "offline";
  dot.dataset.status = presence;
  dot.title = presenceTitle(presence, person.statusIcon, person.statusMessage);
}

const waiting = new WeakMap(); // element -> the function for the first time that it is visible
let observer = null;

/** Call fn one time when el is visible or near the visible part of its list. */
export function whenNear(el, fn) {
  observer ||= new IntersectionObserver(
    entries => {
      for (const { target, isIntersecting } of entries) {
        if (isIntersecting) {
          observer.unobserve(target);
          waiting.get(target)?.();
          waiting.delete(target);
        }
      }
    },
    { rootMargin: NEAR, scrollMargin: NEAR },
  );
  waiting.set(el, fn);
  observer.observe(el);
}
