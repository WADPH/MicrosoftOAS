const express = require("express");
const { buildCompanyMatchers, normalizeNamePart, splitName } = require("../parser");
const { listUsers } = require("../services/graph");
const { addTask, updateTaskById } = require("../services/taskStore");
const { buildOffboardingTaskPayload } = require("../services/offboardingPayload");
const { getTenantKeysFromEnv } = require("../services/tenantConfig");
const { isEnabled: isTeamsNotificationsEnabled, sendTeamsNotification } = require("../services/teamsNotify");
const { getTeamsDefaults, saveTeamsDefault } = require("../services/teamsDefaultsStore");
const { createOnboardingTicket, createOffboardingTicket } = require("../services/zammad.service");
const { createExecutionLogger } = require("../services/executionLog");
const { seedDefaultReminders } = require("../services/reminderWorker");
const { isEnabled: isPtoEnabled, getPositions: getPtoPositions } = require("../services/pto.service");
const { validatePtoFields } = require("../services/ptoFields");

const router = express.Router();

function findMatcherByKey(key) {
  const normalized = String(key || "").trim().toUpperCase();
  if (!normalized) return null;
  return buildCompanyMatchers().find((matcher) => matcher.key === normalized) || null;
}

function buildOnboardingEmail(firstName, lastName, domain) {
  const first = normalizeNamePart(firstName);
  const last = normalizeNamePart(lastName);
  const local = [first, last].filter(Boolean).join(".") || first || "new.user";
  return `${local}@${domain}`;
}

function normalizeTeamsMentions(rawMentions) {
  if (!Array.isArray(rawMentions)) return [];
  return rawMentions
    .map((row) => ({
      id: String(row?.id || "").trim(),
      name: String(row?.name || "").trim(),
      text: String(row?.text || "").trim()
    }))
    .filter((row) => row.id && row.name && row.text);
}

router.get("/companies", (req, res) => {
  const companies = buildCompanyMatchers().map((matcher) => ({
    key: matcher.key,
    code: matcher.code,
    domain: matcher.domain,
    tenant: matcher.tenant
  }));
  res.json({ ok: true, companies, teamsNotificationsEnabled: isTeamsNotificationsEnabled(), ptoEnabled: isPtoEnabled() });
});

router.get("/positions", async (req, res) => {
  if (!isPtoEnabled()) {
    return res.json({ ok: true, enabled: false, positions: [] });
  }
  try {
    const positions = await getPtoPositions();
    res.json({ ok: true, enabled: true, positions });
  } catch (error) {
    console.warn(`[hr] Failed to load positions from PTO: ${error.message}`);
    res.status(502).json({ ok: false, error: "Failed to load positions from PTO" });
  }
});

router.get("/mention-users", async (req, res) => {
  try {
    const search = String(req.query.search || "").trim();
    const tenants = getTenantKeysFromEnv();
    const results = await Promise.all(
      tenants.map((tenant) =>
        listUsers(search, 15, tenant, { excludeGuests: true, excludeDisabled: true })
          .then((users) => users.map((user) => ({ ...user, tenant })))
          .catch((error) => {
            console.warn(`[hr] mention-users search failed for tenant ${tenant}: ${error.message}`);
            return [];
          })
      )
    );
    const users = results
      .flat()
      .slice(0, 50)
      .map((user) => ({
        id: String(user.id || "").trim(),
        displayName: String(user.displayName || "").trim(),
        mail: String(user.mail || "").trim(),
        userPrincipalName: String(user.userPrincipalName || "").trim(),
        tenant: user.tenant
      }));
    res.json({ ok: true, users });
  } catch (error) {
    console.error("[hr] mention-users search failed", error);
    res.status(500).json({ ok: false, error: error.message });
  }
});

router.get("/teams-defaults", (req, res) => {
  res.json({ ok: true, defaults: getTeamsDefaults() });
});

router.post("/teams-defaults", (req, res) => {
  const body = req.body || {};
  const type = String(body.type || "").trim().toLowerCase();
  if (type !== "onboarding" && type !== "offboarding") {
    return res.status(400).json({ ok: false, error: "type must be 'onboarding' or 'offboarding'" });
  }
  const saved = saveTeamsDefault(type, { note: body.note, mentions: body.mentions });
  res.json({ ok: true, defaults: saved });
});

router.get("/users", async (req, res) => {
  try {
    const tenant = String(req.query.tenant || "").trim();
    const search = String(req.query.search || "").trim();
    if (!tenant) {
      return res.status(400).json({ ok: false, error: "tenant is required" });
    }
    const users = await listUsers(search, 50, tenant, { excludeGuests: true, excludeDisabled: true });
    res.json({
      ok: true,
      users: users.map((user) => ({
        displayName: String(user.displayName || "").trim(),
        mail: String(user.mail || "").trim(),
        userPrincipalName: String(user.userPrincipalName || "").trim()
      }))
    });
  } catch (error) {
    console.error("[hr] users search failed", error);
    res.status(500).json({ ok: false, error: error.message });
  }
});

router.post("/onboarding", (req, res) => {
  const body = req.body || {};
  const fullName = String(body.fullName || "").trim();
  const companyKey = String(body.companyKey || "").trim();
  const position = String(body.position || "").trim();
  const phone = String(body.phone || "").trim();
  const manager = String(body.manager || "").trim();
  const managerUpn = String(body.managerUpn || "").trim().toLowerCase();
  const startDate = String(body.startDate || "").trim();

  if (!fullName || !companyKey || !manager || !startDate) {
    return res.status(400).json({ ok: false, error: "Name Surname, Company, Line Manager and Date are required" });
  }

  // The name becomes the account name and e-mail: Latin letters only (the Azerbaijani spelling has its own field)
  if (!/^[A-Za-z]+(?: [A-Za-z]+)*$/.test(fullName)) {
    return res.status(400).json({ ok: false, error: "Name Surname may contain only Latin letters (A-Z) and spaces" });
  }

  // PTO creates the user from these values, so Position is compulsory while PTO is on
  if (isPtoEnabled() && !position) {
    return res.status(400).json({ ok: false, error: "Position is required" });
  }

  // PTO-only fields are hidden on the form when the integration is off, so don't require or store them then
  const ptoFields = isPtoEnabled()
    ? validatePtoFields(
        {
          isResident: body.isResident,
          fullNameAzerbaijani: body.fullNameAzerbaijani,
          leaveDate: body.leaveDate,
          grade: body.grade,
          idSerialNumber: body.idSerialNumber,
          birthDate: body.birthDate,
          startDate
        },
        {},
        { requireResidency: true }
      )
    : { values: {} };
  if (ptoFields.error) {
    return res.status(400).json({ ok: false, error: ptoFields.error });
  }

  const matcher = findMatcherByKey(companyKey);
  if (!matcher || !matcher.code || !matcher.domain) {
    return res.status(400).json({ ok: false, error: "Unknown company" });
  }

  const { firstName, lastName } = splitName(fullName);
  const email = buildOnboardingEmail(firstName, lastName, matcher.domain);

  const result = addTask({
    taskType: "onboarding",
    status: "pending",
    ...ptoFields.values,
    fullName,
    firstName,
    lastName,
    company: matcher.code,
    companyCode: matcher.code,
    companyDomain: matcher.domain,
    position,
    phone,
    manager,
    managerUpn,
    startDate,
    email,
    skipLicense: false,
    licenseRequired: true,
    assets: {
      laptop: false,
      keyboard: false,
      mouse: false,
      headphones: false,
      monitor: false
    }
  });

  if (result.duplicate) {
    return res.status(409).json({ ok: false, error: "A task for this employee and date already exists" });
  }

  seedDefaultReminders(result.task);

  const logger = createExecutionLogger("hr-onboarding");
  logger.success(`Onboarding task created via HR page for ${fullName}`);

  const teamsNote = String(body.teamsNote || "").trim();
  const teamsMentions = normalizeTeamsMentions(body.teamsMentions);
  const teamsFields = [
    { label: "Company", value: matcher.code },
    { label: "Position", value: position },
    { label: "Name", value: fullName },
    { label: "Mobile number", value: phone },
    { label: "Line Manager", value: manager },
    { label: "Date", value: startDate }
  ];

  logger.info("Attempting to send Teams notification");
  const task = updateTaskById(result.task.id, { executionLogs: logger.executionLogs }) || result.task;

  sendTeamsNotification({ title: `Onboarding - ${fullName}`, fields: teamsFields, note: teamsNote, mentions: teamsMentions })
    .then((outcome) => {
      if (outcome?.sent) {
        logger.success("Teams notification sent successfully");
      } else if (outcome?.skipped) {
        logger.info(`Teams notification skipped (${outcome.reason})`);
      } else {
        logger.error(`Teams notification failed: ${outcome?.error || "unknown error"}`);
      }
    })
    .catch((error) => {
      logger.error(`Teams notification failed: ${error.message}`);
    })
    .finally(() => {
      updateTaskById(result.task.id, { executionLogs: logger.executionLogs });
    });

  const onboardingTicketBody = [
    "Onboarding request created from OAS HR page.",
    `Name: ${fullName}`,
    `Company: ${matcher.code}`,
    `Position: ${position}`,
    `Mobile number: ${phone}`,
    `Line Manager: ${manager}`,
    `Date: ${startDate}`
  ].join("\n");
  createOnboardingTicket(result.task, { ticketBody: onboardingTicketBody, senderEmail: req.user?.email }).catch((error) => {
    console.error(`[hr] Failed to create Zammad onboarding ticket: ${error.message}`);
  });

  res.status(201).json({ ok: true, task });
});

router.post("/offboarding", (req, res) => {
  const body = req.body || {};
  const companyKey = String(body.companyKey || "").trim();
  const user = body.user || {};
  const startDate = String(body.startDate || "").trim();

  if (!companyKey || !startDate) {
    return res.status(400).json({ ok: false, error: "Company and date are required" });
  }

  const userEmail = String(user.mail || user.userPrincipalName || "").trim();
  if (!userEmail) {
    return res.status(400).json({ ok: false, error: "Employee is required" });
  }

  const matcher = findMatcherByKey(companyKey);
  if (!matcher || !matcher.tenant) {
    return res.status(400).json({ ok: false, error: "Unknown company" });
  }

  const offboarding = buildOffboardingTaskPayload({
    tenant: matcher.tenant,
    company: matcher.code,
    email: userEmail,
    user
  });

  const fullName = String(user.displayName || offboarding.email || "");
  const { firstName, lastName } = splitName(fullName);

  const result = addTask(
    {
      taskType: "offboarding",
      status: "pending",
      fullName,
      firstName,
      lastName,
      company: offboarding.company || "",
      email: offboarding.email,
      startDate,
      offboarding
    },
    { skipDuplicate: true }
  );

  seedDefaultReminders(result.task);

  const logger = createExecutionLogger("hr-offboarding");
  logger.success(`Offboarding task created via HR page for ${fullName}`);

  const teamsNote = String(body.teamsNote || "").trim();
  const teamsMentions = normalizeTeamsMentions(body.teamsMentions);
  const title = `Offboarding - ${fullName}`;
  const teamsFields = [
    { label: "Company", value: matcher.code },
    { label: "Name", value: fullName },
    { label: "Date", value: startDate }
  ];

  logger.info("Attempting to send Teams notification");
  const task = updateTaskById(result.task.id, { executionLogs: logger.executionLogs }) || result.task;

  sendTeamsNotification({ title, fields: teamsFields, note: teamsNote, mentions: teamsMentions })
    .then((outcome) => {
      if (outcome?.sent) {
        logger.success("Teams notification sent successfully");
      } else if (outcome?.skipped) {
        logger.info(`Teams notification skipped (${outcome.reason})`);
      } else {
        logger.error(`Teams notification failed: ${outcome?.error || "unknown error"}`);
      }
    })
    .catch((error) => {
      logger.error(`Teams notification failed: ${error.message}`);
    })
    .finally(() => {
      updateTaskById(result.task.id, { executionLogs: logger.executionLogs });
    });

  const offboardingTicketBody = [
    "Offboarding request created from OAS HR page.",
    `Name: ${fullName}`,
    `Company: ${matcher.code}`,
    `Date: ${startDate}`
  ].join("\n");
  createOffboardingTicket(result.task, { ticketBody: offboardingTicketBody, senderEmail: req.user?.email }).catch((error) => {
    console.error(`[hr] Failed to create Zammad offboarding ticket: ${error.message}`);
  });

  res.status(201).json({ ok: true, task });
});

module.exports = router;
