// One shape for assets of both inventory systems (Snipe-IT and AMS), as stored in tasks and jobs.
//   Snipe-IT: numeric `id` + `asset_tag`; AMS: `asset_tag` only (phones have neither, only a name).

const PROVIDERS = ["snipeit", "ams"];
// Kinds an onboarding can pick: laptop = Snipe-IT laptop prefix / AMS type PC (mini PCs included)
const PICK_TYPES = ["laptop", "monitor"];

function text(value) {
  return String(value ?? "").trim();
}

function normalizeProvider(value, fallback = "") {
  const provider = text(value).toLowerCase();
  return PROVIDERS.includes(provider) ? provider : fallback;
}

/**
 * @param {object} raw
 * @param {string} [fallbackProvider] used for rows saved before AMS existed (always Snipe-IT)
 */
function normalizeInventoryAsset(raw, fallbackProvider = "snipeit") {
  if (!raw || typeof raw !== "object") return null;
  const provider = normalizeProvider(raw.provider, fallbackProvider);
  const id = raw.id === null || raw.id === undefined || raw.id === "" ? null : Number(raw.id);
  const asset = {
    provider,
    id: Number.isFinite(id) ? id : null,
    asset_tag: text(raw.asset_tag ?? raw.assetTag),
    type: text(raw.type).toLowerCase(),
    name: text(raw.name),
    model: text(raw.model),
    category: text(raw.category),
    serial: text(raw.serial),
    notes: text(raw.notes),
    companyName: text(raw.companyName)
  };
  if (provider === "snipeit" && (asset.id === null || !asset.asset_tag)) return null;
  if (provider === "ams" && !asset.asset_tag && !asset.name) return null;
  return asset;
}

function normalizeInventoryAssets(list, fallbackProvider = "snipeit") {
  return (Array.isArray(list) ? list : []).map((row) => normalizeInventoryAsset(row, fallbackProvider)).filter(Boolean);
}

/** How the asset is named in logs and messages: its tag, or its name when it has none (AMS phones). */
function assetLabel(asset) {
  return text(asset?.asset_tag) || text(asset?.name) || (asset?.id != null ? `#${asset.id}` : "unknown asset");
}

/** Same physical asset? Snipe-IT by id, AMS by tag (any case). */
function assetKey(asset) {
  if (!asset) return "";
  if (asset.provider === "snipeit") return `snipeit:${asset.id}`;
  return `ams:${text(asset.asset_tag || asset.name).toLowerCase()}`;
}

module.exports = {
  PROVIDERS,
  PICK_TYPES,
  normalizeProvider,
  normalizeInventoryAsset,
  normalizeInventoryAssets,
  assetLabel,
  assetKey
};
