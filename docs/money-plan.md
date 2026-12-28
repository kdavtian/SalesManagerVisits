# Money module plan (owner, 2026-12-28)

Audit of 2026-12-28: handing cash from person to person is right (approve / return, cards, desks). Not right: Cashflow does not follow the cash
(a payment enters it only when the office approves, on the cash box of the customer's sales direction, and a hand-over moves nothing between
desks); cash expenses never reach Cashflow and left no trace; Excel marks outlived the Excel; eight places for one job.

Owner's decisions: **1a** a payment is recorded by hand at any time, and by itself when the office approves its cash. **2b** the accountant, the
CEO and admin record and unrecord at any time, any age. **3b** a recorded payment counts for pay on collected money at once, also while the rep
still holds the cash. **4b** desks are right from 1 December 2026: December is repaired. **5a** the audit library: admin and the CEO.
**6a** three pages: Payments, Recording (Հաշվառում), Cashflow.

One step per PR; tick the box and add a line when it merges.

- [x] **M1** Audit library: `audit_log` (migration 277; the database refuses changes), sign-ins, people, settings, deletions, downloads, cash
      expenses; read together with the existing histories (`system/auditLibrary.js`), Settings > Administration > Audit.
- [x] **M2** Record / unrecord: a recorded payment stands in Cashflow on its HOLDER's desk; an approved hand-over of recorded money moves it from
      desk to desk; unrecording warns with what changes, asks for a reason; "Recorded / Not recorded" instead of the Excel mark.
- [x] **M3** December repaired: the rows of payments made since 1 December go to the right desks with their moves; a preview first, one button.
- [x] **M4** Cash expenses in Cashflow, from the desk of the person who paid.
- [x] **M5** Three pages: hand-overs, expenses and the menu page into Payments; orders, payments and expenses to record on one "Recording" page;
      Bank & cash desks into Cashflow. Pictures to the owner before merging.
- [ ] **M6** Signatures of both sides and the PDF of a hand-over in Documents, by receiver and period (after the owner's real test).

## Done

- 2026-12-28 M1 audit library (1.717.0, migration 277, #855)
- 2026-12-28 M2 record / unrecord, desks follow the cash (1.719.0, migration 278, #857)
- 2026-12-28 M3 December's desks: preview and one button (1.722.0, #859)
- 2026-12-28 M4 cash expenses in Cashflow (1.724.0, migration 280, #861)
- 2026-12-28 M5 three money pages: Payments, Recording, Cashflow; no Excel leftovers (1.725.0, #864)
