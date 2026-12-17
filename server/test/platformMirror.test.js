// One website push at a time, with one trailing run (erp/platformMirror.js): thirty "take Excel's" taps must not start thirty overlapping
// pushes of the whole catalogue, and the last push must start after the last change.
import test from "node:test";
import assert from "node:assert/strict";
import { singleFlightWithTrailingRun } from "../src/erp/platformMirror.js";

// a push the test finishes by hand
function fakePush() {
  const calls = [];
  const push = () => new Promise((resolve, reject) => calls.push({ resolve, reject }));
  return { push, calls };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("requests during a running push start exactly one more push, after it ends", async () => {
  const { push, calls } = fakePush();
  const run = singleFlightWithTrailingRun(push);
  const done = run();
  await tick();
  assert.equal(calls.length, 1, "the first request pushes at once");
  for (let i = 0; i < 29; i += 1) run();
  await tick();
  assert.equal(calls.length, 1, "nothing overlaps the running push");
  calls[0].resolve();
  await tick();
  assert.equal(calls.length, 2, "one trailing push for all 29");
  calls[1].resolve();
  await done;
  await tick();
  assert.equal(calls.length, 2, "and no more");
});

test("a request during the trailing push gets a push of its own; an idle helper starts afresh", async () => {
  const { push, calls } = fakePush();
  const run = singleFlightWithTrailingRun(push);
  run();
  await tick();
  run();
  calls[0].resolve();
  await tick();
  assert.equal(calls.length, 2);
  run(); // a change made while the trailing push was already reading the catalogue
  calls[1].resolve();
  await tick();
  assert.equal(calls.length, 3);
  calls[2].resolve();
  await tick();
  await tick();
  assert.equal(calls.length, 3);
  const later = run();
  await tick();
  assert.equal(calls.length, 4, "idle again: the next request pushes at once");
  calls[3].resolve();
  await later;
});

test("a failed push is reported, does not throw to the caller and does not stop the trailing run", async () => {
  const { push, calls } = fakePush();
  const errors = [];
  const run = singleFlightWithTrailingRun(push, (err) => errors.push(err.message));
  const done = run();
  await tick();
  run();
  calls[0].reject(new Error("website down"));
  await tick();
  assert.deepEqual(errors, ["website down"]);
  assert.equal(calls.length, 2, "the trailing push still runs");
  calls[1].resolve();
  await done;
  const next = run();
  await tick();
  assert.equal(calls.length, 3);
  calls[2].reject(new Error("again"));
  await next;
  assert.deepEqual(errors, ["website down", "again"]);
});
