/*
 * The context menus of the Talk page: Thunderbird's own menu with the items of background/menus.mjs. A right-click
 * shows the items that apply to its place; the other items stay hidden.
 */
export class PageMenu {
  #menus;
  #ids;
  #items = new Map(); // id -> {id, title, checked, run}: the items of the last menu (a click can come after its end)
  #shown = false; // items of the add-on are visible
  #log;

  /** menus: browser.menus. ids: all item ids. track(off): removes the listeners when the page closes. */
  constructor(menus, ids, log, track) {
    this.#menus = menus;
    this.#ids = ids;
    this.#log = log;
    const onClicked = info => this.#click(info.menuItemId);
    const onHidden = () => this.#hideAll();
    menus.onClicked.addListener(onClicked);
    menus.onHidden.addListener(onHidden);
    track(() => {
      menus.onClicked.removeListener(onClicked);
      menus.onHidden.removeListener(onHidden);
    });
  }

  /**
   * Show `items` ({id, title, checked, run}) in the menu of a contextmenu event. defaults: Thunderbird's own items
   * too (Copy, Select All, the link items). No items and no defaults: no menu.
   */
  open(event, items, { defaults = false } = {}) {
    if (!items.length && !defaults) {
      event.preventDefault();
      return;
    }
    try {
      this.#menus.overrideContext({ showDefaults: defaults });
    } catch (e) {
      this.#log.error("menu", e);
      event.preventDefault();
      return;
    }
    this.#items = new Map(items.map(i => [i.id, i]));
    this.#apply();
  }

  /** A menu of Thunderbird only (a text field): no items of the add-on. */
  hide() {
    if (this.#shown) {
      this.#hideAll();
    }
  }

  #apply() {
    this.#shown = true;
    const updates = this.#ids.map(id => {
      const item = this.#items.get(id);
      const props = item ? { visible: true, title: item.title } : { visible: false };
      if (item && item.checked !== undefined) {
        props.checked = item.checked;
      }
      return this.#menus.update(id, props);
    });
    Promise.all(updates)
      .then(() => this.#menus.refresh())
      .catch(e => this.#log.error("menu", e));
  }

  #hideAll() {
    this.#shown = false;
    Promise.all(this.#ids.map(id => this.#menus.update(id, { visible: false }))).catch(() => {});
  }

  #click(id) {
    const item = this.#items.get(id);
    if (!item) {
      return;
    }
    try {
      Promise.resolve(item.run()).catch(e => this.#log.error("menu action", e));
    } catch (e) {
      this.#log.error("menu action", e);
    }
  }
}
