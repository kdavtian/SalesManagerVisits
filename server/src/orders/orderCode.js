// The order code (moved out of routes/orders.js, docs/architecture-roadmap.md, step 6): a new order and a return's replacement order
// (returnReplacement.js) take their code from here.

// YYMMDD + a 2-digit daily sequence, e.g. the 1st order on 2026-05-30 is
// "26053001" and the 27th on 2026-07-18 is "26071827".
export function formatOrderCode(date, seq) {
  const yy = String(date.getFullYear()).slice(-2);
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${yy}${mm}${dd}${String(seq).padStart(2, "0")}`;
}

// Atomically claims the next sequence number for today within the given
// transaction -- the upsert prevents two orders placed in the same instant
// from racing to the same seq.
export async function nextOrderCode(client) {
  // Stamp the code from the same row (and thus the same clock) that claimed
  // the sequence number, rather than the app server's own `new Date()` --
  // if the app container and the DB ever disagree on timezone, those two
  // clocks can land on different calendar days near midnight, producing a
  // code whose date doesn't match the counter it was actually assigned from.
  // The day is the YEREVAN calendar day (the DB session runs in UTC: with CURRENT_DATE an order placed between 00:00 and
  // 04:00 Yerevan time got yesterday's date in its code).
  const { rows } = await client.query(
    `INSERT INTO daily_order_seq (day, seq) VALUES ((now() AT TIME ZONE 'Asia/Yerevan')::date, 1)
     ON CONFLICT (day) DO UPDATE SET seq = daily_order_seq.seq + 1
     RETURNING seq, day`
  );
  return formatOrderCode(rows[0].day, rows[0].seq);
}
