// The database unreachable (owner, 2026-12-13; server/src/db/dbOutage.js): the app answers 503 "db_unavailable" at once instead of every
// request waiting for the database, and the next requests for a few seconds do not touch the database at all.
import test from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { startTestServer, stopTestServer, cleanupAll, createUser, apiRequest, loginAs, testBaseUrl } from "./helpers.js";
import { isDbUnavailable, noteDbFailure, dbLooksDown, resetDbOutage, OUTAGE_MS } from "../../src/db/dbOutage.js";

let cookie;
const realQuery = pg.Pool.prototype.query;
let calls = 0;

// every query of the app fails the way it did on 13 Dec: Docker could not look up the database's name
function cutTheDatabase(error = () => Object.assign(new Error("getaddrinfo EAI_AGAIN db"), { code: "EAI_AGAIN" })) {
  calls = 0;
  pg.Pool.prototype.query = function () {
    calls += 1;
    return Promise.reject(error());
  };
}
function restoreTheDatabase() {
  pg.Pool.prototype.query = realQuery;
  resetDbOutage();
}

test.before(async () => {
  await startTestServer();
  const rep = await createUser("sales_manager", { name: "Outage Rep" });
  cookie = await loginAs(rep.email);
});
test.after(async () => {
  restoreTheDatabase();
  await cleanupAll();
  await stopTestServer();
});

test("which errors mean 'no database': connection failures yes, a wrong query or a full pool no", () => {
  assert.equal(isDbUnavailable(Object.assign(new Error("getaddrinfo EAI_AGAIN db"), { code: "EAI_AGAIN" })), true);
  assert.equal(isDbUnavailable(new Error("Connection terminated due to connection timeout", { cause: new Error("Connection terminated unexpectedly") })), true);
  assert.equal(isDbUnavailable(Object.assign(new Error("the database system is starting up"), { code: "57P03" })), true);
  assert.equal(isDbUnavailable(Object.assign(new Error('relation "x" does not exist'), { code: "42P01" })), false);
  assert.equal(isDbUnavailable(Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" })), false);
  assert.equal(isDbUnavailable(null), false);
  // a full pool answers 503 too, but does not stop every other request
  resetDbOutage();
  noteDbFailure(new Error("timeout exceeded when trying to connect"));
  assert.equal(dbLooksDown(), false);
  noteDbFailure(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }), 1000);
  assert.equal(dbLooksDown(1000 + OUTAGE_MS - 1), true);
  assert.equal(dbLooksDown(1000 + OUTAGE_MS), false, "after the pause the next request tries the database again");
  resetDbOutage();
});

test("the database unreachable: 503 db_unavailable at once, then no database calls for the pause, then back to normal", async () => {
  cutTheDatabase();
  try {
    const started = Date.now();
    const first = await fetch(`${testBaseUrl()}/api/customers`, { headers: { Cookie: cookie } });
    assert.equal(first.status, 503);
    assert.equal((await first.json()).code, "db_unavailable");
    assert.equal(first.headers.get("retry-after"), String(OUTAGE_MS / 1000));
    assert.ok(Date.now() - started < 3000, "answered at once, not after the phone's 30 s");
    assert.ok(calls >= 1);

    // the next requests during the pause are answered without asking the database
    calls = 0;
    const again = await apiRequest("/api/checkins", { cookie });
    assert.equal(again.status, 503);
    assert.equal(again.data.code, "db_unavailable");
    const save = await apiRequest("/api/checkins", { cookie, method: "POST", body: {} });
    assert.equal(save.status, 503, "a save answers 503 too: the phone keeps it in its offline queue");
    assert.equal(calls, 0);

    // the same path written the ways Express still routes it gets the same answer
    for (const odd of ["/API/customers", "//api/customers"]) {
      const res = await fetch(`${testBaseUrl()}${odd}`, { headers: { Cookie: cookie } });
      assert.equal(res.status, 503, odd);
    }
    assert.equal(calls, 0);

    // signing out needs no database: it still works during the pause (the phone waits for it before wiping its saved data)
    const logout = await apiRequest("/api/auth/logout", { cookie, method: "POST", body: {} });
    assert.equal(logout.status, 204);

    // /api/ready keeps really asking the database (the server's self-check and the deploy read it)
    const ready = await fetch(`${testBaseUrl()}/api/ready`);
    assert.equal(ready.status, 503);
    assert.equal((await ready.json()).db, "unreachable");
    assert.equal(calls, 1);
  } finally {
    restoreTheDatabase();
  }
  const back = await apiRequest("/api/customers", { cookie });
  assert.equal(back.status, 200);
});

test("a query that is simply wrong is still a 500 and does not stop the other requests", async () => {
  cutTheDatabase(() => Object.assign(new Error('relation "nope" does not exist'), { code: "42P01" }));
  try {
    const res = await apiRequest("/api/customers", { cookie });
    assert.equal(res.status, 500);
    assert.equal(dbLooksDown(), false);
  } finally {
    restoreTheDatabase();
  }
});
