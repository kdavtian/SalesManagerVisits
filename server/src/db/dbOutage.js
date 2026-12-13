// When the database cannot be reached, answer at once instead of letting every phone wait (owner, 2026-12-13).
// On 13 Dec the app lost its database on and off (Docker's name lookup of "db" failed after system updates waited for a restart).
// Each request then waited for the database three times in a row (emergency-lockdown check, login, the screen's own data), up to
// 10 s each, so the phone hit its own 30 s limit and showed "No connection" with an old saved copy, although its internet worked.
// Now:
//   - a request whose database work fails for want of a connection answers 503 { code: "db_unavailable" } (the phone says "server
//     busy", keeps a save in its offline queue and sends it later: 503 is already a "no signal" status there, api/core.js);
//   - after a real connection failure, the next OUTAGE_MS every web request answers that 503 at once, without touching the database
//     (a "breaker"): no pile-up of waiting requests, no more lookups of a name that does not resolve. Then the next request tries again.
// /api/ready stays in front of this on purpose: it must always really ask the database (app.js).

// errors that mean "no connection to the database", not "this query was wrong"
const CONNECTION_CODES = new Set(["EAI_AGAIN", "ENOTFOUND", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EPIPE"]);
const CONNECTION_MESSAGES = [/connection terminated/i, /timeout exceeded when trying to connect/i, /connection timeout/i];
// Postgres itself refusing new connections: shutting down, starting up, too many clients
const PG_UNAVAILABLE_CODES = new Set(["57P01", "57P02", "57P03", "53300"]);

export function isDbUnavailable(err) {
  for (let e = err, depth = 0; e && depth < 4; e = e.cause, depth += 1) {
    if (CONNECTION_CODES.has(e.code) || PG_UNAVAILABLE_CODES.has(e.code)) return true;
    if (typeof e.message === "string" && CONNECTION_MESSAGES.some((re) => re.test(e.message))) return true;
  }
  return false;
}

// "timeout exceeded when trying to connect" alone is the pool being FULL (every connection busy), not the database being gone:
// that request answers 503 too, but it does not stop the others.
const poolFull = (err) => typeof err?.message === "string" && /timeout exceeded when trying to connect/i.test(err.message) && !err.cause;

export const OUTAGE_MS = 10_000;
let downUntil = 0;
let lastLogged = 0;
let poolFullSince = 0;
let poolFullCount = 0;

export function noteDbFailure(err, now = Date.now()) {
  if (!isDbUnavailable(err)) return;
  if (poolFull(err)) {
    // every web connection busy (slow reports, lock waits): logged at most once a minute with a count, so it is seen without flooding
    poolFullCount += 1;
    if (now - poolFullSince > 60_000) {
      console.error(`Database pool full: ${poolFullCount} request(s) answered 503 in the last minute (all web connections busy)`);
      poolFullSince = now;
      poolFullCount = 0;
    }
    return;
  }
  downUntil = now + OUTAGE_MS;
  if (now - lastLogged > 60_000) {
    lastLogged = now;
    console.error(`Database unreachable (${err.code || err.message}): answering 503 for ${OUTAGE_MS / 1000} s, then trying again`);
  }
}

export const dbLooksDown = (now = Date.now()) => now < downUntil;

// for tests
export function resetDbOutage() {
  downUntil = 0;
  lastLogged = 0;
  poolFullSince = 0;
  poolFullCount = 0;
}

export const DB_UNAVAILABLE_BODY = Object.freeze({ error: "The server cannot reach its database right now. Try again in a minute.", code: "db_unavailable" });

export function sendDbUnavailable(res) {
  res.set("Retry-After", String(Math.ceil(OUTAGE_MS / 1000)));
  res.status(503).json(DB_UNAVAILABLE_BODY);
}

// In front of every /api route that touches the database (app.js, right after /api/ready).
// Signing out needs no database (it only clears the cookies), and the phone waits for it before it wipes its saved data: always let it through.
const NEEDS_NO_DATABASE = /^\/+api\/+auth\/+logout\/*$/i;

export function dbOutageGate(req, res, next) {
  // Express routes "/API/x" and "//api/x" too (case-insensitive, repeated slashes): the same here
  if (dbLooksDown() && /^\/+api\//i.test(req.path) && !NEEDS_NO_DATABASE.test(req.path)) return sendDbUnavailable(res);
  next();
}
