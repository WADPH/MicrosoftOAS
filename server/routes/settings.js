const express = require("express");
const { getSettingsForUi, updateSettings } = require("../services/settingsService");
const { getItemTypes } = require("../services/procurement.service");
const { getPtoTenantKey } = require("../services/pto.service");
const { findUserInTenantByEmail } = require("../services/graph");

const router = express.Router();

function sendError(res, error, fallback) {
  const status = Number(error.status || 500);
  if (status >= 500) console.error("[settings]", error);
  return res.status(status).json({ ok: false, error: error.message || fallback });
}

// { revision, updatedAt, updatedBy, settings, environment }
router.get("/", (req, res) => {
  try {
    return res.json({ ok: true, ...getSettingsForUi() });
  } catch (error) {
    return sendError(res, error, "Failed to load settings");
  }
});

// Body: { revision, settings: { <section>: {...} } } - sections not sent are left unchanged
router.patch("/", (req, res) => {
  try {
    const body = req.body || {};
    const result = updateSettings(body.settings, {
      revision: body.revision,
      userEmail: String(req.user?.email || req.session?.user?.email || "").trim().toLowerCase()
    });
    return res.json({ ok: true, ...result });
  } catch (error) {
    return sendError(res, error, "Failed to update settings");
  }
});

// PTO Procurement: item keys Workflow accepts (GET /api/procurement/external/item-types)
router.get("/procurement/item-types", async (req, res) => {
  try {
    const items = await getItemTypes({ force: req.query.refresh === "1" });
    return res.json({ ok: true, items });
  } catch (error) {
    // never forward Workflow's 401/403: the browser would treat it as an expired session
    return res.status(502).json({ ok: false, error: `Could not load item types: ${error.message}` });
  }
});

// PTO Procurement: Entra object ID of a user in the PTO tenant, to fill requesterMicrosoftId
router.get("/procurement/microsoft-id", async (req, res) => {
  const email = String(req.query.email || "").trim().toLowerCase();
  if (!email.includes("@")) {
    return res.status(400).json({ ok: false, error: "email is required" });
  }
  try {
    const tenant = getPtoTenantKey();
    const user = await findUserInTenantByEmail(email, tenant);
    if (!user?.id) {
      return res.status(404).json({ ok: false, error: `${email} was not found in tenant ${tenant}` });
    }
    return res.json({ ok: true, email, tenant, microsoftId: String(user.id).toLowerCase() });
  } catch (error) {
    return res.status(502).json({ ok: false, error: `Lookup failed: ${error.message}` });
  }
});

module.exports = router;
