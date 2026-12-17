// Business settings edited from the Settings UI.
//
// Storage layers (each key lives in exactly one of them):
//   1. Defaults in this file          - used when a value is not set anywhere else
//   2. .env (read-only for the app)   - secrets and deployment parameters (credentials, URLs, PORT ...)
//   3. server/db/settings.json        - business settings below; written only by this module
//
// The app never writes .env. settings.json is written atomically (temp file + rename), the previous
// version is kept as settings.json.bak and every change is appended to settings-audit.log.
// The file is re-read when its mtime changes, so a manual edit on the host applies without a restart.

const fs = require("fs");
const path = require("path");
const { getTenantKeysFromEnv, getDefaultTenantKey, normalizeTenantKey } = require("./tenantConfig");

const DB_DIR = path.join(__dirname, "..", "db");
const SETTINGS_PATH = path.join(DB_DIR, "settings.json");
const BACKUP_PATH = path.join(DB_DIR, "settings.json.bak");
const AUDIT_PATH = path.join(DB_DIR, "settings-audit.log");
const SCHEMA_VERSION = 1;
// Inventory system used for asset assign/check-in: "" (none), "snipeit" or "ams"
const INVENTORY_PROVIDERS = ["", "snipeit", "ams"];

// .env keys that used to hold these settings. They are imported once (when settings.json does not
// exist yet) and ignored afterwards.
const LEGACY_ENV_KEYS = [
  "ALLOWED_EMAILS",
  "ALLOWED_EMAIL",
  "ALLOWED_SPECTATORS",
  "ALLOWED_HR",
  "LICENSE_REQUEST_TO",
  "LICENSE_REQUEST_CC",
  "ASSETS_REQUEST_TO",
  "ASSETS_REQUEST_CC",
  "REMINDER_NOTIFICATION_TO",
  "REMINDER_NOTIFICATION_CC",
  "ONBOARDING_DEFAULT_REMINDER_DAYS",
  "SNIPEIT_ENABLED",
  "SNIPEIT_LAPTOP_PREFIX",
  "SNIPEIT_MONITOR_PREFIX",
  "ZAMMAD_ENABLED",
  "ZAMMAD_DEFAULT_CUSTOMER",
  "TEAMS_NOTIFICATIONS_ENABLED",
  "PTO_ENABLED",
  "COMPANY_MATCHER_KEYS"
];
const LEGACY_ENV_KEY_PATTERN = /^COMPANY_MATCHER_[A-Z0-9_]+_(PATTERNS|DOMAIN|CODE|TENANT|GROUPS)$/;

let cache = null; // { data, mtimeMs }

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function toList(value) {
  const items = Array.isArray(value) ? value : String(value ?? "").split(",");
  return items.map((item) => String(item ?? "").trim()).filter(Boolean);
}

function toEmailList(value) {
  return [...new Set(toList(value).map((email) => email.toLowerCase()))];
}

function toBool(value, fallback = false) {
  if (typeof value === "boolean") return value;
  const text = String(value ?? "").trim().toLowerCase();
  if (text === "true") return true;
  if (text === "false") return false;
  return fallback;
}

function toDayList(value) {
  const days = toList(value)
    .filter((item) => /^\d+$/.test(String(item)))
    .map(Number)
    .filter((day) => day > 0);
  return [...new Set(days)].sort((a, b) => b - a);
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || "").trim());
}

function isValidDomain(value) {
  return /^(?=.{1,253}$)(?!-)(?:[a-zA-Z0-9-]{1,63}\.)+[a-zA-Z]{2,63}$/.test(String(value || "").trim().toLowerCase());
}

function isValidGroupId(value) {
  return /^[0-9a-fA-F-]{32,36}$/.test(String(value || "").trim());
}

function isHttpUrl(value) {
  try {
    const parsed = new URL(String(value || "").trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function normalizeMatcherKey(value) {
  return String(value || "").trim().toUpperCase().replace(/\s+/g, "").replace(/[^A-Z0-9_]/g, "");
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

// ---------------------------------------------------------------------------
// Shape
// ---------------------------------------------------------------------------

// Equipment checkboxes on an onboarding task; each one becomes a separate procurement order
const ASSET_KEYS = ["laptop", "monitor", "keyboard", "mouse", "headphones"];

function defaultItemTypes() {
  return Object.fromEntries(ASSET_KEYS.map((key) => [key, key]));
}

function defaultSettings() {
  return {
    access: { admins: [], spectators: [], hr: [] },
    mail: {
      licenseRequest: { to: [], cc: [] },
      // Equipment request email on approve; off by default
      assetsRequest: { enabled: false, to: [], cc: [] }
    },
    reminders: {
      notify: { to: [], cc: [] },
      onboardingDefaultDays: []
    },
    integrations: {
      inventory: { provider: "" },
      // Snipe-IT picks assets by asset-tag prefix; AMS by type, so it has nothing to set here
      snipeit: { laptopPrefix: "PC-", monitorPrefix: "MN-" },
      zammad: { enabled: false, defaultCustomer: "" },
      teams: { enabled: false },
      pto: {
        enabled: false,
        // Workflow IT orders (POST /api/procurement/external/orders), one order per selected equipment item
        procurement: {
          enabled: false,
          // OAS equipment key -> Workflow item type key (GET /api/procurement/external/item-types)
          itemTypes: defaultItemTypes(),
          // Admin email -> Microsoft (Entra object) ID sent as requesterMicrosoftId
          requesters: []
        }
      }
    },
    companies: []
  };
}

function normalizeRecipients(value) {
  return { to: toEmailList(value?.to), cc: toEmailList(value?.cc) };
}

// HCM company name sent to Workflow as newEmployeeCompany. Free text on purpose: the list of valid
// names belongs to Workflow, which rejects unknown values with an error listing the valid ones.
function normalizeProcurementCompany(row) {
  return String(row.procurementCompany || "").trim().toUpperCase();
}

function normalizeCompany(row = {}) {
  return {
    key: normalizeMatcherKey(row.key),
    patterns: [...new Set(toList(row.patterns).map((pattern) => pattern.toLowerCase()))],
    domain: String(row.domain || "").trim().toLowerCase(),
    code: String(row.code || "").trim().toUpperCase(),
    tenant: normalizeTenantKey(row.tenant),
    groups: [...new Set(toList(row.groups))],
    procurementCompany: normalizeProcurementCompany(row)
  };
}

function normalizeProcurement(value = {}) {
  const source = isPlainObject(value) ? value : {};
  const rawItemTypes = isPlainObject(source.itemTypes) ? source.itemTypes : defaultItemTypes();
  const itemTypes = Object.fromEntries(
    ASSET_KEYS.map((key) => [key, String(rawItemTypes[key] ?? "").trim().toLowerCase()])
  );
  const seen = new Set();
  const requesters = (Array.isArray(source.requesters) ? source.requesters : [])
    .map((row) => ({
      email: String(row?.email || "").trim().toLowerCase(),
      microsoftId: String(row?.microsoftId || "").trim().toLowerCase()
    }))
    .filter((row) => row.email && row.microsoftId && !seen.has(row.email) && seen.add(row.email));
  return { enabled: toBool(source.enabled, false), itemTypes, requesters };
}

// Older files had only Snipe-IT, switched on by integrations.snipeit.enabled
function normalizeInventoryProvider(integrations) {
  if (isPlainObject(integrations.inventory) && integrations.inventory.provider !== undefined) {
    const provider = String(integrations.inventory.provider ?? "").trim().toLowerCase();
    return INVENTORY_PROVIDERS.includes(provider) ? provider : "";
  }
  return toBool(integrations.snipeit?.enabled, false) ? "snipeit" : "";
}

// Lenient: coerces whatever is on disk (or in a request) into the full typed shape, filling defaults.
function normalizeSettings(raw = {}) {
  const base = defaultSettings();
  const source = isPlainObject(raw) ? raw : {};
  const access = source.access || {};
  const mail = source.mail || {};
  const reminders = source.reminders || {};
  const integrations = source.integrations || {};
  const snipeit = integrations.snipeit || {};
  const zammad = integrations.zammad || {};

  return {
    access: {
      admins: toEmailList(access.admins),
      spectators: toEmailList(access.spectators),
      hr: toEmailList(access.hr)
    },
    mail: {
      licenseRequest: normalizeRecipients(mail.licenseRequest),
      assetsRequest: {
        enabled: toBool(mail.assetsRequest?.enabled, base.mail.assetsRequest.enabled),
        ...normalizeRecipients(mail.assetsRequest)
      }
    },
    reminders: {
      notify: normalizeRecipients(reminders.notify),
      onboardingDefaultDays: toDayList(reminders.onboardingDefaultDays)
    },
    integrations: {
      inventory: { provider: normalizeInventoryProvider(integrations) },
      snipeit: {
        laptopPrefix: String(snipeit.laptopPrefix ?? base.integrations.snipeit.laptopPrefix).trim(),
        monitorPrefix: String(snipeit.monitorPrefix ?? base.integrations.snipeit.monitorPrefix).trim()
      },
      zammad: {
        enabled: toBool(zammad.enabled, base.integrations.zammad.enabled),
        defaultCustomer: String(zammad.defaultCustomer || "").trim().toLowerCase()
      },
      teams: { enabled: toBool(integrations.teams?.enabled, base.integrations.teams.enabled) },
      pto: {
        enabled: toBool(integrations.pto?.enabled, base.integrations.pto.enabled),
        procurement: normalizeProcurement(integrations.pto?.procurement)
      }
    },
    companies: Array.isArray(source.companies) ? source.companies.map((row) => normalizeCompany(row)) : []
  };
}

// ---------------------------------------------------------------------------
// Environment (read-only): what the UI may show about .env without exposing secrets
// ---------------------------------------------------------------------------

function getEnvironmentStatus() {
  return {
    tenants: getTenantKeysFromEnv(),
    redirectUri: String(process.env.REDIRECT_URI || "").trim(),
    mailSender: String(process.env.MAIL_SENDER_UPN || "").trim(),
    snipeitConfigured: isHttpUrl(process.env.SNIPEIT_URL) && Boolean(String(process.env.SNIPEIT_API_KEY || "").trim()),
    amsConfigured: isHttpUrl(process.env.AMS_URL) && Boolean(String(process.env.AMS_API_KEY || "").trim()),
    zammadConfigured: isHttpUrl(process.env.ZAMMAD_URL) && Boolean(String(process.env.ZAMMAD_API_TOKEN || "").trim()),
    teamsWebhookConfigured: isHttpUrl(process.env.TEAMS_NOTIFICATIONS_WEBHOOK_URL),
    ptoConfigured: isHttpUrl(process.env.PTO_API_URL) && Boolean(String(process.env.PTO_API_SCOPE || "").trim()),
    testRecipient: Boolean(String(process.env.TEST_RECIPIENT || "").trim())
  };
}

// ---------------------------------------------------------------------------
// Validation (strict, on save)
// ---------------------------------------------------------------------------

function validateEmails(label, list) {
  for (const email of list) {
    if (!isValidEmail(email)) {
      throw httpError(400, `${label} contains an invalid email: ${email}`);
    }
  }
}

function validateCompanies(companies, tenants) {
  const tenantSet = new Set(tenants);
  const seen = new Set();
  companies.forEach((row, index) => {
    const label = `Company #${index + 1}${row.key ? ` (${row.key})` : ""}`;
    if (!row.key) throw httpError(400, `${label}: key is required`);
    if (seen.has(row.key)) throw httpError(400, `${label}: key must be unique`);
    seen.add(row.key);
    if (row.patterns.length === 0) throw httpError(400, `${label}: at least one pattern is required`);
    if (!isValidDomain(row.domain)) throw httpError(400, `${label}: domain must be a valid domain`);
    if (!row.code) throw httpError(400, `${label}: code is required`);
    if (!row.tenant) throw httpError(400, `${label}: tenant is required`);
    if (tenantSet.size === 0) throw httpError(400, "TENANTS is not configured in .env");
    if (!tenantSet.has(row.tenant)) throw httpError(400, `${label}: tenant must be one of TENANTS (${tenants.join(", ")})`);
    const badGroup = row.groups.find((id) => !isValidGroupId(id));
    if (badGroup) throw httpError(400, `${label}: invalid group id ${badGroup}`);
    if (row.procurementCompany.length > 200) {
      throw httpError(400, `${label}: procurement company must be at most 200 characters`);
    }
  });
}

function validateProcurement(pto) {
  const procurement = pto.procurement;
  if (procurement.enabled && !pto.enabled) {
    throw httpError(400, "Enable the PTO integration before enabling PTO Procurement");
  }
  for (const [asset, itemType] of Object.entries(procurement.itemTypes)) {
    if (itemType && !/^[a-z0-9._-]{1,100}$/.test(itemType)) {
      throw httpError(400, `Procurement item type for ${asset} is not a valid key: ${itemType}`);
    }
  }
  for (const row of procurement.requesters) {
    if (!isValidEmail(row.email)) throw httpError(400, `Procurement requester has an invalid email: ${row.email}`);
    if (!isValidGroupId(row.microsoftId) || row.microsoftId.length > 100) {
      throw httpError(400, `Microsoft ID for ${row.email} must be an Entra object ID (GUID)`);
    }
  }
}

function validateSettings(next, previous, { userEmail = "" } = {}) {
  const env = getEnvironmentStatus();

  validateEmails("Admins", next.access.admins);
  validateEmails("Spectators", next.access.spectators);
  validateEmails("HR users", next.access.hr);
  if (next.access.admins.length === 0) {
    throw httpError(400, "At least one admin is required");
  }
  const actor = String(userEmail || "").trim().toLowerCase();
  if (actor && !next.access.admins.includes(actor)) {
    throw httpError(400, `You cannot remove yourself (${actor}) from admins`);
  }

  validateEmails("License request To", next.mail.licenseRequest.to);
  validateEmails("License request CC", next.mail.licenseRequest.cc);
  validateEmails("Assets request To", next.mail.assetsRequest.to);
  validateEmails("Assets request CC", next.mail.assetsRequest.cc);
  validateEmails("Reminder notification To", next.reminders.notify.to);
  validateEmails("Reminder notification CC", next.reminders.notify.cc);

  const { inventory, snipeit, zammad, teams, pto } = next.integrations;
  if (inventory.provider === "snipeit") {
    if (!snipeit.laptopPrefix) throw httpError(400, "Snipe-IT laptop prefix is required");
    if (!snipeit.monitorPrefix) throw httpError(400, "Snipe-IT monitor prefix is required");
  }
  if (zammad.defaultCustomer && !isValidEmail(zammad.defaultCustomer)) {
    throw httpError(400, "Zammad default customer must be a valid email address");
  }

  // Turning an integration on needs its secrets in .env. Checked only on the off->on switch, so a
  // later problem in .env never blocks saving unrelated settings.
  const prev = previous.integrations;
  if (inventory.provider !== prev.inventory.provider) {
    if (inventory.provider === "snipeit" && !env.snipeitConfigured) {
      throw httpError(400, "Set SNIPEIT_URL and SNIPEIT_API_KEY in .env before enabling Snipe-IT");
    }
    if (inventory.provider === "ams" && !env.amsConfigured) {
      throw httpError(400, "Set AMS_URL and AMS_API_KEY in .env before enabling AMS");
    }
  }
  if (zammad.enabled && !prev.zammad.enabled && !env.zammadConfigured) {
    throw httpError(400, "Set ZAMMAD_URL and ZAMMAD_API_TOKEN in .env before enabling Zammad");
  }
  if (teams.enabled && !prev.teams.enabled && !env.teamsWebhookConfigured) {
    throw httpError(400, "Set TEAMS_NOTIFICATIONS_WEBHOOK_URL in .env before enabling Teams notifications");
  }
  if (pto.enabled && !prev.pto.enabled && !env.ptoConfigured) {
    throw httpError(400, "Set PTO_API_URL and PTO_API_SCOPE in .env before enabling PTO");
  }
  validateProcurement(pto);

  validateCompanies(next.companies, env.tenants);
}

// ---------------------------------------------------------------------------
// One-time import from the old .env keys
// ---------------------------------------------------------------------------

function importFromEnv() {
  const env = process.env;
  const defaultTenant = getDefaultTenantKey();
  const companyKeys = toList(env.COMPANY_MATCHER_KEYS).map((key) => normalizeMatcherKey(key)).filter(Boolean);

  return normalizeSettings({
    access: {
      admins: env.ALLOWED_EMAILS || env.ALLOWED_EMAIL,
      spectators: env.ALLOWED_SPECTATORS,
      hr: env.ALLOWED_HR
    },
    mail: {
      licenseRequest: { to: env.LICENSE_REQUEST_TO, cc: env.LICENSE_REQUEST_CC },
      assetsRequest: { to: env.ASSETS_REQUEST_TO, cc: env.ASSETS_REQUEST_CC }
    },
    reminders: {
      notify: { to: env.REMINDER_NOTIFICATION_TO, cc: env.REMINDER_NOTIFICATION_CC },
      onboardingDefaultDays: env.ONBOARDING_DEFAULT_REMINDER_DAYS
    },
    integrations: {
      inventory: { provider: toBool(env.SNIPEIT_ENABLED, false) ? "snipeit" : "" },
      snipeit: {
        laptopPrefix: env.SNIPEIT_LAPTOP_PREFIX || "PC-",
        monitorPrefix: env.SNIPEIT_MONITOR_PREFIX || "MN-"
      },
      zammad: { enabled: env.ZAMMAD_ENABLED, defaultCustomer: env.ZAMMAD_DEFAULT_CUSTOMER },
      teams: { enabled: env.TEAMS_NOTIFICATIONS_ENABLED },
      pto: { enabled: env.PTO_ENABLED }
    },
    companies: companyKeys.map((key) => ({
      key,
      patterns: env[`COMPANY_MATCHER_${key}_PATTERNS`],
      domain: env[`COMPANY_MATCHER_${key}_DOMAIN`],
      code: env[`COMPANY_MATCHER_${key}_CODE`],
      tenant: env[`COMPANY_MATCHER_${key}_TENANT`] || defaultTenant,
      groups: env[`COMPANY_MATCHER_${key}_GROUPS`]
    }))
  });
}

function findLegacyEnvKeys() {
  return Object.keys(process.env).filter((key) => LEGACY_ENV_KEYS.includes(key) || LEGACY_ENV_KEY_PATTERN.test(key));
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

function writeFileAtomic(filePath, content) {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  const fd = fs.openSync(tmpPath, "w");
  try {
    fs.writeSync(fd, content, null, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
}

function buildDocument(settings, { revision, updatedBy }) {
  return {
    schemaVersion: SCHEMA_VERSION,
    revision,
    updatedAt: new Date().toISOString(),
    updatedBy: updatedBy || "",
    ...settings
  };
}

function writeDocument(doc) {
  fs.mkdirSync(DB_DIR, { recursive: true });
  if (fs.existsSync(SETTINGS_PATH)) {
    fs.copyFileSync(SETTINGS_PATH, BACKUP_PATH);
  }
  writeFileAtomic(SETTINGS_PATH, `${JSON.stringify(doc, null, 2)}\n`);
  cache = { data: doc, mtimeMs: fs.statSync(SETTINGS_PATH).mtimeMs };
}

function appendAudit(entry) {
  try {
    fs.appendFileSync(AUDIT_PATH, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, "utf8");
  } catch (error) {
    console.warn(`[settings] Failed to write audit log: ${error.message}`);
  }
}

function readDocumentFromDisk() {
  const raw = fs.readFileSync(SETTINGS_PATH, "utf8");
  const parsed = JSON.parse(raw);
  if (!isPlainObject(parsed)) throw new Error("settings.json must contain a JSON object");
  return {
    schemaVersion: Number(parsed.schemaVersion) || SCHEMA_VERSION,
    revision: Number(parsed.revision) || 0,
    updatedAt: String(parsed.updatedAt || ""),
    updatedBy: String(parsed.updatedBy || ""),
    ...normalizeSettings(parsed)
  };
}

function loadDocument() {
  if (!fs.existsSync(SETTINGS_PATH)) {
    const imported = importFromEnv();
    const doc = buildDocument(imported, { revision: 1, updatedBy: "import from .env" });
    writeDocument(doc);
    appendAudit({ by: "system", action: "import", source: ".env" });
    console.log(`[settings] ${SETTINGS_PATH} created from current .env values`);
    return doc;
  }

  const { mtimeMs } = fs.statSync(SETTINGS_PATH);
  if (cache && cache.mtimeMs === mtimeMs) {
    return cache.data;
  }

  try {
    const doc = readDocumentFromDisk();
    cache = { data: doc, mtimeMs };
    return doc;
  } catch (error) {
    // A broken manual edit must not take the app down: keep serving the last good version
    console.error(`[settings] Failed to read ${SETTINGS_PATH}: ${error.message}`);
    if (cache) return cache.data;
    throw httpError(500, `settings.json is invalid: ${error.message}`);
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function stripMeta(doc) {
  const { schemaVersion, revision, updatedAt, updatedBy, ...settings } = doc;
  return settings;
}

/** Current typed settings (cached; re-read when the file changes on disk). */
function getSettings() {
  return stripMeta(loadDocument());
}

/** Settings plus metadata and the read-only .env status, for the Settings UI. */
function getSettingsForUi() {
  const doc = loadDocument();
  return {
    revision: doc.revision,
    updatedAt: doc.updatedAt,
    updatedBy: doc.updatedBy,
    settings: stripMeta(doc),
    environment: getEnvironmentStatus(),
    options: { assetKeys: ASSET_KEYS, inventoryProviders: INVENTORY_PROVIDERS }
  };
}

function diffPaths(before, after, prefix = "") {
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  const changed = [];
  for (const key of keys) {
    const a = before?.[key];
    const b = after?.[key];
    const pathKey = prefix ? `${prefix}.${key}` : key;
    if (isPlainObject(a) && isPlainObject(b)) {
      changed.push(...diffPaths(a, b, pathKey));
    } else if (JSON.stringify(a) !== JSON.stringify(b)) {
      changed.push(pathKey);
    }
  }
  return changed;
}

function mergeSection(current, patch) {
  if (!isPlainObject(patch)) return patch === undefined ? current : patch;
  const out = isPlainObject(current) ? { ...current } : {};
  for (const [key, value] of Object.entries(patch)) {
    out[key] = isPlainObject(value) ? mergeSection(out[key], value) : value;
  }
  return out;
}

/**
 * Applies a partial update. `revision` must match the stored one (optimistic locking):
 * a stale form gets 409 instead of silently overwriting someone else's change.
 */
function updateSettings(patch, { revision, userEmail = "" } = {}) {
  if (!isPlainObject(patch)) throw httpError(400, "settings must be an object");
  const allowedSections = Object.keys(defaultSettings());
  const unknown = Object.keys(patch).filter((key) => !allowedSections.includes(key));
  if (unknown.length > 0) throw httpError(400, `Unknown settings: ${unknown.join(", ")}`);

  const doc = loadDocument();
  if (revision === undefined || revision === null || Number(revision) !== doc.revision) {
    throw httpError(409, "Settings were changed since you opened them. Reload settings and apply your change again.");
  }

  const previous = stripMeta(doc);
  const next = normalizeSettings(mergeSection(clone(previous), patch));
  validateSettings(next, previous, { userEmail });

  const changed = diffPaths(previous, next);
  if (changed.length === 0) return getSettingsForUi();

  writeDocument(buildDocument(next, { revision: doc.revision + 1, updatedBy: userEmail }));
  appendAudit({ by: userEmail || "unknown", revision: doc.revision + 1, changed });
  console.log(`[settings] Updated by ${userEmail || "unknown"} (revision ${doc.revision + 1}): ${changed.join(", ")}`);
  return getSettingsForUi();
}

/** Called once at startup: creates settings.json if needed and warns about leftover .env keys. */
function initSettings() {
  loadDocument();
  const leftovers = findLegacyEnvKeys();
  if (leftovers.length > 0) {
    console.warn(
      `[settings] These .env keys are ignored now (values live in server/db/settings.json) and can be removed: ${leftovers.join(", ")}`
    );
  }
}

module.exports = {
  SETTINGS_PATH,
  initSettings,
  getSettings,
  getSettingsForUi,
  updateSettings,
  getEnvironmentStatus,
  normalizeSettings,
  importFromEnv,
  ASSET_KEYS
};
