import jwt from "jsonwebtoken";
import { pool } from "../db/pool.js";
import { canDeleteOrEditDirectly, canViewTeamLocations, canManageProducts, canManageBonusChallenges } from "../shared/roles.js";
import { issueCsrfToken, clearCsrfToken } from "./csrf.js";
import { isPartnerAccount, partnerMayUse } from "../orders/appOrders.js";
import { applyRoleRedaction } from "./roleRedaction.js";

const COOKIE_NAME = "session";

export function issueSession(res, user) {
  const token = jwt.sign(
    { sub: user.id, tokenVersion: user.token_version },
    process.env.JWT_SECRET,
    { expiresIn: "30d" }
  );

  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 30 * 24 * 60 * 60 * 1000,
  });
  issueCsrfToken(res);
}

export function clearSession(res) {
  res.clearCookie(COOKIE_NAME);
  clearCsrfToken(res);
}

/** The cookie is a real session of ours (its signature; the person is checked by requireAuth). For the audit, which runs before it. */
export function hasValidSessionToken(req) {
  try {
    return !!jwt.verify(req.cookies?.[COOKIE_NAME] ?? "", process.env.JWT_SECRET);
  } catch {
    return false;
  }
}

// Re-checks the DB on every request (not just role/signature from the JWT)
// so a deleted account or a password reset takes effect immediately instead
// of the old cookie continuing to work for up to its 30-day expiry.
export async function requireAuth(req, res, next) {
  const token = req.cookies?.[COOKIE_NAME];
  if (!token) {
    return res.status(401).json({ error: "Not authenticated" });
  }

  let payload;
  try {
    payload = jwt.verify(token, process.env.JWT_SECRET);
  } catch {
    return res.status(401).json({ error: "Invalid or expired session" });
  }

  const { rows } = await pool.query(
    "SELECT id, name, role, position, token_version, last_seen_at, status FROM users WHERE id = $1",
    [payload.sub]
  );
  const user = rows[0];
  if (!user || user.status !== "active" || user.token_version !== payload.tokenVersion) {
    return res.status(401).json({ error: "Invalid or expired session" });
  }

  // name: notifications and stamps say who did it (tasks said "undefined" without it, 2026-12-27)
  req.user = { id: user.id, name: user.name, role: user.role, position: user.position };
  applyRoleRedaction(res, user.role);
  // A KAD OS install's account (partner_links) may use only the partner API (see appOrders.js), whatever its role would otherwise allow.
  if (!partnerMayUse(req) && (await isPartnerAccount(user.id))) {
    return res.status(403).json({ error: "This account is for KAD OS only", code: "partner_only" });
  }
  next();

  // Fire-and-forget, after next() so it never delays the actual response.
  // Throttled to once every 5 minutes per user -- every authenticated
  // request passes through here, so writing on literally every one of them
  // would mean a DB write per API call app-wide for no real benefit (the
  // "last seen" admins care about is "roughly when", not to the second).
  const staleForMs = 5 * 60 * 1000;
  if (!user.last_seen_at || Date.now() - new Date(user.last_seen_at).getTime() > staleForMs) {
    pool
      .query(
        `UPDATE users SET last_seen_at = now(), last_seen_app_version = $1, last_seen_user_agent = $2 WHERE id = $3`,
        [req.get("X-App-Version") || null, req.get("User-Agent") || null, user.id]
      )
      .catch((err) => console.error("last_seen update failed:", err));
  }
}

export function requireAdmin(req, res, next) {
  if (req.user?.role !== "admin") {
    return res.status(403).json({ error: "Admin access required" });
  }
  next();
}

// Direct customer edits/deletes are admin-only; every other role can only
// propose an edit request for admin to review.
export function requireDirectEditAccess(req, res, next) {
  if (!canDeleteOrEditDirectly(req.user?.role)) {
    return res.status(403).json({ error: "Only admins can apply this directly" });
  }
  next();
}

export function requireLocationViewer(req, res, next) {
  if (!canViewTeamLocations(req.user?.role)) {
    return res.status(403).json({ error: "Not allowed" });
  }
  next();
}

// Product/pricing management -- admin/ceo/accountant (see canManageProducts).
// Broader than requireAdmin: the CEO's own spec puts full pricing control
// in the accountant's hands day to day, not just admin's.
export function requireProductManager(req, res, next) {
  if (!canManageProducts(req.user?.role)) {
    return res.status(403).json({ error: "Not allowed" });
  }
  next();
}

// Bonus challenge template/round management -- admin/ceo (see
// canManageBonusChallenges).
export function requireBonusChallengeManager(req, res, next) {
  if (!canManageBonusChallenges(req.user?.role)) {
    return res.status(403).json({ error: "Not allowed" });
  }
  next();
}
