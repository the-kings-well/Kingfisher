/*
 * A splitter: you drag it to set the width of the pane next to it.
 */

/**
 * splitter: the element. pane: the pane that gets the width. side: 1 when the pane is at the left of the splitter,
 * -1 at the right. setWidth(px): sets the width and gives the width that is possible. onDone(width): you released the
 * splitter with a new width.
 */
export function setupSplitter({ splitter, pane, side, setWidth, onDone }) {
  splitter.addEventListener("pointerdown", e => {
    if (e.button !== 0) {
      return;
    }
    e.preventDefault();
    splitter.setPointerCapture(e.pointerId);
    splitter.classList.add("dragging");
    const start = e.clientX;
    const from = pane.getBoundingClientRect().width;
    let width = from;
    const move = ev => (width = setWidth(from + side * (ev.clientX - start)));
    const up = () => {
      splitter.removeEventListener("pointermove", move);
      splitter.classList.remove("dragging");
      if (width !== from) {
        onDone(width);
      }
    };
    splitter.addEventListener("pointermove", move);
    splitter.addEventListener("pointerup", up, { once: true });
  });
}
