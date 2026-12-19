// The log (talkLog): the levels, and the rule that a log line never has the text of an error that can come from the
// server or from a file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Logger, errorText } from "../core/talkLog.mjs";
import { TalkError } from "../core/talkApi.mjs";

function logger(debug = false) {
  const lines = [];
  const sink = Object.fromEntries(["debug", "info", "warn", "error"].map(l => [l, text => lines.push([l, text])]));
  return { log: new Logger({ sink, debugOn: () => debug }), lines };
}

test("of an error, the log writes only the part that cannot have message text or file names", () => {
  const server = new TalkError("client", 400, "Not sent: the folder «Tax 2026» is not private.");
  assert.equal(errorText(server), "client 400");
  assert.equal(errorText(new TalkError("network", 0, "secret text")), "network");
  assert.equal(errorText(new Error("«holiday.jpg» is too large")), "Error");
  assert.equal(errorText(new DOMException("a file name", "NotFoundError")), "NotFoundError");
  const bug = new TypeError("x.foo is not a function");
  assert.ok(errorText(bug).startsWith("TypeError: x.foo is not a function\n"), "a program error: message and stack");
  assert.equal(errorText(undefined), "");
});

test("the levels: debug only when it is on; a child adds its name", () => {
  const off = logger(false);
  off.log.debug("tick 12 ms");
  off.log.warn("send aB3dEf7H", new TalkError("client", 403, "message text"));
  off.log.child("call").info("joined");
  assert.deepEqual(off.lines, [
    ["warn", "nctalk: send aB3dEf7H (client 403)"],
    ["info", "nctalk: call: joined"],
  ]);
  const on = logger(true);
  on.log.debug("tick 12 ms");
  assert.deepEqual(on.lines, [["debug", "nctalk: tick 12 ms"]]);
});
