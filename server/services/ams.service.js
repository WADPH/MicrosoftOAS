// AMS (Asset Management System, written in-house): hands assets to people and takes them back.
// AMS_URL / AMS_API_KEY stay in .env; whether AMS is the inventory system is chosen in Settings.
// People are identified by email, assets by their tag; AMS syncs a person it does not know yet
// from Entra ID on checkout. Every change shows in the asset's history as "Via OAS".

const { getSettings } = require("./settingsService");
const { httpError, requestJson } = require("./inventoryHttp");

// Offboarding returns everything to this status (AMS: Admin -> Lookups -> Statuses)
const CHECKIN_STATUS = "In storage";
// OAS pick type -> AMS asset type. "laptop" is every PC, mini PCs (MPC-) included.
const AMS_TYPE_BY_PICK_TYPE = { laptop: "PC", monitor: "MONITOR" };

function isEnabled() {
  return getSettings().integrations.inventory.provider === "ams";
}

/** Base address of AMS, without /api/v1 (accepted with it too). */
function getBaseUrl() {
  return String(process.env.AMS_URL || "").trim().replace(/\/+$/, "").replace(/\/api\/v1$/i, "");
}

function getApiKey() {
  return String(process.env.AMS_API_KEY || "").trim();
}

function assertEnabled() {
  if (!isEnabled()) {
    throw httpError(400, "AMS integration is disabled");
  }
}

function assertConfigured() {
  const baseUrl = getBaseUrl();
  const apiKey = getApiKey();
  if (!baseUrl || !apiKey) {
    throw httpError(400, "AMS_URL or AMS_API_KEY is not configured", { retryable: true });
  }
  return { baseUrl, apiKey };
}

async function amsRequest(method, endpoint, body) {
  assertEnabled();
  const { baseUrl, apiKey } = assertConfigured();
  const { json } = await requestJson("AMS", `${baseUrl}/api/v1${endpoint}`, {
    method,
    apiKey,
    body,
    pickMessage: (data, raw) => data?.error || raw
  });
  return json;
}

function isEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || "").trim());
}

/** Optional fields sent with every change; AMS names performedBy in the history when it knows them. */
function historyFields({ performedBy, note } = {}) {
  const fields = {};
  if (isEmail(performedBy)) fields.performedBy = String(performedBy).trim().toLowerCase();
  const text = String(note || "").trim();
  if (text) fields.note = text.slice(0, 500);
  return fields;
}

function toInventoryAsset(item, type = "") {
  return {
    provider: "ams",
    id: null,
    asset_tag: String(item?.assetTag || "").trim(),
    type: type || String(item?.type || "").trim().toLowerCase(),
    name: String(item?.name || "").trim(),
    model: String(item?.model || "").trim(),
    category: String(item?.category || "").trim(),
    serial: String(item?.serial || "").trim(),
    notes: "",
    companyName: ""
  };
}

function personPath(email) {
  const normalized = String(email || "").trim().toLowerCase();
  if (!normalized) throw httpError(400, "email is required");
  return `/users/${encodeURIComponent(normalized)}`;
}

/** Free assets of a kind (laptop / monitor): AMS lists them by type, ready status and no holder. */
async function listAvailableAssets(type) {
  const amsType = AMS_TYPE_BY_PICK_TYPE[type];
  if (!amsType) throw httpError(400, `Unknown asset type: ${type}`);
  const data = await amsRequest("GET", `/assets/available?type=${encodeURIComponent(amsType)}`);
  const rows = Array.isArray(data?.assets) ? data.assets : [];
  return rows
    .map((item) => toInventoryAsset(item, type))
    .filter((asset) => asset.asset_tag)
    .sort((a, b) => b.asset_tag.localeCompare(a.asset_tag, undefined, { numeric: true, sensitivity: "base" }));
}

/**
 * What a person holds: assets (phones too, which have no tag) and accessories.
 * `person` is null when AMS does not know them.
 */
async function getHeldItems(email) {
  try {
    const data = await amsRequest("GET", `${personPath(email)}/assets`);
    return {
      person: data?.person || null,
      assets: (Array.isArray(data?.assets) ? data.assets : []).map((item) => ({
        ...toInventoryAsset(item),
        checkedOutAt: item?.checkedOutAt || null
      })),
      accessories: (Array.isArray(data?.accessories) ? data.accessories : []).map((item) => ({
        name: String(item?.name || "").trim(),
        category: String(item?.category || "").trim(),
        quantity: Math.max(1, Number(item?.quantity) || 1),
        assignedAt: item?.assignedAt || null
      }))
    };
  } catch (error) {
    if (Number(error.status) === 404) return { person: null, assets: [], accessories: [] };
    throw error;
  }
}

/** AMS finds the person itself on checkout (syncing them from Entra ID when new). */
async function findAssignee(email) {
  return { email: String(email || "").trim().toLowerCase() };
}

async function holdsAsset(email, assetTag) {
  const held = await getHeldItems(email);
  const tag = String(assetTag || "").trim().toLowerCase();
  return held.assets.some((asset) => asset.asset_tag.toLowerCase() === tag);
}

/**
 * Checks one asset out to the person. Errors carry `retryable`: true while the person is not in
 * AMS yet (Entra ID has not put them into the employees group), false when the asset cannot go
 * to them at all (not found, not ready, already someone else's, account disabled).
 */
async function checkoutAsset(asset, assignee, context = {}) {
  const tag = String(asset?.asset_tag || "").trim();
  if (!tag) throw httpError(400, "Asset tag is missing");

  try {
    await amsRequest("POST", `/assets/${encodeURIComponent(tag)}/checkout`, {
      email: assignee.email,
      ...historyFields(context)
    });
  } catch (error) {
    const status = Number(error.status);
    if (status === 404 && !/\btag\b/i.test(error.message)) {
      error.retryable = true; // the person, not the asset, is unknown so far
    }
    // An earlier attempt may have gone through without us hearing the answer
    if (status === 409 && (await holdsAsset(assignee.email, tag).catch(() => false))) return;
    throw error;
  }
}

/**
 * Takes back everything the person holds (assets to "In storage", accessories returned).
 * @returns {Promise<{ found: boolean, checkedIn: number, accessoriesReturned: number, skipped: {asset: string, reason: string}[] }>}
 */
async function checkinAll(email, context = {}) {
  try {
    const data = await amsRequest("POST", `${personPath(email)}/checkin-all`, {
      status: CHECKIN_STATUS,
      ...historyFields(context)
    });
    return {
      found: true,
      checkedIn: Number(data?.checkedIn) || 0,
      accessoriesReturned: Number(data?.accessoriesReturned) || 0,
      skipped: (Array.isArray(data?.skipped) ? data.skipped : []).map((row) => ({
        asset: String(row?.asset || "").trim(),
        reason: String(row?.reason || "").trim()
      }))
    };
  } catch (error) {
    if (Number(error.status) === 404) return { found: false, checkedIn: 0, accessoriesReturned: 0, skipped: [] };
    throw error;
  }
}

module.exports = {
  CHECKIN_STATUS,
  isEnabled,
  getBaseUrl,
  listAvailableAssets,
  getHeldItems,
  findAssignee,
  checkoutAsset,
  checkinAll,
  assertEnabled
};
