const express = require("express");
const { getSettingsForUi, updateSettings } = require("../services/settingsService");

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

module.exports = router;
