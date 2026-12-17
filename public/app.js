const state = {
  tasks: [],
  selectedId: null,
  companyDomains: [],
  companyCodes: [],
  companyMatchers: [],
  currentUser: null,
  userEditedLicenseSubject: false,
  userEditedLicenseBody: false,
  userEditedAssetsSubject: false,
  userEditedAssetsBody: false,
  zammadEnabled: false,
  pto: {
    enabled: false,
    positions: []
  },
  zammadAgents: [],
  selectedZammadAgentId: null,
  settings: null,
  licenseAvailability: {
    available: null,
    tenant: "",
    found: false
  },
  // Inventory system chosen in Settings (Snipe-IT or AMS); see loadInventoryConfig
  inventoryConfig: {
    enabled: false,
    provider: "",
    label: "Inventory",
    url: "",
    laptopPrefix: "",
    monitorPrefix: "",
    checkinStatus: "",
    checkIntervalMs: 15 * 60 * 1000
  },
  availableInventoryAssets: [],
  inventoryAssetLoading: false,
  inventoryAssetRequestId: 0,
  selectedInventoryModalType: null,
  selectedInventoryAssetsDraft: [],
  onboardingGroupSelectionTouched: false,
  groupPicker: {
    context: null,
    onApply: null,
    selected: [],
    selectedTenant: "",
    tenants: [],
    groups: [],
    groupCacheByTenant: {},
    loading: false,
    requestId: 0,
    tenantLocked: false
  },
  taskMode: "onboarding",
  offboardingTasks: [],
  offboardingSelectedId: null,
  offboarding: {
    tenants: [],
    selectedTenant: "",
    licenseDefaults: {
      to: [],
      cc: []
    },
    selectedUser: null,
    userCandidates: [],
    usersLoading: false,
    userRequestId: 0,
    relatedAccounts: [],
    inventoryAssets: [],
    // AMS only: accessories the leaver holds (check-in-all returns them with the assets)
    inventoryAccessories: [],
    deleteUser: true,
    sendLicenseCancelEmail: true,
    licenseCancelMail: {
      to: [],
      cc: [],
      subject: "",
      body: ""
    },
    userEditedLicenseSubject: false,
    userEditedLicenseBody: false
  },
  sessionExpiredNotified: false,
  appView: "main",
  sessionWatchTimer: null,
  taskSort: {
    onboarding: { field: null, statuses: null, direction: "asc" },
    offboarding: { field: null, statuses: null, direction: "asc" }
  }
};

const ONBOARDING_STATUS_OPTIONS = ["error", "pending", "unlicensed", "provisioned", "done"];
const OFFBOARDING_STATUS_OPTIONS = ["error", "pending", "done"];
const ONBOARDING_FILTER_STATUSES = ["done", "provisioned", "unlicensed", "pending", "error"];
const OFFBOARDING_FILTER_STATUSES = ["done", "pending", "error"];

// Browser-console log for the auth/startup flow. (It used to also POST to /debug/log, an endpoint
// the server never had: every page load produced 404s and sent /auth/user data nowhere.)
function serverLog(message, level = "INFO") {
  console.log(`[${level}] ${message}`);
}

async function checkAuthStatus() {
  try {
    serverLog("Checking auth status...");
    const response = await fetch("/auth/user");
    const data = await response.json();
    serverLog(`Auth status: ${JSON.stringify(data)}`);
    return data;
  } catch (error) {
    serverLog(`Status check failed: ${error.message}`, "ERROR");
    return { authenticated: false };
  }
}

function showLoginScreen() {
  serverLog("Showing login screen");
  el("loginScreen")?.classList.remove("hidden");
  el("appScreen")?.classList.add("hidden");
}

function showAppScreen() {
  serverLog("Showing app screen");
  el("loginScreen")?.classList.add("hidden");
  el("appScreen")?.classList.remove("hidden");
}

function initAuth() {
  serverLog("Initializing auth handlers");
  try {
    const loginBtn = el("microsoftLoginBtn");
    const logoutBtn = el("logoutBtn");

    serverLog(`loginBtn exists? ${!!loginBtn}`);
    serverLog(`logoutBtn exists? ${!!logoutBtn}`);

    if (loginBtn) {
      serverLog("Found login button, attaching handler");
      loginBtn.addEventListener("click", (e) => {
        serverLog("Login button CLICKED!");
        e.preventDefault();
        serverLog("Redirecting to /auth/login");
        window.location.href = "/auth/login";
      });
      serverLog("Login button handler attached successfully");
    } else {
      serverLog("Login button NOT FOUND", "WARN");
    }

    if (logoutBtn) {
      serverLog("Found logout button, attaching handler");
      logoutBtn.addEventListener("click", (e) => {
        serverLog("Logout button CLICKED!");
        e.preventDefault();
        window.location.href = "/auth/logout";
      });
      serverLog("Logout button handler attached successfully");
    }
  } catch (error) {
    serverLog(`initAuth() error: ${error.message}`, "ERROR");
  }
}

async function initApp() {
  serverLog("initApp() started");
  const status = await checkAuthStatus();

  if (!status.authenticated) {
    serverLog("Not authenticated, showing login");
    showLoginScreen();
    return;
  }

  serverLog("Authenticated, showing app");
  state.currentUser = status.user;
  if (el("userEmail")) {
    el("userEmail").textContent = state.currentUser.email || "User";
  }

  initTheme();
  setupActions();

  if (state.sessionWatchTimer) {
    clearInterval(state.sessionWatchTimer);
  }
  state.sessionWatchTimer = setInterval(() => {
    checkAuthStatus()
      .then((session) => {
        if (!session?.authenticated) {
          showSessionExpiredNotice();
        }
      })
      .catch(() => {});
  }, 15000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    checkAuthStatus()
      .then((session) => {
        if (!session?.authenticated) {
          showSessionExpiredNotice();
        }
      })
      .catch(() => {});
  });

  // Critical path for first paint: only onboarding data that is needed immediately.
  await Promise.all([
    loadMeta(),
    loadTasks()
  ]);
  showAppScreen();

  // Non-critical data is loaded in background to keep initial load responsive.
  loadInventoryConfig().catch(() => {});
  loadFeatureFlags().catch(() => {});
  loadPtoMeta().catch(() => {});
  loadOffboardingMeta().catch(() => {});
  loadOffboardingTasks().catch(() => {});
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: {
      "Content-Type": "application/json"
    },
    ...options
  });

  if (response.status === 401 || response.status === 403) {
    showSessionExpiredNotice();
    throw new Error("Session expired. Reload the page and sign in again.");
  }

  if (!response.ok) {
    const body = await response.text();
    throw new Error(body || `HTTP ${response.status}`);
  }

  return response.json();
}

function el(id) {
  return document.getElementById(id);
}

// Progress Modal Management
function openProgressModal(title = "Executing Task...", subtitle = "") {
  const modal = el("progressModal");
  const titleEl = el("progressModalTitle");
  const subtitleEl = el("progressModalSubtitle");
  const spinner = el("progressSpinner");
  const status = el("progressStatus");
  const complete = el("progressComplete");
  const error = el("progressError");
  const closeBtn = el("progressModalClose");
  const logsList = el("progressLogsList");

  titleEl.textContent = title;
  subtitleEl.textContent = subtitle;
  spinner.classList.remove("hidden");
  status.classList.remove("hidden");
  complete.classList.add("hidden");
  error.classList.add("hidden");
  closeBtn.classList.add("hidden");
  el("progressModalCloseBtn").classList.add("hidden");
  logsList.innerHTML = "";

  modal.classList.remove("nonblocking");
  modal.classList.remove("hidden");
  modal.setAttribute("aria-hidden", "false");
}

function closeProgressModal() {
  const modal = el("progressModal");
  modal.classList.add("hidden");
  modal.setAttribute("aria-hidden", "true");
}

function updateProgressStatus(message) {
  const statusText = el("progressStatusText");
  if (statusText) statusText.textContent = message;
}

function addProgressLog(message, type = "info") {
  const logsList = el("progressLogsList");
  const entry = document.createElement("div");
  entry.className = `logEntry ${type}`;
  entry.textContent = message;
  logsList.appendChild(entry);
  logsList.scrollTop = logsList.scrollHeight;
}

function showProgressComplete(message = "Task completed successfully") {
  const modal = el("progressModal");
  const spinner = el("progressSpinner");
  const status = el("progressStatus");
  const complete = el("progressComplete");
  const closeBtn = el("progressModalClose");
  const closeBtnAction = el("progressModalCloseBtn");
  const completeMsg = el("progressCompleteMessage");

  spinner.classList.add("hidden");
  status.classList.add("hidden");
  complete.classList.remove("hidden");
  closeBtn.classList.remove("hidden");
  closeBtnAction.classList.remove("hidden");
  if (completeMsg) completeMsg.textContent = message;
  modal?.classList.add("nonblocking");
}

function showProgressError(message = "Task failed") {
  const modal = el("progressModal");
  const spinner = el("progressSpinner");
  const status = el("progressStatus");
  const error = el("progressError");
  const closeBtn = el("progressModalClose");
  const closeBtnAction = el("progressModalCloseBtn");
  const errorMsg = el("progressErrorMessage");

  spinner.classList.add("hidden");
  status.classList.add("hidden");
  error.classList.remove("hidden");
  closeBtn.classList.remove("hidden");
  closeBtnAction.classList.remove("hidden");
  if (errorMsg) errorMsg.textContent = message;
  modal?.classList.add("nonblocking");
}

function showSessionExpiredNotice() {
  if (state.sessionExpiredNotified) return;
  state.sessionExpiredNotified = true;

  const message = "Session expired. Please reload the page to continue and sign in again.";
  if (el("status")) el("status").textContent = message;
  if (el("offboardingStatus")) el("offboardingStatus").textContent = message;

  let modal = document.getElementById("sessionExpiredModal");
  if (!modal) {
    modal = document.createElement("div");
    modal.id = "sessionExpiredModal";
    modal.style.position = "fixed";
    modal.style.inset = "0";
    modal.style.zIndex = "99999";
    modal.style.background = "rgba(0,0,0,0.45)";
    modal.style.display = "grid";
    modal.style.placeItems = "center";
    modal.innerHTML = `
      <div style="max-width:480px;width:92%;background:var(--card);color:var(--ink);border:1px solid var(--line);border-radius:12px;padding:16px;box-shadow:var(--shadow);">
        <h3 style="margin:0 0 10px;">Session Expired</h3>
        <p style="margin:0 0 14px;color:var(--muted);line-height:1.45;">Your session is no longer valid (for example after a service restart). Reload the page to open the login screen.</p>
        <div style="display:flex;justify-content:flex-end;gap:8px;">
          <button id="sessionExpiredReloadBtn" class="primary" type="button">Reload Page</button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
    const reloadBtn = document.getElementById("sessionExpiredReloadBtn");
    if (reloadBtn) {
      reloadBtn.addEventListener("click", () => window.location.reload());
    }
  }
}

function parseCommaSeparatedEmails(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function isValidEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || "").trim());
}

function validateEmailList(label, value) {
  const emails = parseCommaSeparatedEmails(value);
  const invalid = emails.find((email) => !isValidEmail(email));
  if (invalid) {
    throw new Error(`${label} contains invalid email: ${invalid}`);
  }
}

function normalizeCompanyMatcherKey(value) {
  return String(value || "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "")
    .replace(/[^A-Z0-9_]/g, "");
}

function isValidDomain(value) {
  return /^(?=.{1,253}$)(?!-)(?:[a-zA-Z0-9-]{1,63}\.)+[a-zA-Z]{2,63}$/.test(String(value || "").trim().toLowerCase());
}

// Tooltip: where the value is stored in server/db/settings.json
function matcherVarName(key, suffix) {
  const normalized = normalizeCompanyMatcherKey(key) || "KEY";
  return `settings.json: companies[${normalized}].${suffix.toLowerCase()}`;
}

function normalizeTenantKey(value) {
  return String(value || "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "")
    .replace(/[^A-Z0-9_]/g, "");
}

function getTenantTagStyles(tenant) {
  const palette = [1, 2, 3, 4, 5, 6].map((n) => ({
    background: `var(--tag-${n}-bg)`,
    border: `var(--tag-${n}-border)`,
    color: `var(--tag-${n}-fg)`
  }));
  const key = normalizeTenantKey(tenant);
  if (!key) return {};
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash += key.charCodeAt(i);
  }
  return palette[hash % palette.length];
}

function normalizeGroupId(value) {
  return String(value || "").trim();
}

function normalizeTaskGroup(group) {
  return {
    id: normalizeGroupId(group?.id || group || ""),
    displayName: String(group?.displayName || "").trim() || "Unnamed group",
    tenant: normalizeTenantKey(group?.tenant || "")
  };
}

function parseEmailDomain(email) {
  const raw = String(email || "").trim().toLowerCase();
  const at = raw.lastIndexOf("@");
  if (at < 0) return "";
  return raw.slice(at + 1);
}

function matcherDomainMatchScore(domain, matcherDomain) {
  const a = String(domain || "").trim().toLowerCase();
  const b = String(matcherDomain || "").trim().toLowerCase();
  if (!a || !b) return 0;
  if (a === b) return 2;
  if (a.endsWith(`.${b}`)) return 1;
  return 0;
}

function resolveMatcherForCurrentTask(task = getCurrentTask()) {
  const matchers = Array.isArray(state.companyMatchers) ? state.companyMatchers : [];
  if (!task || matchers.length === 0) return null;

  const selectedTaskId = String(state.selectedId || "").trim();
  const isActiveTask = selectedTaskId && String(task.id || "").trim() === selectedTaskId;

  // For the currently opened task, the form values are the source of truth.
  // This keeps default-group resolution in sync with unsaved Company Domain changes.
  const code = String(isActiveTask ? (el("company")?.value || task.companyCode || "") : (task.companyCode || ""))
    .trim()
    .toUpperCase();
  const domain = String(isActiveTask ? (el("companyDomain")?.value || task.companyDomain || "") : (task.companyDomain || ""))
    .trim()
    .toLowerCase();
  const emailDomain = parseEmailDomain(String(isActiveTask ? (el("email")?.value || task.email || "") : (task.email || "")));

  if (code) {
    const byCode = matchers.find((matcher) => String(matcher.code || "").trim().toUpperCase() === code);
    if (byCode) return byCode;
  }

  const domainTarget = domain || emailDomain;
  if (!domainTarget) return null;

  let best = null;
  for (const matcher of matchers) {
    const score = matcherDomainMatchScore(domainTarget, matcher.domain);
    if (!score) continue;
    if (!best || score > best.score) best = { score, matcher };
  }
  return best?.matcher || null;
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
  const btn = el("themeBtn");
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

function parseRecipients(value) {
  return String(value || "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
}

function joinRecipients(value) {
  return Array.isArray(value) ? value.join(", ") : "";
}

function getAssetSentence() {
  const selected = [];
  if (el("assetLaptop").checked) selected.push("laptop");
  if (el("assetKeyboard").checked) selected.push("keyboard");
  if (el("assetMouse").checked) selected.push("mouse");
  if (el("assetHeadphones").checked) selected.push("headphones");
  if (el("assetMonitor").checked) selected.push("monitor");

  if (selected.length === 0) return "no assets selected";
  if (selected.length === 1) return selected[0];
  if (selected.length === 2) return `${selected[0]} and ${selected[1]}`;
  return `${selected.slice(0, -1).join(", ")} and ${selected[selected.length - 1]}`;
}

function hasAnyAssetSelected() {
  return ["assetLaptop", "assetKeyboard", "assetMouse", "assetHeadphones", "assetMonitor"].some((id) => el(id).checked);
}

function getCurrentTask() {
  return state.tasks.find((task) => task.id === state.selectedId) || null;
}

const PROGRESS_STEPS = ["Created", "Licensing", "Provisioned", "Completed"];

function mapOnboardingStatusToProgressStage(status) {
  const normalized = String(status || "").trim().toLowerCase();
  if (normalized === "done") return "Completed";
  if (normalized === "provisioned") return "Provisioned";
  if (normalized === "unlicensed") return "Licensing";
  return "Created";
}

function getProgressTask() {
  return getCurrentTask() || state.tasks[0] || null;
}

function getProgressDescription(stage) {
  if (stage === "Created") return "Task is created and queued for onboarding actions.";
  if (stage === "Licensing") return "Account is prepared, license purchase/request is in progress, waiting for available seat.";
  if (stage === "Provisioned") return "Account and access are ready. Remaining step is workplace handoff to the employee.";
  return "Onboarding is fully completed and the employee is already working.";
}

function getOrderedAssets(task) {
  const assets = task?.assets || {};
  const labels = {
    laptop: "Laptop",
    keyboard: "Keyboard",
    mouse: "Mouse",
    headphones: "Headphones",
    monitor: "Monitor"
  };
  return Object.keys(labels).filter((key) => Boolean(assets[key])).map((key) => labels[key]);
}

function renderProgressView() {
  const title = el("progressTitle");
  const subtitle = el("progressSubtitle");
  const roadmap = el("progressRoadmap");
  const description = el("progressDescription");
  const assetsWrap = el("progressAssetsWrap");
  const assetsList = el("progressAssetsList");
  if (!title || !subtitle || !roadmap || !description || !assetsWrap || !assetsList) return;

  const task = getProgressTask();
  if (!task) {
    title.textContent = "Onboarding Progress";
    subtitle.textContent = "No onboarding tasks yet.";
    roadmap.innerHTML = "";
    description.textContent = "";
    assetsWrap.classList.add("hidden");
    return;
  }

  const stage = mapOnboardingStatusToProgressStage(task.status);
  const stageIndex = PROGRESS_STEPS.indexOf(stage);
  title.textContent = `Onboarding Progress: ${task.fullName || task.email || "Employee"}`;
  subtitle.textContent = `Current stage: ${stage}`;
  description.textContent = getProgressDescription(stage);

  roadmap.innerHTML = "";
  PROGRESS_STEPS.forEach((item, index) => {
    const step = document.createElement("div");
    const done = index < stageIndex ? "done" : "";
    const active = index === stageIndex ? "active" : "";
    step.className = `progressStep ${done} ${active}`.trim();
    step.textContent = item;
    roadmap.appendChild(step);
  });

  const ordered = getOrderedAssets(task);
  assetsList.innerHTML = "";
  if (ordered.length === 0) {
    assetsWrap.classList.add("hidden");
    return;
  }
  assetsWrap.classList.remove("hidden");
  for (const asset of ordered) {
    const item = document.createElement("span");
    item.className = "assetPill";
    item.textContent = asset;
    assetsList.appendChild(item);
  }
}

function setAppView(view) {
  state.appView = view === "progress" ? "progress" : "main";
  const layout = document.querySelector(".layout");
  const progressScreen = el("progressScreen");
  const progressToggleBtn = el("progressToggleBtn");
  const inProgress = state.appView === "progress";
  if (layout) layout.classList.toggle("hidden", inProgress);
  if (progressScreen) progressScreen.classList.toggle("hidden", !inProgress);
  if (progressToggleBtn) progressToggleBtn.textContent = inProgress ? "Back" : "Progress";
  if (inProgress) renderProgressView();
}

function getSelectedInventoryAssets(task = getCurrentTask()) {
  return Array.isArray(task?.inventoryAssets) ? task.inventoryAssets : [];
}

function renderLicenseControls(task = getCurrentTask()) {
  const assignBtn = el("manualLicenseAssignBtn");
  const refreshBtn = el("refreshLicensesBtn");
  const taskStatus = String(task?.status || "").trim().toLowerCase();
  const available = Number(state.licenseAvailability?.available);
  const canAssign = Boolean(task)
    && state.taskMode === "onboarding"
    && taskStatus === "unlicensed"
    && Number.isFinite(available)
    && available > 0;

  if (assignBtn) {
    assignBtn.classList.toggle("hidden", !canAssign);
  }
  if (refreshBtn) {
    refreshBtn.disabled = false;
  }
}

function setTaskMode(mode) {
  state.taskMode = mode === "offboarding" ? "offboarding" : "onboarding";
  const isOffboarding = state.taskMode === "offboarding";

  el("tabOnboardingBtn")?.classList.toggle("active", !isOffboarding);
  el("tabOffboardingBtn")?.classList.toggle("active", isOffboarding);
  el("refreshBtn")?.classList.toggle("hidden", isOffboarding);
  el("sortFilterBtn")?.classList.toggle("hidden", isOffboarding);
  el("onboardingNewBtn")?.classList.toggle("hidden", isOffboarding);
  el("offboardingRefreshBtn")?.classList.toggle("hidden", !isOffboarding);
  el("offboardingSortFilterBtn")?.classList.toggle("hidden", !isOffboarding);
  el("offboardingNewBtn")?.classList.toggle("hidden", !isOffboarding);
  el("offboardingTaskListHint")?.classList.toggle("hidden", !isOffboarding);
  el("openReminderModalBtn")?.classList.toggle("hidden", isOffboarding);
  const onboardingBlocks = Array.from(document.querySelectorAll("#onboardingDetails"));
  const offboardingBlocks = Array.from(document.querySelectorAll("#offboardingDetails"));
  for (const block of onboardingBlocks) {
    block.classList.toggle("hidden", isOffboarding);
    block.style.display = isOffboarding ? "none" : "";
  }
  for (const block of offboardingBlocks) {
    block.classList.toggle("hidden", !isOffboarding);
    block.style.display = isOffboarding ? "" : "none";
  }
  const title = el("detailsTitle");
  if (title) title.textContent = isOffboarding ? "Offboarding Details" : "Onboarding Details";
  if (isOffboarding) {
    const task = state.offboardingTasks.find((x) => x.id === state.offboardingSelectedId) || null;
    renderTaskStatusOptions(task?.status || "pending", "offboarding");
    updateTaskErrorView(task);
  } else {
    const task = state.tasks.find((x) => x.id === state.selectedId) || null;
    renderTaskStatusOptions(task?.status || "pending", "onboarding");
    updateTaskErrorView(task);
  }
  renderCurrentTaskList();
  renderProgressView();
  applyZammadUiVisibility();
  if (isOffboarding) {
    loadOffboardingTasks().catch(() => {});
  }
}

function renderOffboardingTenantOptions() {
  const options = Array.isArray(state.offboarding.tenants) ? state.offboarding.tenants : [];
  const selects = [el("offboardingUserTenantSelect")].filter(Boolean);
  for (const select of selects) {
    select.innerHTML = "";
    for (const tenant of options) {
      const option = document.createElement("option");
      option.value = tenant;
      option.textContent = tenant;
      option.selected = tenant === state.offboarding.selectedTenant;
      select.appendChild(option);
    }
  }
}

function renderListLoadingState(listId, message) {
  const list = el(listId);
  if (!list) return;
  list.innerHTML = `
    <div class="listLoadingState" aria-live="polite">
      <div class="spinner" aria-hidden="true"></div>
      <div class="managerEmpty">${message}</div>
    </div>
  `;
}

function renderOffboardingSelectedUser() {
  const box = el("offboardingSelectedUser");
  if (!box) return;
  const user = state.offboarding.selectedUser;
  if (!user) {
    box.textContent = "No user selected.";
    return;
  }
  box.innerHTML = `
    <div class="assetTag">${String(user.displayName || "Unnamed user").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</div>
    <div class="assetMeta">${String(user.userPrincipalName || user.mail || "").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</div>
  `;
}

function renderOffboardingAccounts() {
  const list = el("offboardingAccountsList");
  if (!list) return;
  list.innerHTML = "";
  const accounts = Array.isArray(state.offboarding.relatedAccounts) ? state.offboarding.relatedAccounts : [];
  if (accounts.length === 0) {
    list.innerHTML = `<div class="managerEmpty">No related accounts found yet.</div>`;
    updateOffboardingPreview();
    return;
  }

  for (const account of accounts) {
    const row = document.createElement("label");
    row.className = "checkTile offboardingCheckTile";
    row.innerHTML = `
      <input type="checkbox" class="offboardingAccountCheck" data-id="${account.id}" ${account.selected ? "checked" : ""} />
      <span class="checkMark" aria-hidden="true"></span>
      <div>
        <div class="checkText">${String(account.userPrincipalName || account.mail || "").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</div>
        <div class="assetMeta">${[account.displayName, account.tenant, account.userType].filter(Boolean).join(" · ").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</div>
      </div>
    `;
    list.appendChild(row);
  }
  refreshOffboardingLicenseCancelVisibility();
  updateOffboardingPreview();
}

function renderOffboardingAssets() {
  const section = el("offboardingInventorySection");
  const list = el("offboardingAssetsList");
  if (!section || !list) return;

  const enabled = Boolean(state.inventoryConfig?.enabled);
  section.classList.toggle("hidden", !enabled);
  list.innerHTML = "";

  if (!enabled) {
    updateOffboardingPreview();
    return;
  }

  const assets = Array.isArray(state.offboarding.inventoryAssets) ? state.offboarding.inventoryAssets : [];
  const accessories = Array.isArray(state.offboarding.inventoryAccessories) ? state.offboarding.inventoryAccessories : [];
  if (assets.length === 0 && accessories.length === 0) {
    list.innerHTML = `<div class="managerEmpty">No assigned ${escapeHtml(state.inventoryConfig.label)} assets found.</div>`;
    updateOffboardingPreview();
    return;
  }

  // AMS takes back everything at once, so its list is read-only; Snipe-IT checks in what is ticked
  const readOnly = state.inventoryConfig.provider === "ams";
  for (const asset of assets) {
    if (readOnly) {
      const row = document.createElement("div");
      row.className = "inventorySelectedItem";
      row.innerHTML = `
        <div class="assetTag">${escapeHtml(inventoryAssetTitle(asset))}${asset.type ? ` <span class="metaSmall">${escapeHtml(String(asset.type).toUpperCase())}</span>` : ""}</div>
        <div class="assetMeta">${escapeHtml(inventoryAssetMeta(asset))}</div>
      `;
      list.appendChild(row);
      continue;
    }
    const row = document.createElement("label");
    row.className = "checkTile offboardingCheckTile";
    row.innerHTML = `
      <input type="checkbox" class="offboardingAssetCheck" data-id="${escapeHtml(asset.id)}" ${asset.selected ? "checked" : ""} />
      <span class="checkMark" aria-hidden="true"></span>
      <div>
        <div class="checkText">${escapeHtml(inventoryAssetTitle(asset))}</div>
        <div class="assetMeta">${escapeHtml(inventoryAssetMeta(asset))}</div>
      </div>
    `;
    list.appendChild(row);
  }
  for (const accessory of accessories) {
    const row = document.createElement("div");
    row.className = "inventorySelectedItem";
    row.innerHTML = `
      <div class="assetTag">${escapeHtml(accessory.name)}${accessory.quantity > 1 ? ` × ${escapeHtml(accessory.quantity)}` : ""} <span class="metaSmall">ACCESSORY</span></div>
      <div class="assetMeta">${escapeHtml(accessory.category || "")}</div>
    `;
    list.appendChild(row);
  }
  updateOffboardingPreview();
}

// Assets the run will check in: Snipe-IT the ticked ones, AMS everything listed
function getOffboardingAssetsToCheckin() {
  const assets = Array.isArray(state.offboarding.inventoryAssets) ? state.offboarding.inventoryAssets : [];
  return state.inventoryConfig.provider === "ams" ? assets : assets.filter((row) => row.selected);
}

function updateOffboardingPreview() {
  const box = el("offboardingPreview");
  if (!box) return;
  const deleteUser = Boolean(el("offboardingDeleteUser")?.checked);
  const accountCount = state.offboarding.relatedAccounts.filter((row) => row.selected).length;
  const assetCount = state.inventoryConfig.enabled ? getOffboardingAssetsToCheckin().length : 0;
  const accessoryCount = state.inventoryConfig.provider === "ams"
    ? state.offboarding.inventoryAccessories.reduce((sum, row) => sum + (Number(row.quantity) || 1), 0)
    : 0;
  const checkinText = state.inventoryConfig.provider === "ams"
    ? `${assetCount} → ${state.inventoryConfig.checkinStatus || "In storage"}${accessoryCount ? `, accessories: ${accessoryCount}` : ""}`
    : String(assetCount);
  const user = state.offboarding.selectedUser;
  if (!user) {
    box.textContent = "No actions selected yet.";
    return;
  }
  box.innerHTML = `
    <div class="assetTag">${String(user.userPrincipalName || user.mail || "").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</div>
    <div class="assetMeta">Delete accounts: ${deleteUser ? accountCount : 0} | Checkin assets: ${escapeHtml(checkinText)} | License email: ${state.offboarding.sendLicenseCancelEmail ? "on" : "off"}</div>
  `;
}

function buildDefaultOffboardingLicenseSubject() {
  const tenant = String(state.offboarding.selectedTenant || "").trim().toUpperCase();
  return `License cancel for ${tenant}`;
}

function extractDomainFromEmail(email) {
  const raw = String(email || "").trim().toLowerCase();
  const at = raw.lastIndexOf("@");
  if (at < 0) return "";
  return raw.slice(at + 1);
}

function inferOffboardingCompanyFromUser() {
  const email = String(state.offboarding.selectedUser?.userPrincipalName || state.offboarding.selectedUser?.mail || "").trim().toLowerCase();
  const domain = extractDomainFromEmail(email);
  if (!domain) return "";

  for (const matcher of Array.isArray(state.companyMatchers) ? state.companyMatchers : []) {
    const matcherDomain = String(matcher?.domain || "").trim().toLowerCase();
    if (!matcherDomain) continue;
    if (domain === matcherDomain || domain.endsWith(`.${matcherDomain}`)) {
      return String(matcher?.code || "").trim().toUpperCase();
    }
  }

  return "";
}

function buildDefaultOffboardingTenantLabel() {
  const tenant = String(state.offboarding.selectedTenant || "").trim().toUpperCase();
  const company = inferOffboardingCompanyFromUser();
  return company ? `${company} company in the ${tenant} tenant` : `${tenant} tenant`;
}

function buildDefaultOffboardingLicenseBody() {
  return `Hello,\n\nPlease stop the renewal of 1 Microsoft Business Premium license (Monthly) from the ${buildDefaultOffboardingTenantLabel()}.\n\nBest regards,\nIT Team`;
}

function isLegacyOffboardingLicenseBody(body) {
  const text = String(body || "").trim();
  if (!text) return false;
  return /Please stop the renewal of \d+ Microsoft Business Premium(?: \(Monthly\))? license/i.test(text) &&
    /for the tenant/i.test(text);
}

function refreshOffboardingLicenseCancelVisibility() {
  const section = el("offboardingLicenseCancelSection");
  if (!section) return;
  const deleteUserChecked = Boolean(el("offboardingDeleteUser")?.checked);
  const selectedAccounts = state.offboarding.relatedAccounts.filter((row) => row.selected).length;
  const show = deleteUserChecked && selectedAccounts > 0;
  section.classList.toggle("hidden", !show);

  const enabled = Boolean(el("offboardingLicenseCancelEnabled")?.checked);
  const fields = el("offboardingLicenseCancelMailFields");
  if (fields) fields.classList.toggle("hidden", !enabled);
}

function fillOffboardingLicenseCancelMailFromState() {
  setCheckbox("offboardingLicenseCancelEnabled", state.offboarding.sendLicenseCancelEmail);
  setInputValue("offboardingLicenseTo", joinRecipients(state.offboarding.licenseCancelMail.to));
  setInputValue("offboardingLicenseCc", joinRecipients(state.offboarding.licenseCancelMail.cc));
  if (!state.offboarding.userEditedLicenseSubject) {
    state.offboarding.licenseCancelMail.subject = buildDefaultOffboardingLicenseSubject();
  }
  if (!state.offboarding.userEditedLicenseBody) {
    state.offboarding.licenseCancelMail.body = buildDefaultOffboardingLicenseBody();
  }
  setInputValue("offboardingLicenseSubject", state.offboarding.licenseCancelMail.subject || buildDefaultOffboardingLicenseSubject());
  setInputValue("offboardingLicenseBody", state.offboarding.licenseCancelMail.body || buildDefaultOffboardingLicenseBody());
  refreshOffboardingLicenseCancelVisibility();
}

// A new offboarding task lives only in the browser until it is saved
// (saving needs a user, so it can't be created empty on "New" like onboarding).
function hasUnsavedOffboardingDraft() {
  return !state.offboardingSelectedId && Boolean(state.offboarding.selectedUser);
}

function resetOffboardingState() {
  state.offboardingSelectedId = null;
  state.offboarding.selectedUser = null;
  state.offboarding.relatedAccounts = [];
  state.offboarding.inventoryAssets = [];
  state.offboarding.inventoryAccessories = [];
  state.offboarding.deleteUser = true;
  state.offboarding.sendLicenseCancelEmail = true;
  state.offboarding.userEditedLicenseSubject = false;
  state.offboarding.userEditedLicenseBody = false;
  state.offboarding.licenseCancelMail = {
    to: [...state.offboarding.licenseDefaults.to],
    cc: [...state.offboarding.licenseDefaults.cc],
    subject: buildDefaultOffboardingLicenseSubject(),
    body: buildDefaultOffboardingLicenseBody()
  };
  if (el("offboardingDeleteUser")) el("offboardingDeleteUser").checked = true;
  renderOffboardingSelectedUser();
  renderOffboardingAccounts();
  renderOffboardingAssets();
  fillOffboardingLicenseCancelMailFromState();
  el("offboardingStatus").textContent = "";
  renderCurrentTaskList();
}

function displayOffboardingLogs(task) {
  const container = el("offboardingLogsContainer");
  if (!container) return;

  const logs = Array.isArray(task?.executionLogs) ? task.executionLogs : [];
  
  if (logs.length === 0) {
    container.innerHTML = 'No logs available. Run offboarding to see execution logs.';
    container.classList.add("empty");
    return;
  }

  container.innerHTML = "";
  container.classList.remove("empty");
  
  logs.forEach(log => {
    const entry = document.createElement("div");
    entry.className = `logsEntry ${log.type || "info"}`;
    entry.textContent = log.message;
    container.appendChild(entry);
  });
}

async function selectOffboardingTask(id) {
  if (state.taskMode !== "offboarding") {
    setTaskMode("offboarding");
  }
  const task = state.offboardingTasks.find((row) => row.id === id);
  if (!task) return;
  renderTaskStatusOptions(task.status, "offboarding");
  updateTaskErrorView(task);
  setInputValue("offboardingNote", task.note || "");
  setInputValue("offboardingDateInput", formatOffboardingTargetDate(task));
  state.offboardingSelectedId = id;
  renderCurrentTaskList();
  applyZammadUiVisibility();

  const payload = task.offboarding || {};
  state.offboarding.selectedTenant = String(payload.tenant || payload.user?.tenant || state.offboarding.selectedTenant || "").trim();
  if (!state.offboarding.selectedTenant && state.offboarding.tenants.length > 0) {
    state.offboarding.selectedTenant = state.offboarding.tenants[0];
  }
  renderOffboardingTenantOptions();

  state.offboarding.selectedUser = payload.user || null;
  state.offboarding.deleteUser = payload.deleteUser !== false;
  if (el("offboardingDeleteUser")) el("offboardingDeleteUser").checked = state.offboarding.deleteUser;
  state.offboarding.sendLicenseCancelEmail = payload.sendLicenseCancelEmail !== false;
  const payloadLicenseTo = Array.isArray(payload.licenseCancelMail?.to) ? payload.licenseCancelMail.to : [];
  const payloadLicenseCc = Array.isArray(payload.licenseCancelMail?.cc) ? payload.licenseCancelMail.cc : [];
  const payloadLicenseBody = String(payload.licenseCancelMail?.body || "");
  const useDefaultLicenseBody = !payloadLicenseBody || isLegacyOffboardingLicenseBody(payloadLicenseBody);
  state.offboarding.userEditedLicenseSubject = Boolean(payload.licenseCancelMail?.subject);
  state.offboarding.userEditedLicenseBody = !useDefaultLicenseBody;
  state.offboarding.licenseCancelMail = {
    to: payloadLicenseTo.length > 0 ? payloadLicenseTo : [...state.offboarding.licenseDefaults.to],
    cc: payloadLicenseCc.length > 0 ? payloadLicenseCc : [...state.offboarding.licenseDefaults.cc],
    subject: String(payload.licenseCancelMail?.subject || buildDefaultOffboardingLicenseSubject()),
    body: useDefaultLicenseBody ? buildDefaultOffboardingLicenseBody() : payloadLicenseBody
  };
  state.offboarding.relatedAccounts = Array.isArray(payload.accountsToDelete)
    ? payload.accountsToDelete.map((row) => ({ ...row, selected: true }))
    : [];
  // Only rows of the inventory system in use now (the other one's are stale after a switch)
  const currentProvider = state.inventoryConfig.provider;
  state.offboarding.inventoryAssets = Array.isArray(payload.assetsToCheckin)
    ? payload.assetsToCheckin
        .filter((row) => (row.provider || "snipeit") === currentProvider)
        .map((row) => ({ ...row, selected: true }))
    : [];
  state.offboarding.inventoryAccessories = currentProvider === "ams" && Array.isArray(payload.accessoriesToReturn)
    ? payload.accessoriesToReturn
    : [];

  renderOffboardingSelectedUser();
  renderOffboardingAccounts();
  renderOffboardingAssets();
  fillOffboardingLicenseCancelMailFromState();

  const shouldAutoLoadRelatedData =
    Boolean(state.offboarding.selectedUser) &&
    state.offboarding.relatedAccounts.length === 0 &&
    state.offboarding.inventoryAssets.length === 0 &&
    state.offboarding.inventoryAccessories.length === 0;

  if (shouldAutoLoadRelatedData) {
    try {
      el("offboardingStatus").textContent = "Loading related accounts and assets...";
      await loadOffboardingAccountAndAssets();
      el("offboardingStatus").textContent = "";
    } catch (error) {
      el("offboardingStatus").textContent = `Failed to load related accounts and assets: ${error.message}`;
    }
    return;
  }

  displayOffboardingLogs(task);
  el("offboardingStatus").textContent = "";
}

async function loadOffboardingMeta() {
  const data = await api("/offboarding/meta");
  state.offboarding.tenants = Array.isArray(data?.tenants) ? data.tenants : [];
  state.offboarding.selectedTenant = state.offboarding.tenants[0] || "";
  state.offboarding.licenseDefaults = {
    to: Array.isArray(data?.licenseCancelDefaults?.to) ? data.licenseCancelDefaults.to : [],
    cc: Array.isArray(data?.licenseCancelDefaults?.cc) ? data.licenseCancelDefaults.cc : []
  };
  state.offboarding.licenseCancelMail = {
    to: [...state.offboarding.licenseDefaults.to],
    cc: [...state.offboarding.licenseDefaults.cc],
    subject: buildDefaultOffboardingLicenseSubject(),
    body: buildDefaultOffboardingLicenseBody()
  };
  renderOffboardingTenantOptions();
  fillOffboardingLicenseCancelMailFromState();
  return data;
}

async function loadOffboardingUsers(search = "") {
  const tenant = String(state.offboarding.selectedTenant || "").trim();
  if (!tenant) return;
  const requestId = ++state.offboarding.userRequestId;
  state.offboarding.usersLoading = true;
  state.offboarding.userCandidates = [];
  renderListLoadingState("offboardingUserList", "Loading users...");
  const errorBox = el("offboardingUserModalError");
  if (errorBox) errorBox.textContent = "";
  try {
    const data = await api(`/offboarding/users?tenant=${encodeURIComponent(tenant)}&search=${encodeURIComponent(search)}`);
    if (requestId !== state.offboarding.userRequestId) return;
    state.offboarding.userCandidates = Array.isArray(data?.users) ? data.users : [];
  } finally {
    if (requestId === state.offboarding.userRequestId) {
      state.offboarding.usersLoading = false;
    }
  }

  if (requestId !== state.offboarding.userRequestId) return;
  const list = el("offboardingUserList");
  if (!list) return;
  list.innerHTML = "";
  if (state.offboarding.userCandidates.length === 0) {
    list.innerHTML = `<div class="managerEmpty">No users found.</div>`;
    return;
  }

  for (const user of state.offboarding.userCandidates) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "managerItem";
    button.innerHTML = `
      <div>${String(user.displayName || user.mail || "Unnamed user").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</div>
      <div class="subtitle">${[user.userPrincipalName || user.mail, user.tenant].filter(Boolean).join(" · ").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</div>
    `;
    button.onclick = () => {
      state.offboarding.selectedUser = user;
      state.offboarding.userEditedLicenseSubject = false;
      state.offboarding.userEditedLicenseBody = false;
      state.offboarding.licenseCancelMail = {
        to: [...state.offboarding.licenseDefaults.to],
        cc: [...state.offboarding.licenseDefaults.cc],
        subject: buildDefaultOffboardingLicenseSubject(),
        body: buildDefaultOffboardingLicenseBody()
      };
      closeOffboardingUserModal();
      loadOffboardingAccountAndAssets().catch((error) => {
        el("offboardingStatus").textContent = `Failed to load related data: ${error.message}`;
      });
    };
    list.appendChild(button);
  }
}

async function loadOffboardingAccountAndAssets() {
  renderOffboardingSelectedUser();
  const user = state.offboarding.selectedUser;
  if (!user) return;
  const tenant = state.offboarding.selectedTenant;
  const email = String(user.userPrincipalName || user.mail || "").trim().toLowerCase();
  if (!tenant || !email) return;

  const accountsData = await api(`/offboarding/accounts?tenant=${encodeURIComponent(tenant)}&email=${encodeURIComponent(email)}`);
  state.offboarding.relatedAccounts = (Array.isArray(accountsData?.accounts) ? accountsData.accounts : []).map((row) => ({
    ...row,
    selected: true
  }));
  renderOffboardingAccounts();

  if (state.inventoryConfig.enabled) {
    const assetsData = await api(`/offboarding/inventory-assets?email=${encodeURIComponent(email)}`);
    state.offboarding.inventoryAssets = (Array.isArray(assetsData?.assets) ? assetsData.assets : []).map((row) => ({
      ...row,
      selected: true
    }));
    state.offboarding.inventoryAccessories = Array.isArray(assetsData?.accessories) ? assetsData.accessories : [];
  } else {
    state.offboarding.inventoryAssets = [];
    state.offboarding.inventoryAccessories = [];
  }
  renderOffboardingAssets();
  fillOffboardingLicenseCancelMailFromState();
}

function openOffboardingUserModal() {
  el("offboardingUserModal").classList.remove("hidden");
  el("offboardingUserModal").setAttribute("aria-hidden", "false");
  const tenantSelect = el("offboardingUserTenantSelect");
  if (tenantSelect) tenantSelect.value = state.offboarding.selectedTenant || "";
  el("offboardingUserSearch").value = "";
  loadOffboardingUsers().catch((error) => {
    el("offboardingUserModalError").textContent = `Failed to load users: ${error.message}`;
  });
}

function closeOffboardingUserModal() {
  el("offboardingUserModal").classList.add("hidden");
  el("offboardingUserModal").setAttribute("aria-hidden", "true");
}

function buildOffboardingPayload(validateForExecute = false) {
  const user = state.offboarding.selectedUser;
  const tenant = String(state.offboarding.selectedTenant || "").trim();
  const deleteUser = Boolean(el("offboardingDeleteUser")?.checked);
  const accountsToDelete = state.offboarding.relatedAccounts.filter((row) => row.selected);
  const assetsToCheckin = state.inventoryConfig.enabled
    ? getOffboardingAssetsToCheckin().map(({ selected, ...row }) => row)
    : [];
  const accessoriesToReturn = state.inventoryConfig.provider === "ams" ? state.offboarding.inventoryAccessories : [];

  if (!user) {
    throw new Error("Choose user first");
  }
  if (!tenant) {
    throw new Error("Tenant is required");
  }
  if (validateForExecute && deleteUser && accountsToDelete.length === 0) {
    throw new Error("Select at least one account to delete");
  }
  const sendLicenseCancelEmail = Boolean(el("offboardingLicenseCancelEnabled")?.checked);
  const licenseTo = parseRecipients(el("offboardingLicenseTo")?.value || "");
  const licenseCc = parseRecipients(el("offboardingLicenseCc")?.value || "");
  const licenseSubject = String(el("offboardingLicenseSubject")?.value || "").trim();
  const licenseBody = String(el("offboardingLicenseBody")?.value || "");
  if (sendLicenseCancelEmail && licenseTo.length === 0) {
    throw new Error("Email To is required for license cancellation request");
  }

  return {
    taskId: state.offboardingSelectedId || undefined,
    tenant,
    user,
    email: user.userPrincipalName || user.mail,
    note: String(el("offboardingNote")?.value || "").trim(),
    startDate: String(el("offboardingDateInput")?.value || "").trim(),
    deleteUser,
    sendLicenseCancelEmail,
    licenseCancelMail: {
      to: licenseTo,
      cc: licenseCc,
      subject: licenseSubject || buildDefaultOffboardingLicenseSubject(),
      body: licenseBody || buildDefaultOffboardingLicenseBody()
    },
    accountsToDelete,
    assetsToCheckin,
    accessoriesToReturn
  };
}

async function saveOffboardingTask() {
  const payload = buildOffboardingPayload(false);
  const response = await api("/offboarding/tasks", {
    method: "POST",
    body: JSON.stringify(payload)
  });
  const task = response?.task;
  if (task?.id) state.offboardingSelectedId = task.id;
  await loadOffboardingTasks();
  return response;
}

async function executeOffboarding() {
  const payload = buildOffboardingPayload(true);
  const response = await api("/offboarding/execute", {
    method: "POST",
    body: JSON.stringify(payload)
  });
  const task = response?.task;
  if (task?.id) state.offboardingSelectedId = task.id;
  await loadOffboardingTasks();
  return response;
}

async function deleteOffboardingTask() {
  const id = state.offboardingSelectedId;
  if (!id) {
    throw new Error("Select offboarding task first");
  }
  const target = state.offboardingTasks.find((task) => task.id === id);
  const ok = window.confirm(`Delete offboarding task for ${target?.offboarding?.email || target?.email || "selected user"}?`);
  if (!ok) return;
  await api(`/tasks/${encodeURIComponent(id)}`, { method: "DELETE" });
  resetOffboardingState();
  await loadOffboardingTasks();
}

function buildDefaultLicenseSubject() {
  return "License request for new employee";
}

function buildDefaultLicenseBody() {
  return `Hello,\nWe need 1 Microsoft Business Premium license with monthly payment on ${el("company").value.trim() || "not specified"} balance.\n\nBest regards,\nIT Team`;
}

function buildDefaultAssetsSubject() {
  return `Assets request: ${el("fullName").value.trim() || "not specified"}`;
}

function buildDefaultAssetsBody() {
  return `Hello,\nWe need ${getAssetSentence()} for our new employee ${el("fullName").value.trim() || "not specified"}. From ${el("company").value.trim() || "not specified"} balance.\n\nBest regards,\nIT Team`;
}

function refreshMailVisibilityAndPreview() {
  const licenseSection = el("licenseMailSection");
  const licenseControlsWrap = el("licenseControlsWrap");
  const assetsSection = el("assetsMailSection");
  const licenseRequired = el("licenseRequired").checked;
  const skipLicense = Boolean(el("skipLicense")?.checked);
  const anyAsset = hasAnyAssetSelected();

  licenseSection.classList.toggle("hidden", skipLicense || !licenseRequired);
  // The equipment email is optional (Settings -> Email -> Assets, off by default)
  assetsSection.classList.toggle("hidden", !anyAsset || !state.assetsMailEnabled);
  if (licenseControlsWrap) {
    licenseControlsWrap.classList.toggle("hidden", skipLicense);
  }

  if (!state.userEditedLicenseSubject) {
    el("licenseSubject").value = buildDefaultLicenseSubject();
  }
  if (!state.userEditedLicenseBody) {
    el("licenseBody").value = buildDefaultLicenseBody();
  }
  if (!state.userEditedAssetsSubject) {
    el("assetsSubject").value = buildDefaultAssetsSubject();
  }
  if (!state.userEditedAssetsBody) {
    el("assetsBody").value = buildDefaultAssetsBody();
  }
}

function getTaskGroups(task = getCurrentTask()) {
  if (!task) return [];
  if (!Array.isArray(task.entraGroups)) task.entraGroups = [];
  task.entraGroups = task.entraGroups
    .map((group) => normalizeTaskGroup(group))
    .filter((group) => group.id);
  return task.entraGroups;
}

function getDefaultGroupsForTask(task = getCurrentTask()) {
  const matcher = resolveMatcherForCurrentTask(task);
  if (!matcher) return [];
  const groups = Array.isArray(matcher.groups) ? matcher.groups : [];
  const tenant = normalizeTenantKey(matcher.tenant || "");
  return groups.map((groupId) => ({
    id: normalizeGroupId(groupId),
    displayName: "",
    tenant
  })).filter((group) => group.id);
}

function getOnboardingTenantForGroups(task = getCurrentTask()) {
  const matcher = resolveMatcherForCurrentTask(task);
  const fromMatcher = normalizeTenantKey(matcher?.tenant || "");
  if (fromMatcher) return fromMatcher;
  const fallbackTenant = normalizeTenantKey(
    state.settings?.tenants?.[0] || state.offboarding?.selectedTenant || state.offboarding?.tenants?.[0] || ""
  );
  return fallbackTenant;
}

function getOnboardingGroupPickerTenants(task = getCurrentTask()) {
  const tenants = new Set();
  const resolvedTenant = getOnboardingTenantForGroups(task);
  if (resolvedTenant) tenants.add(resolvedTenant);
  for (const matcher of Array.isArray(state.companyMatchers) ? state.companyMatchers : []) {
    if (matcher.tenant) tenants.add(normalizeTenantKey(matcher.tenant));
  }
  if (Array.isArray(state.settings?.tenants)) {
    for (const tenant of state.settings.tenants) {
      if (tenant) tenants.add(normalizeTenantKey(tenant));
    }
  }
  return [...tenants].filter(Boolean);
}

async function loadOnboardingDefaultGroupNames(task = getCurrentTask()) {
  if (!task) return;
  const groups = getTaskGroups(task);
  const tenant = getOnboardingTenantForGroups(task);
  if (!tenant || groups.length === 0) return;

  const missingIds = groups
    .filter((group) => group.id && (!group.displayName || group.displayName === "Unnamed group"))
    .map((group) => normalizeGroupId(group.id));
  const uniqueIds = [...new Set(missingIds)].filter(Boolean);
  if (uniqueIds.length === 0) return;

  try {
    const data = await api(
      `/tasks/meta/groups?tenant=${encodeURIComponent(tenant)}&ids=${encodeURIComponent(uniqueIds.join(","))}`
    );
    const byId = new Map((Array.isArray(data?.groups) ? data.groups : []).map((group) => [normalizeGroupId(group.id), String(group.displayName || "").trim()]));
    const updated = groups.map((group) => {
      const loadedName = byId.get(group.id);
      if (loadedName && (!group.displayName || group.displayName === "Unnamed group")) {
        return { ...group, displayName: loadedName, tenant };
      }
      return group;
    });
    const changed = updated.some((group, index) => group.displayName !== groups[index].displayName || group.tenant !== groups[index].tenant);
    if (changed) {
      task.entraGroups = updated;
      renderOnboardingGroups(task);
    }
  } catch (error) {
    console.warn("Failed to load onboarding group display names", error);
  }
}

function renderOnboardingGroups(task = getCurrentTask()) {
  const list = el("onboardingGroupsList");
  const tenantMeta = el("onboardingGroupsTenantMeta");
  if (!list) return;
  if (!task) {
    list.innerHTML = `<div class="managerEmpty">No task selected.</div>`;
    if (tenantMeta) tenantMeta.textContent = "Tenant: -";
    return;
  }

  const groups = getTaskGroups(task);
  const tenant = getOnboardingTenantForGroups(task) || "-";
  if (tenantMeta) tenantMeta.textContent = `Tenant: ${tenant}`;

  if (groups.length === 0) {
    list.innerHTML = `<div class="managerEmpty">No groups selected.</div>`;
    return;
  }

  const wrap = document.createElement("div");
  wrap.className = "groupTagList";

  for (const group of groups) {
    const displayName = String(group.displayName || "Unnamed group").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    const sourceTenant = normalizeTenantKey(group.tenant || tenant || "");
    const tooltip = [group.id, sourceTenant].filter(Boolean).join(" | ");
    const item = document.createElement("div");
    item.className = "groupTag";
    item.title = tooltip || displayName;
    item.setAttribute("data-tenant", sourceTenant || "");

    const styles = getTenantTagStyles(sourceTenant);
    if (styles.background) item.style.backgroundColor = styles.background;
    if (styles.border) item.style.borderColor = styles.border;
    if (styles.color) item.style.color = styles.color;

    item.innerHTML = `
      <span class="groupTagName">${displayName}</span>
      <button type="button" class="groupTagRemove" data-group-id="${group.id}" title="Remove" aria-label="Remove"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg></button>
    `;
    wrap.appendChild(item);
  }

  list.innerHTML = "";
  list.appendChild(wrap);

  // Always load display names if any group doesn't have them
  const needsLoading = groups.some(g => !g.displayName || g.displayName === "Unnamed group" || g.displayName === "");
  if (needsLoading) {
    // Debounce to avoid multiple rapid calls
    if (!task._groupNameLoadTimeout) {
      task._groupNameLoadTimeout = setTimeout(() => {
        delete task._groupNameLoadTimeout;
        loadOnboardingDefaultGroupNames(task).then(() => renderOnboardingGroups(task)).catch(() => {});
      }, 100);
    }
  }
}

function updateOnboardingGroupsFromSelection(groups = []) {
  const task = getCurrentTask();
  if (!task) return;
  task.entraGroups = groups
    .map((group) => normalizeTaskGroup(group))
    .filter((group) => group.id);
  state.onboardingGroupSelectionTouched = true;
  renderOnboardingGroups(task);
}

function resetOnboardingGroupsToDefault() {
  const task = getCurrentTask();
  if (!task) return;
  updateOnboardingGroupsFromSelection(getDefaultGroupsForTask(task));
}

function getGroupDisplayNameFromCache(tenant, id) {
  const normalizedTenant = normalizeTenantKey(tenant || "");
  const normalizedId = normalizeGroupId(id);
  if (!normalizedTenant || !normalizedId) return String(id || "");

  const groups = Array.isArray(state.groupPicker.groupCacheByTenant?.[normalizedTenant])
    ? state.groupPicker.groupCacheByTenant[normalizedTenant]
    : [];
  const found = groups.find((group) => normalizeGroupId(group.id) === normalizedId);
  return String(found?.displayName || id || "");
}

async function loadGroupMetadataForTenant(tenant) {
  const normalizedTenant = normalizeTenantKey(tenant || "");
  if (!normalizedTenant) return [];
  state.groupPicker.groupCacheByTenant = state.groupPicker.groupCacheByTenant || {};
  if (Array.isArray(state.groupPicker.groupCacheByTenant[normalizedTenant])) {
    return state.groupPicker.groupCacheByTenant[normalizedTenant];
  }

  try {
    const data = await api(`/tasks/meta/groups?tenant=${encodeURIComponent(normalizedTenant)}`);
    const groups = Array.isArray(data?.groups) ? data.groups : [];
    state.groupPicker.groupCacheByTenant[normalizedTenant] = groups;
    return groups;
  } catch (error) {
    state.groupPicker.groupCacheByTenant[normalizedTenant] = [];
    return [];
  }
}

async function loadGroupPickerGroups() {
  const tenant = normalizeTenantKey(state.groupPicker.selectedTenant || "");
  const status = el("groupPickerStatus");
  if (status) status.textContent = "Loading groups...";
  state.groupPicker.loading = true;
  const requestId = ++state.groupPicker.requestId;
  state.groupPicker.groups = [];
  renderGroupPickerList();
  try {
    const data = await api(`/tasks/meta/groups?tenant=${encodeURIComponent(tenant)}`);
    if (requestId !== state.groupPicker.requestId) return;
    state.groupPicker.groups = Array.isArray(data?.groups) ? data.groups : [];
    state.groupPicker.groupCacheByTenant = state.groupPicker.groupCacheByTenant || {};
    state.groupPicker.groupCacheByTenant[tenant] = state.groupPicker.groups;
    state.groupPicker.selected = state.groupPicker.selected.map((selected) => {
      const existing = state.groupPicker.groups.find((group) => normalizeGroupId(group.id) === normalizeGroupId(selected.id));
      if (existing) {
        return {
          ...selected,
          displayName: String(existing.displayName || selected.displayName || ""),
          tenant
        };
      }
      return selected;
    });
  } finally {
    if (requestId === state.groupPicker.requestId) {
      state.groupPicker.loading = false;
    }
  }
  if (requestId !== state.groupPicker.requestId) return;
  renderGroupPickerList();
  if (status) status.textContent = `${state.groupPicker.groups.length} groups loaded`;
}

function renderGroupPickerTenants() {
  const select = el("groupPickerTenantSelect");
  if (!select) return;
  const tenants = Array.isArray(state.groupPicker.tenants) ? state.groupPicker.tenants : [];
  select.innerHTML = "";
  for (const tenant of tenants) {
    const option = document.createElement("option");
    option.value = tenant;
    option.textContent = tenant;
    option.selected = tenant === state.groupPicker.selectedTenant;
    select.appendChild(option);
  }
  select.disabled = Boolean(state.groupPicker.tenantLocked);
}

function renderGroupPickerList() {
  const list = el("groupPickerList");
  if (!list) return;
  if (state.groupPicker.loading) {
    renderListLoadingState("groupPickerList", "Loading groups...");
    return;
  }
  const query = String(el("groupPickerSearch")?.value || "").trim().toLowerCase();
  const selected = new Set((state.groupPicker.selected || []).map((group) => normalizeGroupId(group.id)));
  const groups = (Array.isArray(state.groupPicker.groups) ? state.groupPicker.groups : []).filter((group) => {
    if (!query) return true;
    const hay = `${group.displayName || ""} ${group.id || ""}`.toLowerCase();
    return hay.includes(query);
  });

  if (groups.length === 0) {
    list.innerHTML = `<div class="managerEmpty">${query ? "No matching groups found." : "No groups found in tenant."}</div>`;
    return;
  }

  list.innerHTML = "";
  for (const group of groups) {
    const row = document.createElement("label");
    row.className = "checkTile offboardingCheckTile";
    row.innerHTML = `
      <input type="checkbox" class="groupPickerCheck" data-id="${group.id}" ${selected.has(group.id) ? "checked" : ""} />
      <span class="checkMark" aria-hidden="true"></span>
      <div>
        <div class="checkText">${String(group.displayName || group.id).replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</div>
        <div class="assetMeta">${String(Number.isFinite(group.memberCount) ? `${group.memberCount} users` : "- users").replaceAll("<", "&lt;").replaceAll(">", "&gt;")} · ${String(group.id || "").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</div>
      </div>
    `;
    list.appendChild(row);
  }
}

function openGroupPickerModal({ title = "Choose Group", tenant = "", tenants = [], selected = [], tenantLocked = false, onApply }) {
  state.groupPicker.context = title;
  state.groupPicker.onApply = typeof onApply === "function" ? onApply : null;
  state.groupPicker.selected = Array.isArray(selected) ? selected.map((group) => normalizeTaskGroup(group)).filter((group) => group.id) : [];
  state.groupPicker.tenants = Array.isArray(tenants) ? tenants.map((x) => normalizeTenantKey(x)).filter(Boolean) : [];
  state.groupPicker.selectedTenant = normalizeTenantKey(tenant || state.groupPicker.tenants[0] || "");
  state.groupPicker.tenantLocked = Boolean(tenantLocked);
  state.groupPicker.groups = [];

  setTextValue("groupPickerModalTitle", title);
  setInputValue("groupPickerSearch", "");
  setTextValue("groupPickerStatus", "");
  renderGroupPickerTenants();
  el("groupPickerModal").classList.remove("hidden");
  el("groupPickerModal").setAttribute("aria-hidden", "false");
  loadGroupPickerGroups().catch((error) => {
    state.groupPicker.loading = false;
    setTextValue("groupPickerStatus", `Failed to load groups: ${error.message}`);
    renderGroupPickerList();
  });
}

function closeGroupPickerModal() {
  el("groupPickerModal").classList.add("hidden");
  el("groupPickerModal").setAttribute("aria-hidden", "true");
  state.groupPicker.context = null;
  state.groupPicker.onApply = null;
}

function fillRecipients(inputId, values) {
  el(inputId).value = Array.isArray(values) ? values.join(", ") : "";
}

function ensureSelectedTaskStillExists() {
  if (!state.selectedId) return;
  const exists = state.tasks.some((task) => task.id === state.selectedId);
  if (!exists) state.selectedId = state.tasks[0]?.id || null;
}

function renderDomainOptions(selected) {
  const select = el("companyDomain");
  if (!select) return;
  select.innerHTML = "";

  const domains = Array.isArray(state.companyDomains) ? state.companyDomains : [];
  if (selected && !domains.includes(selected)) {
    const option = document.createElement("option");
    option.value = selected;
    option.textContent = `${selected} (not configured)`;
    select.appendChild(option);
  }
  for (const domain of domains) {
    const option = document.createElement("option");
    option.value = domain;
    option.textContent = domain;
    option.selected = domain === selected;
    select.appendChild(option);
  }
}

function renderCompanyCodeOptions(selected) {
  const select = el("company");
  if (!select) return;
  select.innerHTML = "";

  const codes = Array.isArray(state.companyCodes) ? state.companyCodes : [];
  if (selected && !codes.includes(selected)) {
    const option = document.createElement("option");
    option.value = selected;
    option.textContent = `${selected} (not configured)`;
    select.appendChild(option);
  }
  for (const code of codes) {
    const option = document.createElement("option");
    option.value = code;
    option.textContent = code;
    option.selected = code === selected;
    select.appendChild(option);
  }
}

function renderTasks() {
  const list = el("taskList");
  list.innerHTML = "";

  if (state.tasks.length === 0) {
    const li = document.createElement("li");
    li.textContent = "No tasks yet";
    list.appendChild(li);
    return;
  }

  const cls = (status) => {
    const s = String(status || "").toLowerCase();
    if (s === "done") return "done";
    if (s === "failed" || s === "error") return "error";
    if (s === "unlicensed") return "unlicensed";
    if (s === "provisioned") return "provisioned";
    if (s === "processing") return "processing";
    return "pending";
  };

  const visibleTasks = getVisibleTasks("onboarding");
  if (visibleTasks.length === 0) {
    const li = document.createElement("li");
    li.textContent = "No tasks match the current filter";
    list.appendChild(li);
    return;
  }

  for (const task of visibleTasks) {
    const li = document.createElement("li");
    li.className = task.id === state.selectedId ? "active" : "";
    li.innerHTML = `
      <div class="taskRow">
        <div class="taskMain">
          <div class="taskName">${(formValue(task.fullName) || "New employee").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</div>
          <div class="taskMeta">${(formValue(task.startDate) || "No start date").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</div>
        </div>
        <div class="statusPill ${cls(task.status)}">${(task.status || "pending").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</div>
      </div>
    `;
    li.onclick = () => selectTask(task.id);
    list.appendChild(li);
  }
}

function formatOffboardingTargetDate(task) {
  const rawDate = String(task?.startDate || "").trim();
  if (!rawDate || rawDate.toLowerCase() === "not specified") return "";
  return rawDate.includes("T") ? rawDate.slice(0, 10) : rawDate;
}

function renderOffboardingTasks() {
  const list = el("taskList");
  list.innerHTML = "";
  const rows = Array.isArray(state.offboardingTasks) ? state.offboardingTasks : [];
  el("offboardingTaskListHint")?.classList.toggle("hidden", rows.length > 0 || state.taskMode !== "offboarding");

  if (rows.length === 0) {
    const li = document.createElement("li");
    li.textContent = "No offboarding tasks yet";
    list.appendChild(li);
    return;
  }

  const cls = (status) => {
    const s = String(status || "").toLowerCase();
    if (s === "done") return "done";
    if (s === "failed" || s === "error") return "error";
    if (s === "processing") return "processing";
    return "pending";
  };

  const visibleTasks = getVisibleTasks("offboarding");
  if (visibleTasks.length === 0) {
    const li = document.createElement("li");
    li.textContent = "No tasks match the current filter";
    list.appendChild(li);
    return;
  }

  for (const task of visibleTasks) {
    const li = document.createElement("li");
    li.className = task.id === state.offboardingSelectedId ? "active" : "";
    const userUpn = task.offboarding?.email || task.email || "not specified";
    const targetDate = formatOffboardingTargetDate(task);
    const metaText = targetDate ? `${userUpn} · ${targetDate}` : userUpn;
    li.innerHTML = `
      <div class="taskRow">
        <div class="taskMain">
          <div class="taskName">${String(task.fullName || userUpn).replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</div>
          <div class="taskMeta">${String(metaText).replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</div>
        </div>
        <div class="statusPill ${cls(task.status)}">${String(task.status || "pending").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</div>
      </div>
    `;
    li.onclick = () => {
      selectOffboardingTask(task.id).catch((error) => {
        el("offboardingStatus").textContent = `Failed to load offboarding task: ${error.message}`;
      });
    };
    list.appendChild(li);
  }
}

function renderCurrentTaskList() {
  if (state.taskMode === "offboarding") {
    renderOffboardingTasks();
  } else {
    renderTasks();
  }
}

function getVisibleTasks(mode) {
  const source = mode === "offboarding" ? state.offboardingTasks : state.tasks;
  const rows = Array.isArray(source) ? source : [];
  const config = state.taskSort[mode];

  let result = config.statuses
    ? rows.filter((task) => config.statuses.has(String(task.status || "pending").toLowerCase()))
    : rows.slice();

  const dir = config.direction === "desc" ? -1 : 1;
  if (config.field === "date") {
    result.sort((a, b) => dir * String(a.startDate || "").localeCompare(String(b.startDate || "")));
  } else if (config.field === "name") {
    result.sort((a, b) => dir * String(a.fullName || "").localeCompare(String(b.fullName || "")));
  } else if (config.field === "status") {
    result.sort((a, b) => dir * String(a.status || "").localeCompare(String(b.status || "")));
  }

  return result;
}

function currentSortMode() {
  return state.taskMode === "offboarding" ? "offboarding" : "onboarding";
}

function updateTaskSortActiveButtons() {
  const config = state.taskSort[currentSortMode()];
  el("taskSortByDateBtn").classList.toggle("active", config.field === "date");
  el("taskSortByNameBtn").classList.toggle("active", config.field === "name");
  el("taskSortByStatusBtn").classList.toggle("active", config.field === "status");
  el("taskSortAscBtn").classList.toggle("active", config.direction !== "desc");
  el("taskSortDescBtn").classList.toggle("active", config.direction === "desc");
}

function setTaskSortField(field) {
  const config = state.taskSort[currentSortMode()];
  config.field = config.field === field ? null : field;
  updateTaskSortActiveButtons();
  renderCurrentTaskList();
}

function setTaskSortDirection(direction) {
  state.taskSort[currentSortMode()].direction = direction;
  updateTaskSortActiveButtons();
  renderCurrentTaskList();
}

function renderTaskFilterStatusList() {
  const mode = currentSortMode();
  const statuses = mode === "offboarding" ? OFFBOARDING_FILTER_STATUSES : ONBOARDING_FILTER_STATUSES;
  const activeSet = state.taskSort[mode].statuses;
  const container = el("taskFilterStatusList");
  container.innerHTML = "";

  for (const status of statuses) {
    const isChecked = !activeSet || activeSet.has(status);
    const label = document.createElement("label");
    label.className = "taskFilterStatusItem";

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = isChecked;
    checkbox.addEventListener("change", () => toggleTaskStatusFilter(status, checkbox.checked));

    const span = document.createElement("span");
    span.textContent = status;

    label.appendChild(checkbox);
    label.appendChild(span);
    container.appendChild(label);
  }
}

function toggleTaskStatusFilter(status, isChecked) {
  const mode = currentSortMode();
  const statuses = mode === "offboarding" ? OFFBOARDING_FILTER_STATUSES : ONBOARDING_FILTER_STATUSES;
  const config = state.taskSort[mode];
  const activeSet = config.statuses ? new Set(config.statuses) : new Set(statuses);

  if (isChecked) {
    activeSet.add(status);
  } else {
    activeSet.delete(status);
  }

  config.statuses = activeSet.size === statuses.length ? null : activeSet;
  renderCurrentTaskList();
}

function resetTaskSort() {
  state.taskSort[currentSortMode()] = { field: null, statuses: null, direction: "asc" };
  updateTaskSortActiveButtons();
  renderTaskFilterStatusList();
  renderCurrentTaskList();
}

function openTaskSortModal() {
  renderTaskFilterStatusList();
  updateTaskSortActiveButtons();
  const modal = el("taskSortModal");
  modal.classList.remove("hidden");
  modal.setAttribute("aria-hidden", "false");
}

function closeTaskSortModal() {
  const modal = el("taskSortModal");
  modal.classList.add("hidden");
  modal.setAttribute("aria-hidden", "true");
}

const reminderState = {
  taskId: null,
  reminders: [],
  startDate: ""
};

function currentReminderTaskId() {
  return state.taskMode === "offboarding" ? state.offboardingSelectedId : state.selectedId;
}

function renderReminderList() {
  const container = el("reminderList");
  container.innerHTML = "";

  if (reminderState.reminders.length === 0) {
    const empty = document.createElement("div");
    empty.className = "managerEmpty";
    empty.textContent = "No reminders scheduled.";
    container.appendChild(empty);
    return;
  }

  reminderState.reminders.forEach((reminder, index) => {
    const row = document.createElement("div");
    row.className = "mentionRow";

    const label = document.createElement("div");
    label.className = "mentionRowName";
    label.textContent = reminder.daysBefore === 1 ? "1 day before" : `${reminder.daysBefore} days before`;

    const dateLabel = document.createElement("div");
    dateLabel.className = "subtitle";
    dateLabel.textContent = reminder.remindAt ? `on ${reminder.remindAt}` : "will be computed on save";

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "mentionRowRemove";
    removeBtn.setAttribute("aria-label", "Remove reminder");
    removeBtn.innerHTML = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';
    removeBtn.addEventListener("click", () => {
      reminderState.reminders.splice(index, 1);
      renderReminderList();
    });

    row.appendChild(label);
    row.appendChild(dateLabel);
    row.appendChild(removeBtn);
    container.appendChild(row);
  });
}

function addCustomReminder() {
  const input = el("reminderCustomDays");
  const days = Number(input.value);
  if (!Number.isFinite(days) || days <= 0) {
    el("reminderModalStatus").textContent = "Enter a positive number of days.";
    return;
  }
  reminderState.reminders.push({ daysBefore: Math.round(days) });
  input.value = "";
  el("reminderModalStatus").textContent = "";
  renderReminderList();
}

async function saveReminders() {
  const statusEl = el("reminderModalStatus");
  statusEl.textContent = "";
  if (!reminderState.taskId) return;

  try {
    const data = await api(`/tasks/${encodeURIComponent(reminderState.taskId)}/reminders`, {
      method: "PATCH",
      body: JSON.stringify({
        reminders: reminderState.reminders.map((reminder) => ({ daysBefore: reminder.daysBefore }))
      })
    });
    reminderState.reminders = Array.isArray(data.reminders) ? data.reminders.map((reminder) => ({ ...reminder })) : [];
    const targetStatusEl = state.taskMode === "offboarding" ? el("offboardingStatus") : el("status");
    if (targetStatusEl) targetStatusEl.textContent = "Reminders saved.";
    closeReminderModal();
  } catch (error) {
    statusEl.textContent = `Failed to save reminders: ${error.message}`;
  }
}

async function openReminderModal(taskId) {
  if (!taskId) return;
  reminderState.taskId = taskId;
  el("reminderModalStatus").textContent = "";

  const modal = el("reminderModal");
  modal.classList.remove("hidden");
  modal.setAttribute("aria-hidden", "false");

  try {
    const data = await api(`/tasks/${encodeURIComponent(taskId)}/reminders`);
    reminderState.startDate = String(data.startDate || "").trim();
    reminderState.reminders = Array.isArray(data.reminders) ? data.reminders.map((reminder) => ({ ...reminder })) : [];

    const hasDate = Boolean(reminderState.startDate) && reminderState.startDate.toLowerCase() !== "not specified";
    el("reminderModalNoDate").classList.toggle("hidden", hasDate);
    el("reminderModalBody").classList.toggle("hidden", !hasDate);
    el("saveRemindersBtn").disabled = !hasDate;
    el("reminderModalTargetDate").textContent = hasDate ? `Target date: ${reminderState.startDate}` : "Target date: -";
    renderReminderList();
  } catch (error) {
    el("reminderModalStatus").textContent = `Failed to load reminders: ${error.message}`;
  }
}

function closeReminderModal() {
  const modal = el("reminderModal");
  modal.classList.add("hidden");
  modal.setAttribute("aria-hidden", "true");
}

function setCheckbox(id, value) {
  const input = el(id);
  if (input) input.checked = Boolean(value);
}

function setInputValue(id, value) {
  const input = el(id);
  if (input) input.value = value;
}

// The server stores blank task fields as "not specified"; the editor shows them as empty inputs
function formValue(value) {
  const clean = String(value ?? "").trim();
  return clean.toLowerCase() === "not specified" ? "" : clean;
}

// Mirrors ONBOARDING_REQUIRED_FIELDS in server/routes/tasks.js
// emailLocal = the name part of the e-mail (the domain is companyDomain; #email holds the joined address)
const ONBOARDING_REQUIRED_FIELD_IDS = ["fullName", "firstName", "lastName", "emailLocal", "startDate", "company", "companyDomain", "manager"];

function validateOnboardingForm() {
  const invalid = [];
  const wrongFormat = []; // filled in, but breaks a field rule (e.g. non-Latin name, manager not picked)
  for (const id of ONBOARDING_REQUIRED_FIELD_IDS) {
    const input = el(id);
    if (!input) continue;
    const value = String(input.value || "").trim();
    // A legacy non-ISO start date can't be shown by the date picker but is kept on save (see buildPatchPayload)
    const storedStartDate = formValue(getCurrentTask()?.startDate);
    const keepsLegacyStartDate = id === "startDate" && !value && Boolean(storedStartDate) && !/^\d{4}-\d{2}-\d{2}$/.test(storedStartDate);
    const rule = value && ONBOARDING_FIELD_RULES[id] ? ONBOARDING_FIELD_RULES[id](value) : true;
    const ok = keepsLegacyStartDate || (Boolean(value) && rule === true);
    input.classList.toggle("fieldInvalid", !ok);
    if (!ok) invalid.push(input);
    if (value && rule !== true) {
      wrongFormat.push({ input, reason: rule });
      showFieldHint(input, `${rule.charAt(0).toUpperCase()}${rule.slice(1)}.`);
    }
  }
  const residency = el("isResident");
  if (residency) {
    const ok = !state.pto.enabled || residency.value !== "";
    residency.classList.toggle("fieldInvalid", !ok);
    if (!ok) invalid.push(residency);
  }
  // Position is compulsory while PTO is on (PTO creates the user from it)
  const positionInput = usePtoPositionSelect() ? el("positionSelect") : el("position");
  if (positionInput) {
    const ok = !state.pto.enabled || Boolean(getPositionValue());
    positionInput.classList.toggle("fieldInvalid", !ok);
    if (!ok) invalid.push(positionInput);
  }
  if (invalid.length > 0) {
    invalid[0].focus();
    const labelOf = (input) => {
      const labelFor = input.id === "positionSelect" ? "position" : input.id;
      const label = document.querySelector(`label[for="${labelFor}"]`);
      return (label?.firstChild?.textContent || input.id).trim();
    };
    const empty = invalid.filter((input) => !wrongFormat.some((row) => row.input === input));
    const parts = [];
    if (empty.length) parts.push(`Fill in required fields: ${empty.map(labelOf).join(", ")}`);
    if (wrongFormat.length) parts.push(`Check: ${wrongFormat.map((row) => `${labelOf(row.input)} (${row.reason})`).join(", ")}`);
    throw new Error(parts.join(". "));
  }
}

function setupRequiredFieldReset() {
  for (const id of [...ONBOARDING_REQUIRED_FIELD_IDS, "isResident", "position", "positionSelect"]) {
    const input = el(id);
    if (!input) continue;
    const clear = () => input.classList.remove("fieldInvalid");
    input.addEventListener("input", clear);
    input.addEventListener("change", clear);
  }
}

function clearRequiredFieldMarks() {
  for (const id of [...ONBOARDING_REQUIRED_FIELD_IDS, "isResident", "position", "positionSelect"]) {
    el(id)?.classList.remove("fieldInvalid");
  }
}

function usePtoPositionSelect() {
  return state.pto.enabled && state.pto.positions.length > 0;
}

function renderPositionField(value) {
  const raw = formValue(value);
  const select = el("positionSelect");
  const input = el("position");
  const useSelect = usePtoPositionSelect();
  select.classList.toggle("hidden", !useSelect);
  input.classList.toggle("hidden", useSelect);
  input.value = raw;
  if (!useSelect) return;

  const current = raw.toLowerCase() === "not specified" ? "" : raw;
  select.innerHTML = "";
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = "Select position";
  select.appendChild(placeholder);
  // Older tasks may hold free text that isn't a PTO position; keep it selectable so saving doesn't drop it
  if (current && !state.pto.positions.some((position) => position.name === current)) {
    const legacy = document.createElement("option");
    legacy.value = current;
    legacy.textContent = `${current} (not in PTO list)`;
    select.appendChild(legacy);
  }
  for (const position of state.pto.positions) {
    const option = document.createElement("option");
    option.value = position.name;
    option.textContent = position.name;
    if (position.officialTitle && position.officialTitle !== position.name) {
      option.title = position.officialTitle;
    }
    select.appendChild(option);
  }
  select.value = current;
}

function getPositionValue() {
  return (usePtoPositionSelect() ? el("positionSelect") : el("position")).value.trim();
}

async function loadPtoMeta() {
  const data = await api("/tasks/meta/pto");
  state.pto.enabled = Boolean(data?.enabled);
  state.pto.positions = Array.isArray(data?.positions) ? data.positions : [];
  el("ptoFields")?.classList.toggle("hidden", !state.pto.enabled);
  document.querySelectorAll(".ptoRequiredMark").forEach((mark) => mark.classList.toggle("hidden", !state.pto.enabled));
  el("objectIdPendingSection")?.classList.toggle("hidden", !state.pto.enabled);
  renderPositionField(getCurrentTask()?.position || el("position").value);
  loadTaskBackgroundJobs().catch(() => {});
}

function setupDatePicker(input) {
  const supportsShowPicker = typeof input.showPicker === "function";
  const open = () => {
    if (!supportsShowPicker) return;
    try {
      input.showPicker();
    } catch {
      // ignore - browser refused (e.g. not a user gesture)
    }
  };
  // Note: the input is intentionally NOT set readOnly - showPicker() throws
  // InvalidStateError on a readonly/disabled control, which silently blocked
  // the picker from ever opening. Manual typing is blocked via keydown instead.
  input.addEventListener("click", open);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Tab" || event.key === "Shift" || event.key === "Escape") return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      open();
      return;
    }
    event.preventDefault();
  });
}

function setTextValue(id, value) {
  const node = el(id);
  if (node) node.textContent = value;
}

function updateTaskErrorView(task) {
  const box = el("taskErrorDetails");
  if (!box) return;
  const status = String(task?.status || "").trim().toLowerCase();
  const message = String(task?.errorMessage || "").trim();
  if (status === "error" && message) {
    box.textContent = `Error details:\n${message}`;
    box.classList.remove("hidden");
  } else {
    box.textContent = "";
    box.classList.add("hidden");
  }
}

function renderTaskStatusOptions(status, mode) {
  const select = el("taskStatusSelect");
  if (!select) return;
  const options = mode === "offboarding" ? OFFBOARDING_STATUS_OPTIONS : ONBOARDING_STATUS_OPTIONS;
  const current = String(status || "").trim().toLowerCase();
  select.innerHTML = "";
  for (const value of options) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = value[0].toUpperCase() + value.slice(1);
    option.selected = value === current;
    select.appendChild(option);
  }
}

function setupPasswordToggle(inputId, buttonId) {
  const input = el(inputId);
  const button = el(buttonId);
  if (!input || !button) return;

  button.addEventListener("click", () => {
    const showing = input.type === "text";
    input.type = showing ? "password" : "text";
    button.textContent = showing ? "Show" : "Hide";
    button.setAttribute("aria-label", showing ? "Show password" : "Hide password");
  });
}

// ---- Equipment: how it is ordered + Workflow (PTO Procurement) orders ---------------------------

function applyEquipmentUiVisibility() {
  const hint = el("equipmentOrderHint");
  if (hint) {
    const ways = [];
    if (state.procurementEnabled) ways.push("PTO is told about the new user and then a Workflow order is created for each item");
    if (state.assetsMailEnabled) ways.push("one request email is sent for everything selected");
    hint.textContent = ways.length
      ? `On approve, ${ways.join(" and ")}`
      : "Ordering is off: no email or Workflow order is sent (see Settings)";
  }
  applyProcurementCommentVisibility();
  renderProcurementOrders(getCurrentTask());
  if (getCurrentTask()) refreshMailVisibilityAndPreview();
}

// The comment goes only to Workflow orders; stays visible if a task already has one
function applyProcurementCommentVisibility() {
  const comment = el("procurementComment");
  el("procurementCommentField")?.classList.toggle(
    "hidden",
    !state.procurementEnabled && !String(comment?.value || "").trim()
  );
}

function formatOrderTime(value) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function renderProcurementOrders(task) {
  const section = el("procurementOrdersSection");
  const list = el("procurementOrdersList");
  if (!section || !list) return;
  const orders = Array.isArray(task?.procurementOrders) ? task.procurementOrders : [];
  // Shown while the feature is on, or when the task already has orders from earlier
  section.classList.toggle("hidden", !task || (!state.procurementEnabled && orders.length === 0));
  el("createProcurementOrdersBtn")?.classList.toggle("hidden", !state.procurementEnabled);
  // After approve the orders start from the PTO user job; the manual button waits for it
  const createBtn = el("createProcurementOrdersBtn");
  if (createBtn) {
    createBtn.disabled = Boolean(state.ptoPersonWaiting);
    createBtn.title = state.ptoPersonWaiting
      ? `${state.ptoPersonWaiting}: orders start automatically once PTO answers`
      : "";
  }
  el("refreshProcurementOrdersBtn")?.classList.toggle("hidden", !orders.some((order) => order.requestId));

  list.innerHTML = "";
  if (orders.length === 0) {
    list.innerHTML = state.ptoPersonWaiting
      ? `<div class="companyMatcherEmpty">${escapeHtml(state.ptoPersonWaiting)}. Orders start automatically once PTO answers (see Activity).</div>`
      : `<div class="companyMatcherEmpty">No orders yet. They are created after approve, once PTO has answered about the new user.</div>`;
    return;
  }
  for (const order of orders) {
    const row = document.createElement("div");
    row.className = `procurementOrderRow${order.error ? " hasError" : ""}`;
    const title = document.createElement("div");
    title.className = "procurementOrderTitle";
    title.textContent = order.title || PROCUREMENT_ASSET_LABELS[order.asset] || order.asset;
    const meta = document.createElement("div");
    meta.className = "metaSmall";
    const parts = [];
    if (order.requestId) parts.push(`Request #${order.requestId}`);
    if (order.status) parts.push(order.status);
    if (order.stage) parts.push(`Stage: ${order.stage}${order.stageTeam ? ` (${order.stageTeam})` : ""}`);
    if (order.requestedBy) parts.push(`by ${order.requestedBy}`);
    if (order.closedAt) parts.push(`closed ${formatOrderTime(order.closedAt)}`);
    else if (order.lastChangedAt) parts.push(`last change ${formatOrderTime(order.lastChangedAt)}`);
    if (!order.requestId && !order.error) parts.push("not created yet");
    meta.textContent = parts.join(" · ");
    row.append(title, meta);
    if (order.error) {
      const error = document.createElement("div");
      error.className = "procurementOrderError";
      error.textContent = order.error;
      row.appendChild(error);
    }
    list.appendChild(row);
  }
}

async function runProcurementAction(path, busyText) {
  const task = getCurrentTask();
  if (!task) return;
  const status = el("procurementOrdersStatus");
  if (status) status.textContent = busyText;
  try {
    const data = await api(`/tasks/${encodeURIComponent(task.id)}/procurement/${path}`, { method: "POST", body: "{}" });
    await loadTasks();
    if (state.selectedId) selectTask(state.selectedId);
    if (status) {
      status.textContent = path === "orders"
        ? `${data.created || 0} created, ${data.existing || 0} already existed${data.failed?.length ? `, ${data.failed.length} failed` : ""}`
        : `Status updated${data.changes?.length ? `: ${data.changes.length} change(s)` : ""}`;
    }
  } catch (error) {
    if (status) status.textContent = parseApiError(error);
  }
}

function setupProcurementOrders() {
  el("createProcurementOrdersBtn")?.addEventListener("click", async () => {
    const task = getCurrentTask();
    if (!task) return;
    try {
      // Save first so the order uses the current checkboxes and employee details
      await saveTask();
    } catch (error) {
      el("procurementOrdersStatus").textContent = error.message;
      return;
    }
    await runProcurementAction("orders", "Creating orders…");
  });
  el("refreshProcurementOrdersBtn")?.addEventListener("click", () => runProcurementAction("refresh", "Checking status…"));
}

function displayOnboardingLogs(task) {
  const container = el("onboardingLogsContainer");
  if (!container) return;

  const logs = Array.isArray(task?.executionLogs) ? task.executionLogs : [];
  
  if (logs.length === 0) {
    container.innerHTML = 'No logs available. Run the approval to see execution logs.';
    container.classList.add("empty");
    return;
  }

  container.innerHTML = "";
  container.classList.remove("empty");
  
  logs.forEach(log => {
    const entry = document.createElement("div");
    entry.className = `logsEntry ${log.type || "info"}`;
    entry.textContent = log.message;
    container.appendChild(entry);
  });
}

function selectTask(id) {
  state.selectedId = id;
  renderTasks();

  const task = state.tasks.find((x) => x.id === id);
  if (!task) return;
  renderTaskStatusOptions(task.status, "onboarding");
  updateTaskErrorView(task);
  state.userEditedLicenseSubject = false;
  state.userEditedLicenseBody = false;
  state.userEditedAssetsSubject = false;
  state.userEditedAssetsBody = false;
  state.onboardingGroupSelectionTouched = false;

  setTextValue("taskId", task.id);
  clearRequiredFieldMarks();
  setInputValue("fullName", formValue(task.fullName));
  setInputValue("firstName", formValue(task.firstName));
  setInputValue("lastName", formValue(task.lastName));
  setInputValue("startDate", formValue(task.startDate));

  setInputValue("email", formValue(task.email));
  setInputValue("company", formValue(task.company));
  renderPositionField(formValue(task.position));
  setInputValue("phone", formValue(task.phone));
  setInputValue("manager", formValue(task.manager));
  setInputValue("note", task.note || "");
  // The server never returns the password itself, only whether a per-task one is set
  setInputValue("userTempPass", "");
  setInputValue("isResident", typeof task.isResident === "boolean" ? String(task.isResident) : "");
  setInputValue("fullNameAzerbaijani", task.fullNameAzerbaijani || "");
  setInputValue("leaveDate", task.leaveDate || "");
  setInputValue("grade", task.grade || "");
  setInputValue("idSerialNumber", task.idSerialNumber || "");
  setInputValue("birthDate", task.birthDate || "");
  const passInput = el("userTempPass");
  const passToggle = el("toggleUserTempPassBtn");
  if (passInput) {
    passInput.type = "password";
    passInput.placeholder = task.hasCustomPassword
      ? "Custom password set (leave empty to keep it)"
      : "Default password (leave empty to use it)";
  }
  if (passToggle) {
    passToggle.textContent = "Show";
    passToggle.setAttribute("aria-label", "Show password");
  }

  renderDomainOptions(task.companyDomain || state.companyDomains[0] || "");
  renderCompanyCodeOptions(task.companyCode || state.companyCodes[0] || "");
  // Split the e-mail into name part @ domain, remember autofill sources, restore the picked manager
  initOnboardingFormHelpers(task);
  state.licenseAvailability.available = null;
  renderLicenseControls(task);

  setCheckbox("skipLicense", task.skipLicense);
  setCheckbox("licenseRequired", task.licenseRequired);

  setCheckbox("assetLaptop", task.assets?.laptop);
  setCheckbox("assetKeyboard", task.assets?.keyboard);
  setCheckbox("assetMouse", task.assets?.mouse);
  setCheckbox("assetHeadphones", task.assets?.headphones);
  setCheckbox("assetMonitor", task.assets?.monitor);
  setInputValue("procurementComment", task.procurementComment || "");

  fillRecipients("licenseTo", task.licenseMail?.to);
  fillRecipients("licenseCc", task.licenseMail?.cc);
  setInputValue("licenseSubject", task.licenseMail?.subject || buildDefaultLicenseSubject());
  setInputValue("licenseBody", task.licenseMail?.body || buildDefaultLicenseBody());

  fillRecipients("assetsTo", task.assetsMail?.to);
  fillRecipients("assetsCc", task.assetsMail?.cc);
  setInputValue("assetsSubject", task.assetsMail?.subject || buildDefaultAssetsSubject());
  setInputValue("assetsBody", task.assetsMail?.body || buildDefaultAssetsBody());
  renderSelectedInventoryAssets(task);
  renderOnboardingGroups(task);
  loadOnboardingDefaultGroupNames(task).catch(() => {});
  loadLicenseAvailability({
    companyDomain: task.companyDomain || "",
    companyCode: task.companyCode || task.company || "",
    email: task.email || ""
  }).catch(() => {});
  refreshMailVisibilityAndPreview();
  applyZammadUiVisibility();
  renderProgressView();
  
  // Display execution logs
  displayOnboardingLogs(task);
  renderProcurementOrders(task);
  applyProcurementCommentVisibility();
  loadTaskBackgroundJobs().catch(() => {});
}

async function loadMeta() {
  try {
    const data = await api("/tasks/meta/options");
    if (Array.isArray(data.companyDomains) && data.companyDomains.length > 0) {
      state.companyDomains = data.companyDomains;
    }
    if (Array.isArray(data.companyCodes) && data.companyCodes.length > 0) {
      state.companyCodes = data.companyCodes;
    }
    if (Array.isArray(data.companyMatchers)) {
      state.companyMatchers = data.companyMatchers.map((matcher) => ({
        key: String(matcher.key || "").trim().toUpperCase(),
        code: String(matcher.code || "").trim().toUpperCase(),
        domain: String(matcher.domain || "").trim().toLowerCase(),
        tenant: normalizeTenantKey(matcher.tenant || ""),
        groups: Array.isArray(matcher.groups) ? matcher.groups.map((id) => normalizeGroupId(id)).filter(Boolean) : []
      }));
    } else {
      state.companyMatchers = [];
    }
  } catch (error) {
    console.warn("Failed to load meta options", error);
  }
  renderDomainOptions(state.companyDomains[0]);
  renderCompanyCodeOptions(state.companyCodes[0]);
}

function setUserLicenseBadge(status) {
  const badge = el("userLicenseBadge");
  if (!badge) return;

  const variants = {
    not_found: "User not found",
    no_license: "No license",
    licensed: "Licensed"
  };
  const text = variants[status];

  if (!text) {
    badge.className = "userLicenseBadge hidden";
    badge.textContent = "";
    return;
  }

  badge.className = `userLicenseBadge ${status}`;
  badge.textContent = text;
}

async function loadLicenseAvailability(hints = {}) {
  const target = el("premiumSeats");
  const tenantHint = el("premiumSeatsTenant");
  if (!target) return;

  try {
    target.textContent = "Loading...";
    if (tenantHint) tenantHint.textContent = "Resolving...";
    setUserLicenseBadge(null);
    const params = new URLSearchParams();
    const companyDomain = String(hints.companyDomain || "").trim();
    const companyCode = String(hints.companyCode || "").trim().toUpperCase();
    const email = String(hints.email || "").trim().toLowerCase();
    if (companyDomain) params.set("companyDomain", companyDomain);
    if (companyCode) params.set("companyCode", companyCode);
    if (email) params.set("email", email);
    const query = params.toString();
    const data = await api(`/tasks/meta/licenses${query ? `?${query}` : ""}`);
    state.licenseAvailability = {
      available: data && data.ok && data.found ? Number(data.available || 0) : 0,
      tenant: String(data?.tenant || "").trim(),
      found: Boolean(data && data.ok && data.found)
    };
    if (data && data.ok && data.found) {
      target.textContent = String(data.available);
    } else if (data && data.ok && !data.found) {
      target.textContent = "N/A";
    } else {
      target.textContent = "N/A";
    }
    if (tenantHint) {
      tenantHint.textContent = String(data?.tenant || "Unknown");
    }
    setUserLicenseBadge(data && data.ok ? String(data.userLicenseStatus || "") : null);
    renderLicenseControls();
  } catch (error) {
    console.warn("Failed to load license availability", error);
    target.textContent = "N/A";
    setUserLicenseBadge(null);
    state.licenseAvailability = {
      available: null,
      tenant: "",
      found: false
    };
    if (tenantHint) tenantHint.textContent = "Unavailable";
    renderLicenseControls();
  }
}

async function loadTasks() {
  state.tasks = await api("/tasks?type=onboarding");
  ensureSelectedTaskStillExists();

  if (!state.selectedId && state.tasks.length > 0) {
    state.selectedId = state.tasks[0].id;
  }

  renderCurrentTaskList();

  if (state.taskMode === "onboarding" && state.selectedId) {
    selectTask(state.selectedId);
  }
  renderProgressView();
}

async function loadOffboardingTasks() {
  const data = await api("/offboarding/tasks");
  state.offboardingTasks = Array.isArray(data?.tasks) ? data.tasks : [];
  if (state.offboardingSelectedId && !state.offboardingTasks.some((task) => task.id === state.offboardingSelectedId)) {
    state.offboardingSelectedId = null;
  }
  // Don't auto-open the first task over an unsaved draft (it would silently drop it)
  if (!state.offboardingSelectedId && state.offboardingTasks.length > 0 && !hasUnsavedOffboardingDraft()) {
    state.offboardingSelectedId = state.offboardingTasks[0].id;
  }
  renderCurrentTaskList();
  if (state.taskMode === "offboarding" && state.offboardingSelectedId) {
    await selectOffboardingTask(state.offboardingSelectedId);
  }
}

// ---- Onboarding form: name / e-mail autofill, split e-mail, line manager picker -----------------
//
// Autofill rule: a filled-in field follows its source while it is empty or still holds the value
// that was derived from the source's previous value. Once the user types something else it is
// theirs and is left alone. Chain: Full name -> First / Last name (+ Azerbaijani name when PTO is
// on) -> e-mail name part; Company domain -> Company (balance source).

// Account name, first and last name: Latin letters and single spaces only
const LATIN_NAME_RE = /^[A-Za-z]+(?: [A-Za-z]+)*$/;
const LATIN_NAME_CHARS_RE = /^[A-Za-z ]*$/;
const EMAIL_LOCAL_RE = /^[A-Za-z0-9._-]+$/;

const onboardingAutofill = { fullName: "", firstName: "", lastName: "", domain: "" };

// Same rules as the server (parser.js splitName / normalizeNamePart), so admin and HR agree
function splitFullName(fullName) {
  const parts = String(fullName || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { firstName: "", lastName: "" };
  return { firstName: parts[0], lastName: parts.slice(1).join(" ") };
}

function emailNamePart(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ".")
    .replace(/^\.+|\.+$/g, "");
}

function emailLocalFromNames(firstName, lastName) {
  return [emailNamePart(firstName), emailNamePart(lastName)].filter(Boolean).join(".");
}

function collapseSpaces(value) {
  return String(value || "").trim().replace(/\s+/g, " ");
}

function matcherForDomain(domain) {
  const target = String(domain || "").trim().toLowerCase();
  if (!target) return null;
  const matchers = Array.isArray(state.companyMatchers) ? state.companyMatchers : [];
  return matchers.find((matcher) => String(matcher.domain || "").trim().toLowerCase() === target) || null;
}

/** The Company option that belongs to a domain (by Company matcher), or "". */
function companyOptionForDomain(domain) {
  const code = String(matcherForDomain(domain)?.code || "").trim().toUpperCase();
  if (!code) return "";
  const option = [...(el("company")?.options || [])].find((opt) => String(opt.value).trim().toUpperCase() === code);
  return option ? option.value : "";
}

function tenantForDomain(domain) {
  return normalizeTenantKey(matcherForDomain(domain)?.tenant || "");
}

/** Sets the field to `next` if it still follows its source (empty or equal to `previous`). */
function followField(id, previous, next) {
  const input = el(id);
  if (!input) return false;
  const current = String(input.value || "").trim();
  if (current !== "" && current !== String(previous || "").trim()) return false;
  if (current === next) return false;
  input.value = next;
  input.classList.remove("fieldInvalid");
  return true;
}

// ---- e-mail: name part @ company domain ----

/** Joins the two visible parts into #email (which the rest of the app reads). */
function composeOnboardingEmail({ notify = false } = {}) {
  const local = String(el("emailLocal")?.value || "").trim();
  const domain = String(el("companyDomain")?.value || "").trim();
  const email = el("email");
  if (!email) return;
  const next = local && domain ? `${local}@${domain}` : "";
  if (email.value === next) return;
  email.value = next;
  // Existing listeners on #email refresh the license lookup and the default groups
  if (notify) email.dispatchEvent(new Event("input"));
}

function splitEmailIntoParts(email) {
  const value = String(email || "").trim();
  const at = value.lastIndexOf("@");
  if (at < 0) return { local: value, domain: "" };
  return { local: value.slice(0, at), domain: value.slice(at + 1).toLowerCase() };
}

// ---- name fields: Latin only ----

function showFieldHint(input, message) {
  const field = input.closest(".field");
  if (!field) return;
  let hint = field.querySelector(".fieldHintError");
  if (!message) {
    hint?.remove();
    return;
  }
  if (!hint) {
    hint = document.createElement("p");
    hint.className = "fieldHint fieldHintError";
    hint.setAttribute("role", "alert");
    field.appendChild(hint);
  }
  hint.textContent = message;
}

function setupLatinNameInput(input) {
  if (!input || input.dataset.latinReady) return;
  input.dataset.latinReady = "1";
  const reject = () => showFieldHint(input, "Only Latin letters (A-Z) and spaces are allowed.");
  // Typed characters
  input.addEventListener("beforeinput", (event) => {
    if (event.data && !LATIN_NAME_CHARS_RE.test(event.data)) {
      event.preventDefault();
      reject();
    }
  });
  // Pasted text: refuse it whole rather than silently dropping letters from a name
  input.addEventListener("paste", (event) => {
    const text = event.clipboardData?.getData("text") || "";
    if (!LATIN_NAME_CHARS_RE.test(text)) {
      event.preventDefault();
      reject();
    }
  });
  input.addEventListener("input", () => {
    if (LATIN_NAME_CHARS_RE.test(input.value)) showFieldHint(input, "");
  });
}

// ---- reactions ----

function onFullNameInput() {
  const full = el("fullName").value;
  const previous = splitFullName(onboardingAutofill.fullName);
  const next = splitFullName(full);
  followField("firstName", previous.firstName, next.firstName);
  followField("lastName", previous.lastName, next.lastName);
  if (state.pto?.enabled) {
    followField("fullNameAzerbaijani", collapseSpaces(onboardingAutofill.fullName), collapseSpaces(full));
  }
  onboardingAutofill.fullName = full;
  onNamePartsInput();
}

function onNamePartsInput() {
  const firstName = el("firstName").value;
  const lastName = el("lastName").value;
  const previous = emailLocalFromNames(onboardingAutofill.firstName, onboardingAutofill.lastName);
  const next = emailLocalFromNames(firstName, lastName);
  if (followField("emailLocal", previous, next)) composeOnboardingEmail({ notify: true });
  onboardingAutofill.firstName = firstName;
  onboardingAutofill.lastName = lastName;
}

function onEmailLocalInput() {
  const input = el("emailLocal");
  // Someone typed or pasted a whole address: keep the name part, take the domain if it is configured
  if (input.value.includes("@")) {
    const { local, domain } = splitEmailIntoParts(input.value);
    input.value = local;
    const select = el("companyDomain");
    if (domain && select && [...select.options].some((opt) => opt.value === domain) && select.value !== domain) {
      select.value = domain;
      select.dispatchEvent(new Event("change"));
    }
  }
  const valid = !input.value.trim() || EMAIL_LOCAL_RE.test(input.value.trim());
  showFieldHint(input, valid ? "" : "Use letters, digits, dots, hyphens or underscores.");
  composeOnboardingEmail({ notify: true });
}

/** Runs first on a Company domain change (before the license / groups refresh). */
function onCompanyDomainChange() {
  const previousDomain = onboardingAutofill.domain;
  const domain = el("companyDomain").value;
  composeOnboardingEmail();

  // Company (balance source) follows the domain while it still matches the previous domain
  const company = el("company");
  const previousCompany = companyOptionForDomain(previousDomain);
  const nextCompany = companyOptionForDomain(domain);
  if (company && nextCompany && company.value !== nextCompany && (!previousCompany || company.value === previousCompany)) {
    company.value = nextCompany;
    company.dispatchEvent(new Event("change")); // switches the groups and the license lookup
  }

  // The manager is searched in the employee's tenant: another tenant means another manager
  if (tenantForDomain(previousDomain) !== tenantForDomain(domain) && el("manager").value.trim()) {
    setManager(null);
    el("status").textContent = "Line manager cleared: the new domain belongs to another tenant";
  }
  onboardingAutofill.domain = domain;
}

/** Called by selectTask after the fields are filled: split the e-mail, reset the autofill memory. */
function initOnboardingFormHelpers(task) {
  const { local, domain } = splitEmailIntoParts(formValue(task?.email));
  const select = el("companyDomain");
  // The address is the truth: show its domain even if Company domain says otherwise
  if (select && domain && select.value !== domain) renderDomainOptions(domain);
  setInputValue("emailLocal", local);
  composeOnboardingEmail();

  onboardingAutofill.fullName = el("fullName").value;
  onboardingAutofill.firstName = el("firstName").value;
  onboardingAutofill.lastName = el("lastName").value;
  onboardingAutofill.domain = select?.value || "";

  for (const id of ["fullName", "firstName", "lastName", "emailLocal", "manager"]) {
    const input = el(id);
    if (input) showFieldHint(input, "");
  }
  // An older task's stored manager stays valid while its text is unchanged (it has no UPN yet)
  managerPicker.committedName = String(formValue(task?.manager) || "").trim();
  setInputValue("managerUpn", task?.managerUpn || "");
  closeManagerSuggest();
}

// ---- Line manager: search-as-you-type, pick only ----

const managerPicker = { committedName: "", requestId: 0, timer: null, users: [], active: -1 };

/** Valid only when the text is a picked person (or an older task's stored, unchanged manager). */
function isManagerPicked() {
  const name = String(el("manager")?.value || "").trim();
  return Boolean(name) && name === managerPicker.committedName;
}

function setManager(user) {
  const input = el("manager");
  const name = user ? String(user.displayName || user.mail || "").trim() : "";
  input.value = name;
  setInputValue("managerUpn", user ? String(user.userPrincipalName || user.mail || "").trim().toLowerCase() : "");
  managerPicker.committedName = name;
  input.classList.remove("fieldInvalid");
  showFieldHint(input, "");
  closeManagerSuggest();
}

function closeManagerSuggest() {
  const list = el("managerSuggest");
  if (list) {
    list.classList.add("hidden");
    list.innerHTML = "";
  }
  el("manager")?.setAttribute("aria-expanded", "false");
  el("manager")?.removeAttribute("aria-activedescendant");
  managerPicker.active = -1;
}

function renderManagerSuggest(message) {
  const list = el("managerSuggest");
  const input = el("manager");
  if (!list || !input) return;
  list.innerHTML = "";
  if (message) {
    const empty = document.createElement("div");
    empty.className = "comboEmpty";
    empty.textContent = message;
    list.appendChild(empty);
  }
  managerPicker.users.forEach((user, index) => {
    const option = document.createElement("div");
    option.id = `managerOption${index}`;
    option.className = `comboOption${index === managerPicker.active ? " active" : ""}`;
    option.setAttribute("role", "option");
    option.setAttribute("aria-selected", index === managerPicker.active ? "true" : "false");
    const name = document.createElement("div");
    name.className = "comboOptionTitle";
    name.textContent = user.displayName || user.mail || "Unnamed user";
    const meta = document.createElement("div");
    meta.className = "comboOptionMeta";
    meta.textContent = user.mail || user.userPrincipalName || "";
    option.append(name, meta);
    // mousedown, not click: picking must happen before the input's blur closes the list
    option.addEventListener("mousedown", (event) => {
      event.preventDefault();
      setManager(user);
    });
    list.appendChild(option);
  });
  list.classList.remove("hidden");
  input.setAttribute("aria-expanded", "true");
  if (managerPicker.active >= 0) input.setAttribute("aria-activedescendant", `managerOption${managerPicker.active}`);
  else input.removeAttribute("aria-activedescendant");
}

async function searchManagers(query) {
  const requestId = ++managerPicker.requestId;
  managerPicker.users = [];
  managerPicker.active = -1;
  renderManagerSuggest("Searching…");
  try {
    // The tenant is chosen by the e-mail's domain: the manager comes from the employee's tenant
    const tenantEmail = `user@${String(el("companyDomain")?.value || "").trim()}`;
    const users = await api(`/tasks/meta/users?search=${encodeURIComponent(query)}&email=${encodeURIComponent(tenantEmail)}`);
    if (requestId !== managerPicker.requestId) return;
    managerPicker.users = (Array.isArray(users) ? users : []).slice(0, 8);
    renderManagerSuggest(managerPicker.users.length ? "" : "No matching users in this tenant");
  } catch (error) {
    if (requestId !== managerPicker.requestId) return;
    renderManagerSuggest(`Search failed: ${error.message}`);
  }
}

function setupManagerPicker() {
  const input = el("manager");
  if (!input || input.dataset.pickerReady) return;
  input.dataset.pickerReady = "1";

  input.addEventListener("input", () => {
    showFieldHint(input, "");
    clearTimeout(managerPicker.timer);
    const query = input.value.trim();
    if (query.length < 2) {
      managerPicker.requestId += 1;
      closeManagerSuggest();
      return;
    }
    managerPicker.timer = setTimeout(() => searchManagers(query), 250);
  });

  input.addEventListener("keydown", (event) => {
    const open = !el("managerSuggest").classList.contains("hidden");
    const count = managerPicker.users.length;
    if (event.key === "ArrowDown" && open && count) {
      managerPicker.active = (managerPicker.active + 1) % count;
      renderManagerSuggest("");
      event.preventDefault();
    } else if (event.key === "ArrowUp" && open && count) {
      managerPicker.active = (managerPicker.active - 1 + count) % count;
      renderManagerSuggest("");
      event.preventDefault();
    } else if (event.key === "Enter" && open && managerPicker.active >= 0) {
      setManager(managerPicker.users[managerPicker.active]);
      event.preventDefault();
    } else if (event.key === "Escape" && open) {
      closeManagerSuggest();
      event.preventDefault();
    }
  });

  input.addEventListener("blur", () => {
    closeManagerSuggest();
    if (input.value.trim() && !isManagerPicked()) {
      input.classList.add("fieldInvalid");
      showFieldHint(input, "Choose a person from the suggestions; free text is not accepted.");
    }
  });
}

function setupOnboardingFormHelpers() {
  for (const id of ["fullName", "firstName", "lastName"]) setupLatinNameInput(el(id));
  el("fullName")?.addEventListener("input", onFullNameInput);
  el("firstName")?.addEventListener("input", onNamePartsInput);
  el("lastName")?.addEventListener("input", onNamePartsInput);
  el("emailLocal")?.addEventListener("input", onEmailLocalInput);
  setupManagerPicker();
}

// Field-specific checks used by validateOnboardingForm (beyond "not empty")
const ONBOARDING_FIELD_RULES = {
  fullName: (value) => LATIN_NAME_RE.test(value) || "Latin letters only",
  firstName: (value) => LATIN_NAME_RE.test(value) || "Latin letters only",
  lastName: (value) => LATIN_NAME_RE.test(value) || "Latin letters only",
  emailLocal: (value) => EMAIL_LOCAL_RE.test(value) || "letters, digits, dots, hyphens or underscores only",
  manager: () => isManagerPicked() || "pick a person from the suggestions"
};

function renderZammadAgentList() {
  const list = el("zammadAgentList");
  if (!list) return;
  list.innerHTML = "";
  const rows = Array.isArray(state.zammadAgents) ? state.zammadAgents : [];
  if (rows.length === 0) {
    list.innerHTML = `<div class="managerEmpty">No agent users found.</div>`;
    return;
  }
  for (const agent of rows) {
    const id = Number(agent.id);
    const item = document.createElement("button");
    item.type = "button";
    item.className = "managerItem";
    item.innerHTML = `
      <strong>${String(agent.displayName || "Unnamed agent").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</strong>
      <span class="subtitle">${String(agent.email || "").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</span>
    `;
    if (Number(state.selectedZammadAgentId) === id) {
      item.style.borderColor = "var(--accent)";
      item.style.background = "color-mix(in srgb, var(--accent) 8%, var(--input))";
    }
    item.onclick = () => {
      state.selectedZammadAgentId = id;
      renderZammadAgentList();
    };
    list.appendChild(item);
  }
}

function closeZammadAgentModal() {
  el("zammadAgentModal")?.classList.add("hidden");
  el("zammadAgentModal")?.setAttribute("aria-hidden", "true");
}

async function openZammadAgentModal() {
  if (!state.selectedId) {
    el("status").textContent = "Select onboarding task first";
    return;
  }
  const status = el("zammadAgentStatus");
  if (status) status.textContent = "Loading agents...";
  state.zammadAgents = [];
  state.selectedZammadAgentId = null;
  renderZammadAgentList();
  el("zammadAgentModal")?.classList.remove("hidden");
  el("zammadAgentModal")?.setAttribute("aria-hidden", "false");
  try {
    const data = await api(`/tasks/${encodeURIComponent(state.selectedId)}/zammad/agents`);
    state.zammadAgents = Array.isArray(data?.agents) ? data.agents : [];
    if (state.zammadAgents.length > 0) {
      state.selectedZammadAgentId = Number(state.zammadAgents[0].id);
    }
    renderZammadAgentList();
    if (status) status.textContent = `${state.zammadAgents.length} agents loaded`;
  } catch (error) {
    if (status) status.textContent = `Failed to load agents: ${error.message}`;
  }
}

async function createZammadOnboardingTicket() {
  if (!state.selectedId) return;
  const ownerId = Number(state.selectedZammadAgentId);
  if (!Number.isFinite(ownerId)) {
    const status = el("zammadAgentStatus");
    if (status) status.textContent = "Choose an agent first";
    return;
  }

  const task = state.tasks.find(t => t.id === state.selectedId);
  const taskName = task?.fullName || "Task";

  openProgressModal("Creating Zammad Ticket", taskName);
  updateProgressStatus("Creating ticket...");

  try {
    addProgressLog("Sending request to create Zammad ticket...", "info");
    const result = await api(`/tasks/${encodeURIComponent(state.selectedId)}/zammad/ticket`, {
      method: "POST",
      body: JSON.stringify({ ownerId })
    });

    // Add logs from execution
    if (Array.isArray(result?.executionLogs)) {
      result.executionLogs.forEach(log => {
        addProgressLog(log.message, log.type || "info");
      });
    }

    const ticketId = result?.ticket?.id;
    await loadTasks();
    if (state.selectedId) selectTask(state.selectedId);

    showProgressComplete(`Zammad ticket created successfully${ticketId ? `: #${ticketId}` : ""}`);
    addProgressLog(`✓ Ticket #${ticketId || "N/A"} created successfully`, "success");
  } catch (error) {
    showProgressError(`Failed to create Zammad ticket: ${error.message}`);
    addProgressLog(`✕ Error: ${error.message}`, "error");
  }
}

async function createZammadOffboardingTicket() {
  const taskId = state.offboardingSelectedId;
  if (!taskId) {
    el("offboardingStatus").textContent = "Select an offboarding task first";
    return;
  }

  const task = state.offboardingTasks.find((item) => item.id === taskId);
  const taskName = task?.fullName || "Task";
  const button = el("createOffboardingZammadTicketBtn");
  if (button) button.disabled = true;

  openProgressModal("Creating Zammad Ticket", taskName);
  updateProgressStatus("Creating ticket...");
  try {
    addProgressLog("Sending request to create Zammad ticket...", "info");
    const result = await api(`/tasks/${encodeURIComponent(taskId)}/zammad/offboarding-ticket`, {
      method: "POST"
    });
    const ticketId = result?.ticket?.id;
    await loadOffboardingTasks();
    showProgressComplete(`Zammad ticket created successfully${ticketId ? `: #${ticketId}` : ""}`);
    addProgressLog(`✓ Ticket #${ticketId || "N/A"} created successfully`, "success");
    el("offboardingStatus").textContent = `Zammad ticket created${ticketId ? `: #${ticketId}` : ""}`;
  } catch (error) {
    showProgressError(`Failed to create Zammad ticket: ${error.message}`);
    addProgressLog(`✕ Error: ${error.message}`, "error");
    el("offboardingStatus").textContent = `Create ticket failed: ${error.message}`;
  } finally {
    applyZammadUiVisibility();
  }
}

async function loadInventoryConfig() {
  try {
    const data = await api("/inventory/config");
    state.inventoryConfig = {
      ...defaultInventoryConfig(),
      enabled: Boolean(data?.enabled),
      provider: String(data?.provider || "").trim(),
      label: String(data?.label || "Inventory").trim(),
      url: String(data?.url || "").trim(),
      laptopPrefix: String(data?.laptopPrefix || "").trim(),
      monitorPrefix: String(data?.monitorPrefix || "").trim(),
      checkinStatus: String(data?.checkinStatus || "").trim(),
      checkIntervalMs: Number(data?.checkIntervalMs || 15 * 60 * 1000)
    };
  } catch (error) {
    state.inventoryConfig = defaultInventoryConfig();
    console.warn("Failed to load inventory config", error);
  }
  applyInventoryUiVisibility();
  loadTaskBackgroundJobs().catch(() => {});
}

const INVENTORY_PROVIDER_LABELS = { snipeit: "Snipe-IT", ams: "AMS" };

function defaultInventoryConfig() {
  return {
    enabled: false,
    provider: "",
    label: "Inventory",
    url: "",
    laptopPrefix: "",
    monitorPrefix: "",
    checkinStatus: "",
    checkIntervalMs: 15 * 60 * 1000
  };
}

// Same physical asset? Snipe-IT assets by id, AMS assets by tag
function inventoryAssetKey(asset) {
  if (!asset) return "";
  if (asset.provider === "ams") return `ams:${String(asset.asset_tag || asset.name || "").trim().toLowerCase()}`;
  return `snipeit:${Number(asset.id)}`;
}

function inventoryAssetTitle(asset) {
  return String(asset?.asset_tag || asset?.name || "").trim() || "(no tag)";
}

function inventoryAssetMeta(asset, { withType = false } = {}) {
  const name = String(asset?.name || "").trim();
  const showName = name && name !== String(asset?.asset_tag || "").trim();
  return [
    showName && asset?.asset_tag ? name : "",
    asset?.model,
    asset?.category,
    asset?.serial ? `S/N ${asset.serial}` : "",
    asset?.companyName,
    asset?.notes,
    withType ? asset?.type : ""
  ].filter(Boolean).join(" · ");
}

function applyInventoryUiVisibility() {
  const enabled = Boolean(state.inventoryConfig?.enabled);
  const label = state.inventoryConfig?.label || "Inventory";
  const assetsBlock = el("inventoryAssetsControls");
  if (assetsBlock) assetsBlock.classList.toggle("hidden", !enabled);
  const goBtn = el("goToInventoryBtn");
  if (goBtn) goBtn.classList.toggle("hidden", !enabled || !state.inventoryConfig?.url);
  for (const node of document.querySelectorAll("[data-inventory-label]")) {
    node.textContent = label;
  }
  const hint = el("inventoryAssetsHint");
  if (hint) hint.textContent = `Free devices are assigned once the user appears in ${label}`;
  const laptopBtnText = el("inventoryLaptopBtnText");
  if (laptopBtnText) laptopBtnText.textContent = state.inventoryConfig?.provider === "ams" ? "PC / Laptop" : "Laptop";
  const selectedWrap = el("selectedInventoryAssetsWrap");
  if (selectedWrap) selectedWrap.classList.toggle("hidden", !enabled);
  const pendingSection = el("inventoryPendingSection");
  if (pendingSection) pendingSection.classList.toggle("hidden", !enabled);
  const offboardingInventorySection = el("offboardingInventorySection");
  if (offboardingInventorySection) offboardingInventorySection.classList.toggle("hidden", !enabled);
  const offboardingHint = el("offboardingInventoryHint");
  if (offboardingHint) {
    offboardingHint.textContent = state.inventoryConfig?.provider === "ams"
      ? `AMS takes back everything listed: assets go to "${state.inventoryConfig.checkinStatus || "In storage"}", accessories are returned (the AMS user is never deleted)`
      : "Assets to check in (the Snipe-IT user is never deleted)";
  }
}

// Settings form: shows the block of the system picked in the (unsaved) form
function applyInventorySettingsVisibility(provider) {
  el("snipeitSettingsBody")?.classList.toggle("hidden", provider !== "snipeit");
  el("amsSettingsBody")?.classList.toggle("hidden", provider !== "ams");
  el("inventorySettingsDisabled")?.classList.toggle("hidden", Boolean(provider));
}

function applyZammadUiVisibility() {
  const enabled = Boolean(state.zammadEnabled);
  const onboardingBtn = el("createZammadTicketBtn");
  if (onboardingBtn) {
    const hasTask = Boolean(state.selectedId);
    onboardingBtn.classList.toggle("hidden", !enabled);
    onboardingBtn.disabled = !enabled || !hasTask;
  }
  const offboardingBtn = el("createOffboardingZammadTicketBtn");
  if (offboardingBtn) {
    const hasTask = Boolean(state.offboardingSelectedId);
    offboardingBtn.classList.toggle("hidden", !enabled);
    offboardingBtn.disabled = !enabled || !hasTask;
  }
}

function renderSelectedInventoryAssets(task = getCurrentTask()) {
  const container = el("selectedInventoryAssets");
  if (!container) return;
  container.innerHTML = "";

  const selected = getSelectedInventoryAssets(task);
  if (selected.length === 0) {
    container.innerHTML = `<div class="managerEmpty">No ${escapeHtml(state.inventoryConfig?.label || "inventory")} assets selected for this task.</div>`;
    return;
  }

  for (const asset of selected) {
    const row = document.createElement("div");
    row.className = "inventorySelectedItem";
    row.innerHTML = `
      <div class="assetTag">${escapeHtml(inventoryAssetTitle(asset))}</div>
      <div class="assetMeta">${escapeHtml(inventoryAssetMeta(asset, { withType: true }))}</div>
    `;
    container.appendChild(row);
  }
}

function closeInventoryAssetModal() {
  el("inventoryAssetModal").classList.add("hidden");
  el("inventoryAssetModal").setAttribute("aria-hidden", "true");
}

function renderInventoryAssetModalList() {
  const list = el("inventoryAssetList");
  if (!list) return;
  if (state.inventoryAssetLoading) {
    renderListLoadingState("inventoryAssetList", "Loading assets...");
    return;
  }
  list.innerHTML = "";

  if (!Array.isArray(state.availableInventoryAssets) || state.availableInventoryAssets.length === 0) {
    const by = state.inventoryConfig?.provider === "ams" ? "of this type" : "for this prefix";
    list.innerHTML = `<div class="managerEmpty">No free assets found ${by}.</div>`;
    return;
  }

  const selectedKeys = new Set((state.selectedInventoryAssetsDraft || []).map(inventoryAssetKey));
  for (const asset of state.availableInventoryAssets) {
    const key = inventoryAssetKey(asset);
    const item = document.createElement("label");
    item.className = "inventoryAssetItem";
    item.innerHTML = `
      <input type="checkbox" value="${escapeHtml(key)}" ${selectedKeys.has(key) ? "checked" : ""} />
      <div>
        <div class="assetTag">${escapeHtml(inventoryAssetTitle(asset))}</div>
        <div class="assetMeta">${escapeHtml(inventoryAssetMeta(asset))}</div>
      </div>
    `;
    list.appendChild(item);
  }
}

async function loadInventoryAssetsByType(type) {
  const status = el("inventoryAssetModalStatus");
  if (status) status.textContent = "Loading assets...";
  const requestId = ++state.inventoryAssetRequestId;
  state.inventoryAssetLoading = true;
  state.availableInventoryAssets = [];
  renderInventoryAssetModalList();
  try {
    // Snipe-IT picks by the prefix of the type, AMS by the type itself (laptop = every PC)
    const response = await api(`/inventory/assets?type=${encodeURIComponent(type)}`);
    if (requestId !== state.inventoryAssetRequestId) return;
    state.availableInventoryAssets = Array.isArray(response?.assets)
      ? response.assets.map((asset) => ({ ...asset, type }))
      : [];
  } catch (error) {
    if (requestId === state.inventoryAssetRequestId && status) status.textContent = `Failed to load assets: ${error.message}`;
    throw error;
  } finally {
    if (requestId === state.inventoryAssetRequestId) {
      state.inventoryAssetLoading = false;
    }
  }
  if (requestId !== state.inventoryAssetRequestId) return;
  renderInventoryAssetModalList();
  if (status) status.textContent = `${state.availableInventoryAssets.length} assets available`;
}

async function openInventoryAssetModal(type) {
  if (!state.inventoryConfig.enabled) {
    el("status").textContent = "Inventory integration is disabled";
    return;
  }
  state.selectedInventoryModalType = type;
  const task = getCurrentTask();
  const selected = getSelectedInventoryAssets(task);
  state.selectedInventoryAssetsDraft = selected.filter((asset) => String(asset.type || "") === type);
  const laptopTitle = state.inventoryConfig.provider === "ams" ? "Choose PC / Laptop" : "Choose Laptop";
  el("inventoryAssetModalTitle").textContent = type === "laptop" ? laptopTitle : "Choose Monitor";
  el("inventoryAssetModal").classList.remove("hidden");
  el("inventoryAssetModal").setAttribute("aria-hidden", "false");
  el("inventoryAssetSearch").value = "";
  await loadInventoryAssetsByType(type);
}

function applySelectedInventoryAssetsFromModal() {
  const task = getCurrentTask();
  if (!task) return;
  const current = getSelectedInventoryAssets(task).filter((asset) => String(asset.type || "") !== state.selectedInventoryModalType);
  const checkboxes = [...document.querySelectorAll("#inventoryAssetList input[type='checkbox']:checked")];
  const selectedSet = new Set(checkboxes.map((box) => box.value));
  const selectedAssets = state.availableInventoryAssets.filter((asset) => selectedSet.has(inventoryAssetKey(asset)));
  task.inventoryAssets = [...current, ...selectedAssets];
  renderSelectedInventoryAssets(task);
  closeInventoryAssetModal();
}

function filterInventoryModalList() {
  const query = String(el("inventoryAssetSearch")?.value || "").trim().toLowerCase();
  for (const node of document.querySelectorAll("#inventoryAssetList .inventoryAssetItem")) {
    const text = node.textContent.toLowerCase();
    node.classList.toggle("hidden", query && !text.includes(query));
  }
}

function formatRelativeTime(ms) {
  if (ms <= 0) return "due now";
  const mins = Math.ceil(ms / 60000);
  if (mins < 60) return `${mins} min`;
  const hours = Math.ceil(mins / 60);
  return `${hours} h`;
}

// Background-job status → colour tone: wait (still trying), ok (done), bad (gave up / failed)
const JOB_TONE_BY_STATUS = {
  pending: "wait",
  waiting_sync: "wait",
  waiting: "wait",
  completed: "ok",
  done: "ok",
  failed: "bad",
  expired: "bad",
  sync_timeout: "bad",
  needs_hr: "bad",
  skipped: "neutral"
};

function jobStatusTone(status) {
  return JOB_TONE_BY_STATUS[String(status || "").trim().toLowerCase()] || "neutral";
}

function jobStatusBadge(status, label) {
  return `<span class="jobBadge ${jobStatusTone(status)}">${escapeHtml(label || status || "pending")}</span>`;
}

async function loadInventoryAssignTasks() {
  return loadInventoryAssignTasksList();
}

function renderInventoryAssignTasksList(listId, tasks, emptyText) {
  const list = el(listId);
  if (!list) return;
  list.innerHTML = "";
  if (!Array.isArray(tasks) || tasks.length === 0) {
    list.innerHTML = `<div class="managerEmpty">${emptyText}</div>`;
    return;
  }

  for (const task of tasks) {
    const row = document.createElement("div");
    const nextAt = Date.parse(task.nextAttemptAt || 0);
    const eta = Number.isNaN(nextAt) ? "-" : formatRelativeTime(nextAt - Date.now());
    const safeEmail = escapeHtml(task.email || "");
    const providerLabel = INVENTORY_PROVIDER_LABELS[task.provider] || "Inventory";
    // Each asset with its own result: a retry only tries the ones still pending
    const assetMarks = { assigned: " ✓", failed: " ✗" };
    const safeAssets = escapeHtml(
      (task.assets || []).map((x) => `${inventoryAssetTitle(x)}${assetMarks[x.assignStatus] || ""}`).join(", ")
    );
    const safeStatus = String(task.status || "pending").toLowerCase();
    // Only a task that is still trying can be forced (completed / failed / expired / skipped are final)
    const canForce = safeStatus === "pending";
    const tone = jobStatusTone(safeStatus);
    row.className = `inventoryPendingItem jobRow ${tone}`;
    const attempts = Number(task.attempts || 0);
    const badgeLabel = {
      pending: attempts ? `Waiting for user · attempt ${attempts}` : "Waiting for user",
      completed: "Assigned",
      failed: "Partly failed",
      expired: "Timed out",
      skipped: "Skipped"
    }[safeStatus] || safeStatus;
    const timing = canForce
      ? `Next check: ${task.nextAttemptAt || "-"} (${eta})`
      : `Finished: ${task.completedAt || task.lastAttemptAt || "-"}`;
    row.innerHTML = `
      <div class="pendingMain">
        <div class="jobHead"><div class="assetTag">${safeEmail}</div>${jobStatusBadge(safeStatus, badgeLabel)}</div>
        <div class="assetMeta">${escapeHtml(providerLabel)}: ${safeAssets}</div>
        <div class="assetMeta">Created: ${task.createdAt || "-"} | ${timing}</div>
        ${task.error ? `<div class="assetMeta${tone === "bad" ? " jobError" : ""}">Last result: ${escapeHtml(task.error)}</div>` : ""}
      </div>
      <div class="pendingActions">
        ${canForce ? `<button type="button" class="ghost small" data-action="force" data-id="${task.id}">Force Assign</button>` : ""}
        <button type="button" class="danger small" data-action="delete" data-id="${task.id}">Delete</button>
      </div>
    `;
    list.appendChild(row);
  }
}

async function loadInventoryAssignTasksList({ includeAll = false, listId = "inventoryPendingTasks" } = {}) {
  if (!state.inventoryConfig.enabled) return;
  const url = includeAll ? "/inventory/assign-tasks?status=all" : "/inventory/assign-tasks";
  const data = await api(url);
  const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
  renderInventoryAssignTasksList(
    listId,
    tasks,
    includeAll ? "No inventory assign tasks found." : "No pending assign tasks."
  );
}

function openInventoryAllTasksModal() {
  if (!state.inventoryConfig.enabled) {
    el("settingsStatus").textContent = "Inventory integration is disabled";
    return;
  }
  el("inventoryAllTasksModal").classList.remove("hidden");
  el("inventoryAllTasksModal").setAttribute("aria-hidden", "false");
  loadInventoryAssignTasksList({ includeAll: true, listId: "inventoryAllTasksList" }).catch((error) => {
    el("settingsStatus").textContent = `Failed to load inventory tasks: ${error.message}`;
  });
}

function closeInventoryAllTasksModal() {
  el("inventoryAllTasksModal").classList.add("hidden");
  el("inventoryAllTasksModal").setAttribute("aria-hidden", "true");
}

async function handleInventoryPendingAction(event) {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const action = button.getAttribute("data-action");
  const id = button.getAttribute("data-id");
  if (!id) return;

  button.disabled = true;
  try {
    if (action === "force") {
      await api(`/inventory/assign-tasks/${encodeURIComponent(id)}/force`, { method: "POST" });
    }
    if (action === "delete") {
      await api(`/inventory/assign-tasks/${encodeURIComponent(id)}`, { method: "DELETE" });
    }
    await loadInventoryAssignTasksList({ includeAll: false, listId: "inventoryPendingTasks" });
    const allTasksModal = el("inventoryAllTasksModal");
    if (allTasksModal && !allTasksModal.classList.contains("hidden")) {
      await loadInventoryAssignTasksList({ includeAll: true, listId: "inventoryAllTasksList" });
    }
  } catch (error) {
    el("settingsStatus").textContent = `Inventory task action failed: ${error.message}`;
  } finally {
    button.disabled = false;
  }
  loadTaskBackgroundJobs().catch(() => {});
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderObjectIdJobsList(listId, jobs, emptyText) {
  const list = el(listId);
  if (!list) return;
  list.innerHTML = "";
  if (!Array.isArray(jobs) || jobs.length === 0) {
    list.innerHTML = `<div class="managerEmpty">${escapeHtml(emptyText)}</div>`;
    return;
  }

  for (const job of jobs) {
    const status = String(job.status || "pending").toLowerCase();
    const isPending = status === "pending";
    const nextAt = Date.parse(job.nextAttemptAt || 0);
    const eta = isPending && !Number.isNaN(nextAt) ? ` (${formatRelativeTime(nextAt - Date.now())})` : "";
    const timing = isPending
      ? `Next check: ${job.nextAttemptAt || "-"}${eta}`
      : `Finished: ${job.completedAt || job.lastAttemptAt || "-"}`;
    const resultLine = status === "completed" ? `Object ID: ${job.objectId}` : job.error ? `Last result: ${job.error}` : "";
    const history = Array.isArray(job.history) ? job.history.slice().reverse() : [];
    const historyHtml = history
      .map((entry) => `<div class="assetMeta">${escapeHtml(entry.at)} · ${escapeHtml(entry.result)} · ${escapeHtml(entry.message)}</div>`)
      .join("");

    const row = document.createElement("div");
    const tone = jobStatusTone(status);
    row.className = `inventoryPendingItem jobRow ${tone}`;
    const badgeLabel = {
      pending: `Searching · attempt ${Number(job.attempts || 0)}`,
      completed: "Found",
      expired: "Timed out",
      failed: "Failed"
    }[status] || status;
    row.innerHTML = `
      <div class="pendingMain">
        <div class="jobHead"><div class="assetTag">${escapeHtml(job.email)}</div>${jobStatusBadge(status, badgeLabel)}</div>
        <div class="assetMeta">PTO tenant: ${escapeHtml(job.tenant)} | Attempts: ${Number(job.attempts || 0)}</div>
        <div class="assetMeta">Created: ${escapeHtml(job.createdAt)} | ${escapeHtml(timing)}</div>
        ${resultLine ? `<div class="assetMeta${tone === "bad" ? " jobError" : ""}">${escapeHtml(resultLine)}</div>` : ""}
        ${historyHtml ? `<details><summary class="assetMeta">History (${history.length})</summary>${historyHtml}</details>` : ""}
      </div>
      <div class="pendingActions">
        ${isPending ? `<button type="button" class="ghost small" data-action="force" data-id="${escapeHtml(job.id)}">Force Find</button>` : ""}
        <button type="button" class="danger small" data-action="delete" data-id="${escapeHtml(job.id)}">Delete</button>
      </div>
    `;
    list.appendChild(row);
  }
}

async function loadObjectIdJobsList({ includeAll = false, listId = "objectIdPendingJobs" } = {}) {
  if (!state.pto.enabled) return;
  const data = await api(includeAll ? "/object-id/jobs?status=all" : "/object-id/jobs");
  renderObjectIdJobsList(listId, Array.isArray(data?.jobs) ? data.jobs : [], includeAll ? "No Object ID lookups found." : "No pending Object ID lookups.");
}

function openObjectIdAllJobsModal() {
  el("objectIdAllJobsModal").classList.remove("hidden");
  el("objectIdAllJobsModal").setAttribute("aria-hidden", "false");
  loadObjectIdJobsList({ includeAll: true, listId: "objectIdAllJobsList" }).catch((error) => {
    el("settingsStatus").textContent = `Failed to load Object ID lookups: ${error.message}`;
  });
}

function closeObjectIdAllJobsModal() {
  el("objectIdAllJobsModal").classList.add("hidden");
  el("objectIdAllJobsModal").setAttribute("aria-hidden", "true");
}

async function handleObjectIdJobAction(event) {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const action = button.getAttribute("data-action");
  const id = button.getAttribute("data-id");
  if (!id) return;

  button.disabled = true;
  try {
    if (action === "force") {
      await api(`/object-id/jobs/${encodeURIComponent(id)}/force`, { method: "POST" });
    }
    if (action === "delete") {
      await api(`/object-id/jobs/${encodeURIComponent(id)}`, { method: "DELETE" });
    }
    await loadObjectIdJobsList();
    if (!el("objectIdAllJobsModal").classList.contains("hidden")) {
      await loadObjectIdJobsList({ includeAll: true, listId: "objectIdAllJobsList" });
    }
    // A successful lookup adds a log line to the task; refresh only the logs so unsaved form edits survive
    state.tasks = await api("/tasks?type=onboarding");
    const currentTask = getCurrentTask();
    if (state.taskMode === "onboarding" && currentTask) displayOnboardingLogs(currentTask);
  } catch (error) {
    el("settingsStatus").textContent = `Object ID lookup action failed: ${error.message}`;
  } finally {
    button.disabled = false;
  }
  loadTaskBackgroundJobs().catch(() => {});
}

let taskBackgroundJobsRequestId = 0;

async function loadTaskBackgroundJobs() {
  const section = el("taskBackgroundJobsSection");
  if (!section) return;
  const taskId = state.selectedId;
  const requestId = ++taskBackgroundJobsRequestId;
  if (!taskId) {
    section.classList.add("hidden");
    state.ptoPersonWaiting = "";
    return;
  }

  const query = `status=all&taskId=${encodeURIComponent(taskId)}`;
  const [inventoryJobs, objectIdJobs, ptoPersonJobs] = await Promise.all([
    state.inventoryConfig.enabled
      ? api(`/inventory/assign-tasks?${query}`).then((data) => data?.tasks || []).catch(() => [])
      : [],
    state.pto.enabled ? api(`/object-id/jobs?${query}`).then((data) => data?.jobs || []).catch(() => []) : [],
    state.procurementEnabled ? api(`/pto-person/jobs?${query}`).then((data) => data?.jobs || []).catch(() => []) : []
  ]);
  if (requestId !== taskBackgroundJobsRequestId || state.selectedId !== taskId) return;

  el("taskInventoryJobsBlock").classList.toggle("hidden", inventoryJobs.length === 0);
  el("taskObjectIdJobsBlock").classList.toggle("hidden", objectIdJobs.length === 0);
  el("taskPtoPersonJobsBlock").classList.toggle("hidden", ptoPersonJobs.length === 0);
  if (inventoryJobs.length) renderInventoryAssignTasksList("taskInventoryJobsList", inventoryJobs, "");
  if (objectIdJobs.length) renderObjectIdJobsList("taskObjectIdJobsList", objectIdJobs, "");
  if (ptoPersonJobs.length) renderPtoPersonJobsList("taskPtoPersonJobsList", ptoPersonJobs);
  section.classList.toggle("hidden", inventoryJobs.length === 0 && objectIdJobs.length === 0 && ptoPersonJobs.length === 0);

  // Manual "Create missing orders" waits while the PTO user job will start the orders itself
  const job = ptoPersonJobs[0];
  state.ptoPersonWaiting = Boolean(job && job.procurement === "waiting" && PTO_PERSON_ACTIVE.has(job.status))
    ? describePtoPersonStatus(job.status)
    : "";
  renderProcurementOrders(getCurrentTask());
}

// ---- PTO user job (PTO Procurement: PTO creates the user, then the orders start) ----------------

const PTO_PERSON_ACTIVE = new Set(["waiting_sync", "pending"]);

function describePtoPersonStatus(status) {
  return {
    waiting_sync: "Waiting for the user in the PTO tenant",
    pending: "Sending to PTO",
    completed: "PTO user ready",
    needs_hr: "PTO did not create the user (HR informed)",
    failed: "Failed",
    sync_timeout: "User never appeared in the PTO tenant"
  }[status] || status;
}

function describeProcurementState(job) {
  if (job.procurement === "waiting") return "Orders: waiting for PTO";
  const label = { done: "Orders: started", failed: "Orders: failed", skipped: "Orders: skipped" }[job.procurement] || job.procurement;
  return job.procurementMessage ? `${label} (${job.procurementMessage})` : label;
}

function renderPtoPersonJobsList(listId, jobs) {
  const list = el(listId);
  if (!list) return;
  list.innerHTML = "";
  for (const job of jobs) {
    const active = PTO_PERSON_ACTIVE.has(job.status);
    const nextAt = Date.parse(job.nextAttemptAt || 0);
    const eta = !Number.isNaN(nextAt) ? ` (${formatRelativeTime(nextAt - Date.now())})` : "";
    const timing = job.status === "waiting_sync"
      ? `Waits for sync until: ${job.syncDeadlineAt || "-"}`
      : active
        ? `Next attempt: ${job.nextAttemptAt || "-"}${eta}`
        : `Finished: ${job.completedAt || job.lastAttemptAt || "-"}`;
    const resultParts = [];
    if (job.outcome) resultParts.push(`Outcome: ${job.outcome}`);
    if (job.reasons?.length) resultParts.push(`Reasons: ${job.reasons.join(", ")}`);
    if (job.httpStatus) resultParts.push(`HTTP ${job.httpStatus}`);
    const resultLine = resultParts.join(" | ") || (job.error ? `Last result: ${job.error}` : "");
    const history = Array.isArray(job.history) ? job.history.slice().reverse() : [];
    const historyHtml = history
      .map((entry) => `<div class="assetMeta">${escapeHtml(entry.at)} · ${escapeHtml(entry.result)} · ${escapeHtml(entry.message)}</div>`)
      .join("");

    const row = document.createElement("div");
    const tone = jobStatusTone(job.status);
    row.className = `inventoryPendingItem jobRow ${tone}`;
    const errorClass = tone === "bad" ? " jobError" : "";
    // A finished job (e.g. sync timeout) starts its orders right away; "waiting" only lasts until
    // that call returns, or until the next worker pass (≤5 min) after a server restart.
    const ordersStarting = !active && job.procurement === "waiting";
    const procurementBadge = ordersStarting
      ? jobStatusBadge("waiting", "Orders: starting")
      : jobStatusBadge(job.procurement, describeProcurementState(job));
    row.innerHTML = `
      <div class="pendingMain">
        <div class="jobHead"><div class="assetTag">${escapeHtml(job.email)}</div>${jobStatusBadge(job.status, describePtoPersonStatus(job.status))}</div>
        <div class="assetMeta">Attempts: ${Number(job.attempts || 0)} | ${escapeHtml(timing)}</div>
        ${resultLine ? `<div class="assetMeta">${escapeHtml(resultLine)}</div>` : ""}
        ${job.error && resultParts.length ? `<div class="assetMeta${errorClass}">Last error: ${escapeHtml(job.error)}</div>` : ""}
        ${job.procurement ? `<div class="jobSub">${procurementBadge}</div>` : ""}
        ${historyHtml ? `<details><summary class="assetMeta">History (${history.length})</summary>${historyHtml}</details>` : ""}
      </div>
      <div class="pendingActions">
        ${active ? `<button type="button" class="ghost small" data-action="force" data-id="${escapeHtml(job.id)}">Force</button>` : ""}
        <button type="button" class="danger small" data-action="delete" data-id="${escapeHtml(job.id)}">Delete</button>
      </div>
    `;
    list.appendChild(row);
  }
}

async function handlePtoPersonJobAction(event) {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const action = button.getAttribute("data-action");
  const id = button.getAttribute("data-id");
  if (!id) return;
  if (action === "delete" && !confirm("Delete this PTO user job? If it is still waiting, the Workflow orders will not start automatically.")) {
    return;
  }

  button.disabled = true;
  try {
    if (action === "force") {
      await api(`/pto-person/jobs/${encodeURIComponent(id)}/force`, { method: "POST", body: "{}" });
    }
    if (action === "delete") {
      await api(`/pto-person/jobs/${encodeURIComponent(id)}`, { method: "DELETE" });
    }
    // The job may have added log lines and orders; refresh without touching unsaved form edits
    state.tasks = await api("/tasks?type=onboarding");
    const currentTask = getCurrentTask();
    if (state.taskMode === "onboarding" && currentTask) displayOnboardingLogs(currentTask);
  } catch (error) {
    alert(`PTO user action failed: ${error.message}`);
  } finally {
    button.disabled = false;
  }
  loadTaskBackgroundJobs().catch(() => {});
}

function createCompanyMatcherCard(entry = {}, tenantOptions = []) {
  const card = document.createElement("div");
  card.className = "companyMatcherCard";
  card.innerHTML = `
    <div class="companyMatcherHeader">
      <h4>Company</h4>
      <button type="button" class="danger small companyMatcherDeleteBtn">Delete</button>
    </div>
    <div class="grid2">
      <div class="field">
        <label class="companyKeyLabel" title="settings.json: companies[].key">Company Key</label>
        <input class="companyMatcherKey" type="text" placeholder="COMPANY_KEY" />
      </div>
      <div class="field">
        <label class="companyCodeLabel">Code Name</label>
        <input class="companyMatcherCode" type="text" placeholder="COMPANY_CODE" />
      </div>
      <div class="field">
        <label class="companyPatternsLabel">Patterns</label>
        <input class="companyMatcherPatterns" type="text" placeholder="eig,eigllc" />
      </div>
      <div class="field">
        <label class="companyDomainLabel">Domain</label>
        <input class="companyMatcherDomain" type="text" placeholder="company.example.com" />
      </div>
      <div class="field">
        <label class="companyTenantLabel">Tenant</label>
        <select class="companyMatcherTenant"></select>
      </div>
      <div class="field">
        <label class="companyGroupsLabel">Group By Default</label>
        <div class="inlineRow">
          <button type="button" class="ghost small companyMatcherChooseGroupsBtn">Choose Group</button>
        </div>
        <input class="companyMatcherGroups" type="hidden" />
        <div class="companyMatcherGroupsList groupTagList"></div>
      </div>
      <div class="field">
        <label class="companyProcurementLabel" title="HCM company name sent to Workflow; its director approves the order. Workflow rejects unknown names and lists the valid ones.">Procurement company <span class="labelHint">PTO Procurement</span></label>
        <input class="companyMatcherProcurement" type="text" maxlength="200" placeholder="HCM company name (empty = cannot order)" />
      </div>
    </div>
    <div class="companyMatcherErrors hidden"></div>
  `;

  card.querySelector(".companyMatcherProcurement").value = String(entry.procurementCompany || "");

  const keyInput = card.querySelector(".companyMatcherKey");
  const patternsInput = card.querySelector(".companyMatcherPatterns");
  const domainInput = card.querySelector(".companyMatcherDomain");
  const codeInput = card.querySelector(".companyMatcherCode");
  const tenantInput = card.querySelector(".companyMatcherTenant");
  const groupsInput = card.querySelector(".companyMatcherGroups");
  const groupsList = card.querySelector(".companyMatcherGroupsList");
  const chooseGroupsBtn = card.querySelector(".companyMatcherChooseGroupsBtn");
  const deleteBtn = card.querySelector(".companyMatcherDeleteBtn");

  keyInput.value = String(entry.key || "");
  patternsInput.value = String(entry.patterns || "");
  domainInput.value = String(entry.domain || "");
  codeInput.value = String(entry.code || "");
  const initialGroups = Array.isArray(entry.groups)
    ? entry.groups.map((id) => normalizeGroupId(id)).filter(Boolean)
    : String(entry.groups || "")
        .split(",")
        .map((id) => normalizeGroupId(id))
        .filter(Boolean);
  groupsInput.value = initialGroups.join(",");
  const normalizedTenants = (Array.isArray(tenantOptions) ? tenantOptions : [])
    .map((x) => normalizeTenantKey(x))
    .filter(Boolean);
  const selectedTenant = normalizeTenantKey(entry.tenant || normalizedTenants[0] || "");
  tenantInput.innerHTML = "";
  const emptyOption = document.createElement("option");
  emptyOption.value = "";
  emptyOption.textContent = "Select tenant";
  tenantInput.appendChild(emptyOption);
  for (const tenant of normalizedTenants) {
    const option = document.createElement("option");
    option.value = tenant;
    option.textContent = tenant;
    option.selected = tenant === selectedTenant;
    tenantInput.appendChild(option);
  }
  if (selectedTenant && !normalizedTenants.includes(selectedTenant)) {
    const option = document.createElement("option");
    option.value = selectedTenant;
    option.textContent = `${selectedTenant} (not in .env TENANTS)`;
    option.selected = true;
    tenantInput.appendChild(option);
  }

  const syncTooltips = () => {
    const key = normalizeCompanyMatcherKey(keyInput.value);
    const patternsVar = matcherVarName(key, "PATTERNS");
    const domainVar = matcherVarName(key, "DOMAIN");
    const codeVar = matcherVarName(key, "CODE");
    const tenantVar = matcherVarName(key, "TENANT");
    const groupsVar = matcherVarName(key, "GROUPS");
    const keyLabel = card.querySelector(".companyKeyLabel");
    const patternsLabel = card.querySelector(".companyPatternsLabel");
    const domainLabel = card.querySelector(".companyDomainLabel");
    const codeLabel = card.querySelector(".companyCodeLabel");
    const tenantLabel = card.querySelector(".companyTenantLabel");
    const groupsLabel = card.querySelector(".companyGroupsLabel");
    keyLabel.title = "settings.json: companies[].key";
    patternsLabel.title = patternsVar;
    domainLabel.title = domainVar;
    codeLabel.title = codeVar;
    tenantLabel.title = tenantVar;
    groupsLabel.title = groupsVar;
    patternsInput.title = patternsVar;
    domainInput.title = domainVar;
    codeInput.title = codeVar;
    tenantInput.title = tenantVar;
    groupsInput.title = groupsVar;
  };

  keyInput.addEventListener("input", () => {
    keyInput.value = normalizeCompanyMatcherKey(keyInput.value);
    syncTooltips();
  });
  tenantInput.addEventListener("change", () => {
    renderGroups();
  });
  syncTooltips();

  const parseStoredGroupIds = () =>
    String(groupsInput.value || "")
      .split(",")
      .map((id) => normalizeGroupId(id))
      .filter(Boolean);

  const renderGroups = (selectedGroups = null) => {
    const tenant = normalizeTenantKey(tenantInput.value || "");
    const groupsToRender = Array.isArray(selectedGroups)
      ? selectedGroups
          .map((group) => ({
            id: normalizeGroupId(group.id),
            displayName: String(group.displayName || getGroupDisplayNameFromCache(tenant, group.id) || group.id || "")
          }))
          .filter((group) => group.id)
      : parseStoredGroupIds().map((id) => ({
          id,
          displayName: getGroupDisplayNameFromCache(tenant, id)
        }));

    groupsList.innerHTML = "";
    if (groupsToRender.length === 0) {
      groupsList.innerHTML = `<span class="metaSmall">No default groups</span>`;
      return;
    }
    for (const group of groupsToRender) {
      const displayName = String(group.displayName || group.id || "").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
      const id = String(group.id || "").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
      const tenantString = normalizeTenantKey(tenant || "");
      const tag = document.createElement("div");
      tag.className = "groupTag";
      tag.title = [id, tenantString].filter(Boolean).join(" | ");
      const styles = getTenantTagStyles(tenantString);
      if (styles.background) tag.style.backgroundColor = styles.background;
      if (styles.border) tag.style.borderColor = styles.border;
      if (styles.color) tag.style.color = styles.color;
      tag.innerHTML = `
        <span class="groupTagName">${displayName}</span>
        <button type="button" class="groupTagRemove" data-group-id="${id}" title="Remove" aria-label="Remove"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg></button>
      `;
      groupsList.appendChild(tag);
    }
    // Only load metadata if some groups don't have display names and no selectedGroups (initial render)
    if (!selectedGroups && tenant && groupsToRender.some(g => !g.displayName || g.displayName === g.id)) {
      loadGroupMetadataForTenant(tenant).then(() => renderGroups()).catch(() => {});
    }
  };
  renderGroups();

  groupsList.addEventListener("click", (event) => {
    const button = event.target.closest(".groupTagRemove");
    if (!button) return;
    const groupId = normalizeGroupId(button.getAttribute("data-group-id"));
    const next = parseStoredGroupIds().filter((id) => id !== groupId);
    groupsInput.value = next.join(",");
    renderGroups();
  });

  chooseGroupsBtn.addEventListener("click", () => {
    const tenants = normalizedTenants.length > 0 ? normalizedTenants : [normalizeTenantKey(tenantInput.value)].filter(Boolean);
    const tenant = normalizeTenantKey(tenantInput.value || tenants[0] || "");
    if (!tenant) {
      const status = el("settingsStatus");
      if (status) status.textContent = "Select tenant first for this company";
      return;
    }
    openGroupPickerModal({
      title: "Choose Group By Default",
      tenant,
      tenants,
      selected: parseStoredGroupIds().map((id) => ({ id, tenant })),
      onApply: ({ selected }) => {
        groupsInput.value = selected.map((group) => normalizeGroupId(group.id)).filter(Boolean).join(",");
        renderGroups(selected);
      }
    });
  });

  deleteBtn.addEventListener("click", () => {
    const key = normalizeCompanyMatcherKey(keyInput.value) || "this company";
    const ok = window.confirm(`Delete ${key} from Company Matcher settings?`);
    if (!ok) return;
    card.remove();
    const status = el("settingsStatus");
    if (status) status.textContent = `${key} removed. Click Save Settings to apply.`;
    const list = el("companyMatcherList");
    if (list && list.children.length === 0) {
      list.innerHTML = `<div class="companyMatcherEmpty">No companies configured. Add one to start.</div>`;
    }
  });

  return card;
}

function renderCompanyMatcher(entries = [], tenantOptions = []) {
  const list = el("companyMatcherList");
  list.innerHTML = "";
  const rows = Array.isArray(entries) ? entries : [];

  if (rows.length === 0) {
    list.innerHTML = `<div class="companyMatcherEmpty">No companies configured. Add one to start.</div>`;
    return;
  }

  for (const entry of rows) {
    list.appendChild(createCompanyMatcherCard(entry, tenantOptions));
  }
}

function readCompanyMatcherEntries() {
  const cards = [...document.querySelectorAll("#companyMatcherList .companyMatcherCard")];
  return cards.map((card, index) => {
    const key = card.querySelector(".companyMatcherKey").value.trim();
    const patterns = card.querySelector(".companyMatcherPatterns").value.trim();
    const domain = card.querySelector(".companyMatcherDomain").value.trim();
    const code = card.querySelector(".companyMatcherCode").value.trim();
    const tenant = card.querySelector(".companyMatcherTenant").value.trim();
    const groups = card.querySelector(".companyMatcherGroups").value.trim();
    const procurementCompany = (card.querySelector(".companyMatcherProcurement")?.value.trim() || "").toUpperCase();
    return { key, patterns, domain, code, tenant, groups, procurementCompany, _index: index, _card: card };
  });
}

function setCompanyMatcherErrors(entries, tenantOptions = []) {
  const tenantSet = new Set((Array.isArray(tenantOptions) ? tenantOptions : []).map((x) => normalizeTenantKey(x)).filter(Boolean));
  const isValidGroupId = (value) => /^[0-9a-fA-F-]{32,36}$/.test(String(value || "").trim());
  for (const row of entries) {
    const box = row._card.querySelector(".companyMatcherErrors");
    const errors = [];
    const key = normalizeCompanyMatcherKey(row.key);
    if (!key) errors.push("Company Key is required.");
    if (!row.patterns || row.patterns.split(",").map((x) => x.trim()).filter(Boolean).length === 0) {
      errors.push("Patterns is required (comma-separated).");
    }
    if (!row.domain || !isValidDomain(row.domain)) {
      errors.push("Domain must be a valid domain (example: example.com).");
    }
    if (!row.code) {
      errors.push("Code Name is required.");
    }
    const tenant = normalizeTenantKey(row.tenant);
    if (!tenant) {
      errors.push("Tenant is required.");
    } else if (tenantSet.size > 0 && !tenantSet.has(tenant)) {
      errors.push("Tenant must be listed in TENANTS in .env.");
    }
    const groups = String(row.groups || "")
      .split(",")
      .map((x) => normalizeGroupId(x))
      .filter(Boolean);
    const invalidGroup = groups.find((groupId) => !isValidGroupId(groupId));
    if (invalidGroup) {
      errors.push(`Group ID is invalid: ${invalidGroup}`);
    }

    if (errors.length > 0) {
      box.classList.remove("hidden");
      box.innerHTML = errors.map((e) => `<div>${e}</div>`).join("");
      row._errors = errors;
    } else {
      box.classList.add("hidden");
      box.textContent = "";
      row._errors = [];
    }
  }

  const seen = new Map();
  for (const row of entries) {
    const normalized = normalizeCompanyMatcherKey(row.key);
    if (!normalized) continue;
    if (!seen.has(normalized)) seen.set(normalized, []);
    seen.get(normalized).push(row);
  }
  for (const [key, rows] of seen.entries()) {
    if (rows.length <= 1) continue;
    for (const row of rows) {
      const box = row._card.querySelector(".companyMatcherErrors");
      box.classList.remove("hidden");
      box.innerHTML += `<div>Company Key must be unique (${key}).</div>`;
      row._errors.push(`duplicate:${key}`);
    }
  }
}

// Settings API: GET /settings -> { revision, updatedAt, updatedBy, settings, environment }
// state.settings = settings + environment.tenants (kept as .tenants for the tenant pickers)
function applySettingsResponse(data = {}) {
  const settings = data.settings || {};
  state.settingsEnv = data.environment || {};
  state.settingsRevision = data.revision;
  state.settings = { ...settings, tenants: Array.isArray(state.settingsEnv.tenants) ? state.settingsEnv.tenants : [] };
  state.settingsOptions = data.options || { assetKeys: [] };
  applyFeatureFlags(settings);

  const meta = el("settingsMeta");
  if (meta) {
    const when = data.updatedAt ? new Date(data.updatedAt).toLocaleString() : "";
    meta.textContent = data.updatedBy || when
      ? `Stored in server/db/settings.json · last saved${data.updatedBy ? ` by ${data.updatedBy}` : ""}${when ? ` (${when})` : ""}`
      : "Stored in server/db/settings.json";
  }
}

// Flags the task screen needs from Settings
function applyFeatureFlags(settings = {}) {
  const pto = settings.integrations?.pto || {};
  state.zammadEnabled = Boolean(settings.integrations?.zammad?.enabled);
  state.assetsMailEnabled = Boolean(settings.mail?.assetsRequest?.enabled);
  state.procurementEnabled = Boolean(pto.enabled && pto.procurement?.enabled);
}

function joinList(list) {
  return (Array.isArray(list) ? list : []).join(", ");
}

// ---- Settings -> PTO -> Procurement -------------------------------------------------------------

const PROCUREMENT_ASSET_LABELS = { laptop: "Laptop", monitor: "Monitor", keyboard: "Keyboard", mouse: "Mouse", headphones: "Headphones" };
const GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function renderProcurementItemTypes(itemTypes = {}) {
  const box = el("procurementItemTypes");
  if (!box) return;
  box.innerHTML = "";
  const keys = state.settingsOptions?.assetKeys?.length ? state.settingsOptions.assetKeys : Object.keys(PROCUREMENT_ASSET_LABELS);
  for (const asset of keys) {
    const field = document.createElement("div");
    field.className = "field";
    const label = document.createElement("label");
    label.htmlFor = `procurementItemType_${asset}`;
    label.textContent = PROCUREMENT_ASSET_LABELS[asset] || asset;
    const input = document.createElement("input");
    input.id = `procurementItemType_${asset}`;
    input.type = "text";
    input.className = "procurementItemType";
    input.dataset.asset = asset;
    input.setAttribute("list", "procurementItemTypeOptions");
    input.placeholder = "not ordered";
    input.value = String(itemTypes[asset] || "");
    field.append(label, input);
    box.appendChild(field);
  }
}

function readProcurementRequesterInputs() {
  const map = {};
  for (const input of document.querySelectorAll("#procurementRequesters .procurementRequesterId")) {
    map[input.dataset.email] = input.value.trim();
  }
  return map;
}

// One row per admin (only admins can approve) plus any stored requester that is no longer an admin
function renderProcurementRequesters(requesters = null) {
  const box = el("procurementRequesters");
  if (!box) return;
  const values = requesters
    ? Object.fromEntries(requesters.map((row) => [row.email, row.microsoftId]))
    : readProcurementRequesterInputs();
  const admins = splitList(el("settingAdmins")?.value).map((email) => email.toLowerCase());
  const emails = [...new Set([...admins, ...Object.keys(values).filter((email) => values[email])])];
  box.innerHTML = "";
  if (emails.length === 0) {
    box.innerHTML = `<div class="companyMatcherEmpty">Add admins in Access first.</div>`;
    return;
  }
  for (const email of emails) {
    const row = document.createElement("div");
    row.className = "procurementRequesterRow";
    const name = document.createElement("span");
    name.className = "procurementRequesterEmail";
    name.textContent = admins.includes(email) ? email : `${email} (not an admin)`;
    const input = document.createElement("input");
    input.type = "text";
    input.className = "procurementRequesterId";
    input.dataset.email = email;
    input.placeholder = "Microsoft ID (GUID)";
    input.setAttribute("aria-label", `Microsoft ID for ${email}`);
    input.value = values[email] || "";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "ghost small procurementLookupBtn";
    button.dataset.email = email;
    button.textContent = "Look up";
    row.append(name, input, button);
    box.appendChild(row);
  }
}

function applyProcurementSettingsVisibility() {
  el("procurementSettingsBody")?.classList.toggle("hidden", !el("settingProcurementEnabled")?.checked);
}

async function loadProcurementItemTypeOptions() {
  const status = el("procurementItemTypesStatus");
  if (status) status.textContent = "Loading…";
  try {
    const data = await api("/settings/procurement/item-types?refresh=1");
    const items = Array.isArray(data?.items) ? data.items : [];
    const list = el("procurementItemTypeOptions");
    list.innerHTML = "";
    for (const item of items) {
      const option = document.createElement("option");
      option.value = item.key;
      option.label = item.label && item.label !== item.key ? item.label : "";
      list.appendChild(option);
    }
    if (status) status.textContent = `Workflow offers: ${items.map((item) => item.key).join(", ") || "nothing"}`;
  } catch (error) {
    if (status) status.textContent = parseApiError(error);
  }
}

// api() throws the raw response body; show just the "error" field when it is JSON
function parseApiError(error) {
  try {
    return JSON.parse(error.message).error || error.message;
  } catch {
    return error.message;
  }
}

function setupProcurementSettings() {
  el("settingProcurementEnabled")?.addEventListener("change", applyProcurementSettingsVisibility);
  el("loadProcurementItemTypesBtn")?.addEventListener("click", () => loadProcurementItemTypeOptions());
  el("settingAdmins")?.addEventListener("change", () => renderProcurementRequesters());
  el("procurementRequesters")?.addEventListener("click", async (event) => {
    const button = event.target.closest(".procurementLookupBtn");
    if (!button) return;
    const email = button.dataset.email;
    const input = button.parentElement.querySelector(".procurementRequesterId");
    button.disabled = true;
    button.textContent = "Looking up…";
    try {
      const data = await api(`/settings/procurement/microsoft-id?email=${encodeURIComponent(email)}`);
      input.value = data.microsoftId || "";
      el("settingsStatus").textContent = `Microsoft ID for ${email} found in ${data.tenant}. Click Save settings to apply.`;
    } catch (error) {
      el("settingsStatus").textContent = parseApiError(error);
    } finally {
      button.disabled = false;
      button.textContent = "Look up";
    }
  });
}

function splitList(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function fillEnvironmentStatus(env = {}) {
  setTextValue("envTenants", joinList(env.tenants) || "not set");
  setTextValue("envRedirectUri", env.redirectUri || "not set");
  setTextValue("envMailSender", env.mailSender || "not set");
  el("envTestRecipientWarning")?.classList.toggle("hidden", !env.testRecipient);
  for (const node of document.querySelectorAll("[data-env-status]")) {
    const configured = Boolean(env[node.dataset.envStatus]);
    node.textContent = configured ? "Set in .env" : "Not set in .env - required before enabling";
  }
}

function fillSettingsForm(values = {}) {
  const access = values.access || {};
  const mail = values.mail || {};
  const reminders = values.reminders || {};
  const integrations = values.integrations || {};
  el("settingAdmins").value = joinList(access.admins);
  el("settingSpectators").value = joinList(access.spectators);
  el("settingHr").value = joinList(access.hr);
  el("settingLicenseTo").value = joinList(mail.licenseRequest?.to);
  el("settingLicenseCc").value = joinList(mail.licenseRequest?.cc);
  el("settingAssetsEnabled").checked = Boolean(mail.assetsRequest?.enabled);
  el("settingAssetsTo").value = joinList(mail.assetsRequest?.to);
  el("settingAssetsCc").value = joinList(mail.assetsRequest?.cc);
  el("settingInventoryProvider").value = String(integrations.inventory?.provider || "");
  el("settingSnipeitLaptopPrefix").value = String(integrations.snipeit?.laptopPrefix || "PC-");
  el("settingSnipeitMonitorPrefix").value = String(integrations.snipeit?.monitorPrefix || "MN-");
  el("settingZammadEnabled").checked = Boolean(integrations.zammad?.enabled);
  el("settingZammadDefaultCustomer").value = String(integrations.zammad?.defaultCustomer || "");
  el("settingTeamsNotificationsEnabled").checked = Boolean(integrations.teams?.enabled);
  el("settingPtoEnabled").checked = Boolean(integrations.pto?.enabled);
  const procurement = integrations.pto?.procurement || {};
  el("settingProcurementEnabled").checked = Boolean(procurement.enabled);
  renderProcurementItemTypes(procurement.itemTypes || {});
  renderProcurementRequesters(Array.isArray(procurement.requesters) ? procurement.requesters : []);
  applyProcurementSettingsVisibility();
  el("settingReminderNotificationTo").value = joinList(reminders.notify?.to);
  el("settingOnboardingDefaultReminderDays").value = joinList(reminders.onboardingDefaultDays);
  renderCompanyMatcher(values.companies || [], values.tenants || []);
  fillEnvironmentStatus(state.settingsEnv);
  applyInventorySettingsVisibility(el("settingInventoryProvider").value);
}

function readSettingsForm() {
  const companyMatcher = readCompanyMatcherEntries();
  const current = state.settings || {};
  return {
    settings: {
      access: {
        admins: splitList(el("settingAdmins").value),
        spectators: splitList(el("settingSpectators").value),
        hr: splitList(el("settingHr").value)
      },
      mail: {
        licenseRequest: { to: splitList(el("settingLicenseTo").value), cc: splitList(el("settingLicenseCc").value) },
        assetsRequest: {
          enabled: el("settingAssetsEnabled").checked,
          to: splitList(el("settingAssetsTo").value),
          cc: splitList(el("settingAssetsCc").value)
        }
      },
      reminders: {
        // CC has no field in the form: keep what is stored
        notify: { to: splitList(el("settingReminderNotificationTo").value), cc: current.reminders?.notify?.cc || [] },
        onboardingDefaultDays: splitList(el("settingOnboardingDefaultReminderDays").value)
      },
      integrations: {
        inventory: { provider: el("settingInventoryProvider").value },
        snipeit: {
          laptopPrefix: el("settingSnipeitLaptopPrefix").value.trim(),
          monitorPrefix: el("settingSnipeitMonitorPrefix").value.trim()
        },
        zammad: {
          enabled: el("settingZammadEnabled").checked,
          defaultCustomer: el("settingZammadDefaultCustomer").value.trim()
        },
        teams: { enabled: el("settingTeamsNotificationsEnabled").checked },
        pto: {
          enabled: el("settingPtoEnabled").checked,
          procurement: {
            enabled: el("settingProcurementEnabled").checked,
            itemTypes: Object.fromEntries(
              [...document.querySelectorAll("#procurementItemTypes .procurementItemType")].map((input) => [
                input.dataset.asset,
                input.value.trim().toLowerCase()
              ])
            ),
            requesters: Object.entries(readProcurementRequesterInputs())
              .filter(([, microsoftId]) => microsoftId)
              .map(([email, microsoftId]) => ({ email, microsoftId }))
          }
        }
      },
      companies: companyMatcher.map((row) => ({
        key: normalizeCompanyMatcherKey(row.key),
        patterns: splitList(row.patterns),
        domain: row.domain.trim().toLowerCase(),
        code: row.code.trim(),
        tenant: normalizeTenantKey(row.tenant),
        groups: splitList(row.groups).map((id) => normalizeGroupId(id)).filter(Boolean),
        procurementCompany: row.procurementCompany
      }))
    },
    _companyMatcherMeta: companyMatcher
  };
}

function validateSettingsPayload(payload) {
  const { access, mail, reminders, integrations } = payload.settings;
  const emailLists = [
    ["Admins", access.admins],
    ["Spectators", access.spectators],
    ["HR", access.hr],
    ["License request To", mail.licenseRequest.to],
    ["License request CC", mail.licenseRequest.cc],
    ["Assets request To", mail.assetsRequest.to],
    ["Assets request CC", mail.assetsRequest.cc],
    ["Reminder notification email(s)", reminders.notify.to]
  ];
  for (const [label, list] of emailLists) {
    validateEmailList(label, list.join(","));
  }
  if (access.admins.length === 0) {
    throw new Error("At least one admin is required");
  }
  const me = String(state.currentUser?.email || "").trim().toLowerCase();
  if (me && !access.admins.map((x) => x.toLowerCase()).includes(me)) {
    throw new Error(`You cannot remove yourself (${me}) from admins`);
  }
  const badDay = reminders.onboardingDefaultDays.find((day) => !/^\d+$/.test(day) || Number(day) <= 0);
  if (badDay !== undefined) {
    throw new Error(`Default days before must be positive whole numbers (got "${badDay}")`);
  }
  if (integrations.inventory.provider === "snipeit" && !integrations.snipeit.laptopPrefix) {
    throw new Error("Laptop Prefix is required");
  }
  if (integrations.inventory.provider === "snipeit" && !integrations.snipeit.monitorPrefix) {
    throw new Error("Monitor Prefix is required");
  }
  if (integrations.zammad.defaultCustomer && !isValidEmail(integrations.zammad.defaultCustomer)) {
    throw new Error("Zammad Default Customer must be a valid email address");
  }
  const procurement = integrations.pto.procurement;
  if (procurement.enabled && !integrations.pto.enabled) {
    throw new Error("Enable the PTO integration before enabling PTO Procurement");
  }
  const badRequester = procurement.requesters.find((row) => !GUID_PATTERN.test(row.microsoftId));
  if (badRequester) {
    throw new Error(`Microsoft ID for ${badRequester.email} must be a GUID (use Look up)`);
  }

  const entries = payload._companyMatcherMeta || [];
  const tenants = Array.isArray(state.settings?.tenants) ? state.settings.tenants : [];
  setCompanyMatcherErrors(entries, tenants);
  const hasErrors = entries.some((row) => Array.isArray(row._errors) && row._errors.length > 0);
  if (hasErrors) {
    throw new Error("Company Matcher contains validation errors");
  }
}

async function loadSettings() {
  const data = await api("/settings");
  applySettingsResponse(data);
  fillSettingsForm(state.settings);
  applyZammadUiVisibility();
  await loadInventoryAssignTasks().catch(() => {});
  await loadObjectIdJobsList().catch(() => {});
  return state.settings;
}

// Startup: read the feature flags the task screen depends on (Zammad, assets email, PTO Procurement)
async function loadFeatureFlags() {
  try {
    const data = await api("/settings");
    state.settingsOptions = data?.options || state.settingsOptions;
    applyFeatureFlags(data?.settings || {});
  } catch (error) {
    applyFeatureFlags({});
  }
  applyZammadUiVisibility();
  applyEquipmentUiVisibility();
}

function openSettingsModal() {
  const status = el("settingsStatus");
  if (status) status.textContent = "";
  el("settingsModal").classList.remove("hidden");
  el("settingsModal").setAttribute("aria-hidden", "false");
  loadSettings().catch((error) => {
    if (status) {
      status.textContent = `Failed to load settings: ${error.message}`;
    }
  });
}

function closeSettingsModal() {
  el("settingsModal").classList.add("hidden");
  el("settingsModal").setAttribute("aria-hidden", "true");
}

async function saveSettings() {
  const payload = readSettingsForm();
  validateSettingsPayload(payload);
  delete payload._companyMatcherMeta;

  // revision = optimistic lock: the server answers 409 if settings changed since this form was loaded
  const response = await api("/settings", {
    method: "PATCH",
    body: JSON.stringify({ revision: state.settingsRevision, settings: payload.settings })
  });

  applySettingsResponse(response);
  fillSettingsForm(state.settings);
  applyZammadUiVisibility();
  applyEquipmentUiVisibility();
  loadPtoMeta().catch(() => {});
  await loadInventoryConfig();
  // Assets picked in a system that is no longer used cannot be assigned any more
  const task = getCurrentTask();
  if (task && getSelectedInventoryAssets(task).some((asset) => asset.provider !== state.inventoryConfig.provider)) {
    task.inventoryAssets = getSelectedInventoryAssets(task).filter((asset) => asset.provider === state.inventoryConfig.provider);
    renderSelectedInventoryAssets(task);
  }
  await loadMeta();
  await loadInventoryAssignTasks().catch(() => {});
  if (state.selectedId) {
    selectTask(state.selectedId);
  }
  el("settingsStatus").textContent = "Settings saved";
}

function buildPatchPayload() {
  // Only assets of the inventory system in use, each once
  const selectedInventoryAssets = state.inventoryConfig.enabled
    ? getSelectedInventoryAssets()
        .filter((asset) => asset.provider === state.inventoryConfig.provider)
        .filter((asset, index, arr) => arr.findIndex((x) => inventoryAssetKey(x) === inventoryAssetKey(asset)) === index)
    : [];
  const payload = {
    fullName: el("fullName").value.trim(),
    firstName: el("firstName").value.trim(),
    lastName: el("lastName").value.trim(),
    startDate: el("startDate").value.trim(),
    email: el("email").value.trim(),
    company: el("company").value.trim(),
    companyCode: el("company").value,
    companyDomain: el("companyDomain").value,
    position: getPositionValue(),
    phone: el("phone").value.trim(),
    manager: el("manager").value.trim(),
    managerUpn: String(el("managerUpn")?.value || "").trim(),
    note: el("note").value.trim(),
    userTempPass: el("userTempPass").value,
    isResident: el("isResident").value === "" ? null : el("isResident").value === "true",
    fullNameAzerbaijani: el("fullNameAzerbaijani").value.trim(),
    leaveDate: el("leaveDate").value.trim(),
    grade: el("grade").value.trim(),
    idSerialNumber: el("idSerialNumber").value.trim(),
    birthDate: el("birthDate").value.trim(),
    skipLicense: el("skipLicense").checked,
    licenseRequired: el("licenseRequired").checked,
    assets: {
      laptop: el("assetLaptop").checked,
      keyboard: el("assetKeyboard").checked,
      mouse: el("assetMouse").checked,
      headphones: el("assetHeadphones").checked,
      monitor: el("assetMonitor").checked
    },
    procurementComment: String(el("procurementComment")?.value || "").trim(),
    licenseMail: {
      to: parseRecipients(el("licenseTo").value),
      cc: parseRecipients(el("licenseCc").value),
      subject: el("licenseSubject").value,
      body: el("licenseBody").value
    },
    assetsMail: {
      to: parseRecipients(el("assetsTo").value),
      cc: parseRecipients(el("assetsCc").value),
      subject: el("assetsSubject").value,
      body: el("assetsBody").value
    },
    inventoryAssets: selectedInventoryAssets,
    entraGroups: getTaskGroups().map((group) => ({
      id: group.id,
      displayName: String(group.displayName || "").replace(/^Unnamed group$/, ""),
      tenant: group.tenant || getOnboardingTenantForGroups()
    }))
  };
  // Empty field = keep the stored password (the browser never receives it, so it can't be echoed back)
  if (!payload.userTempPass) {
    delete payload.userTempPass;
  }
  // The date picker can't show a non-ISO legacy value (e.g. a legacy free-text value); don't overwrite it with blank
  const storedStartDate = String(getCurrentTask()?.startDate || "").trim();
  if (!payload.startDate && storedStartDate && storedStartDate.toLowerCase() !== "not specified" && !/^\d{4}-\d{2}-\d{2}$/.test(storedStartDate)) {
    delete payload.startDate;
  }
  return payload;
}

async function saveTask() {
  if (!state.selectedId) return;

  validateOnboardingForm();
  const payload = buildPatchPayload();
  await api(`/tasks/${state.selectedId}`, {
    method: "PATCH",
    body: JSON.stringify(payload)
  });

  await loadTasks();
  el("status").textContent = "Saved";
}

async function approveTask() {
  if (!state.selectedId) return;

  await saveTask();
  
  const task = state.tasks.find(t => t.id === state.selectedId);
  const taskName = task?.fullName || "Task";

  openProgressModal("Approving Task", taskName);
  updateProgressStatus("Initializing approval process...");

  try {
    const result = await api(`/tasks/${state.selectedId}/approve`, {
      method: "POST",
      body: JSON.stringify({
        userTempPass: el("userTempPass")?.value || ""
      })
    });

    // Add logs from execution
    if (Array.isArray(result?.executionLogs)) {
      result.executionLogs.forEach(log => {
        addProgressLog(log.message, log.type || "info");
      });
    }

    await loadTasks();
    
    // Refresh the task display to show new logs
    if (state.selectedId) {
      selectTask(state.selectedId);
    }

    const steps = Array.isArray(result?.steps) ? result.steps : [];
    const summary = steps.map((s) => `${s.step}:${s.action}`).join(", ");
    
    showProgressComplete(`Approval completed: ${summary || "Done"}`);
    addProgressLog("✓ Task approved successfully", "success");
    openReminderModal(state.selectedId);
  } catch (error) {
    showProgressError(`Approval failed: ${error.message}`);
    addProgressLog(`✕ Error: ${error.message}`, "error");
  }
}

async function assignManualLicense() {
  const task = getCurrentTask();
  if (!task) return;

  const available = Number(state.licenseAvailability?.available);
  const taskStatus = String(task.status || "").trim().toLowerCase();
  if (taskStatus !== "unlicensed") {
    el("status").textContent = "Manual license assign is available only for Unlicensed tasks";
    return;
  }
  if (!Number.isFinite(available) || available <= 0) {
    el("status").textContent = "No free Business Premium seats available";
    return;
  }

  const taskName = task.fullName || "Task";
  openProgressModal("Manual License Assign", taskName);
  updateProgressStatus("Checking user and license state...");
  addProgressLog("Starting manual license assign flow...", "info");

  try {
    const result = await api(`/tasks/${task.id}/license-assign`, {
      method: "POST",
      body: JSON.stringify({})
    });

    if (Array.isArray(result?.executionLogs)) {
      result.executionLogs.forEach((log) => {
        addProgressLog(log.message, log.type || "info");
      });
    }

    await loadTasks();
    if (state.selectedId) {
      selectTask(state.selectedId);
    }

    const alreadyAssigned = Boolean(result?.alreadyAssigned);
    showProgressComplete(alreadyAssigned ? "License already assigned and task verified" : "License assigned successfully");
    addProgressLog("✓ License assignment completed successfully", "success");
  } catch (error) {
    showProgressError(`Manual license assign failed: ${error.message}`);
    addProgressLog(`✕ Error: ${error.message}`, "error");
  }
}

async function deleteTask() {
  if (!state.selectedId) {
    el("status").textContent = "Select a task first";
    return;
  }

  const target = state.tasks.find((x) => x.id === state.selectedId);
  const ok = window.confirm(`Delete task for ${target?.fullName || "employee"}?`);
  if (!ok) return;

  await api(`/tasks/${state.selectedId}`, {
    method: "DELETE"
  });

  await loadTasks();
  el("status").textContent = "Task deleted";
}

function setupActions() {
  setupRequiredFieldReset();
  setupProcurementSettings();
  setupProcurementOrders();
  setupDatePicker(el("offboardingDateInput"));
  setupDatePicker(el("startDate"));
  setupDatePicker(el("leaveDate"));

  el("openReminderModalBtn").onclick = () => openReminderModal(currentReminderTaskId());
  el("reminderModalClose").onclick = () => closeReminderModal();
  el("reminderModalOverlay").onclick = () => closeReminderModal();
  el("addReminderBtn").onclick = () => addCustomReminder();
  el("saveRemindersBtn").onclick = () => saveReminders();

  // Progress Modal handlers
  const progressModalClose = el("progressModalClose");
  const progressModalCloseBtn = el("progressModalCloseBtn");
  const progressModalOverlay = el("progressModalOverlay");
  
  if (progressModalClose) {
    progressModalClose.onclick = () => closeProgressModal();
  }
  if (progressModalCloseBtn) {
    progressModalCloseBtn.onclick = () => closeProgressModal();
  }
  if (progressModalOverlay) {
    progressModalOverlay.onclick = () => closeProgressModal();
  }

  const progressToggleBtn = el("progressToggleBtn");
  if (progressToggleBtn) {
    progressToggleBtn.onclick = () => {
      window.location.href = "/progress";
    };
  }

  const livePreviewInputs = [
    "skipLicense",
    "licenseRequired",
    "assetLaptop",
    "assetKeyboard",
    "assetMouse",
    "assetHeadphones",
    "assetMonitor",
    "fullName",
    "company"
  ];
  for (const id of livePreviewInputs) {
    el(id).addEventListener("input", () => {
      refreshMailVisibilityAndPreview();
      renderProgressView();
    });
    el(id).addEventListener("change", () => {
      refreshMailVisibilityAndPreview();
      renderProgressView();
    });
  }
  el("licenseSubject").addEventListener("input", () => {
    state.userEditedLicenseSubject = true;
  });
  el("licenseBody").addEventListener("input", () => {
    state.userEditedLicenseBody = true;
  });
  el("assetsSubject").addEventListener("input", () => {
    state.userEditedAssetsSubject = true;
  });
  el("assetsBody").addEventListener("input", () => {
    state.userEditedAssetsBody = true;
  });

  setupPasswordToggle("userTempPass", "toggleUserTempPassBtn");
  // Name -> e-mail autofill, split e-mail, Latin-only names, line manager picker
  setupOnboardingFormHelpers();

  const chooseOnboardingGroupBtn = el("chooseOnboardingGroupBtn");
  if (chooseOnboardingGroupBtn) {
    chooseOnboardingGroupBtn.onclick = () => {
      const task = getCurrentTask();
      if (!task) return;
      const resolvedTenant = getOnboardingTenantForGroups(task);
      if (!resolvedTenant) {
        el("status").textContent = "Unable to resolve tenant for current user";
        return;
      }
      const tenants = getOnboardingGroupPickerTenants(task);

      openGroupPickerModal({
        title: "Choose Group",
        tenant: resolvedTenant,
        tenants,
        selected: getTaskGroups(task),
        tenantLocked: false,
        onApply: ({ selected }) => {
          updateOnboardingGroupsFromSelection(selected);
        }
      });
    };
  }

  const resetOnboardingGroupBtn = el("resetOnboardingGroupBtn");
  if (resetOnboardingGroupBtn) {
    resetOnboardingGroupBtn.onclick = () => {
      resetOnboardingGroupsToDefault();
    };
  }

  const onboardingGroupsList = el("onboardingGroupsList");
  if (onboardingGroupsList) {
    onboardingGroupsList.addEventListener("click", (event) => {
      const button = event.target.closest(".groupTagRemove");
      if (!button) return;
      const groupId = normalizeGroupId(button.getAttribute("data-group-id"));
      const task = getCurrentTask();
      if (!task) return;
      const next = getTaskGroups(task).filter((group) => group.id !== groupId);
      updateOnboardingGroupsFromSelection(next);
    });
  }

  const tabOnboardingBtn = el("tabOnboardingBtn");
  if (tabOnboardingBtn) {
    tabOnboardingBtn.onclick = () => setTaskMode("onboarding");
  }

  const tabOffboardingBtn = el("tabOffboardingBtn");
  if (tabOffboardingBtn) {
    tabOffboardingBtn.onclick = () => setTaskMode("offboarding");
  }

  const offboardingNewBtn = el("offboardingNewBtn");
  if (offboardingNewBtn) {
    offboardingNewBtn.onclick = () => {
      resetOffboardingState();
      el("offboardingStatus").textContent = "New offboarding task: choose a user, then Save to keep it";
    };
  }

  const onboardingNewBtn = el("onboardingNewBtn");
  if (onboardingNewBtn) {
    onboardingNewBtn.onclick = async () => {
      try {
        const response = await api("/tasks/new", { method: "POST", body: JSON.stringify({}) });
        await loadTasks();
        if (response?.task?.id) {
          state.selectedId = response.task.id;
          selectTask(response.task.id);
        }
        el("status").textContent = "New onboarding task created";
      } catch (error) {
        el("status").textContent = `Failed to create onboarding task: ${error.message}`;
      }
    };
  }

  const offboardingRefreshBtn = el("offboardingRefreshBtn");
  if (offboardingRefreshBtn) {
    offboardingRefreshBtn.onclick = async () => {
      try {
        await loadOffboardingTasks();
        el("offboardingStatus").textContent = "Offboarding tasks refreshed";
      } catch (error) {
        el("offboardingStatus").textContent = `Refresh failed: ${error.message}`;
      }
    };
  }

  const chooseOffboardingUserBtn = el("chooseOffboardingUserBtn");
  if (chooseOffboardingUserBtn) {
    chooseOffboardingUserBtn.onclick = () => openOffboardingUserModal();
  }

  const offboardingDeleteUser = el("offboardingDeleteUser");
  if (offboardingDeleteUser) {
    offboardingDeleteUser.addEventListener("change", () => {
      state.offboarding.deleteUser = offboardingDeleteUser.checked;
      refreshOffboardingLicenseCancelVisibility();
      updateOffboardingPreview();
    });
  }

  const offboardingAccountsList = el("offboardingAccountsList");
  if (offboardingAccountsList) {
    offboardingAccountsList.addEventListener("change", (event) => {
      const target = event.target;
      if (!(target instanceof HTMLInputElement)) return;
      if (!target.classList.contains("offboardingAccountCheck")) return;
      const id = target.getAttribute("data-id");
      for (const account of state.offboarding.relatedAccounts) {
        if (String(account.id) === String(id)) account.selected = target.checked;
      }
      refreshOffboardingLicenseCancelVisibility();
      updateOffboardingPreview();
    });
  }

  const offboardingAssetsList = el("offboardingAssetsList");
  if (offboardingAssetsList) {
    offboardingAssetsList.addEventListener("change", (event) => {
      const target = event.target;
      if (!(target instanceof HTMLInputElement)) return;
      if (!target.classList.contains("offboardingAssetCheck")) return;
      const id = target.getAttribute("data-id");
      for (const asset of state.offboarding.inventoryAssets) {
        if (String(asset.id) === String(id)) asset.selected = target.checked;
      }
      updateOffboardingPreview();
    });
  }

  const offboardingExecuteBtn = el("offboardingExecuteBtn");
  if (offboardingExecuteBtn) {
    offboardingExecuteBtn.onclick = async () => {
      try {
        const email = state.offboarding.email || state.offboarding.selectedUser?.userPrincipalName || "User";
        openProgressModal("Executing Offboarding", email);
        updateProgressStatus("Starting offboarding process...");

        const result = await executeOffboarding();

        // Add logs from execution
        if (Array.isArray(result?.executionLogs)) {
          result.executionLogs.forEach(log => {
            addProgressLog(log.message, log.type || "info");
          });
        }

        await loadOffboardingTasks();
        
        // Refresh the task display to show new logs
        if (state.offboardingSelectedId) {
          selectTask(state.offboardingSelectedId);
        }

        const entraSummary = (result?.steps?.entra || []).map((x) => `${x.user}:${x.status}`).join(", ");
        const inventorySummary = (result?.steps?.inventory || [])
          .map((x) => {
            if (x.provider === "ams" && x.status === "checked_in") {
              return `checked in ${x.checkedIn}, accessories ${x.accessoriesReturned}`;
            }
            return `${x.asset_tag || x.id || "all"}:${x.status}`;
          })
          .join(", ");
        const summary = `Entra[${entraSummary || "-"}], ${state.inventoryConfig.label}[${inventorySummary || "-"}]`;
        
        showProgressComplete(`Offboarding completed: ${summary}`);
        addProgressLog("✓ Offboarding completed successfully", "success");
      } catch (error) {
        showProgressError(`Offboarding failed: ${error.message}`);
        addProgressLog(`✕ Error: ${error.message}`, "error");
      }
    };
  }

  const offboardingSaveBtn = el("offboardingSaveBtn");
  if (offboardingSaveBtn) {
    offboardingSaveBtn.onclick = async () => {
      try {
        offboardingSaveBtn.disabled = true;
        const result = await saveOffboardingTask();
        el("offboardingStatus").textContent = `Saved (${result?.task?.id || "task"})`;
      } catch (error) {
        el("offboardingStatus").textContent = `Save failed: ${error.message}`;
      } finally {
        offboardingSaveBtn.disabled = false;
      }
    };
  }

  const offboardingDeleteBtn = el("offboardingDeleteBtn");
  if (offboardingDeleteBtn) {
    offboardingDeleteBtn.onclick = async () => {
      try {
        offboardingDeleteBtn.disabled = true;
        await deleteOffboardingTask();
        el("offboardingStatus").textContent = "Offboarding task deleted";
      } catch (error) {
        el("offboardingStatus").textContent = `Delete failed: ${error.message}`;
      } finally {
        offboardingDeleteBtn.disabled = false;
      }
    };
  }

  const offboardingUserModalClose = el("offboardingUserModalClose");
  if (offboardingUserModalClose) {
    offboardingUserModalClose.onclick = () => closeOffboardingUserModal();
  }

  const offboardingUserModalOverlay = el("offboardingUserModalOverlay");
  if (offboardingUserModalOverlay) {
    offboardingUserModalOverlay.onclick = () => closeOffboardingUserModal();
  }

  const offboardingUserTenantSelect = el("offboardingUserTenantSelect");
  if (offboardingUserTenantSelect) {
    offboardingUserTenantSelect.addEventListener("change", () => {
      state.offboarding.selectedTenant = offboardingUserTenantSelect.value;
      renderOffboardingTenantOptions();
      fillOffboardingLicenseCancelMailFromState();
      loadOffboardingUsers(el("offboardingUserSearch")?.value || "").catch((error) => {
        el("offboardingUserModalError").textContent = `Failed to load users: ${error.message}`;
      });
    });
  }

  const offboardingLicenseCancelEnabled = el("offboardingLicenseCancelEnabled");
  if (offboardingLicenseCancelEnabled) {
    offboardingLicenseCancelEnabled.addEventListener("change", () => {
      state.offboarding.sendLicenseCancelEmail = offboardingLicenseCancelEnabled.checked;
      refreshOffboardingLicenseCancelVisibility();
      updateOffboardingPreview();
    });
  }

  const offboardingLicenseSubject = el("offboardingLicenseSubject");
  if (offboardingLicenseSubject) {
    offboardingLicenseSubject.addEventListener("input", () => {
      state.offboarding.userEditedLicenseSubject = true;
      state.offboarding.licenseCancelMail.subject = offboardingLicenseSubject.value;
    });
  }

  const offboardingLicenseBody = el("offboardingLicenseBody");
  if (offboardingLicenseBody) {
    offboardingLicenseBody.addEventListener("input", () => {
      state.offboarding.userEditedLicenseBody = true;
      state.offboarding.licenseCancelMail.body = offboardingLicenseBody.value;
    });
  }

  const offboardingLicenseTo = el("offboardingLicenseTo");
  if (offboardingLicenseTo) {
    offboardingLicenseTo.addEventListener("input", () => {
      state.offboarding.licenseCancelMail.to = parseRecipients(offboardingLicenseTo.value);
    });
  }

  const offboardingLicenseCc = el("offboardingLicenseCc");
  if (offboardingLicenseCc) {
    offboardingLicenseCc.addEventListener("input", () => {
      state.offboarding.licenseCancelMail.cc = parseRecipients(offboardingLicenseCc.value);
    });
  }

  const offboardingUserSearch = el("offboardingUserSearch");
  if (offboardingUserSearch) {
    offboardingUserSearch.addEventListener("input", () => {
      loadOffboardingUsers(offboardingUserSearch.value.trim()).catch((error) => {
        el("offboardingUserModalError").textContent = `Failed to load users: ${error.message}`;
      });
    });
  }

  const groupPickerModalClose = el("groupPickerModalClose");
  if (groupPickerModalClose) {
    groupPickerModalClose.onclick = () => closeGroupPickerModal();
  }

  const groupPickerModalOverlay = el("groupPickerModalOverlay");
  if (groupPickerModalOverlay) {
    groupPickerModalOverlay.onclick = () => closeGroupPickerModal();
  }

  const groupPickerCancelBtn = el("groupPickerCancelBtn");
  if (groupPickerCancelBtn) {
    groupPickerCancelBtn.onclick = () => closeGroupPickerModal();
  }

  const groupPickerTenantSelect = el("groupPickerTenantSelect");
  if (groupPickerTenantSelect) {
    groupPickerTenantSelect.addEventListener("change", () => {
      state.groupPicker.selectedTenant = normalizeTenantKey(groupPickerTenantSelect.value);
      loadGroupPickerGroups().catch((error) => {
        setTextValue("groupPickerStatus", `Failed to load groups: ${error.message}`);
      });
    });
  }

  const groupPickerSearch = el("groupPickerSearch");
  if (groupPickerSearch) {
    groupPickerSearch.addEventListener("input", () => renderGroupPickerList());
  }

  const groupPickerList = el("groupPickerList");
  if (groupPickerList) {
    groupPickerList.addEventListener("change", (event) => {
      const target = event.target;
      if (!(target instanceof HTMLInputElement)) return;
      if (!target.classList.contains("groupPickerCheck")) return;
      const id = normalizeGroupId(target.getAttribute("data-id"));
      const existing = Array.isArray(state.groupPicker.selected) ? state.groupPicker.selected : [];
      if (target.checked) {
        if (!existing.some((group) => group.id === id)) {
          existing.push({ id, tenant: state.groupPicker.selectedTenant, displayName: "" });
        }
      } else {
        state.groupPicker.selected = existing.filter((group) => group.id !== id);
        return;
      }
      state.groupPicker.selected = existing;
    });
  }

  const groupPickerApplyBtn = el("groupPickerApplyBtn");
  if (groupPickerApplyBtn) {
    groupPickerApplyBtn.onclick = () => {
      const selectedIds = new Set((state.groupPicker.selected || []).map((group) => group.id));
      const selectedFromLoaded = (state.groupPicker.groups || [])
        .filter((group) => selectedIds.has(group.id))
        .map((group) => ({
          id: normalizeGroupId(group.id),
          displayName: String(group.displayName || "").trim(),
          tenant: state.groupPicker.selectedTenant
        }));
      const loadedIds = new Set(selectedFromLoaded.map((group) => group.id));
      const selectedFallback = (state.groupPicker.selected || [])
        .filter((group) => selectedIds.has(group.id) && !loadedIds.has(group.id))
        .map((group) => ({
          id: normalizeGroupId(group.id),
          displayName: String(group.displayName || "").trim(),
          tenant: normalizeTenantKey(group.tenant || state.groupPicker.selectedTenant)
        }));
      const selectedGroups = [...selectedFromLoaded, ...selectedFallback];
      if (typeof state.groupPicker.onApply === "function") {
        state.groupPicker.onApply({
          selected: selectedGroups,
          tenant: state.groupPicker.selectedTenant
        });
      }
      closeGroupPickerModal();
    };
  }

  const chooseLaptopBtn = el("chooseLaptopBtn");
  if (chooseLaptopBtn) {
    chooseLaptopBtn.onclick = async () => {
      try {
        await openInventoryAssetModal("laptop");
      } catch (error) {
        el("status").textContent = `Laptop loading failed: ${error.message}`;
      }
    };
  }

  const chooseMonitorBtn = el("chooseMonitorBtn");
  if (chooseMonitorBtn) {
    chooseMonitorBtn.onclick = async () => {
      try {
        await openInventoryAssetModal("monitor");
      } catch (error) {
        el("status").textContent = `Monitor loading failed: ${error.message}`;
      }
    };
  }

  const goToInventoryBtn = el("goToInventoryBtn");
  if (goToInventoryBtn) {
    goToInventoryBtn.onclick = () => {
      const url = String(state.inventoryConfig?.url || "").trim();
      if (!url) {
        el("status").textContent = state.inventoryConfig?.provider === "ams" ? "AMS_URL is not configured" : "SNIPEIT_URL is not configured";
        return;
      }
      window.open(url, "_blank", "noopener,noreferrer");
    };
  }

  const inventoryAssetModalClose = el("inventoryAssetModalClose");
  if (inventoryAssetModalClose) {
    inventoryAssetModalClose.onclick = () => closeInventoryAssetModal();
  }

  const inventoryAssetModalOverlay = el("inventoryAssetModalOverlay");
  if (inventoryAssetModalOverlay) {
    inventoryAssetModalOverlay.onclick = () => closeInventoryAssetModal();
  }

  const inventoryAssetApplyBtn = el("inventoryAssetApplyBtn");
  if (inventoryAssetApplyBtn) {
    inventoryAssetApplyBtn.onclick = () => applySelectedInventoryAssetsFromModal();
  }

  const inventoryAssetCancelBtn = el("inventoryAssetCancelBtn");
  if (inventoryAssetCancelBtn) {
    inventoryAssetCancelBtn.onclick = () => closeInventoryAssetModal();
  }

  const inventoryAssetSearch = el("inventoryAssetSearch");
  if (inventoryAssetSearch) {
    inventoryAssetSearch.addEventListener("input", filterInventoryModalList);
  }

  const settingsBtn = el("settingsBtn");
  if (settingsBtn) {
    settingsBtn.onclick = () => openSettingsModal();
  }

  const settingsModalClose = el("settingsModalClose");
  if (settingsModalClose) {
    settingsModalClose.onclick = () => closeSettingsModal();
  }

  const settingsModalOverlay = el("settingsModalOverlay");
  if (settingsModalOverlay) {
    settingsModalOverlay.onclick = () => closeSettingsModal();
  }

  const settingsCancelBtn = el("settingsCancelBtn");
  if (settingsCancelBtn) {
    settingsCancelBtn.onclick = () => closeSettingsModal();
  }

  const settingInventoryProvider = el("settingInventoryProvider");
  if (settingInventoryProvider) {
    settingInventoryProvider.addEventListener("change", () => {
      applyInventorySettingsVisibility(settingInventoryProvider.value);
    });
  }

  const inventoryPendingTasks = el("inventoryPendingTasks");
  if (inventoryPendingTasks) {
    inventoryPendingTasks.addEventListener("click", (event) => {
      handleInventoryPendingAction(event);
    });
  }

  const inventoryAllTasksList = el("inventoryAllTasksList");
  if (inventoryAllTasksList) {
    inventoryAllTasksList.addEventListener("click", (event) => {
      handleInventoryPendingAction(event);
    });
  }

  const refreshInventoryTasksBtn = el("refreshInventoryTasksBtn");
  if (refreshInventoryTasksBtn) {
    refreshInventoryTasksBtn.onclick = async () => {
      try {
        await loadInventoryAssignTasks();
      } catch (error) {
        el("settingsStatus").textContent = `Failed to load inventory tasks: ${error.message}`;
      }
    };
  }

  const viewAllInventoryTasksBtn = el("viewAllInventoryTasksBtn");
  if (viewAllInventoryTasksBtn) {
    viewAllInventoryTasksBtn.onclick = () => openInventoryAllTasksModal();
  }

  const inventoryAllTasksModalClose = el("inventoryAllTasksModalClose");
  if (inventoryAllTasksModalClose) {
    inventoryAllTasksModalClose.onclick = () => closeInventoryAllTasksModal();
  }

  const inventoryAllTasksModalOverlay = el("inventoryAllTasksModalOverlay");
  if (inventoryAllTasksModalOverlay) {
    inventoryAllTasksModalOverlay.onclick = () => closeInventoryAllTasksModal();
  }

  el("taskPtoPersonJobsList")?.addEventListener("click", (event) => handlePtoPersonJobAction(event));
  for (const listId of ["objectIdPendingJobs", "objectIdAllJobsList", "taskObjectIdJobsList"]) {
    el(listId)?.addEventListener("click", (event) => handleObjectIdJobAction(event));
  }
  el("taskInventoryJobsList")?.addEventListener("click", (event) => handleInventoryPendingAction(event));

  const refreshObjectIdJobsBtn = el("refreshObjectIdJobsBtn");
  if (refreshObjectIdJobsBtn) {
    refreshObjectIdJobsBtn.onclick = () => {
      loadObjectIdJobsList().catch((error) => {
        el("settingsStatus").textContent = `Failed to load Object ID lookups: ${error.message}`;
      });
    };
  }
  el("viewAllObjectIdJobsBtn")?.addEventListener("click", () => openObjectIdAllJobsModal());
  el("objectIdAllJobsModalClose")?.addEventListener("click", () => closeObjectIdAllJobsModal());
  el("objectIdAllJobsModalOverlay")?.addEventListener("click", () => closeObjectIdAllJobsModal());

  const settingsSaveBtn = el("settingsSaveBtn");
  if (settingsSaveBtn) {
    settingsSaveBtn.onclick = async () => {
      try {
        settingsSaveBtn.disabled = true;
        await saveSettings();
      } catch (error) {
        el("settingsStatus").textContent = `Save failed: ${error.message}`;
      } finally {
        settingsSaveBtn.disabled = false;
      }
    };
  }

  const addCompanyMatcherBtn = el("addCompanyMatcherBtn");
  if (addCompanyMatcherBtn) {
    addCompanyMatcherBtn.onclick = () => {
      const list = el("companyMatcherList");
      if (list.querySelector(".companyMatcherEmpty")) {
        list.innerHTML = "";
      }
      const tenants = Array.isArray(state.settings?.tenants) ? state.settings.tenants : [];
      list.appendChild(
        createCompanyMatcherCard({
          key: "",
          patterns: "",
          domain: "",
          code: "",
          tenant: tenants[0] || "",
          groups: []
        }, tenants)
      );
    };
  }

  el("companyDomain").addEventListener("change", () => {
    onCompanyDomainChange();
    loadLicenseAvailability({
      companyDomain: el("companyDomain")?.value || "",
      companyCode: el("company")?.value || "",
      email: el("email")?.value || ""
    }).catch(() => {});
    const task = getCurrentTask();
    renderOnboardingGroups(task);
    loadOnboardingDefaultGroupNames(task).catch(() => {});
  });
  el("company").addEventListener("change", () => {
    loadLicenseAvailability({
      companyDomain: el("companyDomain")?.value || "",
      companyCode: el("company")?.value || "",
      email: el("email")?.value || ""
    }).catch(() => {});
    const task = getCurrentTask();
    // Each company has its own Entra groups (often in another tenant): a manual
    // company change swaps the groups for the new company's defaults. Only this
    // user-driven "change" does it, so groups customised afterwards are kept.
    if (task) {
      const before = getTaskGroups(task).map((group) => group.id).join(",");
      resetOnboardingGroupsToDefault();
      const after = getTaskGroups(task).map((group) => group.id).join(",");
      if (before !== after) {
        const company = el("company").selectedOptions?.[0]?.textContent?.trim() || el("company").value;
        const count = getTaskGroups(task).length;
        el("status").textContent = count
          ? `Groups changed to the ${count} default group${count === 1 ? "" : "s"} of ${company}`
          : `Groups cleared: ${company} has no default groups`;
      }
    }
    renderOnboardingGroups(task);
    loadOnboardingDefaultGroupNames(task).catch(() => {});
  });
  el("email").addEventListener("input", () => {
    loadLicenseAvailability({
      companyDomain: el("companyDomain")?.value || "",
      companyCode: el("company")?.value || "",
      email: el("email")?.value || ""
    }).catch(() => {});
    const task = getCurrentTask();
    renderOnboardingGroups(task);
    loadOnboardingDefaultGroupNames(task).catch(() => {});
  });

  el("saveBtn").onclick = async () => {
    try {
      await saveTask();
    } catch (error) {
      el("status").textContent = `Save failed: ${error.message}`;
    }
  };

  el("approveBtn").onclick = async () => {
    try {
      await approveTask();
    } catch (error) {
      el("status").textContent = `Approve failed: ${error.message}`;
    }
  };

  el("deleteBtn").onclick = async () => {
    try {
      await deleteTask();
    } catch (error) {
      el("status").textContent = `Delete failed: ${error.message}`;
    }
  };

  const createZammadTicketBtn = el("createZammadTicketBtn");
  if (createZammadTicketBtn) {
    createZammadTicketBtn.onclick = async () => {
      await openZammadAgentModal();
    };
  }

  const createOffboardingZammadTicketBtn = el("createOffboardingZammadTicketBtn");
  if (createOffboardingZammadTicketBtn) {
    createOffboardingZammadTicketBtn.onclick = async () => {
      await createZammadOffboardingTicket();
    };
  }

  const taskStatusSelect = el("taskStatusSelect");
  if (taskStatusSelect) {
    taskStatusSelect.addEventListener("change", async () => {
      const id = state.taskMode === "offboarding" ? state.offboardingSelectedId : state.selectedId;
      if (!id) return;
      await api(`/tasks/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: JSON.stringify({ status: String(taskStatusSelect.value || "").trim().toLowerCase() })
      });
      if (state.taskMode === "offboarding") {
        await loadOffboardingTasks();
        if (state.offboardingSelectedId) await selectOffboardingTask(state.offboardingSelectedId);
      } else {
        await loadTasks();
        if (state.selectedId) selectTask(state.selectedId);
      }
    });
  }

  const taskStatusHelpBtn = el("taskStatusHelpBtn");
  if (taskStatusHelpBtn) {
    taskStatusHelpBtn.onclick = () => {
      const body = el("taskStatusHelpBody");
      if (body) {
        body.innerHTML = state.taskMode === "offboarding"
          ? "Error: execution failed.<br>Pending: task created, no execution yet.<br>Done: offboarding executed successfully."
          : "Error: onboarding failed; detailed error is shown below details.<br>Pending: task created, no actions yet.<br>Unlicensed: license skipped, requested by email, or no seat available.<br>Provisioned: provisioning and license assignment completed successfully.<br>Done: Create Zammad Ticket completed and employee fully onboarded.";
      }
      el("taskStatusHelpModal")?.classList.remove("hidden");
      el("taskStatusHelpModal")?.setAttribute("aria-hidden", "false");
    };
  }
  const taskStatusHelpClose = el("taskStatusHelpClose");
  if (taskStatusHelpClose) {
    taskStatusHelpClose.onclick = () => {
      el("taskStatusHelpModal")?.classList.add("hidden");
      el("taskStatusHelpModal")?.setAttribute("aria-hidden", "true");
    };
  }
  const taskStatusHelpOverlay = el("taskStatusHelpOverlay");
  if (taskStatusHelpOverlay) {
    taskStatusHelpOverlay.onclick = () => {
      el("taskStatusHelpModal")?.classList.add("hidden");
      el("taskStatusHelpModal")?.setAttribute("aria-hidden", "true");
    };
  }

  const zammadAgentModalClose = el("zammadAgentModalClose");
  if (zammadAgentModalClose) {
    zammadAgentModalClose.onclick = () => closeZammadAgentModal();
  }

  const zammadAgentModalOverlay = el("zammadAgentModalOverlay");
  if (zammadAgentModalOverlay) {
    zammadAgentModalOverlay.onclick = () => closeZammadAgentModal();
  }

  const zammadAgentCancelBtn = el("zammadAgentCancelBtn");
  if (zammadAgentCancelBtn) {
    zammadAgentCancelBtn.onclick = () => closeZammadAgentModal();
  }

  const zammadAgentCreateBtn = el("zammadAgentCreateBtn");
  if (zammadAgentCreateBtn) {
    zammadAgentCreateBtn.onclick = async () => {
      await createZammadOnboardingTicket();
    };
  }

  el("refreshBtn").onclick = async () => {
    try {
      if (state.taskMode === "offboarding") {
        await loadOffboardingTasks();
        el("offboardingStatus").textContent = "Offboarding tasks refreshed";
      } else {
        await loadTasks();
        el("status").textContent = "Refreshed";
      }
    } catch (error) {
      if (state.taskMode === "offboarding") {
        el("offboardingStatus").textContent = `Refresh failed: ${error.message}`;
      } else {
        el("status").textContent = `Refresh failed: ${error.message}`;
      }
    }
  };

  el("sortFilterBtn").onclick = () => openTaskSortModal();
  el("offboardingSortFilterBtn").onclick = () => openTaskSortModal();
  el("taskSortModalClose").onclick = () => closeTaskSortModal();
  el("taskSortModalOverlay").onclick = () => closeTaskSortModal();
  el("taskSortByDateBtn").onclick = () => setTaskSortField("date");
  el("taskSortByNameBtn").onclick = () => setTaskSortField("name");
  el("taskSortByStatusBtn").onclick = () => setTaskSortField("status");
  el("taskSortAscBtn").onclick = () => setTaskSortDirection("asc");
  el("taskSortDescBtn").onclick = () => setTaskSortDirection("desc");
  el("taskSortResetBtn").onclick = () => resetTaskSort();

  const refreshLicensesBtn = el("refreshLicensesBtn");
  if (refreshLicensesBtn) {
    refreshLicensesBtn.onclick = async () => {
      try {
        await loadLicenseAvailability({
          companyDomain: el("companyDomain")?.value || "",
          companyCode: el("company")?.value || "",
          email: el("email")?.value || ""
        });
        el("status").textContent = "License availability updated";
      } catch (error) {
        el("status").textContent = `License refresh failed: ${error.message}`;
      }
    };
  }

  const manualLicenseAssignBtn = el("manualLicenseAssignBtn");
  if (manualLicenseAssignBtn) {
    manualLicenseAssignBtn.onclick = async () => {
      await assignManualLicense();
    };
  }

  const skipLicense = el("skipLicense");
  if (skipLicense) {
    skipLicense.addEventListener("change", () => refreshMailVisibilityAndPreview());
  }

  renderOffboardingSelectedUser();
  renderOffboardingAccounts();
  renderOffboardingAssets();
  applyZammadUiVisibility();
  setTaskMode("onboarding");
  renderLicenseControls();
}

(async function main() {
  initAuth();
  await initApp();
})();
