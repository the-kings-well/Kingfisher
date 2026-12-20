/*
 * Events of the session and its conversations. A handler can belong to a page that closed: its error stays with
 * that handler, the other handlers run.
 */
export class Emitter {
  #handlers = new Map();
  #onError;

  /** onError(type, e): an error of a handler. */
  constructor(onError = () => {}) {
    this.#onError = onError;
  }

  /** @returns {Function} the function that removes the handler */
  on(type, fn) {
    const list = this.#handlers.get(type) || [];
    list.push(fn);
    this.#handlers.set(type, list);
    return () => {
      const i = list.indexOf(fn);
      if (i >= 0) {
        list.splice(i, 1);
      }
    };
  }

  emit(type, ...args) {
    for (const fn of [...(this.#handlers.get(type) || [])]) {
      try {
        fn(...args);
      } catch (e) {
        this.#onError(type, e);
      }
    }
  }
}
