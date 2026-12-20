/*
 * DOM helpers of the add-on pages. Text goes in as text nodes only, never as HTML.
 */

/** An element: h("div", {class: "x", onclick: fn}, ["text", child]). */
export function h(tag, props = {}, children = []) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) {
      continue;
    }
    if (k === "class") {
      el.className = v;
    } else if (k.startsWith("on")) {
      el.addEventListener(k.slice(2), v);
    } else {
      el.setAttribute(k, v === true ? "" : String(v));
    }
  }
  el.append(...children);
  return el;
}

/**
 * The API of the background page (background/background.mjs). The page removes its handlers when it closes:
 * track(off) keeps the function that removes one.
 */
export async function backgroundApp() {
  // Thunderbird can open a page of its last session before the background page has its API.
  let page = await browser.runtime.getBackgroundPage();
  for (let wait = 50; !page?.kingfisher; wait = Math.min(wait * 2, 1000)) {
    await new Promise(resolve => setTimeout(resolve, wait));
    page = await browser.runtime.getBackgroundPage();
  }
  const app = await page.kingfisher;
  const offs = [];
  window.addEventListener("pagehide", () => offs.splice(0).forEach(off => off()));
  return { app, track: off => offs.push(off) };
}
