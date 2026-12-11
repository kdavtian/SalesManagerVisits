// Who has a shared purchase draft open now (server/src/products/draftPresence.js; owner 2026-12-11).
import test from "node:test";
import assert from "node:assert/strict";
import { markHere, forgetDraft, setPresenceClock, HERE_MS } from "../src/products/draftPresence.js";

test("the others only, gone after HERE_MS, names asked once, a deleted draft forgets everybody", async () => {
  let now = 1_000_000;
  setPresenceClock(() => now);
  const asked = [];
  const nameOf = async (id) => (asked.push(id), `U${id}`);
  try {
    assert.deepEqual(await markHere(901, { id: 1 }, nameOf), []);
    assert.deepEqual(await markHere(901, { id: 2 }, nameOf), [{ id: 1, name: "U1" }]);
    assert.deepEqual(await markHere(901, { id: 1 }, nameOf), [{ id: 2, name: "U2" }]);
    assert.deepEqual(asked, [1, 2], "a name is asked when the person arrives, not every round");
    now += HERE_MS + 1;
    assert.deepEqual(await markHere(901, { id: 2 }, nameOf), [], "1 has not been heard from");
    forgetDraft(901);
    assert.deepEqual(await markHere(901, { id: 1 }, nameOf), []);
  } finally {
    forgetDraft(901);
    setPresenceClock(null);
  }
});

test("a failed name lookup never fails the answer", async () => {
  assert.deepEqual(await markHere(902, { id: 1 }, async () => { throw new Error("db down"); }), []);
  forgetDraft(902);
});
