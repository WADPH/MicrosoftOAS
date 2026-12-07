const PROGRESS_STEPS = ["Created", "Licensing", "Provisioned", "Completed"];

const ASSET_LABELS = {
  laptop: "Laptop",
  monitor: "Monitor",
  keyboard: "Keyboard",
  mouse: "Mouse",
  headphones: "Headphones"
};

const state = {
  tasks: [],
  userRole: null, // 'admin' or 'spectator'
  // Equipment orders are shown only with PTO Procurement on; their status is read from Workflow
  procurementEnabled: false,
  isLoading: false
};

function byId(id) {
  return document.getElementById(id);
}

function applyTheme(theme) {
  const value = theme === "dark" ? "dark" : "light";
  document.documentElement.dataset.theme = value;
  document.body.dataset.theme = value;
  try {
    localStorage.setItem("theme", value);
  } catch {
    // ignore
  }
}

function initTheme() {
  const btn = byId("themeBtn");
  if (!btn) return;
  let stored = "light";
  try {
    stored = localStorage.getItem("theme") || "light";
  } catch {
    stored = "light";
  }
  applyTheme(stored);
  btn.addEventListener("click", () => {
    const next = document.body.dataset.theme === "dark" ? "light" : "dark";
    applyTheme(next);
  });
}

function mapStatusToStage(status) {
  const normalized = String(status || "").trim().toLowerCase();
  if (normalized === "done") return "Completed";
  if (normalized === "provisioned") return "Provisioned";
  if (normalized === "unlicensed") return "Licensing";
  return "Created";
}

function stageDescription(stage) {
  if (stage === "Created") return "Task is created and queued for onboarding actions.";
  if (stage === "Licensing") return "Account is prepared, but license purchase/request is in progress.";
  if (stage === "Provisioned") return "Account and access are ready. Remaining step is workplace handoff.";
  return "Employee is onboarded and actively working.";
}

function selectedAssets(task) {
  const assets = task?.assets || {};
  return Object.keys(ASSET_LABELS).filter((key) => Boolean(assets[key]));
}

function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// Read-only view of one item's Workflow order (task.procurementOrders, refreshed by the server)
function describeAssetOrder(task, asset) {
  const order = (task.procurementOrders || []).find((row) => row.asset === asset);
  const label = ASSET_LABELS[asset] || asset;
  if (!order || (!order.requestId && !order.error)) {
    return { label, css: "notOrdered", stage: "", title: "Not ordered in Workflow yet" };
  }
  if (!order.requestId) {
    return { label, css: "failed", stage: "Error", title: order.error };
  }
  const closed = String(order.status || "").trim().toLowerCase() === "closed";
  const stage = closed ? "Closed" : order.stage || order.status || "Open";
  const parts = [`Request #${order.requestId}`, `Status: ${order.status || "-"}`];
  if (order.stage) parts.push(`Stage: ${order.stage}`);
  if (order.stageTeam) parts.push(`Team: ${order.stageTeam}`);
  if (order.lastCheckedAt) parts.push(`Checked: ${new Date(order.lastCheckedAt).toLocaleString()}`);
  if (order.error) parts.push(`Last check failed: ${order.error}`);
  return { label, css: closed ? "delivered" : "pending", stage, title: parts.join("\n") };
}

function renderRoadmap(stage) {
  const stageIndex = PROGRESS_STEPS.indexOf(stage);
  return PROGRESS_STEPS.map((item, index) => {
    const done = index < stageIndex ? "done" : "";
    const active = index === stageIndex ? "active" : "";
    const pulsing = index === stageIndex && stage !== "Completed" ? "pulsing" : "";
    return `<div class="progressStep ${done} ${active} ${pulsing}">${esc(item)}</div>`;
  }).join("");
}

function renderTasks(tasks) {
  const list = byId("progressList");
  if (!list) return;
  list.removeAttribute("aria-busy");
  const previousOpenStateById = new Map(
    Array.from(list.querySelectorAll("details.progressTaskCard[data-task-id]"))
      .map((node) => [String(node.getAttribute("data-task-id") || "").trim(), node.hasAttribute("open")])
      .filter(([id]) => Boolean(id))
  );
  if (!Array.isArray(tasks) || tasks.length === 0) {
    list.innerHTML = `<div class="managerEmpty">No onboarding tasks yet.</div>`;
    return;
  }

  const rows = tasks.map((task) => {
    const stage = mapStatusToStage(task.status);
    const assets = state.procurementEnabled ? selectedAssets(task) : [];
    const employeeLabel = `${task.fullName || "Employee"}${task.email ? ` · ${task.email}` : ""}`;
    const taskId = String(task.id || "").trim();
    const isDefaultOpen = stage !== "Completed";
    const isOpen = taskId && previousOpenStateById.has(taskId)
      ? Boolean(previousOpenStateById.get(taskId))
      : isDefaultOpen;
    const openAttr = isOpen ? "open" : "";
    
    const assetsHtml = assets.length > 0
      ? `<div class="progressAssetsWrap">
          <div class="metaSmall">Equipment orders (status from Workflow Procurement):</div>
          <div class="progressAssetsList">
            ${assets.map((asset) => {
              const view = describeAssetOrder(task, asset);
              const stage = view.stage ? ` <span class="assetStatusStage">· ${esc(view.stage)}</span>` : "";
              return `<span class="assetPill assetStatusPill ${view.css}" title="${esc(view.title)}">${esc(view.label)}${stage}</span>`;
            }).join("")}
          </div>
        </div>`
      : "";

    return `
      <details class="progressTaskCard" data-task-id="${esc(taskId)}" ${openAttr}>
        <summary class="progressTaskHeader">
          <span class="progressTaskEmployee">${esc(employeeLabel)}</span>
          <span class="pill">${esc(stage)}</span>
        </summary>
        <div class="progressTaskBody">
          <div class="progressRoadmap">${renderRoadmap(stage)}</div>
          <div class="progressDescription">${esc(stageDescription(stage))}</div>
          ${assetsHtml}
        </div>
      </details>
    `;
  });
  list.innerHTML = rows.join("");
}

async function api(path, options = {}) {
  const response = await fetch(path, { 
    headers: { "Content-Type": "application/json" },
    ...options
  });
  if (response.status === 401 || response.status === 403) {
    window.location.href = "/";
    throw new Error("Unauthorized");
  }
  if (!response.ok) {
    throw new Error(await response.text() || `HTTP ${response.status}`);
  }
  return response.json();
}

async function loadProgress() {
  if (state.isLoading) return;
  state.isLoading = true;

  try {
    // Config is re-read on every poll so switching PTO Procurement in Settings shows up here
    const [data] = await Promise.all([api("/progress/tasks"), loadPageConfig().then(applyPageConfig)]);
    state.tasks = Array.isArray(data) ? data : [];
    renderTasks(state.tasks);
  } finally {
    state.isLoading = false;
  }
}

async function loadPageConfig() {
  try {
    const result = await api("/progress/user-role");
    state.userRole = result.role || "spectator";
    state.procurementEnabled = Boolean(result.procurementEnabled);
  } catch (error) {
    console.error("Failed to load page config:", error.message);
    state.userRole = "spectator";
    state.procurementEnabled = false;
  }
}

function initNavigation() {
  const backBtn = byId("backToMainBtn");
  if (backBtn) {
    backBtn.addEventListener("click", () => {
      window.location.href = "/";
    });
  }
}

function applyPageConfig() {
  byId("assetStatusLegend")?.classList.toggle("hidden", !state.procurementEnabled);
}

async function init() {
  initTheme();
  initNavigation();
  await loadProgress();
  setInterval(() => {
    loadProgress().catch(() => {});
  }, 15000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      loadProgress().catch(() => {});
    }
  });
}

init().catch((error) => {
  const list = byId("progressList");
  if (list) {
    list.removeAttribute("aria-busy");
    list.innerHTML = `<div class="managerEmpty">Failed to load tasks: ${esc(error.message)}</div>`;
  }
});
