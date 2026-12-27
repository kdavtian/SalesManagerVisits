// The app-sales pairing per customer (reports/appSales.js pairAlike): it used to re-filter EVERY open app order for every customer with free
// Excel orders (22 s at 120k open orders). The new version groups by customer once. This file keeps the old version word for word as the
// reference and runs both on random seeded data (many customers, ties, totals corrected on one side, one order typed as 2-3, 2-3 typed as
// one, replacements): the pairs, and the counted / to-check lists built from them, must be the same.
import test from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL ??= "postgres://unused@127.0.0.1:1/unused"; // appSales.js imports the pool; nothing here connects
const { pairAlike, alike } = await import("../src/reports/appSales.js");

// ---- the old version (appSales.js before the per-customer grouping), unchanged ----
const DAYS_BEFORE = 7;
const DAYS_AFTER = 14;
const DAYS_AFTER_SAME = 60;
const DAY_MS = 86400000;
const shift = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
function addsUp(list, total, value) {
  const l = list.slice(0, 12);
  for (let i = 0; i < l.length; i++) {
    for (let j = i + 1; j < l.length; j++) {
      const two = value(l[i]) + value(l[j]);
      if (Math.abs(two - total) <= 1) return [l[i], l[j]];
      for (let k = j + 1; k < l.length; k++) if (Math.abs(two + value(l[k]) - total) <= 1) return [l[i], l[j], l[k]];
    }
  }
  return null;
}
const near = (o, e, after = DAYS_AFTER) => e.date >= shift(o.created, -DAYS_BEFORE) && e.date <= shift(o.date, after);
function oldPairAlike(orders, excelOrders) {
  const byCustomer = new Map();
  for (const e of excelOrders) byCustomer.set(e.erp_customer_id, [...(byCustomer.get(e.erp_customer_id) ?? []), e]);
  const pairs = [];
  for (const o of orders) {
    for (const e of byCustomer.get(o.erp_customer_id) ?? []) {
      if (!near(o, e, DAYS_AFTER_SAME)) continue;
      const score = alike(o, e);
      if (score != null && (score === 0 || near(o, e))) pairs.push({ o, e, score, days: Math.abs(Date.parse(e.date) - Date.parse(o.date)) });
    }
  }
  pairs.sort((a, b) => a.score - b.score || a.days - b.days || a.o.id - b.o.id || String(a.e.order_id).localeCompare(String(b.e.order_id)));
  const result = new Map();
  const used = new Set();
  const take = (list) => {
    for (const { o, e } of list) {
      if (result.has(o.id) || used.has(e)) continue;
      result.set(o.id, e);
      used.add(e);
    }
  };
  take(pairs.filter((p) => p.score === 0));
  for (const [customer, list] of byCustomer) {
    const free = () => list.filter((e) => !used.has(e) && e.total > 0);
    const left = () => orders.filter((o) => o.erp_customer_id === customer && !result.has(o.id));
    for (const o of left()) {
      const parts = addsUp(free().filter((e) => near(o, e)), o.amount, (e) => e.total);
      if (!parts) continue;
      parts.forEach((e) => used.add(e));
      result.set(o.id, { ...parts[0], order_id: parts.map((e) => e.order_id).join(" + "), total: parts.reduce((n, e) => n + e.total, 0), parts });
    }
    for (const e of free()) {
      const parts = addsUp(left().filter((o) => near(o, e)), e.total, (o) => o.amount);
      if (!parts) continue;
      used.add(e);
      parts.forEach((o) => result.set(o.id, e));
    }
  }
  take(pairs);
  return result;
}

// counted / to_check of a period from the pairs, as appSales() builds them (the replacement rule included)
function split(orders, twins, { from, to }) {
  const isOpen = new Set(orders.map((o) => o.id));
  const sameMoney = (o) => o.replaces != null && !o.return_booked && !(isOpen.has(o.replaces) && !twins.has(o.replaces));
  const inPeriod = orders
    .filter((o) => o.date >= from && o.date <= to && !sameMoney(o))
    .map((o) => {
      const e = twins.get(o.id);
      return { id: o.id, amount: o.amount, excel: e ? { order_id: e.order_id, date: e.date, total: Math.round(e.total) } : null };
    });
  return { counted: inPeriod.filter((o) => !o.excel), to_check: inPeriod.filter((o) => o.excel) };
}

// ---- random data ----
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

function dataset(seed, { customers = 40, maxOrders = 14 } = {}) {
  const r = rng(seed);
  const int = (n) => Math.floor(r() * n);
  const pick = (l) => l[int(l.length)];
  const day = (n) => shift("2026-12-01", n);
  const PIDS = ["edge-4l", "magnatec-1l", "gtx-4l", "vecton-20l", "atf-1l", "brake-05l"];
  const AMOUNTS = [10000, 20000, 25000, 30000, 40000, 50000, 60000, 75000, 100000, 120000, 150000]; // few values: many ties
  const itemsOf = (n) => {
    const out = [];
    for (const pid of [...PIDS].sort(() => r() - 0.5).slice(0, 1 + int(Math.min(n, 3)))) out.push({ pid: r() < 0.05 ? null : pid, qty: 1 + int(6) });
    return out;
  };
  const orders = [];
  const excel = [];
  let id = 1000 + int(1000);
  let excelNo = 1;
  const newExcel = (cust, date, total, items) => excel.push({ erp_customer_id: cust, order_id: `E${seed}-${excelNo++}`, date, total, items });
  for (let c = 0; c < customers; c++) {
    const cust = r() < 0.03 ? null : `C${int(customers * 0.8)}`; // some customers share an Excel account, some orders have none
    const mine = [];
    for (let k = int(maxOrders + 1); k > 0; k--) {
      const d = int(70);
      const created = r() < 0.7 ? day(d) : day(d - int(10));
      const gross = r() < 0.15 ? pick(AMOUNTS) + pick([1, -1, 300, 999]) : pick(AMOUNTS);
      const returned = r() < 0.1 ? pick([0, 5000, gross]) : 0;
      const o = { id: id++, erp_customer_id: cust, created, date: day(d), gross, amount: Math.max(0, Math.round(gross - returned)), items: itemsOf(3) };
      if (o.amount <= 0) continue; // appSales drops fully returned orders before pairing
      if (mine.length && r() < 0.08) Object.assign(o, { replaces: pick(r() < 0.8 ? mine : [{ id: 1 }]).id, return_booked: r() < 0.3 });
      else Object.assign(o, { replaces: null, return_booked: false });
      mine.push(o);
      orders.push(o);
    }
    // the Excel's side of this customer's sales
    for (const o of mine) {
      const off = int(25) - DAYS_BEFORE - 2; // sometimes outside the windows
      const date = shift(o.date, r() < 0.1 ? 15 + int(60) : off);
      const kind = r();
      if (kind < 0.25) newExcel(o.erp_customer_id, date, o.gross, o.items.map((i) => ({ ...i }))); // the same sale
      else if (kind < 0.35) newExcel(o.erp_customer_id, date, o.amount * (1 + (r() - 0.5) * 0.09), o.items.map((i) => ({ ...i }))); // total corrected
      else if (kind < 0.45) newExcel(o.erp_customer_id, date, o.amount * (1 + (r() - 0.5) * 0.5), o.items.map((i) => ({ ...i, qty: i.qty + int(2) }))); // only alike
      else if (kind < 0.6) {
        // one app order typed as 2-3 Excel orders
        const n = 2 + int(2);
        const cut = Array.from({ length: n - 1 }, () => Math.round(o.amount * (0.2 + r() * 0.3)));
        const last = o.amount - cut.reduce((a, b) => a + b, 0);
        for (const t of [...cut, last + (r() < 0.2 ? 1 : 0)]) newExcel(o.erp_customer_id, shift(date, int(3)), t, itemsOf(2));
      } else if (kind < 0.65) newExcel(o.erp_customer_id, date, o.amount * 0.5, []); // empty items
      // else: no Excel order for it
    }
    // 2-3 app orders typed as one Excel order
    for (let g = int(3); g > 0 && mine.length >= 2; g--) {
      const group = [...mine].sort(() => r() - 0.5).slice(0, 2 + int(2));
      const total = group.reduce((n, o) => n + o.amount, 0) + (r() < 0.2 ? pick([1, -1, 2]) : 0);
      newExcel(group[0].erp_customer_id, shift(group[0].date, int(10) - 3), total, itemsOf(3));
    }
    // noise, ties and the odd zero / negative total
    for (let k = int(4); k > 0; k--) newExcel(cust, day(int(80) - 7), r() < 0.1 ? pick([0, -5000]) : pick(AMOUNTS), itemsOf(3));
  }
  if (r() < 0.2) for (let k = int(5); k > 0; k--) newExcel(`X${int(9)}`, day(int(60)), pick(AMOUNTS), itemsOf(2)); // no app order there
  const shuffled = r() < 0.5; // appSales gives them by date and id; excelCompare in its own order
  if (shuffled) orders.sort(() => r() - 0.5);
  else orders.sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
  excel.sort(() => r() - 0.5);
  return { orders, excel };
}

// the pairs as plain data, in the Map's order; an Excel order by identity (the same object), a group by its parts
const view = (orders, excel, pairs) => {
  const index = new Map(excel.map((e, i) => [e, i]));
  return [...pairs].map(([id, e]) => [id, e.parts ? { ...e, items: undefined, parts: e.parts.map((p) => index.get(p)) } : index.get(e)]);
};
const PERIODS = [
  { from: "2026-12-01", to: "2026-12-31" },
  { from: "2026-12-10", to: "2026-12-24" },
  { from: "2027-01-01", to: "2027-01-31" },
  { from: "2026-12-01", to: "2027-03-01" },
];

test("the per-customer pairing gives exactly the pairs, counted and to-check of the old one on 150 random data sets", () => {
  const stats = { replacements: 0, orders: 0, pairs: 0, groups: 0, toCheck: 0, counted: 0 };
  for (let seed = 1; seed <= 150; seed++) {
    const { orders, excel } = dataset(seed);
    const before = oldPairAlike(orders, excel);
    const after = pairAlike(orders, excel);
    assert.deepEqual(view(orders, excel, after), view(orders, excel, before), `seed ${seed}: the pairs differ`);
    for (const p of PERIODS) assert.deepEqual(split(orders, after, p), split(orders, before, p), `seed ${seed} ${p.from}..${p.to}`);
    const all = split(orders, after, PERIODS[3]);
    stats.orders += orders.length;
    stats.replacements += orders.filter((o) => o.replaces != null).length;
    stats.pairs += after.size;
    stats.groups += [...after.values()].filter((e) => e.parts).length + [...after.values()].length - new Set(after.values()).size;
    stats.toCheck += all.to_check.length;
    stats.counted += all.counted.length;
  }
  // the data really exercises every path
  assert.ok(stats.pairs > 20000, `pairs ${stats.pairs}`);
  assert.ok(stats.groups > 3000, `groups ${stats.groups}`);
  assert.ok(stats.counted > 10000, `counted ${stats.counted}`);
  assert.ok(stats.toCheck > 10000, `to check ${stats.toCheck}`);
  assert.ok(stats.replacements > 1000, `replacements ${stats.replacements}`);
});

test("the same on a few large data sets (many customers, long order lists per customer)", () => {
  for (const seed of [9001, 9002]) {
    const { orders, excel } = dataset(seed, { customers: 400, maxOrders: 30 });
    const before = oldPairAlike(orders, excel);
    const after = pairAlike(orders, excel);
    assert.deepEqual(view(orders, excel, after), view(orders, excel, before), `seed ${seed}`);
    for (const p of PERIODS) assert.deepEqual(split(orders, after, p), split(orders, before, p), `seed ${seed} ${p.from}..${p.to}`);
  }
});
