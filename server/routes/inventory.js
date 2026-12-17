const express = require("express");
const { getInventoryConfig, getService } = require("../services/inventory.service");
const { PICK_TYPES } = require("../services/inventoryAsset");
const { toClientStatus } = require("../services/inventoryHttp");
const {
  listAssignTasks,
  removeAssignTaskById,
  getAssignTaskById
} = require("../services/inventoryAssignStore");
const { processPendingAssignTasks, CHECK_INTERVAL_MS } = require("../services/inventoryAssignWorker");

const router = express.Router();

router.get("/config", (req, res) => {
  return res.json({
    ok: true,
    ...getInventoryConfig(),
    checkIntervalMs: CHECK_INTERVAL_MS
  });
});

// Free assets of a kind (laptop / monitor) in the chosen inventory system
router.get("/assets", async (req, res) => {
  try {
    const service = getService();
    if (!service) {
      return res.json({ ok: true, enabled: false, assets: [] });
    }

    const type = String(req.query.type || "").trim().toLowerCase();
    if (!PICK_TYPES.includes(type)) {
      return res.status(400).json({ ok: false, error: `type must be one of: ${PICK_TYPES.join(", ")}` });
    }

    const assets = await service.listAvailableAssets(type);
    return res.json({ ok: true, enabled: true, assets });
  } catch (error) {
    return res.status(toClientStatus(error)).json({ ok: false, error: error.message || "Failed to fetch assets" });
  }
});

router.get("/assign-tasks", (req, res) => {
  const status = String(req.query.status || "pending").trim().toLowerCase();
  const taskId = String(req.query.taskId || "").trim();
  let tasks = listAssignTasks();

  if (status !== "all") {
    tasks = tasks.filter((task) => String(task.status || "").toLowerCase() === status);
  }
  if (taskId) {
    tasks = tasks.filter((task) => task.taskId === taskId);
  }

  return res.json({ ok: true, tasks, checkIntervalMs: CHECK_INTERVAL_MS });
});

router.post("/assign-tasks/:id/force", async (req, res) => {
  const task = getAssignTaskById(req.params.id);
  if (!task) {
    return res.status(404).json({ ok: false, error: "Task not found" });
  }

  try {
    const result = await processPendingAssignTasks({ taskId: task.id, force: true });
    return res.json({ ok: true, result, task: getAssignTaskById(task.id) });
  } catch (error) {
    return res.status(500).json({ ok: false, error: error.message || "Force assign failed" });
  }
});

router.delete("/assign-tasks/:id", (req, res) => {
  const removed = removeAssignTaskById(req.params.id);
  if (!removed) {
    return res.status(404).json({ ok: false, error: "Task not found" });
  }
  return res.json({ ok: true, removed });
});

module.exports = router;
