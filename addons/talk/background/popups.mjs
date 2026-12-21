/*
 * The windows of a call: the call window and the ring window. windows.create() gives the id later: a handle takes
 * focus() and close() at once and does them when the window is there.
 */

/** browser: the WebExtension API. @returns openWindow({page, width, height, onClosed}) -> {focus(), close()} */
export function popups(browser) {
  const open = new Map(); // window id -> onClosed
  browser.windows.onRemoved.addListener(id => {
    const onClosed = open.get(id);
    open.delete(id);
    onClosed?.();
  });
  return ({ page, width, height, onClosed = () => {} }) => {
    const created = browser.windows
      .create({ type: "popup", url: browser.runtime.getURL(page), width, height, allowScriptsToClose: true })
      .then(win => {
        open.set(win.id, onClosed);
        return win.id;
      })
      .catch(() => {
        onClosed();
        return null;
      });
    // The user can close the window before a call here: that error means nothing.
    const later = action => created.then(id => id !== null && action(id)).catch(() => {});
    return {
      focus: () => later(id => browser.windows.update(id, { focused: true })),
      close: () => later(id => browser.windows.remove(id)),
    };
  };
}
