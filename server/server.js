require("dotenv").config();
const express = require("express");
const path = require("path");
const session = require("express-session");

const authRouter = require("./routes/auth");
const settingsRouter = require("./routes/settings");
const tasksRouter = require("./routes/tasks");
const inventoryRouter = require("./routes/inventory");
const objectIdRouter = require("./routes/objectId");
const offboardingRouter = require("./routes/offboarding");
const hrRouter = require("./routes/hr");
const externalRouter = require("./routes/external");
const requireAuth = require("./middleware/requireAuth");
const requireApiClient = require("./middleware/requireApiClient");
const { requireMainAccess, requireProgressAccess, requireHrAccess } = require("./middleware/requireAuth");
const { startInventoryAssignWorker, processPendingAssignTasks } = require("./services/inventoryAssignWorker");
const { startReminderWorker, processDueReminders } = require("./services/reminderWorker");
const { startObjectIdLookupWorker, processPendingLookups } = require("./services/objectIdLookupWorker");
const { startPtoPersonWorker, processPtoPersonJobs } = require("./services/ptoPersonWorker");
const ptoPersonRouter = require("./routes/ptoPerson");
const {
  startProcurementWorker,
  pollOpenOrders,
  isEnabled: isProcurementEnabled
} = require("./services/procurement.service");
const csrfProtection = require("./middleware/csrfProtection");
const { getTasksByType, toPublicTask } = require("./services/taskStore");

const { initSettings } = require("./services/settingsService");

// Creates server/db/settings.json from the old .env keys on first start; fails fast if it is unreadable
initSettings();

const app = express();
const port = Number(process.env.PORT || 3000);

app.use(express.json({ limit: "1mb" }));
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

// Every state-changing route needs a same-origin JSON request
app.use(csrfProtection);



app.get("/health", (req, res) => {
  res.json({ ok: true, timestamp: new Date().toISOString() });
});

app.use("/auth", authRouter);
app.use("/settings", requireAuth, requireMainAccess, settingsRouter);
app.use("/tasks", requireAuth, requireMainAccess, tasksRouter);
app.use("/inventory", requireAuth, requireMainAccess, inventoryRouter);
app.use("/object-id", requireAuth, requireMainAccess, objectIdRouter);
app.use("/pto-person", requireAuth, requireMainAccess, ptoPersonRouter);
app.use("/offboarding", requireAuth, requireMainAccess, offboardingRouter);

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

// Page config: role + whether equipment orders are shown (only with PTO Procurement on;
// statuses come from Workflow via task.procurementOrders, there is no manual status anymore)
app.get("/progress/user-role", requireAuth, requireProgressAccess, (req, res) => {
  const role = String(req.user?.role || "").trim().toLowerCase();
  res.json({ ok: true, role: role || "spectator", procurementEnabled: isProcurementEnabled() });
});

app.get("/progress/tasks", requireAuth, requireProgressAccess, (req, res) => {
  res.json(getTasksByType("onboarding"));
});

app.use(express.static(path.join(__dirname, "..", "public")));

app.listen(port, () => {
  console.log(`[server] Running on http://localhost:${port}`);
  startInventoryAssignWorker();
  processPendingAssignTasks().catch((error) => {
    console.error("[inventory-worker] startup run failed", error.message);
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
  startPtoPersonWorker();
  processPtoPersonJobs().catch((error) => {
    console.error("[pto-user] startup run failed", error.message);
  });
});
