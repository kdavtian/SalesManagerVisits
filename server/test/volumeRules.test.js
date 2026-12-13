// The volume potential sheet's rules (client/public/js/shared/volumeRules.js; owner, 2026-12-13): 26 working days, the oil estimate from the
// cars by vehicle type, litres <-> % of the total, and the old services mapped to the new eight.
import test from "node:test";
import assert from "node:assert/strict";
import {
  WORKING_DAYS_PER_MONTH,
  SERVICE_KEYS,
  VEHICLES,
  VEHICLE_TYPES,
  normalizeVehicles,
  withOldVehicleKeys,
  carsPerMonthFromDay,
  litresPerMonthFromDay,
  perDayFromMonth,
  litresPerCar,
  estimateMonthlyOil,
  shareOfTotal,
  litresFromShare,
  normalizeServices,
  MAX_LITRES,
  MAX_CARS_MONTH,
} from "../src/shared/volumeRules.js";

test("a month is 26 working days (Mon-Sat): a day's number fills the month's and back", () => {
  assert.equal(WORKING_DAYS_PER_MONTH, 26);
  assert.equal(carsPerMonthFromDay(4), 104);
  assert.equal(carsPerMonthFromDay("4.5"), 117, "whole cars a month");
  assert.equal(perDayFromMonth(100), 3.8);
  assert.equal(perDayFromMonth(104), 4);
  assert.equal(litresPerMonthFromDay(20), 520);
  assert.equal(litresPerMonthFromDay(2.5), 65);
  for (const blank of ["", null, undefined, "abc", -1]) {
    assert.equal(carsPerMonthFromDay(blank), null, String(blank));
    assert.equal(perDayFromMonth(blank), null, String(blank));
  }
  assert.equal(perDayFromMonth(0), 0);
});

test("litres a car: passenger alone 5 L, several types their average, none 5 L; origins do not count", () => {
  assert.equal(litresPerCar([]), 5);
  assert.equal(litresPerCar(["passenger"]), 5);
  assert.equal(litresPerCar(["passenger", "european", "asian"]), 5, "origins are not types");
  assert.equal(litresPerCar(["light_commercial"]), 6);
  assert.equal(litresPerCar(["trucks"]), 25);
  assert.equal(litresPerCar(["tractors"]), 15);
  assert.equal(litresPerCar(["construction"]), 15);
  assert.equal(litresPerCar(["motorcycles"]), 1);
  assert.equal(litresPerCar(["passenger", "light_commercial"]), 5.25, "(4.5 + 6) / 2");
  assert.equal(litresPerCar(["passenger", "trucks", "motorcycles"]), (4.5 + 25 + 1) / 3);
  assert.equal(litresPerCar(["evs"]), 5, "EV is an origin chip: no type chosen");
});

test("the oil estimate: owner's example 4 cars a day of passenger cars = 20 L a day; no cars = no estimate", () => {
  const month = estimateMonthlyOil(carsPerMonthFromDay(4), ["passenger"]);
  assert.equal(month, 520);
  assert.equal(perDayFromMonth(month), 20);
  assert.equal(estimateMonthlyOil(100, ["passenger", "light_commercial"]), 525);
  assert.equal(estimateMonthlyOil(26, []), 130);
  assert.equal(estimateMonthlyOil(null, ["trucks"]), null);
  assert.equal(estimateMonthlyOil(0, ["trucks"]), null);
  // never above what a save accepts (the most cars x truck litres would be 2.5 million)
  assert.equal(estimateMonthlyOil(MAX_CARS_MONTH, ["trucks"]), MAX_LITRES);
  assert.equal(MAX_LITRES, 1000000);
});

test("an oil type's litres <-> % of the total", () => {
  assert.equal(shareOfTotal(130, 520), 25);
  assert.equal(litresFromShare(25, 520), 130);
  assert.equal(litresFromShare(33, 100), 33);
  assert.equal(shareOfTotal(10, 0), null, "no total: no %");
  assert.equal(litresFromShare(50, null), null);
  assert.equal(shareOfTotal("", 100), null);
});

test("services: the owner's eight in order; old ones mapped, removed ones and 'does not do' dropped, unknown reported", () => {
  assert.deepEqual(SERVICE_KEYS, ["engine_oil", "gear_oil", "ev_service", "battery", "filter_service", "engine_repair", "gearbox_repair", "chassis_repair"]);
  assert.ok(!VEHICLES.includes("hybrids"));
  const r = normalizeServices({
    cvt: { does: true, buys: true },
    engine_oil: { does: true },
    gear_manual: { does: true },
    ev_thermal: { does: true, machine: true },
    tyres: { does: true },
    battery: { does: false },
    flying: { does: true },
  });
  assert.deepEqual(r.services, { engine_oil: { does: true }, gear_oil: { does: true }, ev_service: { does: true } });
  assert.deepEqual(Object.keys(r.services), ["engine_oil", "gear_oil", "ev_service"], "the sheet's order");
  assert.deepEqual(r.unknown, ["flying"]);
  assert.deepEqual(normalizeServices(null), { services: {}, unknown: [] });
  assert.deepEqual(normalizeServices(["engine_oil"]).services, {});
});

test("six vehicle types (owner, 2026-12-14): an old 'agri / construction' becomes tractors AND construction; hybrids dropped", () => {
  assert.deepEqual(VEHICLE_TYPES, ["motorcycles", "passenger", "light_commercial", "trucks", "tractors", "construction"]);
  assert.deepEqual(normalizeVehicles(["agri_construction", "passenger", "asian"]), ["passenger", "tractors", "construction", "asian"]);
  assert.deepEqual(normalizeVehicles(["hybrids", "trucks", "trucks"]), ["trucks"]);
  // the server's list for old phones carries the old key next to the new ones: the new ones are the truth (review of #784)
  assert.deepEqual(normalizeVehicles(["construction", "agri_construction"]), ["construction"]);
  assert.deepEqual(normalizeVehicles(withOldVehicleKeys(["passenger", "tractors"])), ["passenger", "tractors"]);
  assert.deepEqual(withOldVehicleKeys(["passenger", "tractors"]), ["passenger", "tractors", "agri_construction"]);
  assert.deepEqual(withOldVehicleKeys(["passenger"]), ["passenger"]);
  assert.deepEqual(normalizeVehicles(["boats", "passenger"]), ["passenger", "boats"], "unknown kept last so a save can refuse it");
  assert.deepEqual(normalizeVehicles(null), []);
});

test("splitting 'agri / construction' does not raise an old record's estimate: tractors + construction count as one type (review of #784)", () => {
  assert.equal(litresPerCar(["passenger", "tractors", "construction"]), (4.5 + 15) / 2);
  assert.equal(litresPerCar(normalizeVehicles(["passenger", "agri_construction"])), 9.75);
  assert.equal(litresPerCar(["construction"]), 15);
});
