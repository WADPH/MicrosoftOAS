// Hands the assets picked on an onboarding to the new user, in the inventory system of the job.
// A new user reaches Snipe-IT / AMS some minutes after the account is created, so a job is tried
// right on approve and then every RETRY_MINUTES until TIMEOUT_MS. Each asset keeps its own result:
// a retry only tries the assets still pending, and an asset that can never go to the user (e.g.
// already someone else's) fails at once instead of being retried for a day.

const { listAssignTasks, updateAssignTaskById, getAssignTaskById } = require("./inventoryAssignStore");
const { getProvider, getProviderLabel, getService } = require("./inventory.service");
const { assetLabel } = require("./inventoryAsset");
const { getTaskById, updateTaskById } = require("./taskStore");

const RETRY_MINUTES = 5;
const CHECK_INTERVAL_MS = RETRY_MINUTES * 60 * 1000;
const TIMEOUT_MS = 24 * 60 * 60 * 1000;
const USER_NOT_FOUND = "user not found yet";
let running = false;

function nowIso() {
  return new Date().toISOString();
}

function isPastDeadline(task) {
  const created = Date.parse(task?.createdAt || "");
  return !Number.isNaN(created) && Date.now() - created >= TIMEOUT_MS;
}

function appendTaskLog(job, type, message) {
  const task = job?.taskId ? getTaskById(job.taskId) : null;
  if (!task) return;
  const logs = Array.isArray(task.executionLogs) ? task.executionLogs : [];
  updateTaskById(task.id, { executionLogs: [...logs, { type, message: `[${job.provider}] ${message}`, timestamp: nowIso() }] });
}

function tagsOf(assets) {
  return assets.map(assetLabel).join(", ") || "assets";
}

function pendingAssets(job) {
  return (job.assets || []).filter((asset) => asset.assignStatus === "pending");
}

function isDue(task) {
  if (!task || task.status !== "pending") return false;
  const when = Date.parse(task.nextAttemptAt || 0);
  if (Number.isNaN(when)) return true;
  return when <= Date.now();
}

function getNextAttemptAt(minutes = RETRY_MINUTES) {
  return new Date(Date.now() + minutes * 60 * 1000).toISOString();
}

/** Gives up on a job that kept failing for TIMEOUT_MS. */
function expireTask(job, attempts, lastError) {
  const label = getProviderLabel(job.provider);
  const hours = Math.round(TIMEOUT_MS / 3600000);
  const tags = tagsOf(pendingAssets(job));
  const reason = lastError === USER_NOT_FOUND
    ? `user ${job.email} did not appear in ${label} within ${hours} h`
    : `still failing after ${hours} h (${lastError})`;
  updateAssignTaskById(job.id, {
    status: "expired",
    lastAttemptAt: nowIso(),
    completedAt: nowIso(),
    attempts,
    error: `Timed out: ${reason}`
  });
  appendTaskLog(job, "error", `Assigning ${tags} stopped: ${reason}. Assign them in ${label} by hand.`);
  console.warn(`[inventory-worker] Job ${job.id}: expired after ${attempts} attempts`);
  return { ok: false, expired: true };
}

/** Waits for the next attempt, or gives up when the deadline has passed. */
function retryLater(job, attempts, error) {
  if (isPastDeadline(job)) return expireTask(job, attempts, error);
  updateAssignTaskById(job.id, {
    lastAttemptAt: nowIso(),
    nextAttemptAt: getNextAttemptAt(RETRY_MINUTES),
    attempts,
    error
  });
  return { ok: false, retry: true, error };
}

/** The inventory system was switched in Settings: the job stays undone and says so. */
function skipForProviderChange(job, currentProvider) {
  const oldLabel = getProviderLabel(job.provider);
  const error = `Provider changed to ${getProviderLabel(currentProvider)}; assign in ${oldLabel} by hand`;
  updateAssignTaskById(job.id, { status: "skipped", completedAt: nowIso(), error });
  appendTaskLog(job, "warning", `Assigning ${tagsOf(pendingAssets(job))} skipped: the inventory system is ${getProviderLabel(currentProvider)} now. Assign them in ${oldLabel} by hand.`);
  console.warn(`[inventory-worker] Job ${job.id}: skipped, provider changed from ${job.provider} to ${currentProvider}`);
  return { ok: false, skipped: true, reason: "provider_changed" };
}

async function processOneTask(task, { force = false } = {}) {
  const job = getAssignTaskById(task.id);
  if (!job || job.status !== "pending") return { skipped: true, reason: "not_pending" };
  if (!force && !isDue(job)) return { skipped: true, reason: "not_due" };

  const currentProvider = getProvider();
  if (!currentProvider) return { skipped: true, reason: "disabled" };
  if (job.provider !== currentProvider) return skipForProviderChange(job, currentProvider);

  const service = getService(job.provider);
  const label = getProviderLabel(job.provider);
  const attempts = Number(job.attempts || 0) + 1;

  let assignee;
  try {
    assignee = await service.findAssignee(job.email);
  } catch (error) {
    return retryLater(job, attempts, String(error.message || "unknown error"));
  }
  if (!assignee) return retryLater(job, attempts, USER_NOT_FOUND);

  const assets = job.assets.map((asset) => ({ ...asset }));
  let retryError = "";
  for (const asset of assets) {
    if (asset.assignStatus !== "pending") continue;
    try {
      await service.checkoutAsset(asset, assignee, { performedBy: job.performedBy });
      asset.assignStatus = "assigned";
      asset.assignedAt = nowIso();
      appendTaskLog(job, "success", `Assigned ${assetLabel(asset)} to ${job.email}`);
    } catch (error) {
      const message = String(error.message || "unknown error");
      if (error.retryable) {
        // The same cause (user not synced yet, system down) would fail the rest too
        retryError = message;
        break;
      }
      asset.assignStatus = "failed";
      asset.assignError = message;
      appendTaskLog(job, "error", `Could not assign ${assetLabel(asset)} to ${job.email}: ${message}. Assign it in ${label} by hand.`);
    }
    updateAssignTaskById(job.id, { assets });
  }

  const updated = { ...job, assets };
  if (pendingAssets(updated).length > 0) {
    updateAssignTaskById(job.id, { assets });
    return retryLater(updated, attempts, retryError || "unknown error");
  }

  const failed = assets.filter((asset) => asset.assignStatus === "failed");
  updateAssignTaskById(job.id, {
    assets,
    status: failed.length ? "failed" : "completed",
    completedAt: nowIso(),
    lastAttemptAt: nowIso(),
    attempts,
    error: failed.map((asset) => `${assetLabel(asset)}: ${asset.assignError}`).join("; ")
  });
  return { ok: failed.length === 0 };
}

async function processPendingAssignTasks(options = {}) {
  if (!getProvider()) {
    return { ok: true, skipped: true, reason: "disabled" };
  }

  if (running && !options.force) {
    return { ok: true, skipped: true, reason: "already_running" };
  }

  running = true;
  try {
    const tasks = listAssignTasks().filter((task) => task.status === "pending");
    const target = options.taskId
      ? tasks.filter((task) => task.id === options.taskId)
      : tasks.filter((task) => options.force ? true : isDue(task));

    const results = [];
    for (const task of target) {
      try {
        const result = await processOneTask(task, { force: Boolean(options.force) });
        results.push({ id: task.id, ...result });
      } catch (error) {
        // Unexpected (e.g. a store error): keep the job and try again later
        const message = String(error.message || "unknown error");
        const current = getAssignTaskById(task.id) || task;
        results.push({ id: task.id, ...retryLater(current, Number(current.attempts || 0) + 1, message) });
      }
    }

    return { ok: true, processed: results.length, results };
  } finally {
    running = false;
  }
}

function startInventoryAssignWorker() {
  setInterval(() => {
    processPendingAssignTasks().catch((error) => {
      console.error("[inventory-worker] periodic run failed", error.message);
    });
  }, CHECK_INTERVAL_MS);
}

module.exports = {
  CHECK_INTERVAL_MS,
  TIMEOUT_MS,
  processPendingAssignTasks,
  startInventoryAssignWorker
};
