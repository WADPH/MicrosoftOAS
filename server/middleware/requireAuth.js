const { resolveUserAccess } = require("../services/auth");

function requireAuth(req, res, next) {
  if (!req.session?.user) {
    console.warn("[auth] Unauthorized access attempt");
    return res.status(401).json({ error: "Unauthorized" });
  }

  // Access lists are editable in Settings, so the role is re-resolved on every request:
  // removing or changing someone takes effect immediately, not at their next login.
  let access;
  try {
    access = resolveUserAccess(req.session.user, { quiet: true });
  } catch (error) {
    console.error("[auth] Failed to resolve access", error.message);
    return res.status(500).json({ error: "Failed to load access settings" });
  }
  if (!access.allowed) {
    console.warn(`[auth] Access revoked for ${req.session.user.email}, ending session`);
    return req.session.destroy(() => res.status(401).json({ error: "Unauthorized" }));
  }
  if (req.session.user.role !== access.role) {
    req.session.user = { ...req.session.user, role: access.role };
  }

  req.user = req.session.user;
  next();
}

function requireMainAccess(req, res, next) {
  if (!req.user || req.user.role !== "admin") {
    return res.status(403).send("Forbidden");
  }
  next();
}

function requireProgressAccess(req, res, next) {
  const role = String(req.user?.role || "");
  if (role !== "admin" && role !== "spectator" && role !== "hr") {
    return res.status(403).send("Forbidden");
  }
  next();
}

function requireProgressEditAccess(req, res, next) {
  if (!req.user || req.user.role !== "admin") {
    return res.status(403).json({ error: "Forbidden - only admins can edit asset statuses" });
  }
  next();
}

function requireHrAccess(req, res, next) {
  const role = String(req.user?.role || "");
  if (role !== "admin" && role !== "hr") {
    return res.status(403).send("Forbidden");
  }
  next();
}

module.exports = requireAuth;
module.exports.requireMainAccess = requireMainAccess;
module.exports.requireProgressAccess = requireProgressAccess;
module.exports.requireProgressEditAccess = requireProgressEditAccess;
module.exports.requireHrAccess = requireHrAccess;
