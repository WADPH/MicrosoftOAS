// The inventory system chosen in Settings (none, Snipe-IT or AMS) behind one interface.
// The two systems work independently: assets of one are never sent to the other.

const { getSettings } = require("./settingsService");
const snipeit = require("./snipeit.service");
const ams = require("./ams.service");

const PROVIDER_LABELS = { snipeit: "Snipe-IT", ams: "AMS" };
const SERVICES = { snipeit, ams };

/** "snipeit", "ams" or "" when no inventory system is used. */
function getProvider() {
  return getSettings().integrations.inventory.provider || "";
}

function isEnabled() {
  return Boolean(getProvider());
}

function getProviderLabel(provider = getProvider()) {
  return PROVIDER_LABELS[provider] || "Inventory";
}

/** Service of a provider (current one by default); null when none is chosen. */
function getService(provider = getProvider()) {
  return SERVICES[provider] || null;
}

function getInventoryConfig() {
  const provider = getProvider();
  const service = getService(provider);
  const { snipeit: snipeitSettings } = getSettings().integrations;
  return {
    enabled: Boolean(provider),
    provider,
    label: getProviderLabel(provider),
    url: service ? service.getBaseUrl() : "",
    // Snipe-IT picks assets by tag prefix, AMS by type
    laptopPrefix: provider === "snipeit" ? snipeitSettings.laptopPrefix : "",
    monitorPrefix: provider === "snipeit" ? snipeitSettings.monitorPrefix : "",
    checkinStatus: provider === "ams" ? ams.CHECKIN_STATUS : ""
  };
}

module.exports = {
  PROVIDER_LABELS,
  getProvider,
  getProviderLabel,
  getService,
  isEnabled,
  getInventoryConfig
};
