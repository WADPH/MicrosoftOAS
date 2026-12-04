const { getTenantConfig, getDefaultTenantKey, normalizeTenantKey } = require("./tenantConfig");
const { getSettings } = require("./settingsService");


const POSITIONS_CACHE_MS = 10 * 60 * 1000;

let tokenCache = null;
let positionsCache = null;

// Enabled flag from Settings; PTO_API_URL / PTO_API_SCOPE / PTO_TENANT stay in .env
function isEnabled() {
  return getSettings().integrations.pto.enabled;
}

// Tenant PTO signs people in with: its app credentials call the PTO API, and Object IDs are looked up there.
function getPtoTenantKey() {
  return normalizeTenantKey(process.env.PTO_TENANT || getDefaultTenantKey());
}

function getPtoConfig() {
  const baseUrl = String(process.env.PTO_API_URL || "").trim().replace(/\/+$/, "");
  const scope = String(process.env.PTO_API_SCOPE || "").trim();
  if (!baseUrl || !scope) {
    throw new Error("PTO integration is enabled but PTO_API_URL or PTO_API_SCOPE is missing");
  }
  return { baseUrl, scope, tenant: getTenantConfig(getPtoTenantKey()) };
}

async function getAccessToken() {
  if (tokenCache?.accessToken && Date.now() < tokenCache.expiresAt - 60_000) {
    return tokenCache.accessToken;
  }

  const { scope, tenant } = getPtoConfig();
  const body = new URLSearchParams({
    client_id: tenant.clientId,
    client_secret: tenant.clientSecret,
    grant_type: "client_credentials",
    scope
  });

  const response = await fetch(`https://login.microsoftonline.com/${tenant.tenantId}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body
  });

  if (!response.ok) {
    const txt = await response.text();
    throw new Error(`Failed to get PTO token: ${response.status} ${txt}`);
  }

  const data = await response.json();
  tokenCache = {
    accessToken: data.access_token,
    expiresAt: Date.now() + (data.expires_in || 3600) * 1000
  };
  return data.access_token;
}

const REQUEST_TIMEOUT_MS = 30_000;

// Builds a readable error from the PTO/Workflow error body:
// { code, message, traceId, errors: { field: [..] } } (or { success: false, message } on older endpoints)
function buildPtoError(status, body) {
  const fieldErrors = body && typeof body.errors === "object" && body.errors
    ? Object.entries(body.errors)
        .map(([field, messages]) => `${field}: ${[].concat(messages).join(", ")}`)
        .join("; ")
    : "";
  const parts = [body?.message || `PTO request failed (${status})`];
  if (fieldErrors) parts.push(fieldErrors);
  const meta = [body?.code, body?.traceId ? `traceId ${body.traceId}` : ""].filter(Boolean).join(", ");
  const error = new Error(meta ? `${parts.join(" - ")} (${meta})` : parts.join(" - "));
  error.status = status;
  error.code = body?.code || "";
  error.traceId = body?.traceId || "";
  return error;
}

/**
 * Calls the PTO / Workflow API with the OAS app token. Returns { status, data } where data is the
 * `data` of the { success, message, data } envelope. On 401/403 the cached token is dropped and the
 * call is retried once with a fresh token: a token issued before a new app role was granted
 * (e.g. ProcurementOrders.ReadWrite) does not carry that role.
 */
async function ptoRequest(method, path, body, { retried = false } = {}) {
  const { baseUrl } = getPtoConfig();
  const token = await getAccessToken();
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json; charset=utf-8";

  let response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
  } catch (networkError) {
    const error = new Error(`PTO request failed: ${networkError.message}`);
    error.status = 0;
    error.retryable = true;
    throw error;
  }

  if ((response.status === 401 || response.status === 403) && !retried) {
    tokenCache = null;
    return ptoRequest(method, path, body, { retried: true });
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.success === false) {
    const error = buildPtoError(response.status, data);
    error.retryable = response.status >= 500;
    throw error;
  }
  return { status: response.status, data: data.data };
}

async function ptoGet(path) {
  return (await ptoRequest("GET", path)).data;
}

async function getPositions() {
  if (positionsCache && Date.now() < positionsCache.expiresAt) {
    return positionsCache.positions;
  }

  const rows = await ptoGet("/api/pto/external/positions");
  const positions = (Array.isArray(rows) ? rows : [])
    .map((row) => ({
      name: String(row?.name || "").trim(),
      officialTitle: String(row?.officialTitle || "").trim()
    }))
    .filter((row) => row.name);

  positionsCache = { positions, expiresAt: Date.now() + POSITIONS_CACHE_MS };
  return positions;
}

module.exports = {
  isEnabled,
  getPtoTenantKey,
  getPositions,
  ptoRequest
};
