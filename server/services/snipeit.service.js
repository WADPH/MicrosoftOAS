const { getSettings } = require("./settingsService");
const { httpError, requestJson } = require("./inventoryHttp");

// The inventory system and the asset-tag prefixes come from Settings; SNIPEIT_URL / SNIPEIT_API_KEY stay in .env
function isEnabled() {
  return getSettings().integrations.inventory.provider === "snipeit";
}

function getBaseUrl() {
  return String(process.env.SNIPEIT_URL || "").trim().replace(/\/+$/, "");
}

function getApiKey() {
  return String(process.env.SNIPEIT_API_KEY || "").trim();
}

function assertEnabled() {
  if (!isEnabled()) {
    throw httpError(400, "Snipe-IT integration is disabled");
  }
}

function assertConfigured() {
  const baseUrl = getBaseUrl();
  const apiKey = getApiKey();
  if (!baseUrl || !apiKey) {
    throw httpError(400, "SNIPEIT_URL or SNIPEIT_API_KEY is not configured", { retryable: true });
  }
  return { baseUrl, apiKey };
}

function isReadyToDeploy(statusLabel) {
  const raw = String(statusLabel || "").trim().toLowerCase();
  if (!raw) return true;
  return raw.includes("ready") && raw.includes("deploy");
}

function messageText(messages) {
  if (!messages) return "";
  if (typeof messages === "string") return messages;
  if (Array.isArray(messages)) return messages.map(messageText).filter(Boolean).join("; ");
  if (typeof messages === "object") return Object.values(messages).map(messageText).filter(Boolean).join("; ");
  return String(messages);
}

function normalizeHardware(item) {
  const assignedTo = item?.assigned_to;
  const statusLabel =
    item?.status_label?.name || item?.status_label?.status_meta || item?.status_label?.status_type || item?.status_label || "";

  return {
    id: Number(item?.id),
    asset_tag: String(item?.asset_tag || "").trim(),
    name: String(item?.name || "").trim(),
    model: String(item?.model?.name || item?.model_number || item?.model || "").trim(),
    category: String(item?.category?.name || "").trim(),
    serial: String(item?.serial || "").trim(),
    notes: String(item?.notes || "").trim(),
    companyName: String(item?.company?.name || item?.company || "").trim(),
    assigned_to: assignedTo || null,
    status_label: String(statusLabel || "").trim()
  };
}

/** The asset as OAS stores it (inventoryAsset shape). */
function toInventoryAsset(item, type = "") {
  return {
    provider: "snipeit",
    id: item.id,
    asset_tag: item.asset_tag,
    type,
    name: item.name,
    model: item.model,
    category: item.category,
    serial: item.serial,
    notes: item.notes,
    companyName: item.companyName
  };
}

async function snipeitRequest(method, endpoint, body) {
  assertEnabled();
  const { baseUrl, apiKey } = assertConfigured();

  const { json } = await requestJson("Snipe-IT", `${baseUrl}/api/v1${endpoint}`, {
    method,
    apiKey,
    body,
    pickMessage: (data, raw) => messageText(data?.messages) || data?.message || raw
  });

  // Snipe-IT answers 200 with { status: "error" } when it refuses e.g. a checkout
  if (json && json.status === "error") {
    throw httpError(422, messageText(json.messages) || "Snipe-IT refused the request");
  }

  return json;
}

function getPrefixForType(type) {
  const { laptopPrefix, monitorPrefix } = getSettings().integrations.snipeit;
  if (type === "laptop") return laptopPrefix;
  if (type === "monitor") return monitorPrefix;
  return "";
}

async function getAssetsByPrefix(prefix, limit = 200) {
  const normalizedPrefix = String(prefix || "").trim();
  if (!normalizedPrefix) return [];

  const pageSize = Math.min(Math.max(Number(limit) || 200, 1), 500);
  const query = `/hardware?limit=${pageSize}&search=${encodeURIComponent(normalizedPrefix)}`;
  const data = await snipeitRequest("GET", query);
  const rows = Array.isArray(data?.rows) ? data.rows : [];

  return rows
    .map(normalizeHardware)
    .filter((item) => item.asset_tag.startsWith(normalizedPrefix))
    .filter((item) => item.assigned_to == null)
    .filter((item) => isReadyToDeploy(item.status_label))
    .sort((a, b) => String(b.asset_tag || "").localeCompare(String(a.asset_tag || ""), undefined, { numeric: true, sensitivity: "base" }));
}

/** Free assets of a kind (laptop / monitor), picked by the prefix set in Settings. */
async function listAvailableAssets(type) {
  const prefix = getPrefixForType(type);
  if (!prefix) throw httpError(400, `Unknown asset type: ${type}`);
  const rows = await getAssetsByPrefix(prefix, 500);
  return rows.map((item) => toInventoryAsset(item, type));
}

async function getAssetByTag(assetTag) {
  const normalizedTag = String(assetTag || "").trim();
  if (!normalizedTag) return null;
  const data = await snipeitRequest("GET", `/hardware?limit=50&search=${encodeURIComponent(normalizedTag)}`);
  const rows = Array.isArray(data?.rows) ? data.rows : [];
  const exact = rows.map(normalizeHardware).find((item) => item.asset_tag === normalizedTag);
  return exact || null;
}

async function getUserByEmail(email) {
  const normalized = String(email || "").trim().toLowerCase();
  if (!normalized) return null;

  const data = await snipeitRequest("GET", `/users?limit=50&search=${encodeURIComponent(normalized)}`);
  const rows = Array.isArray(data?.rows) ? data.rows : [];

  const exact = rows.find((user) => {
    const userEmail = String(user?.email || "").trim().toLowerCase();
    const username = String(user?.username || "").trim().toLowerCase();
    return userEmail === normalized || username === normalized;
  });

  return exact || null;
}

async function assignAsset(assetId, userId) {
  const hardwareId = Number(assetId);
  const targetUser = Number(userId);
  if (!Number.isFinite(hardwareId) || !Number.isFinite(targetUser)) {
    throw httpError(400, "Invalid assetId or userId");
  }

  return snipeitRequest("POST", `/hardware/${hardwareId}/checkout`, {
    checkout_to_type: "user",
    assigned_user: targetUser
  });
}

/**
 * Resolves who gets the assets; null while the user is not in Snipe-IT yet (it syncs new users
 * on its own schedule), so the assign job waits and tries again.
 */
async function findAssignee(email) {
  const user = await getUserByEmail(email);
  return user?.id ? { userId: Number(user.id) } : null;
}

/** Checks one asset out to the assignee found by findAssignee. */
async function checkoutAsset(asset, assignee) {
  let assetId = Number(asset?.id);
  if (!Number.isFinite(assetId) && asset?.asset_tag) {
    const found = await getAssetByTag(asset.asset_tag);
    assetId = Number(found?.id);
  }
  if (!Number.isFinite(assetId)) {
    throw httpError(404, `Asset ${asset?.asset_tag || "unknown"} was not found in Snipe-IT`);
  }
  await assignAsset(assetId, assignee.userId);
}

async function getAssignedAssetsByEmail(email) {
  const user = await getUserByEmail(email);
  if (!user?.id) return [];

  try {
    const data = await snipeitRequest("GET", `/users/${encodeURIComponent(String(user.id))}/assets`);
    const rows = Array.isArray(data?.rows) ? data.rows : Array.isArray(data) ? data : [];
    return rows
      .map(normalizeHardware)
      .filter((item) => Number.isFinite(item.id) && item.asset_tag)
      .map((item) => toInventoryAsset(item));
  } catch (error) {
    if (Number(error.status || 0) !== 404) throw error;
  }

  const fallback = await snipeitRequest("GET", `/hardware?limit=500&search=${encodeURIComponent(String(email || "").trim())}`);
  const rows = Array.isArray(fallback?.rows) ? fallback.rows : [];
  return rows
    .map(normalizeHardware)
    .filter((item) => Number(item?.assigned_to?.id) === Number(user.id))
    .map((item) => toInventoryAsset(item));
}

async function checkinAsset(assetId) {
  const hardwareId = Number(assetId);
  if (!Number.isFinite(hardwareId)) {
    throw httpError(400, "Invalid assetId");
  }
  return snipeitRequest("POST", `/hardware/${hardwareId}/checkin`, {});
}

module.exports = {
  isEnabled,
  getBaseUrl,
  getPrefixForType,
  listAvailableAssets,
  findAssignee,
  checkoutAsset,
  getAssignedAssetsByEmail,
  checkinAsset,
  assertEnabled
};
