// Inventory assign jobs: assets picked on an onboarding, handed to the new user by the worker.
// Each job belongs to one inventory system (provider) and keeps a result per asset, so a retry
// never hands out an asset twice.

const path = require("path");
const fs = require("fs");
const { normalizeInventoryAsset, normalizeProvider } = require("./inventoryAsset");

const DB_DIR = path.join(__dirname, "..", "db");
const DB_PATH = path.join(DB_DIR, "inventory_assign.json");
// Jobs of the Snipe-IT-only version; moved to DB_PATH on first use
const LEGACY_DB_PATH = path.join(DB_DIR, "snipeit_assign.json");
const RETRY_MINUTES = 5;
const ASSET_STATUSES = ["pending", "assigned", "failed"];

function ensureDbFile() {
  if (fs.existsSync(DB_PATH)) return;
  if (fs.existsSync(LEGACY_DB_PATH)) {
    fs.renameSync(LEGACY_DB_PATH, DB_PATH);
    console.log("[inventoryAssignStore] Moved snipeit_assign.json to inventory_assign.json");
    return;
  }
  fs.writeFileSync(DB_PATH, "[]", "utf8");
}

function readTasks() {
  ensureDbFile();
  const raw = fs.readFileSync(DB_PATH, "utf8");
  if (!raw.trim()) return [];

  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    console.error("[inventoryAssignStore] Failed to parse inventory_assign.json", error.message);
    return [];
  }
}

function writeTasks(tasks) {
  ensureDbFile();
  fs.writeFileSync(DB_PATH, JSON.stringify(tasks, null, 2), "utf8");
}

function normalizeJobAsset(raw, provider, jobStatus) {
  const asset = normalizeInventoryAsset({ ...raw, provider }, provider);
  if (!asset) return null;
  // Jobs saved before per-asset results: a completed job assigned all of them
  const fallback = jobStatus === "completed" ? "assigned" : "pending";
  const assignStatus = ASSET_STATUSES.includes(raw?.assignStatus) ? raw.assignStatus : fallback;
  return {
    ...asset,
    assignStatus,
    assignError: assignStatus === "failed" ? String(raw?.assignError || "").trim() : "",
    assignedAt: assignStatus === "assigned" && raw?.assignedAt ? String(raw.assignedAt) : null
  };
}

function normalizeTask(raw = {}) {
  const provider = normalizeProvider(raw.provider, "snipeit");
  const status = String(raw.status || "pending");
  const assets = Array.isArray(raw.assets)
    ? raw.assets.map((item) => normalizeJobAsset(item, provider, status)).filter(Boolean)
    : [];

  const now = new Date().toISOString();
  const createdAt = String(raw.createdAt || now);
  const createdAtMs = Date.parse(createdAt);
  const safeCreatedAt = Number.isNaN(createdAtMs) ? now : new Date(createdAtMs).toISOString();
  const attempts = Math.max(0, Number(raw.attempts || 0));
  const lastAttemptAt = raw.lastAttemptAt ? String(raw.lastAttemptAt) : null;
  const nextAttemptAt = raw.nextAttemptAt
    ? String(raw.nextAttemptAt)
    : new Date((Number.isNaN(createdAtMs) ? Date.now() : createdAtMs) + RETRY_MINUTES * 60 * 1000).toISOString();

  return {
    id: String(raw.id || `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`),
    type: "INVENTORY_ASSIGN",
    provider,
    status,
    email: String(raw.email || "").trim().toLowerCase(),
    // Admin who approved the onboarding; AMS names them in the asset history
    performedBy: String(raw.performedBy || "").trim().toLowerCase(),
    createdAt: safeCreatedAt,
    updatedAt: String(raw.updatedAt || safeCreatedAt),
    lastAttemptAt,
    nextAttemptAt,
    attempts,
    completedAt: raw.completedAt ? String(raw.completedAt) : null,
    error: raw.error ? String(raw.error) : "",
    taskId: raw.taskId ? String(raw.taskId) : "",
    assets
  };
}

function listAssignTasks() {
  return readTasks().map((item) => normalizeTask(item));
}

function addAssignTask({ provider, email, assets, taskId, performedBy }) {
  const normalized = normalizeTask({
    provider,
    email,
    assets: (assets || []).map((asset) => ({ ...asset, assignStatus: "pending" })),
    taskId,
    performedBy,
    status: "pending",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    nextAttemptAt: new Date().toISOString(),
    attempts: 0
  });

  const tasks = listAssignTasks();
  tasks.unshift(normalized);
  writeTasks(tasks);
  return normalized;
}

function getAssignTaskById(id) {
  return listAssignTasks().find((item) => item.id === id) || null;
}

function removeAssignTaskById(id) {
  const tasks = listAssignTasks();
  const index = tasks.findIndex((item) => item.id === id);
  if (index === -1) return null;
  const [removed] = tasks.splice(index, 1);
  writeTasks(tasks);
  return removed;
}

function updateAssignTaskById(id, patch = {}) {
  const tasks = listAssignTasks();
  const index = tasks.findIndex((item) => item.id === id);
  if (index === -1) return null;
  const merged = {
    ...tasks[index],
    ...patch,
    updatedAt: new Date().toISOString()
  };
  const normalized = normalizeTask(merged);
  tasks[index] = normalized;
  writeTasks(tasks);
  return normalized;
}

module.exports = {
  listAssignTasks,
  addAssignTask,
  getAssignTaskById,
  updateAssignTaskById,
  removeAssignTaskById,
  normalizeTask
};
