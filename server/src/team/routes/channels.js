// The "Channels & reps" screen (plan D1b; owner decisions 2026-12-23; the store is ../channelArrange.js). Admin, CEO, sales director and
// the accountant (canArrangeChannels) on every route; a customer move before today only admin, CEO, sales director, with a reason.
//   GET    /api/channels                       the cards, the "Excel still uses OLD" warnings, the people a channel can be given to
//   GET    /api/channels/:id/customers         the channel's customers today (Move customers): { customers (first 3,000), total, limit }
//   POST   /api/channels/:id/rename            { code, name? }         the code changes everywhere the app keeps it
//   POST   /api/channels/:id/merge             { into_id, from?, reason? }   from: see move-customers
//   POST   /api/channels/:id/give              { staff_id, from, reason? }  the holder on that day ends the day before; a day before
//                                                                      today needs a reason (any arranger: Staff lets the accountant too);
//                                                                      no "from" = TOMORROW when somebody holds it today (owner 2026-12-28,
//                                                                      plan D1c3 (a): he keeps today's visits, plan and pay), else today
//   POST   /api/channels/:id/move-customers    { customer_ids | all: true, to_id, from?, reason? }   no "from" = TOMORROW when somebody
//                                                                      holds the channel today, else today (plan D1c4); today = at once;
//                                                                      tomorrow = planned: { planned: { id, from_date } }, applied after
//                                                                      midnight (../channelMovePlans.js, ../channelMovesDue.js)
//   DELETE /api/channels/moves/:id             cancel a planned move or merge (409 move_not_pending once applied)
//   PATCH  /api/channels/:id                   { active, confirm? }    close / reopen
//   DELETE /api/channels/:id                   only a channel nothing ever used
//   GET    /api/channels/owner-preview         admin, CEO (plan D1c): whose customers change rep when "owner by channel" goes on, and if it is on
//   POST   /api/channels/owner-live            admin, CEO: { on: true | false } switch it on / off (logged in sales_channel_changes);
//                                               on = 409 owner_live_not_ready until ownerRules.js OWNER_LIVE_READY (D1c4)
// A new channel is POST /api/sales-channels (the same route and checks as before); its rules stay in Settings > Admin > Sales directions.
import { Router } from "express";
import { requireAuth } from "../../middleware/auth.js";
import { pool, inTransaction } from "../../db/pool.js";
import { canArrangeChannels, canSwitchChannelOwner } from "../../shared/roles.js";
import { ownerLive, ownerPreview } from "../../customers/owner.js";
import { OWNER_LIVE_READY } from "../../customers/ownerRules.js";
import { yerevanToday } from "../../utils/yerevanDate.js";
import { customerMoveProblem, dayAfter, pastReasonProblem } from "../channelArrangeRules.js";
import { channelCards, channelCustomers, renameChannel, mergeChannel, giveChannel, moveCustomers, removeChannel, setChannelActive } from "../channelArrange.js";
import { defaultStartDay, cancelPlan } from "../channelMovePlans.js";
import { switchOwnerLive } from "../autoTaskHandover.js";

export const channelsRouter = Router();
channelsRouter.use(requireAuth);
channelsRouter.use((req, res, next) => (canArrangeChannels(req.user.role) ? next() : res.status(403).json({ error: "Not allowed" })));

// code -> [status, message]
const ERRORS = {
  not_found: [404, "Channel not found"],
  target_not_found: [400, "The other channel was not found"],
  target_inactive: [400, "The other channel is closed: reopen it first"],
  merge_self: [400, "A channel cannot be merged into itself"],
  same_channel: [400, "The customers are already in this channel"],
  channel_inactive: [400, "The channel is closed: reopen it first"],
  staff_not_found: [400, "Person not found"],
  staff_inactive: [400, "This person no longer works here"],
  customer_not_found: [400, "Customer not found"],
  not_in_channel: [409, "A customer is no longer in this channel: open the list again"],
  no_customers: [400, "Pick at least one customer"],
  code_invalid: [400, "The code must be 1-40 letters, digits, spaces, - or _, exactly as in the Excel"],
  code_reserved: [400, "This code is reserved"],
  code_exists: [409, "Another channel already has this code"],
  code_in_use: [409, "This text is already used by customers or rep periods that are not this channel's"],
  name_required: [400, "A name of 1-60 characters is required"],
  nothing: [400, "Nothing to change"],
  bad_date: [400, "Bad date"],
  future_date: [400, "Customers can move from tomorrow at the latest"],
  move_not_pending: [409, "This move is no longer waiting: it was applied, cancelled or replaced"],
  backdate_not_allowed: [403, "Only the admin, the CEO or the sales director can move customers from a day before today"],
  reason_required: [400, "Write why: a change from a day before today needs a reason"],
  already: [409, "This person already has this channel on these days"],
  one_rep_per_channel: [409, "One rep per channel: somebody else has this channel on these days. End their period first, then try again."],
  unknown_channel: [400, "Channel not found"],
  in_use: [409, "This channel was used, so it cannot be removed: close it instead"],
  has_customers: [409, "The channel still has customers: they keep it until moved"],
};
function send(res, out, okStatus = 200) {
  if (out?.error) {
    const [status, message] = ERRORS[out.error] ?? [400, out.error];
    const { error, synced: _s, ...extra } = out;
    return res.status(status).json({ error: message, code: error, ...extra });
  }
  const { synced: _s, ...body } = out ?? {};
  return res.status(okStatus).json(body);
}
const idOf = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n <= 2147483647 ? n : null;
};
// "from" missing = tomorrow when somebody holds the channel today, else today (channelMovePlans.js defaultStartDay)
const fromOf = async (body, channelId) => (body?.from === undefined || body?.from === null || body?.from === "" ? defaultStartDay(pool, channelId) : String(body.from));
// a move or a merge of customers: a day before today by right and reason, today, or tomorrow (planned)
function moveProblem(req, from) {
  const today = yerevanToday();
  return customerMoveProblem({ from, today, latest: dayAfter(today), role: req.user.role, reason: req.body?.reason });
}

channelsRouter.get("/", async (req, res) => {
  res.json(await channelCards(pool));
});

// ---- owner by channel (plan D1c, owner 2026-12-24): preview first, then switch on; admin and CEO only ----------------------------
channelsRouter.get("/owner-preview", async (req, res) => {
  if (!canSwitchChannelOwner(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const [live, preview] = await Promise.all([ownerLive(pool), ownerPreview(pool)]);
  res.json({ live, ready: OWNER_LIVE_READY, ...preview });
});

channelsRouter.post("/owner-live", async (req, res) => {
  if (!canSwitchChannelOwner(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  if (typeof req.body?.on !== "boolean") return res.status(400).json({ error: "on must be true or false", code: "bad_request" });
  // not before D1c2-D1c4 ship (ownerRules.js OWNER_LIVE_READY); switching OFF always works
  if (req.body.on && !OWNER_LIVE_READY) {
    return res.status(409).json({ error: "Owner by channel can be switched on after tasks, notifications and payments follow the channel rule", code: "owner_live_not_ready" });
  }
  const { live, changed } = await switchOwnerLive(req.body.on, req.user); // the open automatic tasks follow (../autoTaskHandover.js)
  res.json({ live, changed });
});

channelsRouter.delete("/moves/:id", async (req, res) => {
  const id = idOf(req.params.id);
  send(res, id ? await inTransaction((db) => cancelPlan(db, id, req.user)) : { error: "move_not_pending" });
});

channelsRouter.get("/:id/customers", async (req, res) => {
  const id = idOf(req.params.id);
  const out = id ? await channelCustomers(pool, id) : null;
  if (!out) return send(res, { error: "not_found" });
  res.json(out);
});

channelsRouter.post("/:id/rename", async (req, res) => {
  const id = idOf(req.params.id);
  if (!id) return send(res, { error: "not_found" });
  send(res, await renameChannel({ id, code: req.body?.code, name: req.body?.name, actor: req.user }));
});

channelsRouter.post("/:id/merge", async (req, res) => {
  const id = idOf(req.params.id);
  const intoId = idOf(req.body?.into_id);
  if (!id) return send(res, { error: "not_found" });
  if (!intoId) return send(res, { error: "target_not_found" });
  const from = await fromOf(req.body, id);
  const problem = moveProblem(req, from);
  if (problem) return send(res, { error: problem });
  send(res, await mergeChannel({ id, intoId, from, reason: req.body?.reason, actor: req.user }));
});

channelsRouter.post("/:id/give", async (req, res) => {
  const id = idOf(req.params.id);
  const staffId = idOf(req.body?.staff_id);
  if (!id) return send(res, { error: "not_found" });
  if (!staffId) return send(res, { error: "staff_not_found" });
  const from = await fromOf(req.body, id);
  const problem = pastReasonProblem(from, yerevanToday(), req.body?.reason);
  if (problem) return send(res, { error: problem });
  send(res, await giveChannel({ id, staffId, from, reason: req.body?.reason, actor: req.user }), 201);
});

channelsRouter.post("/:id/move-customers", async (req, res) => {
  const id = idOf(req.params.id);
  const toId = idOf(req.body?.to_id);
  if (!id) return send(res, { error: "not_found" });
  if (!toId) return send(res, { error: "target_not_found" });
  const all = req.body?.all === true;
  const list = all ? [] : Array.isArray(req.body?.customer_ids) ? req.body.customer_ids : [];
  if (!all && !list.length) return send(res, { error: "no_customers" });
  const customerIds = list.map(idOf);
  const bad = list.find((_, i) => customerIds[i] === null);
  if (bad !== undefined) return send(res, { error: "customer_not_found", customer_id: bad });
  const from = await fromOf(req.body, id);
  const problem = moveProblem(req, from);
  if (problem) return send(res, { error: problem });
  send(res, await moveCustomers({ id, customerIds, all, toId, from, reason: req.body?.reason, actor: req.user }));
});

channelsRouter.patch("/:id", async (req, res) => {
  const id = idOf(req.params.id);
  if (!id) return send(res, { error: "not_found" });
  if (typeof req.body?.active !== "boolean") return res.status(400).json({ error: "active must be true or false", code: "bad_request" });
  send(res, await setChannelActive({ id, active: req.body.active, confirm: req.body?.confirm === true, actor: req.user }));
});

channelsRouter.delete("/:id", async (req, res) => {
  const id = idOf(req.params.id);
  if (!id) return send(res, { error: "not_found" });
  send(res, await removeChannel({ id, actor: req.user }));
});
