/*
 * The log of the add-on, with the levels debug, info, warn and error. debug writes only when debugOn() is true (the
 * account option "Debug log").
 *
 * Rule: a log text has ids, counts, kinds and HTTP status only. It never has message text, file names or
 * credentials. Of an error, the log writes only what cannot contain them (errorText): the kind and status of a
 * TalkError, the name of other errors, and the message and stack of a program error. The message of another error
 * can come from the server or from a file.
 */
import { TalkError } from "./talkApi.mjs";

const PROGRAM_ERRORS = new Set(["TypeError", "ReferenceError", "RangeError", "SyntaxError", "InternalError"]);

/** The part of an error that the log may write. */
export function errorText(e) {
  if (e === undefined || e === null) {
    return "";
  }
  if (e instanceof TalkError) {
    return `${e.kind}${e.status ? ` ${e.status}` : ""}`;
  }
  const name = typeof e?.name === "string" && e.name ? e.name : typeof e;
  if (PROGRAM_ERRORS.has(name)) {
    return `${name}: ${e.message}${e.stack ? `\n${e.stack}` : ""}`;
  }
  return name;
}

export class Logger {
  #sink;
  #prefix;
  #debugOn;

  /**
   * sink: {debug, info, warn, error}, each a function of one text. prefix: the start of each text.
   * debugOn(): true to write the debug texts.
   */
  constructor({ sink, prefix = "nctalk", debugOn = () => false }) {
    this.#sink = sink;
    this.#prefix = prefix;
    this.#debugOn = debugOn;
  }

  /** A logger with the same sink whose texts start with "prefix: name". */
  child(name) {
    return new Logger({ sink: this.#sink, prefix: `${this.#prefix}: ${name}`, debugOn: this.#debugOn });
  }

  get debugOn() {
    return !!this.#debugOn();
  }

  #line(text, e) {
    const err = errorText(e);
    return `${this.#prefix}: ${text}${err ? ` (${err})` : ""}`;
  }

  debug(text) {
    if (this.#debugOn()) {
      this.#sink.debug(this.#line(text));
    }
  }

  info(text, e) {
    this.#sink.info(this.#line(text, e));
  }

  warn(text, e) {
    this.#sink.warn(this.#line(text, e));
  }

  error(text, e) {
    this.#sink.error(this.#line(text, e));
  }
}
