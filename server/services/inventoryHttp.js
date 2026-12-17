// JSON over HTTP for the inventory systems, with a timeout and errors that say whether a retry can help.

const REQUEST_TIMEOUT_MS = 20 * 1000;

function httpError(status, message, { retryable = false } = {}) {
  const error = new Error(message);
  error.status = status;
  error.retryable = retryable;
  return error;
}

/**
 * A retry can help after a network error or timeout (no status), a server error, rate limiting,
 * or a key problem (fixed in .env, then the next attempt works). Anything else is final.
 */
function isRetryableStatus(status) {
  const code = Number(status || 0);
  return !code || code >= 500 || code === 401 || code === 403 || code === 408 || code === 429;
}

/**
 * @returns {Promise<{ status: number, json: object, raw: string }>} only for a 2xx answer
 * @throws an error with `status` and `retryable`; `message` comes from `pickMessage(json, raw)`
 */
async function requestJson(label, url, { method = "GET", apiKey, body, pickMessage } = {}) {
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
        "Content-Type": "application/json"
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
  } catch (error) {
    const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
    const message = timedOut
      ? `${label} did not answer within ${REQUEST_TIMEOUT_MS / 1000} s`
      : `${label} is unreachable: ${error?.cause?.message || error?.message || "network error"}`;
    throw httpError(0, message, { retryable: true });
  }

  const raw = await response.text();
  let json = {};
  try {
    json = raw ? JSON.parse(raw) : {};
  } catch {
    json = {};
  }

  if (!response.ok) {
    const picked = typeof pickMessage === "function" ? pickMessage(json, raw) : "";
    const message = String(picked || `${label} request failed (${response.status})`);
    throw httpError(response.status, message, { retryable: isRetryableStatus(response.status) });
  }

  return { status: response.status, json, raw };
}

/**
 * Status to answer the browser with. The browser takes 401/403 as the end of its own session, so a
 * key problem upstream, a server error there or no answer at all becomes 502; other 4xx stay.
 */
function toClientStatus(error) {
  const status = Number(error?.status || 0);
  if (status >= 400 && status < 500 && status !== 401 && status !== 403) return status;
  return 502;
}

module.exports = {
  REQUEST_TIMEOUT_MS,
  toClientStatus,
  httpError,
  isRetryableStatus,
  requestJson
};
