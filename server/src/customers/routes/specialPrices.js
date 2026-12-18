// Gold special prices: their history and the management review list (plan 1.2, owner 2026-11-29). Saving stays on
// PUT /api/customers/:id/product-prices (routes/customers.js); the rules and SQL are in customers/specialPrices.js.
import { Router } from "express";
import { requireAuth } from "../../middleware/auth.js";
import { canConfirmOrders, reviewsSpecialPrices, seesProductCosts } from "../../shared/roles.js";
import { specialPriceHistory, specialPricesToReview } from "../specialPrices.js";

export const specialPricesRouter = Router();
specialPricesRouter.use(requireAuth);

// The history of one Gold customer's special prices (?product_id= for one product). The people who set them see it (canConfirmOrders);
// the costs at the moment of each change only for the roles that see product costs.
specialPricesRouter.get("/history/:customerId", async (req, res) => {
  if (!canConfirmOrders(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const customerId = Number(req.params.customerId);
  if (!Number.isInteger(customerId)) return res.status(400).json({ error: "Invalid customer id" });
  const productId = req.query.product_id != null && req.query.product_id !== "" ? Number(req.query.product_id) : null;
  if (productId !== null && !Number.isInteger(productId)) return res.status(400).json({ error: "Invalid product id" });
  const rows = await specialPriceHistory(customerId, { productId });
  const costs = seesProductCosts(req.user.role);
  res.json(rows.map((r) => (costs ? r : { ...r, net_cost_amd: null, landing_cost_amd: null })));
});

// Special prices below net cost or above the current list price: admin, CEO, sales director (?customer_id= for one customer).
// ?no_cost=1 also lists the special prices whose product has no cost data at all (rows with no_cost_data true and no other flag; B2).
specialPricesRouter.get("/review", async (req, res) => {
  if (!reviewsSpecialPrices(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const customerId = req.query.customer_id != null && req.query.customer_id !== "" ? Number(req.query.customer_id) : null;
  if (customerId !== null && !Number.isInteger(customerId)) return res.status(400).json({ error: "Invalid customer id" });
  res.json(await specialPricesToReview({ customerId, withNoCost: req.query.no_cost === "1" }));
});
