// PTO Procurement: standard IT orders for a new employee in Workflow (Procurement).
//
// API: <PTO_API_URL>/api/procurement/external (same host, app registration, token and scope as the
// PTO positions call; the OAS app needs the ProcurementOrders.ReadWrite application role).
//   GET  /item-types                          item keys OAS may order
//   POST /orders                              201 created / 200 existing (same externalReference)
//   GET  /orders/by-reference/{reference}     status of one order
//
// Rules from the Workflow team:
// - one equipment item = one order, each with its own externalReference (OAS-<taskId>-<item>);
//   re-sending a reference returns the existing order, so retries never create duplicates
// - itemDetails (optional, <=200) names the exact item when the item type is shared (peripherals)
// - comment (optional, <=2000) = the task's "Comment for procurement"
// - requesterMicrosoftId = Entra object ID of the admin who sends the order (Settings -> PTO -> Procurement)
// - newEmployeeCompany = HCM company name, set per company in Settings (Workflow validates the value)
// - status is polled by OAS (Workflow never calls back); polling stops once status is "Closed"
// - production only: any other environment answers 503

const { ptoRequest } = require("./pto.service");
const { getSettings, ASSET_KEYS } = require("./settingsService");
const { getTaskById, getTasksByType, updateTaskById } = require("./taskStore");
const { findCompanyMatcherByHints } = require("../parser");

const BASE_PATH = "/api/procurement/external";
const ITEM_TYPES_CACHE_MS = 10 * 60 * 1000;
const POLL_INTERVAL_MS = 4 * 60 * 60 * 1000; // "a few times a day per open order"
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const ASSET_LABELS = {
  laptop: "Laptop",
  monitor: "Monitor",
  keyboard: "Keyboard",
  mouse: "Mouse",
  headphones: "Headphones"
};

let itemTypesCache = null;
let pollTimer = null;
let polling = false;

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function text(value) {
  const clean = String(value ?? "").trim();
  return clean.toLowerCase() === "not specified" ? "" : clean;
}

function getProcurementSettings() {
  const { pto } = getSettings().integrations;
  return { ...pto.procurement, enabled: Boolean(pto.enabled && pto.procurement.enabled) };
}

function isEnabled() {
  return getProcurementSettings().enabled;
}

function buildExternalReference(taskId, asset) {
  return `OAS-${taskId}-${asset}`.slice(0, 100);
}

// itemDetails says exactly what is ordered when the Workflow item type is shared (e.g. keyboard,
// mouse and headphones all mapped to one "peripheral" type). Left out when the type already says it.
function buildItemDetails(asset, itemType) {
  if (!itemType || itemType === asset) return "";
  return (ASSET_LABELS[asset] || asset).slice(0, 200);
}

// ---------------------------------------------------------------------------
// API calls
// ---------------------------------------------------------------------------

async function getItemTypes({ force = false } = {}) {
  if (!force && itemTypesCache && Date.now() < itemTypesCache.expiresAt) {
    return itemTypesCache.items;
  }
  const { data } = await ptoRequest("GET", `${BASE_PATH}/item-types`);
  const rows = Array.isArray(data)
    ? data
    : data && typeof data === "object"
      ? Object.entries(data).map(([key, label]) => ({ key, label }))
      : [];
  const items = rows
    .map((row) => {
      if (typeof row === "string") return { key: row.toLowerCase(), label: row };
      const key = String(row?.key ?? row?.value ?? row?.id ?? row?.name ?? "").trim().toLowerCase();
      return { key, label: String(row?.label ?? row?.name ?? key).trim() };
    })
    .filter((row) => row.key);
  itemTypesCache = { items, expiresAt: Date.now() + ITEM_TYPES_CACHE_MS };
  return items;
}

function orderFromApi(data = {}, base = {}) {
  return {
    ...base,
    externalReference: String(data.externalReference || base.externalReference || ""),
    requestId: data.requestId ?? base.requestId ?? null,
    title: String(data.title ?? base.title ?? ""),
    requestedBy: String(data.requestedBy ?? base.requestedBy ?? ""),
    company: String(data.company ?? base.company ?? ""),
    itemType: String(data.itemType ?? base.itemType ?? ""),
    itemDetails: String(data.itemDetails ?? base.itemDetails ?? ""),
    quantity: data.quantity ?? base.quantity ?? 1,
    status: String(data.status ?? base.status ?? ""),
    stage: String(data.stage ?? base.stage ?? ""),
    stageTeam: String(data.stageTeam ?? base.stageTeam ?? ""),
    createdAt: String(data.createdAt ?? base.createdAt ?? ""),
    lastChangedAt: String(data.lastChangedAt ?? base.lastChangedAt ?? ""),
    closedAt: String(data.closedAt ?? ""),
    lastCheckedAt: new Date().toISOString(),
    error: ""
  };
}

function isClosed(order) {
  return String(order?.status || "").trim().toLowerCase() === "closed";
}

// ---------------------------------------------------------------------------
// Orders for a task
// ---------------------------------------------------------------------------

function resolveProcurementCompany(task) {
  const matcher = findCompanyMatcherByHints({
    companyCode: task.companyCode || task.company,
    companyDomain: task.companyDomain,
    email: task.email
  });
  const company = matcher ? getSettings().companies.find((row) => row.key === matcher.key) : null;
  return { company, procurementCompany: company?.procurementCompany || "" };
}

function describeOrder(order) {
  const label = ASSET_LABELS[order.asset] || order.asset;
  return order.requestId ? `${label} (request #${order.requestId})` : label;
}

/**
 * Creates one Workflow order per selected equipment item on the task. Items that already have an
 * order (requestId) are skipped; failed items keep their reference so a retry is always safe.
 * Throws for problems that block every item (disabled, no Microsoft ID, no company mapping).
 */
async function createOrdersForTask(taskId, { requesterEmail = "" } = {}) {
  const task = getTaskById(taskId);
  if (!task) throw httpError(404, "Task not found");
  const procurement = getProcurementSettings();
  if (!procurement.enabled) throw httpError(400, "PTO Procurement is disabled in Settings");

  const assets = ASSET_KEYS.filter((key) => Boolean(task.assets?.[key]));
  if (assets.length === 0) {
    return { created: 0, existing: 0, failed: [], orders: task.procurementOrders, skipped: "no_assets" };
  }

  const email = String(requesterEmail || "").trim().toLowerCase();
  const requester = procurement.requesters.find((row) => row.email === email);
  if (!requester) {
    throw httpError(400, `No Microsoft ID is set for ${email || "the current user"}. Add it in Settings -> PTO -> Procurement.`);
  }

  const { company, procurementCompany } = resolveProcurementCompany(task);
  if (!procurementCompany) {
    throw httpError(
      400,
      `Company ${company?.key || task.companyCode || task.company || "(none)"} has no procurement company. Set it in Settings -> Company matcher.`
    );
  }

  const name = text(task.fullName);
  if (!name) throw httpError(400, "The task has no employee name");

  // Optional free text from the task's Equipment tab, sent with every item's order
  const comment = text(task.procurementComment).slice(0, 2000);
  const orders = [...(task.procurementOrders || [])];
  const result = { created: 0, existing: 0, failed: [] };

  for (const asset of assets) {
    const index = orders.findIndex((order) => order.asset === asset);
    const current = index >= 0 ? orders[index] : null;
    if (current?.requestId) {
      result.existing += 1;
      continue;
    }

    const itemType = procurement.itemTypes[asset];
    const base = {
      asset,
      itemType,
      itemDetails: buildItemDetails(asset, itemType),
      externalReference: current?.externalReference || buildExternalReference(task.id, asset)
    };
    let next;
    if (!itemType) {
      next = { ...base, error: `No Workflow item type is mapped for ${ASSET_LABELS[asset]} (Settings -> PTO -> Procurement)` };
    } else {
      const startDate = text(task.startDate);
      const body = {
        externalReference: base.externalReference,
        requesterMicrosoftId: requester.microsoftId,
        itemType,
        itemDetails: base.itemDetails || undefined,
        quantity: 1,
        newEmployeeName: name.slice(0, 150),
        // Lets Workflow file the order on behalf of the new employee (their PTO user)
        newEmployeeEmail: text(task.email) || undefined,
        newEmployeeCompany: procurementCompany,
        // newEmployeePosition is not sent: Workflow only prints it in the description (not needed there)
        startDate: ISO_DATE.test(startDate) ? startDate : undefined,
        comment: comment || undefined
      };
      try {
        const { status, data } = await ptoRequest("POST", `${BASE_PATH}/orders`, body);
        next = orderFromApi(data, base);
        if (status === 201) result.created += 1;
        else result.existing += 1;
        console.log(`[procurement] ${status === 201 ? "Created" : "Existing"} order ${describeOrder(next)} for task ${task.id}`);
      } catch (error) {
        console.error(`[procurement] Order for ${asset} (task ${task.id}) failed: ${error.message}`);
        next = { ...current, ...base, error: error.message, lastCheckedAt: new Date().toISOString() };
      }
    }

    if (next.error) result.failed.push({ asset, message: next.error });
    if (index >= 0) orders[index] = next;
    else orders.push(next);
  }

  const updated = updateTaskById(task.id, { procurementOrders: orders });
  return { ...result, orders: updated?.procurementOrders || orders };
}

/** Re-reads the status of the task's open orders. Returns the updated orders and what changed. */
async function refreshOrdersForTask(taskId) {
  const task = getTaskById(taskId);
  if (!task) throw httpError(404, "Task not found");
  const orders = [...(task.procurementOrders || [])];
  const changes = [];

  for (let i = 0; i < orders.length; i += 1) {
    const order = orders[i];
    if (!order.requestId || isClosed(order)) continue;
    try {
      const { data } = await ptoRequest("GET", `${BASE_PATH}/orders/by-reference/${encodeURIComponent(order.externalReference)}`);
      const next = orderFromApi(data, order);
      if (next.status !== order.status || next.stage !== order.stage) {
        changes.push(`${describeOrder(next)}: ${next.stage || "-"} (${next.status || "-"})`);
      }
      orders[i] = next;
    } catch (error) {
      const message = error.status === 404 ? "Order not found in Workflow" : error.message;
      orders[i] = { ...order, error: message, lastCheckedAt: new Date().toISOString() };
    }
  }

  const updates = { procurementOrders: orders };
  if (changes.length > 0) {
    const logs = Array.isArray(task.executionLogs) ? task.executionLogs : [];
    const timestamp = new Date().toISOString();
    updates.executionLogs = [
      ...logs,
      ...changes.map((message) => ({ type: "info", message: `[procurement] ${message}`, timestamp }))
    ];
  }
  const updated = updateTaskById(task.id, updates);
  return { orders: updated?.procurementOrders || orders, changes };
}

// ---------------------------------------------------------------------------
// Background polling
// ---------------------------------------------------------------------------

async function pollOpenOrders() {
  if (polling || !isEnabled()) return { skipped: true };
  polling = true;
  let checked = 0;
  try {
    const tasks = getTasksByType("onboarding").filter((task) =>
      (task.procurementOrders || []).some((order) => order.requestId && !isClosed(order))
    );
    for (const task of tasks) {
      try {
        await refreshOrdersForTask(task.id);
        checked += 1;
      } catch (error) {
        console.warn(`[procurement] Status refresh failed for task ${task.id}: ${error.message}`);
      }
    }
    if (checked > 0) console.log(`[procurement] Refreshed open orders for ${checked} task(s)`);
    return { checked };
  } finally {
    polling = false;
  }
}

function startProcurementWorker() {
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    pollOpenOrders().catch((error) => console.error("[procurement] Poll failed", error.message));
  }, POLL_INTERVAL_MS);
}

module.exports = {
  isEnabled,
  resolveProcurementCompany,
  getItemTypes,
  createOrdersForTask,
  refreshOrdersForTask,
  pollOpenOrders,
  startProcurementWorker,
  POLL_INTERVAL_MS
};
