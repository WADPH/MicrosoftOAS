// Job store for "PTO user": one job per onboarding task that tells PTO about the new hire
// (POST /api/pto/external/onboarded-employees) and then starts the task's Procurement orders.
// Same file-backed pattern as objectIdLookupStore.js.

const path = require("path");
const fs = require("fs");
const crypto = require("crypto");

const DB_PATH = path.join(__dirname, "..", "db", "pto_person_jobs.json");
const MAX_HISTORY = 50;

// waiting_sync: the user is not visible in the PTO tenant yet (cross-tenant sync), nothing sent
// pending:      Object ID known, sending to PTO (retried every 5 min while PTO has not handled it)
// completed:    PTO answered 2xx (created / already_created / already_in_pto)
// needs_hr:     PTO answered 2xx but did not create the user; HR was e-mailed (see reasons)
// failed:       PTO answered 400, required data was missing, or PTO never answered within the limit
// sync_timeout: the user never appeared in the PTO tenant within the limit; nothing sent
const ACTIVE_STATUSES = new Set(["waiting_sync", "pending"]);

// Procurement step of the job: waiting -> done | failed | skipped
const PROCUREMENT_STATES = new Set(["waiting", "done", "failed", "skipped"]);

function ensureDbFile() {
  if (!fs.existsSync(DB_PATH)) {
    fs.writeFileSync(DB_PATH, "[]", "utf8");
  }
}

function readJobs() {
  ensureDbFile();
  const raw = fs.readFileSync(DB_PATH, "utf8");
  if (!raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    console.error("[ptoPersonStore] Failed to parse pto_person_jobs.json", error.message);
    return [];
  }
}

function writeJobs(jobs) {
  ensureDbFile();
  const tmpPath = `${DB_PATH}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(jobs, null, 2), "utf8");
  fs.renameSync(tmpPath, DB_PATH);
}

function optionalDate(value) {
  return value ? String(value) : null;
}

function normalizeJob(raw = {}) {
  const now = new Date().toISOString();
  const history = Array.isArray(raw.history)
    ? raw.history
        .map((entry) => ({
          at: String(entry?.at || now),
          result: String(entry?.result || "info"),
          message: String(entry?.message || "")
        }))
        .slice(-MAX_HISTORY)
    : [];
  const procurement = String(raw.procurement || "waiting");

  return {
    id: String(raw.id || crypto.randomUUID()),
    type: "PTO_PERSON",
    status: String(raw.status || "pending"),
    taskId: String(raw.taskId || ""),
    email: String(raw.email || "").trim().toLowerCase(),
    // Admin who approved the task: Procurement orders are sent with their Microsoft ID
    requesterEmail: String(raw.requesterEmail || "").trim().toLowerCase(),
    outcome: String(raw.outcome || ""),
    reasons: Array.isArray(raw.reasons) ? raw.reasons.map((reason) => String(reason)) : [],
    httpStatus: Number.isFinite(Number(raw.httpStatus)) ? Number(raw.httpStatus) : null,
    attempts: Math.max(0, Number(raw.attempts || 0)),
    createdAt: String(raw.createdAt || now),
    updatedAt: String(raw.updatedAt || now),
    syncDeadlineAt: optionalDate(raw.syncDeadlineAt),
    firstAttemptAt: optionalDate(raw.firstAttemptAt),
    lastAttemptAt: optionalDate(raw.lastAttemptAt),
    nextAttemptAt: optionalDate(raw.nextAttemptAt) || now,
    completedAt: optionalDate(raw.completedAt),
    error: raw.error ? String(raw.error) : "",
    procurement: PROCUREMENT_STATES.has(procurement) ? procurement : "waiting",
    procurementAt: optionalDate(raw.procurementAt),
    procurementMessage: String(raw.procurementMessage || ""),
    history
  };
}

function listPersonJobs() {
  return readJobs().map((job) => normalizeJob(job));
}

function getPersonJobById(id) {
  return listPersonJobs().find((job) => job.id === id) || null;
}

function getPersonJobByTaskId(taskId) {
  return listPersonJobs().find((job) => job.taskId === String(taskId)) || null;
}

function addPersonJob(fields, note) {
  const now = new Date().toISOString();
  const job = normalizeJob({
    ...fields,
    createdAt: now,
    updatedAt: now,
    history: note ? [{ at: now, result: "queued", message: note }] : []
  });
  const jobs = listPersonJobs();
  jobs.unshift(job);
  writeJobs(jobs);
  return job;
}

function updatePersonJobById(id, patch = {}, historyEntry = null) {
  const jobs = listPersonJobs();
  const index = jobs.findIndex((job) => job.id === id);
  if (index === -1) return null;
  const now = new Date().toISOString();
  const history = historyEntry ? [...jobs[index].history, { at: now, ...historyEntry }] : jobs[index].history;
  jobs[index] = normalizeJob({ ...jobs[index], ...patch, history, updatedAt: now });
  writeJobs(jobs);
  return jobs[index];
}

function removePersonJobById(id) {
  const jobs = listPersonJobs();
  const index = jobs.findIndex((job) => job.id === id);
  if (index === -1) return null;
  const [removed] = jobs.splice(index, 1);
  writeJobs(jobs);
  return removed;
}

module.exports = {
  ACTIVE_STATUSES,
  listPersonJobs,
  getPersonJobById,
  getPersonJobByTaskId,
  addPersonJob,
  updatePersonJobById,
  removePersonJobById
};
