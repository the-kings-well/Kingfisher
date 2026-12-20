/*
 * The Kingfisher button in Thunderbird's Spaces toolbar: it opens the Talk page (app/app.html) and shows the unread
 * count.
 */
const NAME = "kingfisher_talk";
const PAGE = "app/app.html";
const BUTTON = {
  title: "Kingfisher Talk",
  defaultIcons: "icons/kingfisher-32.png",
  badgeBackgroundColor: "#d70022",
};

export class Space {
  #spaces;
  #id = null;
  #badge = "";

  /** spaces: browser.spaces */
  constructor(spaces) {
    this.#spaces = spaces;
  }

  /** The button: the one of an earlier start, else a new one. */
  async init() {
    const mine = await this.#spaces.query({ isSelfOwned: true, name: NAME });
    const space = mine[0] || (await this.#spaces.create(NAME, { url: PAGE }, { ...BUTTON, badgeText: "" }));
    this.#id = space.id;
  }

  /** The unread count on the button. 0: no badge. */
  async setCount(count) {
    const text = count > 0 ? String(Math.min(count, 999)) : "";
    if (this.#id === null || text === this.#badge) {
      return;
    }
    this.#badge = text;
    await this.#spaces.update(this.#id, { url: PAGE }, { badgeText: text });
  }

  /** Open the Talk page (or select its tab). */
  open() {
    return this.#id === null ? Promise.resolve(null) : this.#spaces.open(this.#id);
  }
}
