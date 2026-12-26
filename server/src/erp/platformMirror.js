// The website's copy of the catalogue after a person changed products outside an Excel sync (an Excel sync switch turned on, "take
// Excel's value" on the differences screen): ONE push at a time. Every push sends the whole catalogue as it is at that moment, so thirty
// taps in a row must not start thirty overlapping pushes, of which an older snapshot could land last. While a push is running, further
// requests only mark "again", and exactly one more push runs when it ends: it reads the catalogue after every change made meanwhile.
import { syncProductsAndWholesaleCustomersToPlatform } from "./platformSync.js";

// run() starts `push` unless one is in flight; then it runs once more after that one ends (however many times run() was called).
// A failed push is reported to onError and does not stop the trailing run. Returns a promise that settles when nothing is left to do.
export function singleFlightWithTrailingRun(push, onError = () => {}) {
  let inFlight = null;
  let again = false;
  return function run() {
    if (inFlight) {
      again = true;
      return inFlight;
    }
    inFlight = (async () => {
      try {
        do {
          again = false;
          try {
            await push();
          } catch (err) {
            onError(err);
          }
        } while (again);
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  };
}

// Every push sends the products and the wholesale customers (with their live debt while the Excel is stopped, plan X3): the shape the
// website has always had. While stopped the daily job also pushes once (mirrorCustomersToPlatform), since no Excel sync triggers it any more.
const push = singleFlightWithTrailingRun(syncProductsAndWholesaleCustomersToPlatform, (err) => console.error("Platform sync failed:", err.message));

// Best effort, never blocks the caller's answer; not in the tests (no website there).
export function mirrorProductsToPlatform() {
  if (process.env.NODE_ENV === "test") return;
  push();
}

/** The daily push while the Excel is stopped (team/taskReminders.js): products and the wholesale customers with their live debt. */
export function mirrorCustomersToPlatform() {
  if (process.env.NODE_ENV === "test") return;
  push();
}
