// "PTO user": after approve, tell PTO about the new hire so PTO creates the user, then start the
// task's Procurement (Workflow) orders. Part of PTO Procurement: runs only while it is enabled.
//
//   POST {PTO_API_URL}/api/pto/external/onboarded-employees   (app role PtoEmployees.Create)
//
// Flow per onboarding task:
// 1. The Microsoft ID must come from the PTO tenant. A user created in another tenant appears there
//    only after cross-tenant (MTO) sync: the job waits (status waiting_sync) until the Object ID
//    lookup finds the user, at most SYNC_LIMIT_MS. Then nothing is sent to PTO (sync_timeout).
// 2. Send once, then every RETRY_MS while PTO has not handled the call:
//      2xx -> completed (created / already_created / already_in_pto) or needs_hr (HR was e-mailed)
//      400 -> failed, no retry (bad data)
//      401/403, any other status, timeout -> retry, at most SEND_LIMIT_MS, then failed
// 3. Procurement starts on the first final answer (2xx, 400, missing data, sync timeout), or after
//    PROCUREMENT_GRACE_MS of failed attempts while sending keeps retrying. With a 2xx, Workflow
//    files the orders on behalf of the new user; otherwise the name only goes into the description.
// Nothing here changes the task status: problems show on the job and in the task log.
// Console logs carry only task id, outcome and HTTP status (no personal data).

const {
  ACTIVE_STATUSES,
  listPersonJobs,
  getPersonJobById,
  getPersonJobByTaskId,
  addPersonJob,
  updatePersonJobById
} = require("./ptoPersonStore");
const { getTaskById, updateTaskById } = require("./taskStore");
const { ptoRequest } = require("./pto.service");
const {
  isEnabled: isProcurementEnabled,
  createOrdersForTask,
  resolveProcurementCompany
} = require("./procurement.service");

const PERSON_PATH = "/api/pto/external/onboarded-employees";
const RETRY_MS = 5 * 60 * 1000;
const PROCUREMENT_GRACE_MS = 15 * 60 * 1000;
const SYNC_LIMIT_MS = 24 * 60 * 60 * 1000;
const SEND_LIMIT_MS = 24 * 60 * 60 * 1000;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const inFlight = new Set();

function iso(ms = Date.now()) {
  return new Date(ms).toISOString();
}

function msSince(value) {
  const at = Date.parse(value || "");
  return Number.isNaN(at) ? 0 : Date.now() - at;
}

function text(value) {
  const clean = String(value ?? "").trim();
  return clean.toLowerCase() === "not specified" ? "" : clean;
}

function appendTaskLog(taskId, type, message) {
  const task = getTaskById(taskId);
  if (!task) return;
  const logs = Array.isArray(task.executionLogs) ? task.executionLogs : [];
  updateTaskById(task.id, { executionLogs: [...logs, { type, message: `[pto-user] ${message}`, timestamp: iso() }] });
}

// ---------------------------------------------------------------------------
// Payload
// ---------------------------------------------------------------------------

/** Body for PTO, or { error } naming what is missing. Optional fields are left out when empty. */
function buildPersonPayload(task) {
  const missing = [];
  const microsoftId = text(task.entraObjectId);
  const email = text(task.email);
  const fullName = text(task.fullName);
  const position = text(task.position);
  const joinDate = text(task.startDate);
  const { company, procurementCompany } = resolveProcurementCompany(task);

  if (!microsoftId) missing.push("Microsoft ID (PTO tenant)");
  if (!email) missing.push("email");
  if (!fullName) missing.push("full name");
  if (!procurementCompany) missing.push(`procurement company for ${company?.key || task.companyCode || task.company || "the company"}`);
  if (!position) missing.push("position");
  if (typeof task.isResident !== "boolean") missing.push("residency");
  if (!ISO_DATE.test(joinDate)) missing.push("join date");
  if (missing.length) return { error: `Missing ${missing.join(", ")}` };

  const optional = (value) => text(value) || undefined;
  const optionalDate = (value) => (ISO_DATE.test(text(value)) ? text(value) : undefined);
  return {
    body: {
      microsoftId,
      email,
      fullName,
      fullNameAzerbaijani: optional(task.fullNameAzerbaijani),
      company: procurementCompany,
      position,
      isResident: task.isResident,
      joinDate,
      leaveDate: optionalDate(task.leaveDate),
      grade: optional(task.grade),
      idSerialNumber: optional(task.idSerialNumber),
      birthDate: optionalDate(task.birthDate)
    }
  };
}

// ---------------------------------------------------------------------------
// Procurement step
// ---------------------------------------------------------------------------

// Procurement can be started from two places at once: the periodic pass and the Object ID worker
// (expireSyncForTask, outside the inFlight guard). "procurement" only leaves "waiting" after the
// orders call returns, so without this lock both could create the Workflow orders.
const procurementInFlight = new Set();

async function runProcurement(jobId, reason) {
  if (procurementInFlight.has(jobId)) return getPersonJobById(jobId);
  procurementInFlight.add(jobId);
  try {
    return await runProcurementOnce(jobId, reason);
  } finally {
    procurementInFlight.delete(jobId);
  }
}

async function runProcurementOnce(jobId, reason) {
  const job = getPersonJobById(jobId);
  if (!job || job.procurement !== "waiting") return job;

  if (!isProcurementEnabled()) {
    return updatePersonJobById(
      job.id,
      { procurement: "skipped", procurementAt: iso(), procurementMessage: "PTO Procurement is disabled" },
      { result: "procurement", message: "Skipped: PTO Procurement is disabled" }
    );
  }

  try {
    const result = await createOrdersForTask(job.taskId, { requesterEmail: job.requesterEmail });
    if (result.skipped === "no_assets") {
      return updatePersonJobById(
        job.id,
        { procurement: "skipped", procurementAt: iso(), procurementMessage: "No equipment selected" },
        { result: "procurement", message: `Skipped (${reason}): no equipment selected` }
      );
    }
    const summary = `${result.created} created, ${result.existing} already existed, ${result.failed.length} failed`;
    const failed = result.failed.length > 0;
    appendTaskLog(
      job.taskId,
      failed ? "error" : "success",
      `Procurement orders (${reason}): ${summary}${failed ? ` - ${result.failed.map((row) => `${row.asset}: ${row.message}`).join("; ")}` : ""}`
    );
    console.log(`[pto-user] Task ${job.taskId}: procurement ${summary}`);
    return updatePersonJobById(
      job.id,
      { procurement: failed ? "failed" : "done", procurementAt: iso(), procurementMessage: summary },
      { result: "procurement", message: `Started (${reason}): ${summary}` }
    );
  } catch (error) {
    appendTaskLog(job.taskId, "error", `Procurement orders failed (${reason}): ${error.message}`);
    console.warn(`[pto-user] Task ${job.taskId}: procurement failed (${error.status || "error"})`);
    return updatePersonJobById(
      job.id,
      { procurement: "failed", procurementAt: iso(), procurementMessage: error.message },
      { result: "procurement", message: `Failed (${reason}): ${error.message}` }
    );
  }
}

// ---------------------------------------------------------------------------
// One job
// ---------------------------------------------------------------------------

function finish(job, patch, historyEntry, logType, logMessage) {
  const updated = updatePersonJobById(job.id, { ...patch, completedAt: iso() }, historyEntry);
  if (logMessage) appendTaskLog(job.taskId, logType, logMessage);
  return updated;
}

async function sendToPto(job, task) {
  const attempts = job.attempts + 1;
  const now = iso();
  const firstAttemptAt = job.firstAttemptAt || now;
  const attemptPatch = { attempts, lastAttemptAt: now, firstAttemptAt };

  const payload = buildPersonPayload(task);
  if (payload.error) {
    console.warn(`[pto-user] Task ${task.id}: not sent (missing data)`);
    finish(
      job,
      { ...attemptPatch, status: "failed", error: payload.error },
      { result: "failed", message: `Not sent: ${payload.error}` },
      "error",
      `PTO user not created: ${payload.error}. Onboard the person in PTO by hand.`
    );
    return runProcurement(job.id, "PTO user not sent");
  }

  try {
    const { status, data } = await ptoRequest("POST", PERSON_PATH, payload.body);
    const outcome = String(data?.outcome || "").trim();
    const reasons = Array.isArray(data?.reasons) ? data.reasons.map((reason) => String(reason)) : [];
    console.log(`[pto-user] Task ${task.id}: HTTP ${status}, outcome ${outcome || "-"}`);
    const needsHr = outcome === "needs_hr";
    finish(
      job,
      { ...attemptPatch, status: needsHr ? "needs_hr" : "completed", outcome, reasons, httpStatus: status, error: "" },
      { result: outcome || "ok", message: `HTTP ${status}${reasons.length ? `: ${reasons.join(", ")}` : ""}` },
      needsHr ? "error" : "success",
      needsHr
        ? `PTO did not create the user (${reasons.join(", ") || "no reason given"}); PTO e-mailed HR to onboard them by hand`
        : `PTO user ${outcome === "created" ? "created" : `already there (${outcome || "ok"})`}`
    );
    return runProcurement(job.id, needsHr ? "PTO needs HR" : "PTO user ready");
  } catch (error) {
    const httpStatus = Number(error.status) || 0;
    console.warn(`[pto-user] Task ${task.id}: HTTP ${httpStatus || "no answer"}`);

    if (httpStatus === 400) {
      finish(
        job,
        { ...attemptPatch, status: "failed", httpStatus, error: error.message },
        { result: "failed", message: `HTTP 400: ${error.message}` },
        "error",
        `PTO refused the request: ${error.message}`
      );
      return runProcurement(job.id, "PTO refused");
    }

    const sinceFirst = msSince(firstAttemptAt);
    if (sinceFirst >= SEND_LIMIT_MS) {
      finish(
        job,
        { ...attemptPatch, status: "failed", httpStatus, error: error.message },
        { result: "failed", message: `Gave up after ${attempts} attempts: ${error.message}` },
        "error",
        `PTO did not answer for ${Math.round(SEND_LIMIT_MS / 3600000)} h; giving up. Onboard the person in PTO by hand.`
      );
      return runProcurement(job.id, "PTO unreachable");
    }

    const authProblem = httpStatus === 401 || httpStatus === 403;
    updatePersonJobById(
      job.id,
      { ...attemptPatch, httpStatus, nextAttemptAt: iso(Date.now() + RETRY_MS), error: error.message },
      {
        result: authProblem ? "auth_error" : "retry",
        message: `Attempt ${attempts}: ${authProblem ? "token or role problem (PtoEmployees.Create?) - " : ""}${error.message}`
      }
    );
    if (sinceFirst >= PROCUREMENT_GRACE_MS) {
      return runProcurement(job.id, `PTO not answering for ${Math.round(PROCUREMENT_GRACE_MS / 60000)} min`);
    }
    return getPersonJobById(job.id);
  }
}

async function processOneJob(jobId, { force = false } = {}) {
  const job = getPersonJobById(jobId);
  if (!job || !ACTIVE_STATUSES.has(job.status)) return job;

  const task = getTaskById(job.taskId);
  if (!task) {
    return updatePersonJobById(
      job.id,
      { status: "failed", completedAt: iso(), error: "Onboarding task no longer exists" },
      { result: "failed", message: "Onboarding task no longer exists" }
    );
  }

  if (job.status === "waiting_sync") {
    if (!text(task.entraObjectId)) {
      if (Date.parse(job.syncDeadlineAt || "") <= Date.now()) return expireSync(job.id);
      return job;
    }
    updatePersonJobById(
      job.id,
      { status: "pending", nextAttemptAt: iso() },
      { result: "synced", message: "User found in the PTO tenant" }
    );
    return sendToPto(getPersonJobById(job.id), task);
  }

  // pending
  const due = Date.parse(job.nextAttemptAt || "") <= Date.now();
  if (!force && !due) {
    // Sending is waiting for its next retry; Procurement may still be due
    if (job.firstAttemptAt && msSince(job.firstAttemptAt) >= PROCUREMENT_GRACE_MS) {
      return runProcurement(job.id, `PTO not answering for ${Math.round(PROCUREMENT_GRACE_MS / 60000)} min`);
    }
    return job;
  }
  return sendToPto(job, task);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Queues (or restarts) the PTO user job for an approved onboarding task. A re-approve sends again:
 * PTO remembers each e-mail, so it never creates or mails twice.
 */
function queuePtoPersonJob({ taskId, requesterEmail }) {
  const task = getTaskById(taskId);
  if (!task) return null;
  const hasObjectId = Boolean(text(task.entraObjectId));
  const fields = {
    taskId: task.id,
    email: task.email,
    requesterEmail,
    status: hasObjectId ? "pending" : "waiting_sync",
    outcome: "",
    reasons: [],
    httpStatus: null,
    attempts: 0,
    syncDeadlineAt: iso(Date.now() + SYNC_LIMIT_MS),
    firstAttemptAt: null,
    lastAttemptAt: null,
    nextAttemptAt: iso(),
    completedAt: null,
    error: "",
    procurement: "waiting",
    procurementAt: null,
    procurementMessage: ""
  };
  const note = hasObjectId ? "Queued on approve" : "Queued on approve; waiting for the user in the PTO tenant";
  const existing = getPersonJobByTaskId(task.id);
  if (existing) {
    return updatePersonJobById(existing.id, fields, { result: "queued", message: `Re-queued on approve (${note})` });
  }
  return addPersonJob(fields, note);
}

/** Called by the Object ID lookup when it gives up: the user never appeared in the PTO tenant. */
async function expireSync(jobId) {
  const job = getPersonJobById(jobId);
  if (!job || job.status !== "waiting_sync") return job;
  console.warn(`[pto-user] Task ${job.taskId}: user not in PTO tenant in time, not sent`);
  finish(
    job,
    { status: "sync_timeout", error: "User did not appear in the PTO tenant in time" },
    { result: "sync_timeout", message: `User not in the PTO tenant after ${Math.round(SYNC_LIMIT_MS / 3600000)} h; nothing sent to PTO` },
    "error",
    `User did not appear in the PTO tenant within ${Math.round(SYNC_LIMIT_MS / 3600000)} h; PTO user not created. Onboard the person in PTO by hand.`
  );
  return runProcurement(job.id, "user not synced to PTO tenant");
}

async function expireSyncForTask(taskId) {
  const job = getPersonJobByTaskId(taskId);
  return job ? expireSync(job.id) : null;
}

/** True while Procurement for the task must wait for PTO (manual "Create missing orders" is blocked). */
function isProcurementWaitingForPto(taskId) {
  const job = getPersonJobByTaskId(taskId);
  return Boolean(job && job.procurement === "waiting" && ACTIVE_STATUSES.has(job.status));
}

async function processPtoPersonJobs({ jobId = "", taskId = "", force = false } = {}) {
  if (!isProcurementEnabled()) return { ok: true, skipped: true, reason: "disabled" };
  const targets = listPersonJobs()
    .filter((job) => ACTIVE_STATUSES.has(job.status) || job.procurement === "waiting")
    .filter((job) => (!jobId || job.id === jobId) && (!taskId || job.taskId === taskId));

  const results = [];
  for (const job of targets) {
    if (inFlight.has(job.id)) continue;
    inFlight.add(job.id);
    try {
      let updated = await processOneJob(job.id, { force });
      // A finished job whose Procurement did not run (e.g. the server stopped in between)
      if (updated && !ACTIVE_STATUSES.has(updated.status) && updated.procurement === "waiting") {
        updated = await runProcurement(updated.id, "after PTO answer");
      }
      results.push({ id: job.id, status: updated?.status, procurement: updated?.procurement });
    } catch (error) {
      console.error(`[pto-user] Task ${job.taskId}: processing failed`, error.message);
      results.push({ id: job.id, error: error.message });
    } finally {
      inFlight.delete(job.id);
    }
  }
  return { ok: true, processed: results.length, results };
}

let timer = null;
function startPtoPersonWorker() {
  if (timer) return;
  timer = setInterval(() => {
    processPtoPersonJobs().catch((error) => console.error("[pto-user] periodic run failed", error.message));
  }, RETRY_MS);
}

module.exports = {
  RETRY_MS,
  PROCUREMENT_GRACE_MS,
  SYNC_LIMIT_MS,
  queuePtoPersonJob,
  processPtoPersonJobs,
  expireSyncForTask,
  isProcurementWaitingForPto,
  startPtoPersonWorker
};
