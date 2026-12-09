const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { findCompanyMatcherByHints } = require("../parser");
const { getSettings } = require("./settingsService");

const DB_PATH = path.join(__dirname, "..", "db", "tasks.json");
const NOT_SPECIFIED = "not specified";
const TASK_TYPE_ONBOARDING = "onboarding";
const TASK_TYPE_OFFBOARDING = "offboarding";
const ONBOARDING_STATUSES = new Set(["pending", "processing", "unlicensed", "provisioned", "done", "error"]);
const OFFBOARDING_STATUSES = new Set(["pending", "processing", "done", "error"]);

function normalizeStatus(value, taskType) {
  const raw = String(value || "").trim().toLowerCase();
  const normalized = raw === "failed" ? "error" : raw;
  if (taskType === TASK_TYPE_OFFBOARDING) {
    return OFFBOARDING_STATUSES.has(normalized) ? normalized : "pending";
  }
  return ONBOARDING_STATUSES.has(normalized) ? normalized : "pending";
}

// Default To/CC for a task's request mails, from Settings (mail.licenseRequest / mail.assetsRequest)
function getDefaultRecipients(group) {
  const recipients = getSettings().mail[group];
  return { to: [...recipients.to], cc: [...recipients.cc] };
}

function normalizeString(value, fallback = NOT_SPECIFIED) {
  const clean = String(value || "").trim();
  return clean || fallback;
}

// Only a per-task (custom) password is stored. The shared default stays in USER_TEMP_PASS
// and is resolved at provisioning time in graph.createUser. Legacy tasks that had the
// default copied in are cleaned up here.
function normalizeTempPass(value) {
  const clean = String(value ?? "").trim();
  const defaultPass = String(process.env.USER_TEMP_PASS || "").trim();
  return clean && clean !== defaultPass ? clean : "";
}

// Response-safe view of a task: never expose the temporary password, only whether a custom one is set.
function toPublicTask(task) {
  if (!task || typeof task !== "object") return task;
  const { userTempPass, ...rest } = task;
  return { ...rest, hasCustomPassword: Boolean(normalizeTempPass(userTempPass)) };
}

function normalizeDomain(value) {
  return String(value || "").trim().toLowerCase();
}

function normalizeCompanyCode(value) {
  return String(value || "").trim().toUpperCase();
}

function normalizeRecipientsGroup(value, fallback) {
  const to = Array.isArray(value?.to) ? value.to : fallback.to;
  const cc = Array.isArray(value?.cc) ? value.cc : fallback.cc;

  return {
    to: to.map((x) => String(x || "").trim()).filter(Boolean),
    cc: cc.map((x) => String(x || "").trim()).filter(Boolean)
  };
}

function buildDefaultMails(taskLike) {
  const company = normalizeString(taskLike.company);
  const fullName = normalizeString(taskLike.fullName);
  const selectedAssets = Object.entries(taskLike.assets || {})
    .filter(([, enabled]) => Boolean(enabled))
    .map(([name]) => name);
  const assetSentence =
    selectedAssets.length === 0
      ? "no assets selected"
      : selectedAssets.length === 1
        ? selectedAssets[0]
        : selectedAssets.length === 2
          ? `${selectedAssets[0]} and ${selectedAssets[1]}`
          : `${selectedAssets.slice(0, -1).join(", ")} and ${selectedAssets[selectedAssets.length - 1]}`;

  return {
    licenseMail: {
      ...getDefaultRecipients("licenseRequest"),
      subject: "License request for new employee",
      body: `Hello,\nWe need 1 Microsoft Business Premium license with monthly payment on ${company} balance.`
    },
    assetsMail: {
      ...getDefaultRecipients("assetsRequest"),
      subject: `Assets request: ${fullName}`,
      body: `Hello,\nWe need ${assetSentence} for our new employee ${fullName}. From ${company} balance.`
    }
  };
}

function normalizeOffboardingPayload(value = {}) {
  const user = value?.user || {};
  return {
    tenant: String(value.tenant || "").trim().toUpperCase(),
    company: String(value.company || "").trim(),
    email: String(value.email || user.userPrincipalName || user.mail || "").trim().toLowerCase(),
    deleteUser: value.deleteUser !== false,
    sendLicenseCancelEmail: value.sendLicenseCancelEmail !== false,
    licenseCancelMail: {
      to: Array.isArray(value.licenseCancelMail?.to)
        ? value.licenseCancelMail.to.map((x) => String(x || "").trim()).filter(Boolean)
        : [],
      cc: Array.isArray(value.licenseCancelMail?.cc)
        ? value.licenseCancelMail.cc.map((x) => String(x || "").trim()).filter(Boolean)
        : [],
      subject: String(value.licenseCancelMail?.subject || "").trim(),
      body: String(value.licenseCancelMail?.body || "")
    },
    user: {
      id: String(user.id || "").trim(),
      tenant: String(user.tenant || value.tenant || "").trim().toUpperCase(),
      displayName: String(user.displayName || "").trim(),
      mail: String(user.mail || "").trim(),
      userPrincipalName: String(user.userPrincipalName || "").trim(),
      userType: String(user.userType || "").trim()
    },
    accountsToDelete: Array.isArray(value.accountsToDelete)
      ? value.accountsToDelete
          .map((row) => ({
            id: String(row?.id || "").trim(),
            tenant: String(row?.tenant || "").trim().toUpperCase(),
            displayName: String(row?.displayName || "").trim(),
            mail: String(row?.mail || "").trim(),
            userPrincipalName: String(row?.userPrincipalName || "").trim(),
            userType: String(row?.userType || "").trim()
          }))
          .filter((row) => row.id || row.userPrincipalName || row.mail)
      : [],
    assetsToCheckin: Array.isArray(value.assetsToCheckin)
      ? value.assetsToCheckin
          .map((row) => ({
            id: Number(row?.id || row),
            asset_tag: String(row?.asset_tag || row?.assetTag || "").trim(),
            model: String(row?.model || "").trim(),
            notes: String(row?.notes || "").trim(),
            companyName: String(row?.companyName || "").trim()
          }))
          .filter((row) => Number.isFinite(row.id))
      : []
  };
}

function normalizeProcurementOrder(order = {}) {
  const text = (value) => String(value ?? "").trim();
  const requestId = Number(order.requestId);
  const quantity = Number(order.quantity);
  return {
    asset: text(order.asset).toLowerCase(),
    itemType: text(order.itemType).toLowerCase(),
    itemDetails: text(order.itemDetails),
    externalReference: text(order.externalReference),
    requestId: Number.isFinite(requestId) && requestId > 0 ? requestId : null,
    title: text(order.title),
    requestedBy: text(order.requestedBy),
    company: text(order.company),
    quantity: Number.isFinite(quantity) && quantity > 0 ? quantity : 1,
    status: text(order.status),
    stage: text(order.stage),
    stageTeam: text(order.stageTeam),
    createdAt: text(order.createdAt),
    lastChangedAt: text(order.lastChangedAt),
    closedAt: text(order.closedAt),
    lastCheckedAt: text(order.lastCheckedAt),
    error: text(order.error)
  };
}

function normalizeTask(task = {}) {
  const taskType = String(task.taskType || TASK_TYPE_ONBOARDING).toLowerCase() === TASK_TYPE_OFFBOARDING
    ? TASK_TYPE_OFFBOARDING
    : TASK_TYPE_ONBOARDING;

  const assets = {
    laptop: Boolean(task.assets?.laptop),
    keyboard: Boolean(task.assets?.keyboard),
    mouse: Boolean(task.assets?.mouse),
    headphones: Boolean(task.assets?.headphones),
    monitor: Boolean(task.assets?.monitor)
  };
  const base = {
    id: task.id || crypto.randomUUID(),
    taskType,
    status: normalizeStatus(task.status || "pending", taskType),
    fullName: normalizeString(task.fullName),
    firstName: normalizeString(task.firstName),
    lastName: normalizeString(task.lastName),
    company: normalizeString(task.company),
    companyCode: normalizeCompanyCode(task.companyCode),
    companyDomain: normalizeDomain(task.companyDomain),
    position: normalizeString(task.position),
    phone: normalizeString(task.phone),
    manager: normalizeString(task.manager),
    // UPN of the manager picked from the tenant: approve assigns by it (the name alone can be ambiguous)
    managerUpn: String(task.managerUpn || "").trim().toLowerCase(),
    note: String(task.note || "").trim(),
    userTempPass: normalizeTempPass(task.userTempPass),
    errorMessage: String(task.errorMessage || "").trim(),
    startDate: normalizeString(task.startDate),
    email: normalizeString(task.email),
    // Object ID of the user in the PTO tenant; legacy tasks stored it as microsoftUserId
    entraObjectId: String(task.entraObjectId || task.microsoftUserId || "").trim().toLowerCase(),
    // PTO fields - kept empty (not NOT_SPECIFIED) when unknown, since they are sent to PTO as-is
    isResident: typeof task.isResident === "boolean" ? task.isResident : null,
    fullNameAzerbaijani: String(task.fullNameAzerbaijani || "").trim(),
    leaveDate: String(task.leaveDate || "").trim(),
    grade: String(task.grade || "").trim(),
    idSerialNumber: String(task.idSerialNumber || "").trim(),
    birthDate: String(task.birthDate || "").trim(),
    skipLicense: Boolean(task.skipLicense),
    licenseRequired: task.licenseRequired !== false,
    assets,
    snipeitAssets: Array.isArray(task.snipeitAssets)
      ? task.snipeitAssets
          .map((asset) => ({
            id: Number(asset?.id),
            asset_tag: String(asset?.asset_tag || "").trim(),
            model: String(asset?.model || "").trim(),
            notes: String(asset?.notes || "").trim(),
            companyName: String(asset?.companyName || "").trim(),
            type: String(asset?.type || "").trim().toLowerCase()
          }))
          .filter((asset) => Number.isFinite(asset.id) && asset.asset_tag)
      : [],
    entraGroups: Array.isArray(task.entraGroups)
      ? task.entraGroups
          .map((group) => ({
            id: String(group?.id || group || "").trim(),
            displayName: String(group?.displayName || "").trim(),
            tenant: String(group?.tenant || "").trim().toUpperCase()
          }))
          .filter((group) => group.id)
      : [],
    // Optional comment sent with every Workflow (PTO) Procurement order (API limit 2000)
    procurementComment: String(task.procurementComment ?? "").trim().slice(0, 2000),
    // Workflow (PTO) Procurement orders, one per ordered equipment item
    procurementOrders: Array.isArray(task.procurementOrders)
      ? task.procurementOrders
          .map((order) => normalizeProcurementOrder(order))
          .filter((order) => order.asset && order.externalReference)
      : [],
    offboarding: normalizeOffboardingPayload(task.offboarding),
    createdAt: task.createdAt || new Date().toISOString(),
    updatedAt: task.updatedAt || task.createdAt || new Date().toISOString(),
    executionLogs: Array.isArray(task.executionLogs) ? task.executionLogs : [],
    reminders: Array.isArray(task.reminders)
      ? task.reminders
          .map((reminder) => ({
            id: String(reminder?.id || crypto.randomUUID()),
            daysBefore: Number(reminder?.daysBefore) || 0,
            remindAt: String(reminder?.remindAt || "").trim(),
            fired: Boolean(reminder?.fired)
          }))
          .filter((reminder) => reminder.daysBefore > 0 && reminder.remindAt)
      : []
  };

  const defaults = buildDefaultMails(base);
  return {
    ...base,
    licenseMail: {
      ...defaults.licenseMail,
      ...task.licenseMail,
      ...normalizeRecipientsGroup(task.licenseMail, defaults.licenseMail)
    },
    assetsMail: {
      ...defaults.assetsMail,
      ...task.assetsMail,
      ...normalizeRecipientsGroup(task.assetsMail, defaults.assetsMail)
    }
  };
}

function ensureDbFile() {
  if (!fs.existsSync(DB_PATH)) {
    fs.writeFileSync(DB_PATH, "[]", "utf8");
  }
}

function readTasks() {
  ensureDbFile();
  const raw = fs.readFileSync(DB_PATH, "utf8");
  if (!raw.trim()) return [];

  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((task) => normalizeTask(task)) : [];
  } catch (error) {
    console.error("[taskStore] Failed to parse tasks.json", error.message);
    return [];
  }
}

function writeTasks(tasks) {
  ensureDbFile();
  fs.writeFileSync(DB_PATH, JSON.stringify(tasks, null, 2), "utf8");
}

function getAllTasks() {
  return readTasks();
}

function getTasksByType(taskType = TASK_TYPE_ONBOARDING) {
  const type = String(taskType || TASK_TYPE_ONBOARDING).toLowerCase() === TASK_TYPE_OFFBOARDING
    ? TASK_TYPE_OFFBOARDING
    : TASK_TYPE_ONBOARDING;
  return readTasks().filter((task) => String(task.taskType || TASK_TYPE_ONBOARDING) === type);
}

function getTaskById(id) {
  return readTasks().find((task) => task.id === id) || null;
}

function isDuplicateTask(tasks, fullName, startDate) {
  const nameKey = String(fullName || "").trim().toLowerCase();
  const dateKey = String(startDate || "").trim().toLowerCase();

  return tasks.some((task) => {
    return String(task.fullName || "").trim().toLowerCase() === nameKey && String(task.startDate || "").trim().toLowerCase() === dateKey;
  });
}

function addTask(parsedData, options = {}) {
  const taskType = String(parsedData?.taskType || TASK_TYPE_ONBOARDING).toLowerCase() === TASK_TYPE_OFFBOARDING
    ? TASK_TYPE_OFFBOARDING
    : TASK_TYPE_ONBOARDING;
  const providedGroups = Array.isArray(parsedData?.entraGroups)
    ? parsedData.entraGroups
        .map((group) => ({
          id: String(group?.id || group || "").trim(),
          displayName: String(group?.displayName || "").trim(),
          tenant: String(group?.tenant || "").trim().toUpperCase()
        }))
        .filter((group) => group.id)
    : [];
  let initialGroups = providedGroups;
  if (taskType === TASK_TYPE_ONBOARDING && providedGroups.length === 0) {
    const matcher = findCompanyMatcherByHints({
      companyCode: parsedData?.companyCode,
      companyDomain: parsedData?.companyDomain,
      email: parsedData?.email
    });
    const matcherGroups = Array.isArray(matcher?.groups) ? matcher.groups : [];
    const matcherTenant = String(matcher?.tenant || "").trim().toUpperCase();
    initialGroups = matcherGroups
      .map((groupId) => ({
        id: String(groupId || "").trim(),
        displayName: "",
        tenant: matcherTenant
      }))
      .filter((group) => group.id);
  }

  const tasks = readTasks();
  const normalizedTask = normalizeTask({
    ...parsedData,
    taskType,
    entraGroups: initialGroups,
    assets: parsedData.assets || {
      laptop: false,
      keyboard: false,
      mouse: false,
      headphones: false,
      monitor: false
    }
  });
  const skipDuplicate = options.skipDuplicate === true;
  const isOnboarding = normalizedTask.taskType === TASK_TYPE_ONBOARDING;
  if (!skipDuplicate && isOnboarding && isDuplicateTask(tasks, normalizedTask.fullName, normalizedTask.startDate)) {
    return { task: null, duplicate: true };
  }
  tasks.unshift(normalizedTask);
  writeTasks(tasks);

  return { task: normalizedTask, duplicate: false };
}

function updateTaskById(id, updates) {
  const tasks = readTasks();
  const index = tasks.findIndex((task) => task.id === id);
  if (index === -1) return null;

  const current = tasks[index];

  const nextAssets = updates.assets
    ? {
        ...current.assets,
        ...updates.assets
      }
    : current.assets;

  const updated = normalizeTask({
    ...current,
    ...updates,
    assets: nextAssets,
    offboarding: updates.offboarding ? { ...(current.offboarding || {}), ...updates.offboarding } : current.offboarding,
    id: current.id,
    createdAt: current.createdAt,
    updatedAt: new Date().toISOString()
  });

  tasks[index] = updated;
  writeTasks(tasks);
  return updated;
}

function deleteTaskById(id) {
  const tasks = readTasks();
  const index = tasks.findIndex((task) => task.id === id);
  if (index === -1) return null;

  const [removed] = tasks.splice(index, 1);
  writeTasks(tasks);
  return removed;
}

module.exports = {
  getAllTasks,
  getTasksByType,
  getTaskById,
  addTask,
  updateTaskById,
  deleteTaskById,
  normalizeTask,
  toPublicTask,
  NOT_SPECIFIED,
  ONBOARDING_STATUSES,
  TASK_TYPE_ONBOARDING,
  TASK_TYPE_OFFBOARDING
};
