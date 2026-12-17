const express = require("express");
const crypto = require("crypto");
const {
  getAllTasks,
  getTasksByType,
  getTaskById,
  addTask,
  updateTaskById,
  deleteTaskById,
  NOT_SPECIFIED
} = require("../services/taskStore");
const { computeRemindAt, seedDefaultReminders } = require("../services/reminderWorker");
const { getCompanyMatcherOptions, getDefaultCompanyMatcher, resolveTenantKeyByEmail, buildCompanyMatchers, findCompanyMatcherByHints } = require("../parser");
const { getDefaultTenantKey, normalizeTenantKey } = require("../services/tenantConfig");
const { isEnabled: isPtoEnabled, getPtoTenantKey, getPositions: getPtoPositions } = require("../services/pto.service");
const {
  queueObjectIdLookup,
  completePendingLookupForTask,
  CHECK_INTERVAL_MS: OBJECT_ID_CHECK_INTERVAL_MS
} = require("../services/objectIdLookupWorker");
const { validatePtoFields } = require("../services/ptoFields");
const {
  queuePtoPersonJob,
  processPtoPersonJobs,
  isProcurementWaitingForPto
} = require("../services/ptoPersonWorker");
const { getPersonJobById: getPtoPersonJob } = require("../services/ptoPersonStore");
const { getSettings } = require("../services/settingsService");
const {
  isEnabled: isProcurementEnabled,
  createOrdersForTask: createProcurementOrders,
  refreshOrdersForTask: refreshProcurementOrders
} = require("../services/procurement.service");
const {
  getUserByEmail,
  findUserInTenantByEmail,
  getUserLicenseInfo,
  createUser,
  updateUserUsageLocation,
  graphRequest,
  getSubscribedSkus,
  findBusinessPremiumSku,
  hasAvailableSeats,
  assignLicenseWithRetry,
  waitForUserProvisioning,
  listUsers,
  assignManager,
  listGroups,
  getGroupById,
  addUserToGroup
} = require("../services/graph");
const { sendLicenseRequestMail, sendAssetsMail } = require("../services/mail");
const { getProvider: getInventoryProvider, getProviderLabel: getInventoryProviderLabel } = require("../services/inventory.service");
const { PICK_TYPES, normalizeInventoryAsset, assetKey, assetLabel } = require("../services/inventoryAsset");
const { addAssignTask } = require("../services/inventoryAssignStore");
const { processPendingAssignTasks } = require("../services/inventoryAssignWorker");
const { listAgents, createManualOnboardingTicket, createManualOffboardingTicket } = require("../services/zammad.service");
const { createExecutionLogger, createLogCollector } = require("../services/executionLog");

const router = express.Router();

// Fields an onboarding task must have before it can be saved from the editor or approved:
// Graph needs displayName + UPN (and given/surname for the account), the start date drives
// reminders/PTO, company + domain pick the tenant/balance, and the HR form already requires
// the line manager. Residency and Position are required only when PTO is enabled (same rule as the HR form).
const ONBOARDING_REQUIRED_FIELDS = [
  ["fullName", "Full name"],
  ["firstName", "First name"],
  ["lastName", "Last name"],
  ["email", "UPN / Email"],
  ["startDate", "Start date"],
  ["company", "Company"],
  ["companyDomain", "Company domain"],
  ["manager", "Line manager"]
];

function isFilledValue(value) {
  const clean = String(value ?? "").trim();
  return Boolean(clean) && clean.toLowerCase() !== NOT_SPECIFIED;
}

// Returns labels of missing/invalid required fields. With `onlyPresentIn`, only the keys sent
// in that object are checked (a status-only PATCH must not be blocked by other fields).
function findMissingOnboardingFields(task, onlyPresentIn = null) {
  const shouldCheck = (key) => !onlyPresentIn || Object.prototype.hasOwnProperty.call(onlyPresentIn, key);
  const missing = [];
  for (const [key, label] of ONBOARDING_REQUIRED_FIELDS) {
    if (!shouldCheck(key)) continue;
    const value = task[key];
    if (!isFilledValue(value) || (key === "email" && !String(value).includes("@"))) {
      missing.push(label);
    }
  }
  if (isPtoEnabled() && shouldCheck("isResident") && typeof task.isResident !== "boolean") {
    missing.push("Residency");
  }
  // PTO creates the user from these values, so Position is compulsory while PTO is on
  if (isPtoEnabled() && shouldCheck("position") && !isFilledValue(task.position)) {
    missing.push("Position");
  }
  return missing;
}


function hasSkuAssigned(user, skuId) {
  const targetSku = String(skuId || "").trim().toLowerCase();
  const licenses = Array.isArray(user?.assignedLicenses) ? user.assignedLicenses : [];
  return licenses.some((license) => String(license?.skuId || "").trim().toLowerCase() === targetSku);
}

async function fetchUserLicenseState(email, tenantKey) {
  const user = await graphRequest(
    "GET",
    `/users/${encodeURIComponent(String(email || "").trim())}?$select=id,displayName,mail,userPrincipalName,usageLocation,assignedLicenses`,
    undefined,
    tenantKey
  );
  return user;
}

async function waitForLicenseAssignment(email, skuId, tenantKey, attempts = 5, delayMs = 1200) {
  let lastUser = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    lastUser = await fetchUserLicenseState(email, tenantKey);
    if (hasSkuAssigned(lastUser, skuId)) {
      return lastUser;
    }
    if (attempt < attempts) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  return lastUser;
}

function badRequest(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

// Assets picked for the new user, all from the inventory system chosen now
function validateInventoryAssetsInput(input) {
  if (!Array.isArray(input)) {
    throw badRequest("inventoryAssets must be an array");
  }

  if (input.length === 0) return [];

  const provider = getInventoryProvider();
  if (!provider) {
    throw badRequest("Inventory integration is disabled");
  }
  const label = getInventoryProviderLabel(provider);
  const { laptopPrefix, monitorPrefix } = getSettings().integrations.snipeit;
  const allowedPrefixes = [laptopPrefix, monitorPrefix].filter(Boolean);

  const normalized = [];
  const seen = new Set();
  for (const raw of input) {
    const rawProvider = String(raw?.provider || "").trim().toLowerCase();
    if (rawProvider && rawProvider !== provider) {
      const tag = String(raw?.asset_tag || "").trim() || "(no tag)";
      throw badRequest(`Asset ${tag} is from ${getInventoryProviderLabel(rawProvider)}, but the inventory system is ${label}`);
    }
    const asset = normalizeInventoryAsset({ ...raw, provider }, provider);
    if (!asset || !asset.asset_tag) {
      throw badRequest(provider === "snipeit" ? "Each Snipe-IT asset must include id and asset_tag" : "Each AMS asset must include asset_tag");
    }
    if (asset.type && !PICK_TYPES.includes(asset.type)) {
      throw badRequest(`Asset ${asset.asset_tag}: type must be one of ${PICK_TYPES.join(", ")}`);
    }
    if (provider === "snipeit" && !allowedPrefixes.some((prefix) => asset.asset_tag.startsWith(prefix))) {
      throw badRequest(`Asset ${asset.asset_tag} does not match configured Snipe-IT prefixes`);
    }
    const key = assetKey(asset);
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(asset);
  }

  return normalized;
}

router.get("/", (req, res) => {
  const taskType = String(req.query.type || "onboarding").trim().toLowerCase();
  const tasks = taskType === "all" ? getAllTasks() : getTasksByType(taskType);
  res.json(tasks);
});

router.post("/new", (req, res) => {
  const base = req.body || {};
  const defaultCompany = getDefaultCompanyMatcher();
  if (!defaultCompany?.code || !defaultCompany?.domain) {
    return res.status(503).json({
      error: "No company matcher is configured. Add a company in Settings -> Company matcher."
    });
  }
  const result = addTask({
    taskType: "onboarding",
    status: "pending",
    fullName: base.fullName || "",
    firstName: base.firstName || "",
    lastName: base.lastName || "",
    company: base.company || "",
    companyCode: String(base.companyCode || defaultCompany.code).trim().toUpperCase(),
    companyDomain: String(base.companyDomain || defaultCompany.domain).trim().toLowerCase(),
    position: base.position || "",
    phone: base.phone || "",
    manager: base.manager || "",
    startDate: base.startDate || "",
    email: base.email || "",
    skipLicense: false,
    licenseRequired: true,
    assets: {
      laptop: false,
      keyboard: false,
      mouse: false,
      headphones: false,
      monitor: false
    }
  }, { skipDuplicate: true });

  seedDefaultReminders(result.task);

  return res.status(201).json({ ok: true, task: result.task });
});

// `enabled` is reported separately so the PTO-only fields stay visible even when the positions call fails
router.get("/meta/pto", async (req, res) => {
  if (!isPtoEnabled()) {
    return res.json({ ok: true, enabled: false, positions: [] });
  }
  try {
    const positions = await getPtoPositions();
    return res.json({ ok: true, enabled: true, positions });
  } catch (error) {
    console.warn(`[tasks] Failed to load positions from PTO: ${error.message}`);
    return res.json({ ok: true, enabled: true, positions: [], error: "Failed to load positions from PTO" });
  }
});

router.get("/meta/options", (req, res) => {
  const options = getCompanyMatcherOptions();
  const companyMatchers = buildCompanyMatchers().map((matcher) => ({
    key: matcher.key,
    code: matcher.code,
    domain: matcher.domain,
    tenant: matcher.tenant,
    groups: Array.isArray(matcher.groups) ? matcher.groups : []
  }));
  return res.json({
    companyDomains: options.domains,
    companyCodes: options.codes,
    companyMatchers
  });
});

router.get("/meta/users", async (req, res) => {
  try {
    const emailForTenant = String(req.query.email || "").trim();
    const tenantKey = resolveTenantKeyByEmail(emailForTenant);
    const users = await listUsers(String(req.query.search || ""), 200, tenantKey, { excludeGuests: true, excludeDisabled: true });
    const filtered = users.filter((user) => {
      const displayName = String(user.displayName || "").toLowerCase();
      const identity = String(user.mail || user.userPrincipalName || "").toLowerCase();
      if (displayName.includes("service account")) return false;
      if (/^(svc[-_.]|service[-_.])/.test(identity)) return false;
      return true;
    });
    console.log(`[meta] users lookup tenant=${tenantKey} search="${String(req.query.search || "").trim()}" found=${filtered.length}`);
    return res.json(
      filtered.map((user) => ({
        displayName: String(user.displayName || "").trim(),
        mail: String(user.mail || user.userPrincipalName || "").trim(),
        userPrincipalName: String(user.userPrincipalName || "").trim(),
        givenName: String(user.givenName || "").trim(),
        surname: String(user.surname || "").trim()
      }))
    );
  } catch (error) {
    console.error("[meta] users lookup failed", error.message);
    return res.status(500).json({ ok: false, error: error.message });
  }
});

router.get("/meta/groups", async (req, res) => {
  try {
    const tenant = String(req.query.tenant || "").trim();
    if (!tenant) {
      return res.status(400).json({ ok: false, error: "tenant is required" });
    }
    const ids = String(req.query.ids || "")
      .split(",")
      .map((id) => String(id || "").trim())
      .filter(Boolean);

    let groups = [];
    if (ids.length > 0) {
      groups = await Promise.all(ids.map((id) => getGroupById(id, tenant)));
      groups = groups.filter(Boolean);
    } else {
      groups = await listGroups(String(req.query.search || ""), 200, tenant);
    }

    return res.json({
      ok: true,
      groups: groups.map((group) => ({
        id: group.id,
        displayName: group.displayName,
        memberCount: Number.isFinite(group.memberCount) ? group.memberCount : null
      }))
    });
  } catch (error) {
    console.error("[meta] groups lookup failed", error.message);
    return res.status(500).json({ ok: false, error: error.message || "Failed to load groups" });
  }
});

router.get("/meta/licenses", async (req, res) => {
  try {
    const companyDomain = String(req.query.companyDomain || "").trim().toLowerCase();
    const email = String(req.query.email || "").trim().toLowerCase();
    const matcher = findCompanyMatcherByHints({ companyCode: "", companyDomain, email }) || findCompanyMatcherByHints({ companyDomain: "", email });
    const tenantKey = String(
      matcher?.tenant ||
      (email ? resolveTenantKeyByEmail(email) : "") ||
      getDefaultTenantKey()
    ).trim();

    const skus = await getSubscribedSkus(tenantKey);
    const premiumSku = findBusinessPremiumSku(skus);

    let userLicenseStatus = "unknown";
    if (email.includes("@")) {
      try {
        const userInfo = await getUserLicenseInfo(email, tenantKey);
        if (!userInfo) {
          userLicenseStatus = "not_found";
        } else {
          const assignedLicenses = Array.isArray(userInfo.assignedLicenses) ? userInfo.assignedLicenses : [];
          const hasBusinessPremium = Boolean(premiumSku) && assignedLicenses.some(
            (license) => String(license?.skuId || "").toLowerCase() === String(premiumSku.skuId || "").toLowerCase()
          );
          userLicenseStatus = hasBusinessPremium ? "licensed" : "no_license";
        }
      } catch (error) {
        console.error("[meta] licenses user lookup failed", error);
        userLicenseStatus = "unknown";
      }
    }

    if (!premiumSku) {
      return res.json({
        ok: true,
        tenant: tenantKey || null,
        found: false,
        skuPartNumber: null,
        enabled: 0,
        consumed: 0,
        available: 0,
        userLicenseStatus
      });
    }

    const enabled = Number(premiumSku.prepaidUnits?.enabled || 0);
    const consumed = Number(premiumSku.consumedUnits || 0);
    const available = Math.max(0, enabled - consumed);

    return res.json({
      ok: true,
      tenant: tenantKey || null,
      found: true,
      skuPartNumber: String(premiumSku.skuPartNumber || ""),
      enabled,
      consumed,
      available,
      userLicenseStatus
    });
  } catch (error) {
    console.error("[meta] licenses failed", error);
    return res.status(500).json({ ok: false, error: error.message });
  }
});

router.post("/:id/license-assign", async (req, res) => {
  const task = getTaskById(req.params.id);
  const logger = createExecutionLogger();

  if (!task) {
    logger.error(`Task not found: ${req.params.id}`);
    return res.status(404).json({ ok: false, error: "Task not found", executionLogs: logger.executionLogs });
  }

  if (String(task.taskType || "onboarding").toLowerCase() !== "onboarding") {
    logger.error("Manual license assign is only available for onboarding tasks");
    return res.status(400).json({ ok: false, error: "Manual license assign is only available for onboarding tasks", executionLogs: logger.executionLogs });
  }

  const status = String(task.status || "").trim().toLowerCase();
  if (status !== "unlicensed") {
    logger.error(`Task is not in Unlicensed state: ${task.status || "unknown"}`);
    return res.status(400).json({ ok: false, error: "Task must be Unlicensed to assign a license manually", executionLogs: logger.executionLogs });
  }

  const matcher = findCompanyMatcherByHints({ companyCode: "", companyDomain: task.companyDomain, email: task.email }) || findCompanyMatcherByHints({ companyCode: task.companyCode, companyDomain: "", email: task.email });
  const tenantKey = String(
    matcher?.tenant ||
    resolveTenantKeyByEmail(task.email) ||
    getDefaultTenantKey()
  ).trim();

  if (!tenantKey) {
    logger.error("Unable to resolve tenant for manual license assign");
    return res.status(400).json({ ok: false, error: "Unable to resolve tenant", executionLogs: logger.executionLogs });
  }

  logger.info(`Resolved tenant ${tenantKey} for ${task.email}`);
  logger.info(`Checking user existence in tenant for ${task.email}`);

  let user;
  try {
    user = await fetchUserLicenseState(task.email, tenantKey);
    logger.success(`User found in tenant: ${user.displayName || user.userPrincipalName || task.email}`);
  } catch (error) {
    if (Number(error.status || 0) === 404) {
      logger.error(`User not found in tenant yet: ${task.email}`);
      return res.status(404).json({ ok: false, error: "User not found in tenant", executionLogs: logger.executionLogs });
    }
    logger.error(`Failed to load user from tenant: ${error.message}`);
    return res.status(500).json({ ok: false, error: error.message || "Failed to load user", executionLogs: logger.executionLogs });
  }

  try {
    const skus = await getSubscribedSkus(tenantKey);
    const premiumSku = findBusinessPremiumSku(skus);

    if (!premiumSku) {
      logger.error("Business Premium SKU not found in tenant");
      return res.status(404).json({ ok: false, error: "Business Premium SKU not found", executionLogs: logger.executionLogs });
    }

    if (!hasAvailableSeats(premiumSku)) {
      logger.error("No free Business Premium seats available");
      return res.status(409).json({ ok: false, error: "No free Business Premium seats available", executionLogs: logger.executionLogs });
    }

    logger.info(`Business Premium SKU found (${premiumSku.skuPartNumber || premiumSku.skuId}) with free seats available`);

    if (hasSkuAssigned(user, premiumSku.skuId)) {
      logger.success("User already has Business Premium assigned; verifying state only");
    } else {
      logger.info("User does not have Business Premium yet, starting assignment");

      const desiredUsageLocation = String(process.env.DEFAULT_USAGE_LOCATION || "AZ").trim().toUpperCase();
      if (String(user.usageLocation || "").trim().toUpperCase() !== desiredUsageLocation) {
        try {
          await updateUserUsageLocation(user.id, desiredUsageLocation, tenantKey);
          logger.success(`usageLocation updated to ${desiredUsageLocation}`);
        } catch (error) {
          logger.warning(`Failed to update usageLocation: ${error.message}`);
        }
      }

      try {
        await assignLicenseWithRetry(user.id || task.email, premiumSku.skuId, 5, tenantKey);
        logger.success("License assignment request sent");
      } catch (error) {
        logger.error(`License assignment failed: ${error.message}`);
      }
    }

    const verifiedUser = await waitForLicenseAssignment(task.email, premiumSku.skuId, tenantKey, 5, 1200);
    if (!hasSkuAssigned(verifiedUser, premiumSku.skuId)) {
      logger.error("Verification failed: user still does not have Business Premium assigned");
      return res.status(500).json({ ok: false, error: "License assignment verification failed", executionLogs: logger.executionLogs });
    }

    logger.success("License verification succeeded");
    const updatedTask = updateTaskById(task.id, { status: "provisioned", errorMessage: "" });
    logger.success(`Task status updated to ${updatedTask.status}`);

    return res.json({
      ok: true,
      task: updatedTask,
      tenant: tenantKey,
      assigned: true,
      alreadyAssigned: hasSkuAssigned(user, premiumSku.skuId),
      executionLogs: logger.executionLogs
    });
  } catch (error) {
    logger.error(`Manual license assign failed: ${error.message}`);
    return res.status(500).json({ ok: false, error: error.message || "Manual license assign failed", executionLogs: logger.executionLogs });
  }
});

router.get("/:id", (req, res) => {
  const task = getTaskById(req.params.id);

  if (!task) {
    return res.status(404).json({ error: "Task not found" });
  }

  return res.json(task);
});

router.patch("/:id", async (req, res) => {
  const payload = req.body || {};

  const allowedKeys = [
    "email",
    "company",
    "companyCode",
    "companyDomain",
    "skipLicense",
    "licenseRequired",
    "assets",
    "position",
    "phone",
    "manager",
    "managerUpn",
    "note",
    "userTempPass",
    "startDate",
    "firstName",
    "lastName",
    "fullName",
    "status",
    "errorMessage",
    "licenseMail",
    "assetsMail",
    "inventoryAssets",
    "entraGroups",
    "isResident",
    "fullNameAzerbaijani",
    "leaveDate",
    "grade",
    "idSerialNumber",
    "birthDate",
    "procurementComment"
  ];
  const updates = {};

  for (const key of allowedKeys) {
    if (Object.prototype.hasOwnProperty.call(payload, key)) {
      if (key === "userTempPass" || key === "errorMessage" || key === "note" || key === "procurementComment") {
        updates[key] = String(payload[key] || "").trim();
      } else {
        updates[key] = payload[key];
      }
    }
  }

  const taskBeforeUpdate = getTaskById(req.params.id);
  if (!taskBeforeUpdate) {
    return res.status(404).json({ error: "Task not found" });
  }
  if (taskBeforeUpdate.taskType !== "offboarding") {
    const missing = findMissingOnboardingFields(updates, updates);
    if (missing.length > 0) {
      return res.status(400).json({ error: `Required fields are missing: ${missing.join(", ")}` });
    }
  }

  if (Object.prototype.hasOwnProperty.call(updates, "inventoryAssets")) {
    try {
      updates.inventoryAssets = validateInventoryAssetsInput(updates.inventoryAssets);
    } catch (error) {
      const status = Number(error.status || 400);
      return res.status(status).json({ error: error.message || "Invalid inventoryAssets" });
    }
  }
  if (["isResident", "fullNameAzerbaijani", "leaveDate", "startDate", "grade", "idSerialNumber", "birthDate"].some((key) => Object.prototype.hasOwnProperty.call(updates, key))) {
    const ptoFields = validatePtoFields(updates, taskBeforeUpdate);
    if (ptoFields.error) {
      return res.status(400).json({ error: ptoFields.error });
    }
    Object.assign(updates, ptoFields.values);
  }
  if (Object.prototype.hasOwnProperty.call(updates, "entraGroups")) {
    if (!Array.isArray(updates.entraGroups)) {
      return res.status(400).json({ error: "entraGroups must be an array" });
    }
    updates.entraGroups = await Promise.all(
      updates.entraGroups
        .map(async (group) => {
          const normalized = {
            id: String(group?.id || group || "").trim(),
            displayName: String(group?.displayName || "").trim(),
            tenant: String(group?.tenant || "").trim().toUpperCase()
          };
          if (normalized.id && normalized.tenant && !normalized.displayName) {
            try {
              const found = await getGroupById(normalized.id, normalized.tenant);
              if (found && found.displayName) {
                normalized.displayName = String(found.displayName || "").trim();
              }
            } catch (error) {
              console.warn(`[tasks] Failed to resolve group metadata ${normalized.id} tenant=${normalized.tenant}: ${error.message}`);
            }
          }
          return normalized;
        })
    );
    updates.entraGroups = updates.entraGroups.filter((group) => group.id);
  }

  const updated = updateTaskById(req.params.id, updates);

  if (!updated) {
    return res.status(404).json({ error: "Task not found" });
  }

  seedDefaultReminders(updated);

  return res.json(updated);
});

router.delete("/:id", (req, res) => {
  const removed = deleteTaskById(req.params.id);
  if (!removed) {
    return res.status(404).json({ error: "Task not found" });
  }
  return res.json({ success: true, id: removed.id });
});

router.get("/:id/reminders", (req, res) => {
  const task = getTaskById(req.params.id);
  if (!task) {
    return res.status(404).json({ ok: false, error: "Task not found" });
  }

  if (task.taskType === "offboarding") {
    return res.status(400).json({ ok: false, error: "Reminders are not available for offboarding tasks" });
  }

  if (Array.isArray(task.reminders) && task.reminders.length > 0) {
    return res.json({ ok: true, reminders: task.reminders, startDate: task.startDate, isDefault: false });
  }

  const defaultDays = getSettings().reminders.onboardingDefaultDays;

  return res.json({
    ok: true,
    reminders: defaultDays.map((daysBefore) => ({ daysBefore })),
    startDate: task.startDate,
    isDefault: true
  });
});

router.patch("/:id/reminders", (req, res) => {
  const task = getTaskById(req.params.id);
  if (!task) {
    return res.status(404).json({ ok: false, error: "Task not found" });
  }

  if (task.taskType === "offboarding") {
    return res.status(400).json({ ok: false, error: "Reminders are not available for offboarding tasks" });
  }

  const rawStartDate = String(task.startDate || "").trim();
  if (!rawStartDate || rawStartDate === NOT_SPECIFIED) {
    return res.status(400).json({ ok: false, error: "Set a target date for this task before scheduling reminders" });
  }

  const rawReminders = Array.isArray(req.body?.reminders) ? req.body.reminders : [];
  const reminders = [];
  for (const row of rawReminders) {
    const daysBefore = Number(row?.daysBefore);
    if (!Number.isFinite(daysBefore) || daysBefore <= 0) {
      return res.status(400).json({ ok: false, error: "Each reminder must have a positive daysBefore value" });
    }
    const remindAt = computeRemindAt(rawStartDate, daysBefore);
    if (!remindAt) {
      return res.status(400).json({ ok: false, error: "Could not compute a reminder date from the task's target date" });
    }
    reminders.push({
      id: crypto.randomUUID(),
      daysBefore,
      remindAt,
      fired: false
    });
  }

  const updated = updateTaskById(task.id, { reminders });
  return res.json({ ok: true, reminders: updated.reminders });
});

router.post("/:id/approve", async (req, res) => {
  const existingTask = getTaskById(req.params.id);

  if (!existingTask) {
    return res.status(404).json({ error: "Task not found" });
  }

  const missingForApprove = findMissingOnboardingFields(existingTask);
  if (missingForApprove.length > 0) {
    return res.status(400).json({ error: `Fill in required fields before approve: ${missingForApprove.join(", ")}` });
  }

  updateTaskById(existingTask.id, { status: "processing", errorMessage: "" });

  const logCollector = createLogCollector();
  logCollector.startCapture();

  try {
    const bodyPassword = String(req.body?.userTempPass || "").trim();
    if (bodyPassword) {
      updateTaskById(existingTask.id, { userTempPass: bodyPassword });
    }
    const taskForProvision = getTaskById(existingTask.id) || existingTask;

    const initiatedBy = String(req.user?.email || "unknown admin").trim();
    console.log(`[approve] Started by ${initiatedBy} for ${existingTask.fullName} (${existingTask.email})`);
    const tenantKey = resolveTenantKeyByEmail(existingTask.email);
    console.log(`[approve] Resolved tenant ${tenantKey || "default"} for ${existingTask.email}`);

    let user = await getUserByEmail(existingTask.email, tenantKey);

    if (!user) {
      console.log(`[approve] User not found, creating ${existingTask.email}`);
      user = await createUser(taskForProvision, tenantKey);
      // Wait until the directory starts returning this user reliably
      try {
        user = await waitForUserProvisioning(existingTask.email, 10, tenantKey);
      } catch (provisionError) {
        console.warn("[approve] User provisioning wait failed, will still attempt license steps", provisionError.message);
      }
    } else {
      console.log(`[approve] User already exists, skipping create for ${existingTask.email}`);
    }

    // PTO signs people in with its own tenant, so the Object ID comes from there. Users created in
    // another tenant appear there only after cross-tenant (MTO) sync, so a miss is retried in the background.
    if (isPtoEnabled()) {
      const ptoTenantKey = getPtoTenantKey();
      const createdInPtoTenant = normalizeTenantKey(tenantKey || getDefaultTenantKey()) === ptoTenantKey;
      let lookupError = "";
      let entraObjectId = "";
      try {
        const ptoUser = createdInPtoTenant && user?.id ? user : await findUserInTenantByEmail(existingTask.email, ptoTenantKey);
        entraObjectId = String(ptoUser?.id || "").trim().toLowerCase();
      } catch (objectIdError) {
        lookupError = objectIdError.message;
        console.error(`[approve] Object ID lookup failed for ${existingTask.email} in PTO tenant ${ptoTenantKey}: ${lookupError}`);
      }

      if (entraObjectId) {
        updateTaskById(existingTask.id, { entraObjectId });
        completePendingLookupForTask(existingTask.id, entraObjectId);
        console.log(`[approve] Object ID saved for ${existingTask.email} (PTO tenant ${ptoTenantKey}): ${entraObjectId}`);
      } else {
        const reason = lookupError
          ? `Lookup failed during approve: ${lookupError}`
          : `User not found in PTO tenant ${ptoTenantKey} during approve`;
        queueObjectIdLookup({ taskId: existingTask.id, email: existingTask.email, tenant: ptoTenantKey, reason });
        console.warn(
          `[approve] Object ID not available yet for ${existingTask.email} in PTO tenant ${ptoTenantKey}; background lookup queued (every ${OBJECT_ID_CHECK_INTERVAL_MS / 60000} min)`
        );
      }
    } else {
      console.log("[approve] Object ID collection skipped (PTO integration disabled)");
    }

    let task = getTaskById(existingTask.id) || existingTask;
    const steps = [];
    const stepErrors = [];

    // Assign manager if specified
    const userIdentifier = (user && user.id) ? user.id : existingTask.email;
    if (task.manager && String(task.manager).trim() && task.manager !== "not specified") {
      try {
        const managerResult = await assignManager(userIdentifier, task.manager, tenantKey, task.managerUpn);
        if (managerResult.success) {
          console.log("[approve] Manager assigned successfully");
          steps.push({ step: "manager", action: "assigned", success: true });
        } else {
          console.warn(`[approve] Manager assignment failed: ${managerResult.reason}`);
          stepErrors.push({ step: "manager", message: managerResult.reason });
        }
      } catch (managerError) {
        console.error("[approve] Manager assignment failed", managerError);
        stepErrors.push({ step: "manager", message: managerError.message || "unknown error" });
      }
    }

    // skipLicense = true   → skip all license actions completely
    // skipLicense = false  → follow licenseRequired behavior below
    // licenseRequired = true  → only procurement email (do not assign from pool)
    // licenseRequired = false → try to assign Business Premium from tenant; if no seat, send procurement email
    if (task.skipLicense) {
      console.log("[approve] License step skipped by Skip License toggle");
      steps.push({ step: "license", action: "skipped_by_toggle", success: true });
    } else {
      try {
        if (task.licenseRequired) {
          console.log("[approve] License: request procurement email only (checkbox on)");
          await sendLicenseRequestMail(task);
          console.log("[approve] License request email sent");
          steps.push({ step: "license", action: "email_request", success: true });
        } else {
          console.log("[approve] License: assign from tenant pool only (checkbox off)");
          const skus = await getSubscribedSkus(tenantKey);
          const premiumSku = findBusinessPremiumSku(skus);

          if (premiumSku && hasAvailableSeats(premiumSku)) {
            const licenseTarget = String(user?.id || task.email || "").trim();
            const desiredUsageLocation = String(process.env.DEFAULT_USAGE_LOCATION || "AZ").trim().toUpperCase();
            await updateUserUsageLocation(licenseTarget, desiredUsageLocation, tenantKey);
            await assignLicenseWithRetry(licenseTarget, premiumSku.skuId, 5, tenantKey);
            console.log(`[approve] Business Premium assigned for ${task.email}`);
            steps.push({
              step: "license",
              action: "assign",
              success: true,
              skuPartNumber: String(premiumSku.skuPartNumber || ""),
              skuId: String(premiumSku.skuId || "")
            });
          } else {
            console.warn("[approve] Business Premium not assigned: no free seat or SKU not found");
            stepErrors.push({
              step: "license",
              message: "Business Premium not assigned: no free seat or SKU not found"
            });
          }
        }
      } catch (licenseError) {
        console.error("[approve] License step failed", licenseError);
        stepErrors.push({ step: "license", message: licenseError.message || "unknown license error" });
      }
    }

    task = getTaskById(existingTask.id) || task;

    try {
      const userObjectId = String(user?.id || "").trim();
      const selectedGroups = Array.isArray(task.entraGroups) ? task.entraGroups : [];
      const groupsToAssign = selectedGroups.map((group) => String(group.id || "").trim()).filter(Boolean);

      if (!userObjectId || groupsToAssign.length === 0) {
        steps.push({ step: "groups", action: groupsToAssign.length > 0 ? "skipped_no_user_id" : "skipped_no_groups", success: true });
      } else {
        const uniqueGroupIds = [...new Set(groupsToAssign)];
        const groupResults = [];
        for (const groupId of uniqueGroupIds) {
          try {
            const group = await getGroupById(groupId, tenantKey);
            if (!group?.id) {
              console.warn(`[approve] Group not found in tenant ${tenantKey}: ${groupId}`);
              groupResults.push({ groupId, status: "not_found" });
              continue;
            }
            await addUserToGroup(groupId, userObjectId, tenantKey);
            console.log(`[approve] User ${task.email} added to group ${groupId}`);
            groupResults.push({ groupId, status: "added" });
          } catch (groupError) {
            const message = String(groupError?.message || "");
            if (message.includes("added object references already exist")) {
              console.log(`[approve] User already in group ${groupId}`);
              groupResults.push({ groupId, status: "already_member" });
              continue;
            }
            console.error(`[approve] Failed to add user to group ${groupId}: ${message}`);
            groupResults.push({ groupId, status: "failed", error: message });
          }
        }
        steps.push({ step: "groups", action: "assign", success: true, groups: groupResults });
      }
    } catch (groupStepError) {
      console.error("[approve] Group step failed", groupStepError);
      steps.push({
        step: "groups",
        action: "failed_non_blocking",
        success: false,
        error: groupStepError.message || "unknown group error"
      });
    }

    const hasAnyAsset = Object.values(task.assets || {}).some((x) => Boolean(x));

    // Equipment request email: optional, off by default (Settings -> Email -> Assets)
    try {
      if (!getSettings().mail.assetsRequest.enabled) {
        console.log("[approve] Assets email disabled in Settings, skipping");
        steps.push({ step: "assets", action: "skipped_disabled", success: true });
      } else if (hasAnyAsset) {
        await sendAssetsMail(task);
        console.log("[approve] Assets email sent");
        steps.push({ step: "assets", action: "email_request", success: true });
      } else {
        console.log("[approve] No assets selected, skipping assets email");
        steps.push({ step: "assets", action: "skipped_no_assets", success: true });
      }
    } catch (assetsError) {
      console.error("[approve] Assets step failed", assetsError);
      stepErrors.push({ step: "assets", message: assetsError.message || "unknown assets error" });
    }

    try {
      const provider = getInventoryProvider();
      const label = getInventoryProviderLabel(provider);
      const pickedAssets = Array.isArray(task.inventoryAssets) ? task.inventoryAssets : [];
      // Assets picked before the inventory system was switched in Settings cannot go to the new one
      const otherSystemAssets = pickedAssets.filter((asset) => asset.provider !== provider);
      const assetsToAssign = pickedAssets.filter((asset) => asset.provider === provider);
      if (provider && otherSystemAssets.length > 0) {
        console.warn(
          `[approve] Skipping ${otherSystemAssets.map(assetLabel).join(", ")}: picked in ${getInventoryProviderLabel(otherSystemAssets[0].provider)}, but the inventory system is ${label} now`
        );
      }
      if (provider && assetsToAssign.length > 0) {
        const assignTask = addAssignTask({
          provider,
          email: task.email,
          assets: assetsToAssign,
          taskId: task.id,
          performedBy: req.user?.email
        });
        console.log(`[approve] ${label} assign task queued: ${assignTask.id}`);
        try {
          const immediate = await processPendingAssignTasks({ taskId: assignTask.id, force: true });
          console.log(`[approve] ${label} immediate assign attempt finished for ${assignTask.id}: ${JSON.stringify(immediate)}`);
        } catch (immediateError) {
          console.warn(`[approve] ${label} immediate assign attempt failed for ${assignTask.id}: ${immediateError.message}`);
        }
        steps.push({ step: "inventory_assign", provider, action: "queued", success: true, assignTaskId: assignTask.id });
      } else if (!provider && pickedAssets.length > 0) {
        console.warn("[approve] Inventory assets selected but the integration is disabled, skipping queue");
        steps.push({ step: "inventory_assign", action: "skipped_disabled", success: true });
      } else {
        steps.push({ step: "inventory_assign", provider, action: "skipped_no_assets", success: true });
      }
    } catch (inventoryError) {
      console.error("[approve] Inventory queue step failed", inventoryError);
      stepErrors.push({ step: "inventory_assign", message: inventoryError.message || "unknown inventory error" });
    }

    // PTO Procurement, at the very end: tell PTO about the new hire (PTO creates the user), then
    // create the Workflow orders. Runs in a background job (waits for cross-tenant sync, retries);
    // one attempt now. Kept out of stepErrors: a PTO problem never turns the task into an error.
    if (isProcurementEnabled()) {
      try {
        const personJob = queuePtoPersonJob({ taskId: task.id, requesterEmail: req.user?.email });
        if (personJob) {
          await processPtoPersonJobs({ jobId: personJob.id, force: true });
          const after = getPtoPersonJob(personJob.id) || personJob;
          // approve rewrites the task log from its console capture, so the result is logged here
          const details = [
            after.outcome && `outcome ${after.outcome}`,
            after.reasons.length && `reasons: ${after.reasons.join(", ")}`,
            after.status === "waiting_sync" && "waiting for the user in the PTO tenant (checked every 5 min, up to 24 h)",
            after.status === "pending" && after.error && `will retry every 5 min: ${after.error}`,
            after.status === "failed" && after.error
          ].filter(Boolean).join("; ");
          const log = after.status === "failed" || after.status === "needs_hr" ? console.warn : console.log;
          log(`[approve] PTO user: ${after.status}${details ? ` - ${details}` : ""}`);
          console.log(
            `[approve] Procurement: ${after.procurement === "waiting" ? "waits for PTO" : after.procurement}${after.procurementMessage ? ` - ${after.procurementMessage}` : ""}`
          );
          steps.push({ step: "pto_user", action: after.status, success: true, procurement: after.procurement });
        }
      } catch (ptoPersonError) {
        console.error("[approve] PTO user step failed", ptoPersonError.message);
        steps.push({ step: "pto_user", action: "error", success: false, message: ptoPersonError.message });
      }
    } else {
      steps.push({ step: "pto_user", action: "skipped_disabled", success: true });
    }

    if (stepErrors.length) {
      const onlyUnlicensed =
        stepErrors.length === 1 &&
        stepErrors[0].step === "license" &&
        String(stepErrors[0].message || "").includes("no free seat or SKU not found");

      if (onlyUnlicensed) {
        const unlicensedTask = updateTaskById(existingTask.id, { status: "unlicensed", errorMessage: "", executionLogs: logCollector.logs });
        logCollector.stopCapture();
        return res.json({ task: unlicensedTask, steps, failedSteps: stepErrors, executionLogs: logCollector.logs });
      }

      const failedTask = updateTaskById(existingTask.id, {
        status: "error",
        errorMessage: stepErrors.map((x) => `[${x.step}] ${x.message}`).join("\n"),
        executionLogs: logCollector.logs
      });
      logCollector.stopCapture();
      return res.status(500).json({
        error: "Approval completed with errors",
        steps,
        failedSteps: stepErrors,
        task: failedTask,
        executionLogs: logCollector.logs
      });
    }

    const finalStatus = task.skipLicense || task.licenseRequired ? "unlicensed" : "provisioned";
    const finalTask = updateTaskById(existingTask.id, { status: finalStatus, errorMessage: "", executionLogs: logCollector.logs });
    logCollector.stopCapture();
    return res.json({ task: finalTask, steps, executionLogs: logCollector.logs });
  } catch (error) {
    console.error("[approve] Failed", error);
    const failedTask = updateTaskById(existingTask.id, { status: "error", errorMessage: error.message || "Approval failed", executionLogs: logCollector.logs });
    logCollector.stopCapture();
    return res.status(500).json({ error: "Approval failed", details: error.message, task: failedTask, executionLogs: logCollector.logs });
  }
});

// Our own 400/404 pass through; Workflow's 401/403 must not reach the browser as such (the UI treats
// 401/403 as an expired session), so every upstream failure is reported as 502 with its message.
function procurementHttpStatus(error) {
  const status = Number(error?.status);
  return status === 400 || status === 404 ? status : 502;
}

// PTO Procurement: create the missing orders for the task's selected equipment (safe to repeat)
router.post("/:id/procurement/orders", async (req, res) => {
  try {
    if (!isProcurementEnabled()) {
      return res.status(400).json({ ok: false, error: "PTO Procurement is disabled in Settings" });
    }
    // After approve the orders start from the PTO user job (so Workflow can file them for the new user)
    if (isProcurementWaitingForPto(req.params.id)) {
      return res.status(409).json({
        ok: false,
        error: "Waiting for the PTO user: orders start automatically once PTO answers (see Activity -> Waiting in background)"
      });
    }
    const result = await createProcurementOrders(req.params.id, { requesterEmail: req.user?.email });
    return res.json({ ok: true, ...result });
  } catch (error) {
    return res.status(procurementHttpStatus(error)).json({
      ok: false,
      error: error.message || "Failed to create procurement orders"
    });
  }
});

// PTO Procurement: re-read the status of the task's open orders now (otherwise polled every few hours)
router.post("/:id/procurement/refresh", async (req, res) => {
  try {
    const result = await refreshProcurementOrders(req.params.id);
    return res.json({ ok: true, ...result });
  } catch (error) {
    return res.status(procurementHttpStatus(error)).json({
      ok: false,
      error: error.message || "Failed to refresh procurement orders"
    });
  }
});

router.get("/:id/zammad/agents", async (req, res) => {
  const task = getTaskById(req.params.id);
  if (!task) {
    return res.status(404).json({ ok: false, error: "Task not found" });
  }
  if (!getSettings().integrations.zammad.enabled) {
    return res.status(400).json({ ok: false, error: "Zammad integration is disabled" });
  }
  try {
    console.log(`[zammad] Loading agents for task ${task.id}`);
    const agents = await listAgents();
    return res.json({ ok: true, agents });
  } catch (error) {
    console.error(`[zammad] Failed to load agents for task ${task.id}: ${error.message}`);
    return res.status(500).json({ ok: false, error: error.message || "Failed to load Zammad agents" });
  }
});

router.post("/:id/zammad/ticket", async (req, res) => {
  const task = getTaskById(req.params.id);
  if (!task) {
    return res.status(404).json({ ok: false, error: "Task not found" });
  }
  if (!getSettings().integrations.zammad.enabled) {
    return res.status(400).json({ ok: false, error: "Zammad integration is disabled" });
  }
  const ownerId = Number(req.body?.ownerId);
  if (!Number.isFinite(ownerId)) {
    return res.status(400).json({ ok: false, error: "ownerId must be a valid number" });
  }

  try {
    console.log(`[zammad] Manual ticket create requested task=${task.id} owner=${ownerId}`);
    const ticket = await createManualOnboardingTicket(task, ownerId);
    updateTaskById(task.id, { status: "done", errorMessage: "" });
    console.log(`[zammad] Manual ticket created task=${task.id} ticket=${ticket?.id || "n/a"} owner=${ownerId}`);
    return res.json({ ok: true, ticket });
  } catch (error) {
    console.error(`[zammad] Manual ticket failed task=${task.id} owner=${ownerId}: ${error.message}`);
    return res.status(500).json({ ok: false, error: error.message || "Failed to create ticket" });
  }
});

router.post("/:id/zammad/offboarding-ticket", async (req, res) => {
  const task = getTaskById(req.params.id);
  if (!task) {
    return res.status(404).json({ ok: false, error: "Task not found" });
  }
  if (task.taskType !== "offboarding") {
    return res.status(400).json({ ok: false, error: "Manual offboarding ticket creation is only available for offboarding tasks" });
  }
  if (!getSettings().integrations.zammad.enabled) {
    return res.status(400).json({ ok: false, error: "Zammad integration is disabled" });
  }

  try {
    console.log(`[zammad] Manual offboarding ticket create requested task=${task.id}`);
    const ticket = await createManualOffboardingTicket(task);
    console.log(`[zammad] Manual offboarding ticket created task=${task.id} ticket=${ticket?.id || "n/a"}`);
    return res.json({ ok: true, ticket });
  } catch (error) {
    console.error(`[zammad] Manual offboarding ticket failed task=${task.id}: ${error.message}`);
    return res.status(500).json({ ok: false, error: error.message || "Failed to create ticket" });
  }
});

module.exports = router;
