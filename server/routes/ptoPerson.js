// Admin routes for the "PTO user" background jobs (see services/ptoPersonWorker.js)
const express = require("express");
const { listPersonJobs, getPersonJobById, removePersonJobById, ACTIVE_STATUSES } = require("../services/ptoPersonStore");
const { processPtoPersonJobs, RETRY_MS } = require("../services/ptoPersonWorker");
const { processPendingLookups } = require("../services/objectIdLookupWorker");
const { getPendingJobByTaskId: getPendingLookupByTaskId } = require("../services/objectIdLookupStore");

const router = express.Router();

// ?status=active (default) | all | <status>, optional &taskId=
router.get("/jobs", (req, res) => {
  const status = String(req.query.status || "active").trim().toLowerCase();
  const taskId = String(req.query.taskId || "").trim();
  const jobs = listPersonJobs()
    .filter((job) => status === "all" || (status === "active" ? ACTIVE_STATUSES.has(job.status) : job.status === status))
    .filter((job) => !taskId || job.taskId === taskId);
  return res.json({ ok: true, jobs, retryIntervalMs: RETRY_MS });
});

// Runs the job now. A job still waiting for cross-tenant sync first re-checks the PTO tenant.
router.post("/jobs/:id/force", async (req, res) => {
  const job = getPersonJobById(req.params.id);
  if (!job) {
    return res.status(404).json({ ok: false, error: "Job not found" });
  }
  try {
    if (job.status === "waiting_sync") {
      const lookup = getPendingLookupByTaskId(job.taskId);
      if (lookup) await processPendingLookups({ jobId: lookup.id, force: true });
    }
    const result = await processPtoPersonJobs({ jobId: job.id, force: true });
    return res.json({ ok: true, result, job: getPersonJobById(job.id) });
  } catch (error) {
    return res.status(500).json({ ok: false, error: error.message || "Force run failed" });
  }
});

router.delete("/jobs/:id", (req, res) => {
  const removed = removePersonJobById(req.params.id);
  if (!removed) {
    return res.status(404).json({ ok: false, error: "Job not found" });
  }
  return res.json({ ok: true, removed });
});

module.exports = router;
