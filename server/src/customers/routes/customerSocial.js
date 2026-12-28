import { Router } from "express";
import { pool } from "../../db/pool.js";
import { requireAuth } from "../../middleware/auth.js";
import { seesAllActivity } from "../../shared/roles.js";
import { mayReachCustomerRow, accessScope } from "../customerAccess.js";
import { ownsRow } from "../ownerRules.js";

export const customerSocialRouter = Router();
customerSocialRouter.use(requireAuth);

function cleanInstagram(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  let candidate = raw.replace(/^@/, "");
  try {
    if (/^https?:\/\//i.test(candidate)) {
      const url = new URL(candidate);
      if (!/(^|\.)instagram\.com$/i.test(url.hostname)) throw new Error("Invalid Instagram URL");
      candidate = url.pathname.split("/").filter(Boolean)[0] || "";
    }
  } catch {
    throw Object.assign(new Error("Enter a valid Instagram username or profile URL"), { status: 400 });
  }
  if (!/^[A-Za-z0-9._]{1,30}$/.test(candidate)) {
    throw Object.assign(new Error("Enter a valid Instagram username"), { status: 400 });
  }
  return candidate;
}

function cleanFacebook(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  if (!/^https?:\/\//i.test(raw)) {
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(raw.replace(/^@/, ""))) {
      throw Object.assign(new Error("Enter a valid Facebook username or profile URL"), { status: 400 });
    }
    return `https://www.facebook.com/${raw.replace(/^@/, "")}`;
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw Object.assign(new Error("Enter a valid Facebook profile URL"), { status: 400 });
  }
  if (!/(^|\.)facebook\.com$/i.test(url.hostname)) {
    throw Object.assign(new Error("Facebook profile must use facebook.com"), { status: 400 });
  }
  url.protocol = "https:";
  url.hostname = "www.facebook.com";
  url.hash = "";
  return url.toString().slice(0, 300);
}

// Email/website are informational contact details, not verified addresses --
// a loose shape check is enough to catch a typo without rejecting the many
// legitimate-but-unusual things people paste in here.
function cleanEmail(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  if (!/^[^\s@]+@[^\s@.]+\.[^\s@]+$/.test(raw)) {
    throw Object.assign(new Error("Enter a valid email address"), { status: 400 });
  }
  return raw.slice(0, 200);
}

function cleanWebsite(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  // A bare domain ("example.am") is what people actually type, so accept it
  // and store the https:// form the link needs to open correctly.
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  let url;
  try {
    url = new URL(withScheme);
  } catch {
    throw Object.assign(new Error("Enter a valid website address"), { status: 400 });
  }
  if (!/^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(url.hostname)) {
    throw Object.assign(new Error("Enter a valid website address"), { status: 400 });
  }
  return url.toString().slice(0, 300);
}

async function loadCustomer(id) {
  const { rows } = await pool.query(
    "SELECT id, created_by, assigned_manager_id, sales_channel, checkin_for_all, instagram_username, facebook_url, email, website FROM customers WHERE id = $1",
    [id]
  );
  return rows[0];
}

// management and the customer's own rep (customerAccess.js); while owner_live is off also whoever made the card, as before D1c. Once it is
// on the channel alone decides: a rep who made a card that is now in someone else's channel no longer edits it (review 2026-12-24).
async function canEditSocial(user, customer) {
  if (seesAllActivity(user.role)) return true;
  const scope = await accessScope(user);
  if (scope.live) return ownsRow(scope, customer);
  return customer.created_by === user.id || ownsRow(scope, customer);
}

customerSocialRouter.get("/:id", async (req, res) => {
  const customer = await loadCustomer(req.params.id);
  // a rep reads only a customer he reaches (customerAccess.js); someone else's answers 404, like the card
  if (!customer || !(await mayReachCustomerRow(req.user, customer))) return res.status(404).json({ error: "Customer not found" });
  res.json({
    instagram_username: customer.instagram_username,
    facebook_url: customer.facebook_url,
    email: customer.email,
    website: customer.website,
    can_edit: await canEditSocial(req.user, customer),
  });
});

customerSocialRouter.patch("/:id", async (req, res) => {
  const customer = await loadCustomer(req.params.id);
  if (!customer) return res.status(404).json({ error: "Customer not found" });
  // owner_live on: a customer the rep does not reach does not exist for him (404, like the GET and the card)
  if ((await accessScope(req.user)).live && !(await mayReachCustomerRow(req.user, customer))) return res.status(404).json({ error: "Customer not found" });
  if (!(await canEditSocial(req.user, customer))) {
    return res.status(403).json({ error: "Not allowed to edit this customer's social profiles" });
  }

  let instagramUsername;
  let facebookUrl;
  let email;
  let website;
  try {
    instagramUsername = cleanInstagram(req.body?.instagram);
    facebookUrl = cleanFacebook(req.body?.facebook);
    email = cleanEmail(req.body?.email);
    website = cleanWebsite(req.body?.website);
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }

  const { rows } = await pool.query(
    `UPDATE customers
     SET instagram_username = $1, facebook_url = $2, email = $3, website = $4
     WHERE id = $5
     RETURNING instagram_username, facebook_url, email, website`,
    [instagramUsername, facebookUrl, email, website, req.params.id]
  );
  res.json({ ...rows[0], can_edit: true });
});
