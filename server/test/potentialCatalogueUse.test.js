// Codex review of #781: GET /api/volume-potential/lines holds the signed-in rep's own waiting oil types, so no screen may keep its own
// module-level copy across a logout. Every cached reader goes through client/public/js/potentialCatalogue.js (per user, dropped on
// logout); only Settings (always fresh) and the Opportunities report (one copy per screen visit) call the API directly.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = new URL("../../client/public/js/", import.meta.url).pathname;
const ALLOWED = new Set(["api.js", "potentialCatalogue.js", "views/potentialLinesAdmin.js", "views/opportunitiesReport.js"]);
const files = (dir) => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : f.endsWith(".js") ? [join(dir, f)] : []));

test("the oil-type list is read through the per-user potentialCatalogue.js only", () => {
  const callers = files(root)
    .filter((f) => readFileSync(f, "utf8").includes("getPotentialLines("))
    .map((f) => relative(root, f))
    .filter((f) => !ALLOWED.has(f));
  assert.deepEqual(callers, []);
});
