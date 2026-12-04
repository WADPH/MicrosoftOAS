require("dotenv").config();
const express = require("express");
const path = require("path");
const session = require("express-session");

const authRouter = require("./routes/auth");
const settingsRouter = require("./routes/settings");
const tasksRouter = require("./routes/tasks");
const snipeitRouter = require("./routes/snipeit");
const objectIdRouter = require("./routes/objectId");
const offboardingRouter = require("./routes/offboarding");
const webhookRouter = require("./routes/webhook");
const hrRouter = require("./routes/hr");
const externalRouter = require("./routes/external");
const requireAuth = require("./middleware/requireAuth");
const requireApiClient = require("./middleware/requireApiClient");
const { requireMainAccess, requireProgressAccess, requireProgressEditAccess, requireHrAccess } = require("./middleware/requireAuth");
const { startSnipeitAssignWorker, processPendingAssignTasks } = require("./services/snipeitAssignWorker");
const { startReminderWorker, processDueReminders } = require("./services/reminderWorker");
const { startObjectIdLookupWorker, processPendingLookups } = require("./services/objectIdLookupWorker");
const { startProcurementWorker, pollOpenOrders } = require("./services/procurement.service");
const csrfProtection = require("./middleware/csrfProtection");
const { getTasksByType, toPublicTask } = require("./services/taskStore");
const {
  getTaskAssetStatuses,
  getAssetStatusesForTasks,
  getAssetStatus,
  setAssetStatus,
  toggleAssetStatus
} = require("./services/assetStatusStore");

const { initSettings } = require("./services/settingsService");

// Creates server/db/settings.json from the old .env keys on first start; fails fast if it is unreadable
initSettings();

const app = express();
const port = Number(process.env.PORT || 3000);

app.use(
  express.json({
    limit: "1mb",
    verify: (req, res, buf) => {
      req.rawBody = buf;
    }
  })
);
// No express.urlencoded: the app only accepts JSON, which also blocks cross-site form posts (CSRF).

// Never send temporary passwords to the browser: every task object in any JSON response
// is replaced with its public view (userTempPass removed, hasCustomPassword flag added).
app.set("json replacer", (key, value) => {
  if (value && typeof value === "object" && !Array.isArray(value) && Object.prototype.hasOwnProperty.call(value, "userTempPass")) {
    return toPublicTask(value);
  }
  return value;
});

// Service-to-service API (API key, no session) - mounted before the session middleware
app.use("/api/external", requireApiClient, externalRouter);

app.use(
  session({
    secret: process.env.SESSION_SECRET || "dev-secret-key-change-in-production",
    resave: false,
    saveUninitialized: true,
    cookie: {
      httpOnly: true,
      // "lax" (not "strict") so the session survives the top-level redirect back from Microsoft login
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      maxAge: 24 * 60 * 60 * 1000
    }
  })
);

// Webhooks (HMAC-signed, no session) are exempt; every other state-changing route needs a same-origin JSON request
app.use((req, res, next) => (req.path.startsWith("/webhook") ? next() : csrfProtection(req, res, next)));



app.get("/health", (req, res) => {
  res.json({ ok: true, timestamp: new Date().toISOString() });
});

app.use("/auth", authRouter);
app.use("/settings", requireAuth, requireMainAccess, settingsRouter);
app.use("/tasks", requireAuth, requireMainAccess, tasksRouter);
app.use("/snipeit", requireAuth, requireMainAccess, snipeitRouter);
app.use("/object-id", requireAuth, requireMainAccess, objectIdRouter);
app.use("/offboarding", requireAuth, requireMainAccess, offboardingRouter);
app.use("/webhook", webhookRouter);

app.get("/hr", (req, res) => {
  const role = req.session?.user?.role;
  if (!req.session?.user || (role !== "hr" && role !== "admin")) {
    return res.redirect("/");
  }
  res.sendFile(path.join(__dirname, "views", "hr.html"));
});
app.use("/hr", requireAuth, requireHrAccess, hrRouter);

app.get("/", (req, res) => {
  const role = req.session?.user?.role;
  if (role === "spectator") {
    return res.redirect("/progress");
  }
  if (role === "hr") {
    return res.redirect("/hr");
  }
  res.sendFile(path.join(__dirname, "..", "public", "index.html"));
});

app.get("/progress", requireAuth, requireProgressAccess, (req, res) => {
  res.sendFile(path.join(__dirname, "views", "progress.html"));
});

app.get("/progress/user-role", requireAuth, requireProgressAccess, (req, res) => {
  const role = String(req.user?.role || "").trim().toLowerCase();
  res.json({ ok: true, role: role || "spectator" });
});

app.get("/progress/tasks", requireAuth, requireProgressAccess, (req, res) => {
  res.json(getTasksByType("onboarding"));
});

// Asset status endpoints - read access for both admin and spectator
// Batch: statuses for every onboarding task in one request (one store read)
app.get("/progress/assets/statuses", requireAuth, requireProgressAccess, (req, res) => {
  const taskIds = getTasksByType("onboarding").map((task) => String(task?.id || "").trim());
  res.json({ ok: true, statuses: getAssetStatusesForTasks(taskIds) });
});

app.get("/progress/assets/:taskId/statuses", requireAuth, requireProgressAccess, (req, res) => {
  const taskId = String(req.params.taskId || "").trim();
  if (!taskId) {
    return res.status(400).json({ ok: false, error: "Missing taskId" });
  }
  const statuses = getTaskAssetStatuses(taskId);
  res.json({ ok: true, statuses });
});

app.get("/progress/assets/:taskId/:assetName/status", requireAuth, requireProgressAccess, (req, res) => {
  const taskId = String(req.params.taskId || "").trim();
  const assetName = String(req.params.assetName || "").trim();
  
  if (!taskId || !assetName) {
    return res.status(400).json({ ok: false, error: "Missing taskId or assetName" });
  }

  const status = getAssetStatus(taskId, assetName);
  res.json({ ok: true, status });
});

// Asset status modification endpoints - write access only for admin
app.put("/progress/assets/:taskId/:assetName/status", requireAuth, requireProgressEditAccess, (req, res) => {
  const taskId = String(req.params.taskId || "").trim();
  const assetName = String(req.params.assetName || "").trim();
  const { status } = req.body || {};

  if (!taskId || !assetName || !status) {
    return res.status(400).json({ ok: false, error: "Missing taskId, assetName, or status" });
  }

  try {
    const newStatus = setAssetStatus(taskId, assetName, status);
    res.json({ ok: true, status: newStatus });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  }
});

app.post("/progress/assets/:taskId/:assetName/toggle", requireAuth, requireProgressEditAccess, (req, res) => {
  const taskId = String(req.params.taskId || "").trim();
  const assetName = String(req.params.assetName || "").trim();

  if (!taskId || !assetName) {
    return res.status(400).json({ ok: false, error: "Missing taskId or assetName" });
  }

  try {
    const newStatus = toggleAssetStatus(taskId, assetName);
    res.json({ ok: true, status: newStatus });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  }
});

app.use(express.static(path.join(__dirname, "..", "public")));

app.listen(port, () => {
  console.log(`[server] Running on http://localhost:${port}`);
  startSnipeitAssignWorker();
  processPendingAssignTasks().catch((error) => {
    console.error("[snipeit-worker] startup run failed", error.message);
  });
  startReminderWorker();
  processDueReminders().catch((error) => {
    console.error("[reminder-worker] startup run failed", error.message);
  });
  startObjectIdLookupWorker();
  processPendingLookups().catch((error) => {
    console.error("[object-id-worker] startup run failed", error.message);
  });
  startProcurementWorker();
  pollOpenOrders().catch((error) => {
    console.error("[procurement-worker] startup run failed", error.message);
  });
});
