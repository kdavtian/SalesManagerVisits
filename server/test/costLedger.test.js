// Plan step C2 (owner 2026-12-20): the cost ledger's maths (src/products/costLedger.js), pure. The plan's example, the stock rules, and
// property tests over random chains (seeded, so a failure repeats): a replay is idempotent, only (posted_on, arrived_at, seq) decides the
// order, stock at or below zero takes the receipt's own cost, and whole AMD comes only at the end. Plus the independent review's cases: a
// receipt costed late (no USD rate on arrival) is never counted twice, on another day or the same day in either order.
import test from "node:test";
import assert from "node:assert/strict";
import { compareLayers, isPending, nextAverage, replayChain, wholeAmd } from "../src/products/costLedger.js";

// a small seeded random generator (mulberry32): the same chains every run
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const DAYS = ["2026-12-20", "2026-12-21", "2026-12-22", "2026-12-23"];
function randomChain(r, n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push({
      invoice_id: 100 + i, line_no: 1, posted_on: DAYS[Math.floor(r() * DAYS.length)], arrived_key: `T${String(Math.floor(r() * 5)).padStart(2, "0")}`, seq: i + 1,
      qty: 1 + Math.floor(r() * 200), landed_unit_amd: r() < 0.1 ? null : 500 + r() * 9000,
      // some receipts find an empty or negative shelf (the base is the shelf without every ledger receipt: often below zero)
      stock_base: r() < 0.3 ? -Math.floor(r() * 300) : Math.floor(r() * 300),
    });
  }
  return out;
}
const shuffle = (r, list) => list.map((x) => [r(), x]).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
const numbers = (res) => res.layers.map((l) => [l.invoice_id, l.line_no, l.stock_before, l.avg_before, l.avg_after]);
// the stored rows a replay leaves (what the database keeps)
const asStored = (res) => res.layers.map(({ status: _s, ...l }) => l);

test("the plan's example: 20 pcs at 100 + 80 pcs at 150 = 140; an empty or negative shelf takes the receipt's cost", () => {
  assert.equal(nextAverage({ stockBefore: 20, avgBefore: 100, qty: 80, landedUnit: 150 }), 140);
  assert.equal(nextAverage({ stockBefore: 0, avgBefore: 100, qty: 80, landedUnit: 150 }), 150);
  assert.equal(nextAverage({ stockBefore: -5, avgBefore: 100, qty: 80, landedUnit: 150 }), 150);
  assert.equal(nextAverage({ stockBefore: 20, avgBefore: null, qty: 80, landedUnit: 150 }), 150, "no cost known for the shelf: the receipt's");
  const res = replayChain({ opening: 100, changes: new Map([[1, [{ line_no: 1, posted_on: "2026-12-20", seq: 1, qty: 80, landed_unit_amd: 150 }]]]), freshStock: () => 20 });
  assert.equal(res.layers[0].stock_before, 20);
  assert.equal(res.avg_after, 140);
  assert.equal(res.avg_before, null, "no chain before");
});

test("two lines of one product on one purchase chain on each other; two purchases on one day keep their posting order (seq)", () => {
  const changes = new Map([[7, [
    { line_no: 1, posted_on: "2026-12-20", seq: 3, qty: 10, landed_unit_amd: 200 },
    { line_no: 2, posted_on: "2026-12-20", seq: 3, qty: 10, landed_unit_amd: 400 },
  ]]]);
  const res = replayChain({ opening: 100, changes, freshStock: () => 10 });
  assert.deepEqual(res.layers.map((l) => l.stock_before), [10, 20], "the second line sees the first one on the shelf");
  assert.equal(res.layers[0].avg_after, 150);
  assert.equal(res.avg_after, (20 * 150 + 10 * 400) / 30);
  // a second purchase the same day, posted later: after the first one, whatever its id
  const second = replayChain({ stored: asStored(res), opening: 100, changes: new Map([[2, [{ line_no: 1, posted_on: "2026-12-20", seq: 4, qty: 30, landed_unit_amd: 300 }]]]), freshStock: () => 10 }); // 30 on the shelf - purchase 7's 20
  assert.deepEqual(second.layers.map((l) => l.invoice_id), [7, 7, 2]);
  assert.equal(second.avg_after, (30 * res.avg_after + 30 * 300) / 60);
});

test("a change of an earlier receipt moves the stock of every later one by the difference; a removed receipt takes its pieces out", () => {
  const first = replayChain({ opening: 100, changes: new Map([[1, [{ line_no: 1, posted_on: "2026-12-20", seq: 1, qty: 80, landed_unit_amd: 150 }]]]), freshStock: () => 20 });
  const both = replayChain({ stored: asStored(first), opening: 100, changes: new Map([[2, [{ line_no: 1, posted_on: "2026-12-21", seq: 2, qty: 50, landed_unit_amd: 200 }]]]), freshStock: () => 10 }); // 90 on the shelf - the first's 80
  assert.equal(both.layers[1].stock_before, 90, "the second receipt found 90 on the shelf (10 sold since)");
  // 70 came instead of 80: the second receipt's shelf had 10 fewer
  const edited = replayChain({ stored: asStored(both), opening: 100, changes: new Map([[1, [{ line_no: 1, posted_on: "2026-12-20", seq: 1, qty: 70, landed_unit_amd: 150 }]]]) });
  assert.equal(edited.layers[1].stock_before, 80);
  const avg1 = (20 * 100 + 70 * 150) / 90;
  assert.equal(edited.layers[1].avg_before, avg1);
  assert.equal(edited.avg_after, (80 * avg1 + 50 * 200) / 130);
  assert.equal(edited.avg_before, both.avg_after, "the before of a change is the stored chain's last average");
  // the first purchase deleted: the second one's shelf had 70 fewer, and it is valued at the opening
  const removed = replayChain({ stored: asStored(edited), opening: 100, changes: new Map([[1, []]]) });
  assert.equal(removed.removed.length, 1);
  assert.equal(removed.layers.length, 1);
  assert.equal(removed.layers[0].stock_before, 10);
  assert.equal(removed.avg_after, (10 * 100 + 50 * 200) / 60);
  // everything removed: no average
  const none = replayChain({ stored: asStored(removed), opening: 100, changes: new Map([[2, []]]) });
  assert.equal(none.layers.length, 0);
  assert.equal(none.avg_after, null);
});

test("a line added later to an earlier purchase: placed by its purchase's day and arrival, every later shelf grows by its pieces", () => {
  const a = replayChain({ opening: 100, changes: new Map([[1, [{ line_no: 1, posted_on: "2026-12-20", seq: 1, qty: 10, landed_unit_amd: 200 }]]]), freshStock: () => 0 });
  const b = replayChain({ stored: asStored(a), opening: 100, changes: new Map([[2, [{ line_no: 1, posted_on: "2026-12-21", seq: 2, qty: 10, landed_unit_amd: 300 }]]]), freshStock: () => 0 }); // 10 on the shelf - the first's 10
  const added = replayChain({
    stored: asStored(b), opening: 100,
    changes: new Map([[1, [{ line_no: 1, posted_on: "2026-12-20", seq: 1, qty: 10, landed_unit_amd: 200 }, { line_no: 2, posted_on: "2026-12-20", seq: 1, qty: 5, landed_unit_amd: 260 }]]]),
    freshStock: () => 0, // the shelf now (20) without purchase 1's 10 and purchase 2's 10
  });
  assert.deepEqual(added.layers.map((l) => [l.invoice_id, l.line_no, l.stock_before]), [[1, 1, 0], [1, 2, 10], [2, 1, 15]]);
  assert.equal(added.layers[1].status, "added");
});

test("property: a replay is idempotent (twice gives the same numbers, and a replay of what it stored changes nothing)", () => {
  for (let seed = 1; seed <= 200; seed++) {
    const r = rng(seed);
    const chain = randomChain(r, 1 + Math.floor(r() * 12));
    const opening = r() < 0.15 ? null : 300 + r() * 5000;
    const once = replayChain({ stored: chain, opening });
    const twice = replayChain({ stored: asStored(once), opening });
    assert.deepEqual(numbers(twice), numbers(once), `seed ${seed}`);
    // the same change applied twice in a row: the second one changes nothing
    const target = chain[Math.floor(r() * chain.length)];
    const change = new Map([[target.invoice_id, [{ ...target, qty: target.qty + 7, landed_unit_amd: target.landed_unit_amd * 1.1 }]]]);
    const c1 = replayChain({ stored: asStored(once), opening, changes: change });
    const c2 = replayChain({ stored: asStored(c1), opening, changes: change });
    assert.deepEqual(numbers(c2), numbers(c1), `seed ${seed} (change)`);
  }
});

test("property: only (posted_on, arrived_at, seq) decides the order (the order the rows are read in does not matter)", () => {
  for (let seed = 1; seed <= 200; seed++) {
    const r = rng(seed * 7 + 3);
    const chain = randomChain(r, 2 + Math.floor(r() * 10));
    const opening = 1000 + r() * 1000;
    const a = replayChain({ stored: chain, opening });
    const b = replayChain({ stored: shuffle(r, chain), opening });
    assert.deepEqual(numbers(b), numbers(a), `seed ${seed}`);
    // and the chain IS in that order
    for (let i = 1; i < a.layers.length; i++) assert.ok(compareLayers(a.layers[i - 1], a.layers[i]) < 0, `seed ${seed} sorted`);
  }
});

test("property: a receipt onto stock at or below zero takes its own landed cost; otherwise the average lies between before and the receipt", () => {
  for (let seed = 1; seed <= 200; seed++) {
    const r = rng(seed * 13 + 1);
    const res = replayChain({ stored: randomChain(r, 1 + Math.floor(r() * 12)), opening: 200 + r() * 3000 });
    for (const l of res.layers) {
      if (isPending(l)) assert.equal(l.avg_after, l.avg_before, `seed ${seed}: a pending receipt does not move the average`);
      else if (l.stock_before <= 0 || l.avg_before === null) assert.equal(l.avg_after, l.landed_unit_amd, `seed ${seed}`);
      else {
        const lo = Math.min(l.avg_before, l.landed_unit_amd) - 1e-9;
        const hi = Math.max(l.avg_before, l.landed_unit_amd) + 1e-9;
        assert.ok(l.avg_after >= lo && l.avg_after <= hi, `seed ${seed}: ${l.avg_after} outside [${lo}, ${hi}]`);
      }
    }
  }
});

test("property: whole AMD only at the end (the chain carries unrounded averages; the product gets the last one rounded once)", () => {
  let differs = 0;
  for (let seed = 1; seed <= 200; seed++) {
    const r = rng(seed * 31 + 5);
    const chain = randomChain(r, 2 + Math.floor(r() * 10)).map((l) => ({ ...l, stock_base: Math.abs(l.stock_base) + 1, landed_unit_amd: l.landed_unit_amd ?? 700 }));
    const opening = 500 + r() * 2000;
    const res = replayChain({ stored: chain, opening });
    // the same fold by hand, unrounded, then rounded once
    let avg = opening;
    let early = Math.round(opening);
    let pieces = 0;
    for (const l of [...chain].sort(compareLayers)) {
      const stock = l.stock_base + pieces;
      avg = (stock * avg + l.qty * l.landed_unit_amd) / (stock + l.qty);
      early = Math.round((stock * early + l.qty * l.landed_unit_amd) / (stock + l.qty));
      pieces += l.qty;
    }
    assert.ok(Math.abs(res.avg_after - avg) < 1e-6, `seed ${seed}`);
    assert.equal(wholeAmd(res.avg_after), Math.round(avg));
    if (early !== Math.round(avg)) differs += 1;
  }
  assert.ok(differs > 0, "rounding at every step would have given other figures (so rounding once is a real rule)");
  assert.equal(wholeAmd(null), null);
  assert.equal(wholeAmd(1234.5), 1235);
});

// Independent review of C2: Excel stock 100 at 900 dr. B (50 pcs at 1,000) arrives with no USD rate; C (10 pcs at 1,200) arrives later and
// is costed; then B's rate is saved. B must find 100 on the shelf (not 150: its own pieces) and C 150 (B's included once).
const B = (extra = {}) => ({ line_no: 1, posted_on: "2026-12-20", arrived_key: "T10", seq: 1, qty: 50, landed_unit_amd: null, ...extra });
const C = (extra = {}) => ({ line_no: 1, posted_on: "2026-12-21", arrived_key: "T09", seq: 2, qty: 10, landed_unit_amd: 1200, ...extra });
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg}: ${a} != ${b}`);

test("review case: a receipt costed late is not counted twice (B pending on day 1, C costed on day 2, then B's rate)", () => {
  const b0 = replayChain({ opening: 900, changes: new Map([[1, [B()]]]), freshStock: () => 100 }); // the shelf: 150 - B's own 50
  assert.equal(b0.layers[0].stock_before, 100);
  assert.equal(b0.avg_after, 900, "pending: the average does not move");
  assert.equal(b0.priced, false);
  const c = replayChain({ stored: asStored(b0), opening: 900, changes: new Map([[2, [C()]]]), freshStock: () => 100 }); // 160 - C's 10 - B's 50
  assert.deepEqual(c.layers.map((l) => [l.invoice_id, l.stock_before]), [[1, 100], [2, 150]], "C finds B's 50 on the shelf");
  near(c.avg_after, (150 * 900 + 10 * 1200) / 160, "C before B is costed");
  const b1 = replayChain({ stored: asStored(c), opening: 900, changes: new Map([[1, [B({ landed_unit_amd: 1000 })]]]), freshStock: () => 110 });
  assert.deepEqual(b1.layers.map((l) => [l.invoice_id, l.stock_before]), [[1, 100], [2, 150]]);
  near(b1.layers[0].avg_after, 933.3333333333334, "B: 100 / 933.3");
  near(b1.avg_after, 950, "C: 150 / 950");
  assert.equal(b1.priced, true);
});

test("review case, the same day: B pending then C, and C then B pending, both end at the true average", () => {
  // B arrives at 10:00 (no rate), C at 11:00: the chain follows the arrival, whatever posted first
  const b0 = replayChain({ opening: 900, changes: new Map([[1, [B({ posted_on: "2026-12-20", arrived_key: "T10" })]]]), freshStock: () => 100 });
  const c = replayChain({ stored: asStored(b0), opening: 900, changes: new Map([[2, [C({ posted_on: "2026-12-20", arrived_key: "T11" })]]]), freshStock: () => 100 });
  const b1 = replayChain({ stored: asStored(c), opening: 900, changes: new Map([[1, [B({ posted_on: "2026-12-20", arrived_key: "T10", landed_unit_amd: 1000 })]]]) });
  assert.deepEqual(b1.layers.map((l) => [l.invoice_id, l.stock_before]), [[1, 100], [2, 150]]);
  near(b1.avg_after, 950, "B then C");
  // C arrives at 09:00 and is costed, B at 10:00 with no rate, priced later
  const c0 = replayChain({ opening: 900, changes: new Map([[2, [C({ posted_on: "2026-12-20", arrived_key: "T09" })]]]), freshStock: () => 100 });
  near(c0.avg_after, (100 * 900 + 10 * 1200) / 110, "C alone");
  const bp = replayChain({ stored: asStored(c0), opening: 900, changes: new Map([[1, [B({ posted_on: "2026-12-20", arrived_key: "T10" })]]]), freshStock: () => 100 }); // 160 - B's 50 - C's 10
  const bb = replayChain({ stored: asStored(bp), opening: 900, changes: new Map([[1, [B({ posted_on: "2026-12-20", arrived_key: "T10", landed_unit_amd: 1000 })]]]) });
  assert.deepEqual(bb.layers.map((l) => [l.invoice_id, l.stock_before]), [[2, 100], [1, 110]]);
  near(bb.avg_after, (110 * ((100 * 900 + 10 * 1200) / 110) + 50 * 1000) / 160, "C then B");
  near(bb.avg_after, (100 * 900 + 10 * 1200 + 50 * 1000) / 160, "= every piece at its own cost");
});
