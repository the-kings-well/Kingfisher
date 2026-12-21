/*
 * The avatar of a person: the initials, and the picture from the server over them when there is one.
 */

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

/** Show the person in the avatar element el. images: the ImageService (the initials stay without it). */
export function fillAvatar(el, images, actorType, actorId, name) {
  const label = initials(name);
  if (el.dataset.label !== label) {
    el.dataset.label = label;
    el.textContent = label;
    delete el.dataset.who;
  }
  const who = `${actorType}/${actorId}`;
  if (el.dataset.who === who) {
    return;
  }
  el.dataset.who = who;
  images
    ?.userAvatar(actorType, actorId)
    .then(url => {
      if (el.dataset.who === who) {
        const img = el.ownerDocument.createElement("img");
        img.alt = "";
        img.src = url;
        el.querySelector("img")?.remove();
        el.append(img);
      }
    })
    .catch(() => {});
}
