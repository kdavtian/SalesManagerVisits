// The phone side of a shared purchase draft (client/public/js/views/purchases/liveDraft.js; owner 2026-12-10): changes are sent line by
// line a moment later, the other person's lines come back from the polling, a line this phone is changing is never overwritten by an older
// answer, a lost connection keeps the change and tries again, a deleted draft ends the sharing.
import test from "node:test";
import assert from "node:assert/strict";
import { createLiveDraft } from "../../client/public/js/views/purchases/liveDraft.js";

// timers run by hand: run(ms) fires what is due
function fakeTimers() {
  let now = 0;
  let seq = 0;
  const jobs = new Map();
  return {
    setTimeout: (fn, ms) => (jobs.set(++seq, { at: now + ms, fn }), seq),
    clearTimeout: (id) => jobs.delete(id),
    async run(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...jobs.entries()].filter(([, j]) => j.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        jobs.delete(due[0]);
        now = due[1].at;
        await due[1].fn();
      }
      now = end;
    },
  };
}
const draftOf = (version, lines) => ({ id: 7, version, lines });

test("a change is sent once, line by line, with the order's total; the state goes saving -> saved", async () => {
  const timers = fakeTimers();
  const sent = [];
  const states = [];
  const api = {
    changeSuggestionDraftLines: async (id, body) => (sent.push({ id, body }), draftOf(2, [{ product_id: 1, qty: 120, by: 5, at: "t2" }])),
    getSuggestionDraft: async () => ({ id: 7, version: 2, unchanged: true }),
  };
  const sync = createLiveDraft({ api, draft: draftOf(1, [{ product_id: 1, qty: 60 }]), onRemote: () => assert.fail("my own change is not 'remote'"), onState: (s) => states.push(s), total: () => 420, timers });
  sync.change(1, { qty: 100 });
  sync.change(1, { qty: 120, cost_usd: 3.5 }); // two taps: one request with the last value
  await timers.run(800);
  assert.deepEqual(sent, [{ id: 7, body: { changes: [{ product_id: 1, qty: 120, cost_usd: 3.5 }], total_usd: 420 } }]);
  assert.deepEqual(states, ["saving", "saved"]);
  assert.equal(sync.draft.version, 2);
  sync.stop();
});

test("the other person's lines come from the polling; a line being changed here is left alone", async () => {
  const timers = fakeTimers();
  const remote = [];
  let server = draftOf(2, [{ product_id: 1, qty: 60 }, { product_id: 2, qty: 40, by: 9, by_name: "Anna", at: "t2", prev: 20 }]);
  const api = {
    changeSuggestionDraftLines: async () => new Promise(() => {}), // never answers: the line stays "being sent"
    getSuggestionDraft: async (id, since) => (since === server.version ? { id, version: since, unchanged: true } : server),
  };
  const sync = createLiveDraft({ api, draft: draftOf(1, [{ product_id: 1, qty: 60 }, { product_id: 2, qty: 20 }]), onRemote: (lines) => remote.push(...lines), onState: () => {}, timers, pollMs: 1000, sendAfterMs: 100 });
  await timers.run(1000);
  assert.deepEqual(remote.map((l) => [l.product_id, l.qty, l.by_name]), [[2, 40, "Anna"]]);
  // I am changing product 1 while Anna's older change of it arrives: mine stays on the screen
  remote.length = 0;
  sync.change(1, { qty: 90 });
  server = draftOf(3, [{ product_id: 1, qty: 75, by: 9, at: "t3", prev: 60 }, { product_id: 2, qty: 40, by: 9, by_name: "Anna", at: "t2", prev: 20 }]);
  sync.refresh();
  await timers.run(50);
  assert.deepEqual(remote, []);
  sync.stop();
});

test("no signal keeps the change and tries again; a deleted draft ends the sharing", async () => {
  const timers = fakeTimers();
  const states = [];
  let mode = "down";
  const sent = [];
  const api = {
    changeSuggestionDraftLines: async (id, body) => {
      if (mode === "down") throw Object.assign(new Error("offline"), { status: 0 });
      if (mode === "gone") throw Object.assign(new Error("gone"), { status: 404 });
      sent.push(body.changes);
      return draftOf(2, [{ product_id: 1, qty: body.changes[0].qty }]);
    },
    getSuggestionDraft: async () => ({ id: 7, version: 1, unchanged: true }),
  };
  const sync = createLiveDraft({ api, draft: draftOf(1, [{ product_id: 1, qty: 60 }]), onRemote: () => {}, onState: (s) => states.push(s), timers });
  sync.change(1, { qty: 80 });
  await timers.run(800);
  assert.deepEqual(states, ["saving", "offline"]);
  mode = "up";
  await timers.run(5000);
  assert.deepEqual(sent, [[{ product_id: 1, qty: 80 }]]);
  assert.equal(states.at(-1), "saved");
  mode = "gone";
  sync.change(1, { qty: 100 });
  await timers.run(800);
  assert.equal(states.at(-1), "gone");
  sync.change(1, { qty: 120 }); // nothing more is sent
  await timers.run(10000);
  assert.equal(sent.length, 1);
});

// Review 2026-12-10: an answer older than what the phone holds, a refused change and a line dropped from the draft.
test("an older answer never brings old quantities back; a line gone from the draft reads as 0", async () => {
  const timers = fakeTimers();
  const remote = [];
  let answer = draftOf(1, [{ product_id: 1, qty: 60 }, { product_id: 2, qty: 10 }]); // stale: the phone already holds version 3
  const api = { changeSuggestionDraftLines: async () => assert.fail("nothing to send"), getSuggestionDraft: async () => answer };
  const sync = createLiveDraft({ api, draft: draftOf(3, [{ product_id: 1, qty: 120 }, { product_id: 2, qty: 10 }]), onRemote: (l) => remote.push(...l), onState: () => {}, timers });
  await timers.run(15000);
  assert.deepEqual(remote, []);
  assert.equal(sync.draft.version, 3);
  answer = draftOf(4, [{ product_id: 1, qty: 120 }]); // product 2 was dropped by a whole save
  await timers.run(15000);
  assert.deepEqual(remote, [{ product_id: 2, qty: 0 }]);
  sync.stop();
});

test("a refused change is not sent again: the screen is told and gets the draft as the server has it", async () => {
  const timers = fakeTimers();
  const states = [];
  const remote = [];
  let sends = 0;
  const api = {
    changeSuggestionDraftLines: async () => {
      sends += 1;
      throw Object.assign(new Error("Not allowed"), { status: 403 });
    },
    getSuggestionDraft: async (_id, since) => (assert.equal(since, null), draftOf(1, [{ product_id: 1, qty: 60 }])),
  };
  const sync = createLiveDraft({ api, draft: draftOf(1, [{ product_id: 1, qty: 60 }]), onRemote: (l) => remote.push(...l), onState: (s) => states.push(s), timers });
  sync.change(1, { qty: 999 });
  await timers.run(800);
  await timers.run(12000);
  assert.equal(sends, 1);
  assert.deepEqual(states, ["saving", "refused"]);
  assert.deepEqual(remote, [{ product_id: 1, qty: 60 }]);
  sync.stop();
});

// Codex review 2026-12-10: the answer to my change can already hold the other person's later value of the same line.
test("my change answered with another value (the other person was later): that value reaches the screen", async () => {
  const timers = fakeTimers();
  const remote = [];
  const api = {
    changeSuggestionDraftLines: async () => draftOf(3, [{ product_id: 1, qty: 180, by: 9, at: "t3" }, { product_id: 2, qty: 24, by: 5, at: "t2" }]),
    getSuggestionDraft: async () => ({ id: 7, version: 3, unchanged: true }),
  };
  const sync = createLiveDraft({ api, draft: draftOf(1, [{ product_id: 1, qty: 60 }, { product_id: 2, qty: 12 }]), onRemote: (l) => remote.push(...l), onState: () => {}, timers });
  sync.change(1, { qty: 120 });
  sync.change(2, { qty: 24 });
  await timers.run(800);
  assert.deepEqual(remote.map((l) => [l.product_id, l.qty]), [[1, 180]]);
  sync.stop();
});

test("who else is in the draft: told when the list changes (unchanged answers too), cleared on no signal, nothing from an older server", async () => {
  const timers = fakeTimers();
  const told = [];
  let answer = { id: 7, version: 1, unchanged: true, here: [{ id: 9, name: "Anna" }] };
  let fail = false;
  const api = {
    changeSuggestionDraftLines: async () => ({ ...draftOf(2, [{ product_id: 1, qty: 80 }]), here: [{ id: 9, name: "Anna" }, { id: 4, name: "Narek" }] }),
    getSuggestionDraft: async () => {
      if (fail) throw Object.assign(new Error("offline"), { status: 0 });
      return answer;
    },
  };
  const sync = createLiveDraft({ api, draft: draftOf(1, [{ product_id: 1, qty: 60 }]), onRemote: () => {}, onState: () => {}, onHere: (h) => told.push(h.map((p) => p.name)), timers, pollMs: 1000, sendAfterMs: 100 });
  assert.deepEqual(sync.here, [], "nobody before the first answer");
  await timers.run(1000);
  assert.deepEqual(told, [["Anna"]]);
  await timers.run(1000); // the same people: not told again
  assert.deepEqual(told, [["Anna"]]);
  sync.change(1, { qty: 80 }); // a change's answer carries it too
  await timers.run(100);
  assert.deepEqual(told.at(-1), ["Anna", "Narek"]);
  fail = true; // no signal: not shown as if still true
  await timers.run(1000);
  assert.deepEqual(told.at(-1), []);
  fail = false;
  answer = { id: 7, version: 2, unchanged: true }; // an older server says nothing about it: nothing shown, nothing told
  await timers.run(1000);
  assert.deepEqual(sync.here, []);
  assert.equal(told.length, 3);
  sync.stop();
});

test("who else is in the draft: the opening answer's list is there at once", () => {
  const sync = createLiveDraft({ api: {}, draft: { ...draftOf(1, []), here: [{ id: 9, name: "Anna" }, null] }, onRemote: () => {}, onState: () => {}, timers: fakeTimers() });
  assert.deepEqual(sync.here, [{ id: 9, name: "Anna" }]);
  sync.stop();
});

test("who else is in the draft: an older answer that arrives late does not bring back an older list", async () => {
  const timers = fakeTimers();
  const told = [];
  const api = {
    changeSuggestionDraftLines: async () => ({ ...draftOf(3, [{ product_id: 1, qty: 80 }]), here: [{ id: 9, name: "Anna" }] }),
    getSuggestionDraft: async () => ({ id: 7, version: 2, unchanged: true, here: [] }),
  };
  const sync = createLiveDraft({ api, draft: draftOf(2, [{ product_id: 1, qty: 60 }]), onRemote: () => {}, onState: () => {}, onHere: (h) => told.push(h.map((p) => p.name)), timers, pollMs: 1000, sendAfterMs: 100 });
  sync.change(1, { qty: 80 });
  await timers.run(100);
  assert.deepEqual(sync.here.map((p) => p.name), ["Anna"]);
  await timers.run(1000); // the poll answers for version 2, older than the 3 this phone holds
  assert.deepEqual(sync.here.map((p) => p.name), ["Anna"]);
  assert.deepEqual(told, [["Anna"]]);
  sync.stop();
});
