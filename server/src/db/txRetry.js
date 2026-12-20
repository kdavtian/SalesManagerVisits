// A transaction that lost a deadlock (40P01) or a serialization race (40001) is rolled back whole by Postgres: nothing of it is saved, so
// running it again once is safe and the person never sees a 500 for a race they did not cause (independent review of plan step C2: two
// purchases sharing products saved at the same moment). Only the transaction is repeated: what the caller does after it (a notification,
// a price alert) runs once, with the result of the attempt that committed.
export const RETRYABLE_TX_CODES = Object.freeze(["40P01", "40001"]);
export const isRetryableTxError = (err) => RETRYABLE_TX_CODES.includes(err?.code);

/** Runs attempt() (one whole transaction: BEGIN ... COMMIT / ROLLBACK inside) and once more if it lost a deadlock. */
export async function withTxRetry(attempt, { tries = 2 } = {}) {
  for (let n = 1; ; n++) {
    try {
      return await attempt(n);
    } catch (err) {
      if (n >= tries || !isRetryableTxError(err)) throw err;
    }
  }
}

// A lock wait that ran past its lock_timeout (55P03 lock_not_available). 57014 (query_canceled) is NOT mapped: it is also a statement
// timeout, which is not "busy" (a lock timeout raises 55P03, never 57014).
export const isLockTimeout = (err) => err?.code === "55P03";
