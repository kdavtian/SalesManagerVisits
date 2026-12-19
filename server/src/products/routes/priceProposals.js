// Price proposals (docs/data-simplification-plan.md step B6). Rules: ../priceProposals.js. Waiting proposals are listed and shown with the
// other requests (GET /api/requests, kind price_proposal: system/requests); this router proposes and decides.
//   GET  /product/:productId   the proposal waiting for a product, or null (proposers)
//   POST /                     { product_id, unit_price_amd, bronze_price_amd?, silver_price_amd?, gold_price_amd?, retail_price_amd?, note?,
//                              confirm_below_net_cost? } everybody who can open the cost calculator (canProposePrices) -> 201 { id, superseded,
//                              applied }; an approver's own proposal is approved at once ("approvers don't ask", owner 2026-11-19)
//   POST /:id/approve          { confirm_below_net_cost? } the CEO and admin (canApprovePriceProposals)
//   POST /:id/reject           { reason } the CEO and admin
import { Router } from "express";
import { requireAuth } from "../../middleware/auth.js";
import { canApprovePriceProposals, canProposePrices } from "../../shared/roles.js";
import { ProposalError, approveProposal, createProposal, pendingProposalFor, rejectProposal } from "../priceProposals.js";
import { notifyApproversOf, notifyDecisionOf } from "../../system/requests/notify.js";
import { queueSyncNotice } from "../../erp/syncNotifier.js";
import { mirrorProductsToPlatform } from "../../erp/platformMirror.js";

export const priceProposalsRouter = Router();
priceProposalsRouter.use(requireAuth);

const isId = (v) => /^\d{1,9}$/.test(String(v ?? ""));
const proposer = (req, res, next) => (canProposePrices(req.user.role) ? next() : res.status(403).json({ error: "Not allowed" }));
const approver = (req, res, next) => (canApprovePriceProposals(req.user.role) ? next() : res.status(403).json({ error: "Not allowed" }));
const failed = (res, err) => (err instanceof ProposalError ? res.status(err.status).json({ error: err.message, code: err.code, ...err.extra }) : null);

priceProposalsRouter.get("/product/:productId", proposer, async (req, res) => {
  if (!isId(req.params.productId)) return res.status(400).json({ error: "Bad product" });
  res.json({ pending: await pendingProposalFor(Number(req.params.productId)) });
});

// After an approval is saved: the sales team's "prices changed" line (the same one the Excel sync sends, erp/syncNotifier.js), and the
// website's catalogue.
function afterApproval(result) {
  if (result.changed > 0) {
    queueSyncNotice({ type: "price_changed", roles: ["sales_manager", "sales_director"], text: `${result.product_label}՝ գինը փոխվել է`, url: "/#/pricelist", title: "Գները թարմացվել են", order: 2 });
    mirrorProductsToPlatform();
  }
}

priceProposalsRouter.post("/", proposer, async (req, res) => {
  if (!isId(req.body?.product_id)) return res.status(400).json({ error: "product_id is required", code: "bad_product" });
  try {
    const applyNow = canApprovePriceProposals(req.user.role);
    const result = await createProposal(Number(req.body.product_id), req.body, { userId: req.user.id, applyNow, confirmBelowNetCost: req.body?.confirm_below_net_cost === true });
    if (result.applied) afterApproval(result.applied);
    // anyone else's: the CEO and admin are asked
    else await notifyApproversOf("price_proposal", result.id);
    res.status(201).json({ ...result, applied: Boolean(result.applied), changed: result.applied?.changed ?? 0 });
  } catch (err) {
    if (!failed(res, err)) throw err;
  }
});

priceProposalsRouter.post("/:id/approve", approver, async (req, res) => {
  if (!isId(req.params.id)) return res.status(400).json({ error: "Bad proposal" });
  try {
    const result = await approveProposal(Number(req.params.id), { userId: req.user.id, confirmBelowNetCost: req.body?.confirm_below_net_cost === true });
    await notifyDecisionOf("price_proposal", result.id, { deciderId: req.user.id, approved: true });
    afterApproval(result);
    res.json(result);
  } catch (err) {
    if (!failed(res, err)) throw err;
  }
});

priceProposalsRouter.post("/:id/reject", approver, async (req, res) => {
  if (!isId(req.params.id)) return res.status(400).json({ error: "Bad proposal" });
  try {
    const result = await rejectProposal(Number(req.params.id), { userId: req.user.id, reason: req.body?.reason });
    await notifyDecisionOf("price_proposal", result.id, { deciderId: req.user.id, approved: false, reason: result.decision_reason });
    res.json(result);
  } catch (err) {
    if (!failed(res, err)) throw err;
  }
});
