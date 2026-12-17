// The differences sheet (client js/views/settings/excelDifferences.js) names every field with t("exl_f_<field>") and every switch with
// t("exs_<key>"): each field the server can list for each comparable switch (erp/excelDifferences.js COMPARABLE_FIELDS, built from the
// rules themselves) must have its label in both languages, or the sheet shows the raw key.
import test from "node:test";
import assert from "node:assert/strict";
import { COMPARABLE_FIELDS, COMPARABLE_KEYS } from "../src/erp/excelDifferences.js";
import { enCommon } from "../../client/public/js/i18n/en/common.js";
import { hyCommon } from "../../client/public/js/i18n/hy/common.js";
import { enSettings } from "../../client/public/js/i18n/en/settings.js";
import { hySettings } from "../../client/public/js/i18n/hy/settings.js";

const LANGS = { en: { ...enCommon, ...enSettings }, hy: { ...hyCommon, ...hySettings } };
const has = (strings, key) => typeof strings[key] === "string" && strings[key].trim() !== "";

test("every comparable switch lists its fields, and the registry covers exactly the comparable switches", () => {
  assert.deepEqual(Object.keys(COMPARABLE_FIELDS).sort(), [...COMPARABLE_KEYS].sort());
  for (const key of COMPARABLE_KEYS) assert.ok(COMPARABLE_FIELDS[key].length >= 1, key);
  assert.deepEqual(COMPARABLE_FIELDS.product_identity, ["name", "brand", "unit", "family"]);
});

test("every field and every switch of the differences sheet has a label in English and Armenian", () => {
  const missing = [];
  for (const [lang, strings] of Object.entries(LANGS)) {
    for (const key of COMPARABLE_KEYS) {
      if (!has(strings, `exs_${key}`)) missing.push(`${lang}: exs_${key}`);
      for (const field of COMPARABLE_FIELDS[key]) if (!has(strings, `exl_f_${field}`)) missing.push(`${lang}: exl_f_${field}`);
    }
    for (const k of ["exd_note", "exd_stock_note", "exd_legend", "exd_becomes", "exd_take", "exd_taking", "exd_empty", "exd_shown", "exd_refreshed", "exd_kg", "exs_differ", "load_more", "retry", "loading", "active", "inactive"]) {
      if (!has(strings, k)) missing.push(`${lang}: ${k}`);
    }
    // the values the sheet puts in words
    for (const tier of ["potential", "bronze", "silver", "gold", "competitor"]) if (!has(strings, `tier_${tier}`)) missing.push(`${lang}: tier_${tier}`);
  }
  assert.deepEqual(missing, []);
});
