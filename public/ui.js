/* =====================================================================
   OAS admin — presentation layer for the task details panel.
   Pure UI: tabs, the "⋯" menu, the employee header and tab badges.
   It never calls the API and only READS app state (`state` from app.js);
   all business logic stays in app.js.
   ===================================================================== */
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);

  /* ---------------- start-up skeleton ----------------
     CSS hides it once app.js reveals the login or the app. If start-up
     fails before that (app.js has no catch), show an error instead of an
     endless shimmer. */
  const skeleton = $("appSkeleton");
  if (skeleton) {
    const stillLoading = () => getComputedStyle(skeleton).display !== "none";
    const fail = () => {
      if (!stillLoading()) return;
      skeleton.classList.add("failed");
      skeleton.removeAttribute("aria-busy");
    };
    window.addEventListener("unhandledrejection", fail);
    window.addEventListener("error", fail);
    $("appSkeletonReloadBtn")?.addEventListener("click", () => window.location.reload());
  }

  const panel = $("detailsPanel");
  if (!panel) return;

  const onboardingDetails = $("onboardingDetails");
  const offboardingDetails = $("offboardingDetails");
  const activeTab = { onboarding: "profile", offboarding: "off-employee" };

  const readState = () => {
    try {
      // `state` is a top-level const in app.js (shared global lexical scope)
      return typeof state !== "undefined" ? state : null; // eslint-disable-line no-undef
    } catch {
      return null;
    }
  };

  /* write only on change: the MutationObserver below watches this panel */
  function setText(node, text) {
    if (node && node.textContent !== text) node.textContent = text;
  }
  function setClass(node, cls) {
    if (node && node.className !== cls) node.className = cls;
  }

  /* ---------------- mode ---------------- */
  function currentMode() {
    const hidden = onboardingDetails.classList.contains("hidden") || onboardingDetails.style.display === "none";
    return hidden ? "offboarding" : "onboarding";
  }

  function modeRoot(mode) {
    return mode === "offboarding" ? offboardingDetails : onboardingDetails;
  }

  /* ---------------- tabs ---------------- */
  function showTab(name, { focus = false } = {}) {
    const mode = currentMode();
    activeTab[mode] = name;
    panel.querySelectorAll(`.detailTab[data-mode="${mode}"]`).forEach((tab) => {
      const on = tab.dataset.tab === name;
      tab.classList.toggle("active", on);
      tab.setAttribute("aria-selected", on ? "true" : "false");
      tab.tabIndex = on ? 0 : -1;
      if (on && focus) tab.focus();
    });
    modeRoot(mode).querySelectorAll(":scope > .tabPane").forEach((pane) => {
      pane.classList.toggle("active", pane.dataset.pane === name);
    });
    const content = $("detailsPanelContent");
    if (content) content.scrollTop = 0;
  }

  panel.querySelectorAll(".detailTab").forEach((tab) => {
    tab.addEventListener("click", () => showTab(tab.dataset.tab));
    tab.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
      const tabs = [...panel.querySelectorAll(`.detailTab[data-mode="${currentMode()}"]`)];
      const i = tabs.indexOf(tab);
      const next = tabs[(i + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length];
      showTab(next.dataset.tab, { focus: true });
      event.preventDefault();
    });
  });

  /* ---------------- "⋯" menu ---------------- */
  const menu = $("detailsMenu");
  const menuBtn = $("detailsMenuBtn");

  function setMenu(open) {
    menu.classList.toggle("open", open);
    menuBtn.setAttribute("aria-expanded", open ? "true" : "false");
  }

  menuBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    setMenu(!menu.classList.contains("open"));
  });

  menu.addEventListener("click", (event) => {
    // Any action button closes the menu; app.js handlers still run.
    if (event.target.closest(".menuItem, #taskStatusHelpBtn")) setMenu(false);
  });

  document.addEventListener("click", (event) => {
    if (!menu.contains(event.target)) setMenu(false);
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && menu.classList.contains("open")) {
      setMenu(false);
      menuBtn.focus();
    }
  });

  /* ---------------- unsaved offboarding draft guard ----------------
     A new offboarding task exists only in the browser until it is saved.
     Intercept (capture phase) the clicks that would throw it away, ask
     first, then replay the original click if the user confirms. */
  const draftModal = $("discardDraftModal");
  let pendingLeave = null;
  let replaying = false;
  let allowUnload = false;

  function hasDraft() {
    try {
      // defined in app.js (global function)
      return typeof hasUnsavedOffboardingDraft === "function" && hasUnsavedOffboardingDraft(); // eslint-disable-line no-undef
    } catch {
      return false;
    }
  }

  function draftUserLabel() {
    const user = readState()?.offboarding?.selectedUser;
    return user?.displayName || user?.userPrincipalName || user?.mail || "this user";
  }

  function openDraftModal(proceed) {
    pendingLeave = proceed;
    setText($("discardDraftUser"), draftUserLabel());
    draftModal.classList.remove("hidden");
    draftModal.setAttribute("aria-hidden", "false");
    $("discardDraftKeepBtn")?.focus();
  }

  function closeDraftModal() {
    draftModal.classList.add("hidden");
    draftModal.setAttribute("aria-hidden", "true");
    pendingLeave = null;
  }

  // Clicks that would discard the draft
  function leavingTarget(target) {
    if (!(target instanceof Element) || target.closest("#discardDraftModal")) return null;
    const li = target.closest("#taskList li");
    if (li && readState()?.taskMode === "offboarding" && li.querySelector(".taskRow")) return li;
    return target.closest("#offboardingNewBtn, #progressToggleBtn, #logoutBtn, .topbarBrand");
  }

  if (draftModal) {
    document.addEventListener("click", (event) => {
      if (replaying || !hasDraft()) return;
      const target = leavingTarget(event.target);
      if (!target) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      openDraftModal(() => {
        // Only real page exits skip the browser's unload prompt; switching
        // tasks keeps the page, so later drafts must stay protected.
        if (target.matches("#progressToggleBtn, #logoutBtn, .topbarBrand")) allowUnload = true;
        replaying = true;
        try {
          target.click();
        } finally {
          replaying = false;
        }
      });
    }, true);

    $("discardDraftKeepBtn")?.addEventListener("click", closeDraftModal);
    $("discardDraftOverlay")?.addEventListener("click", closeDraftModal);
    $("discardDraftLeaveBtn")?.addEventListener("click", () => {
      const proceed = pendingLeave;
      closeDraftModal();
      if (proceed) proceed();
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !draftModal.classList.contains("hidden")) closeDraftModal();
    });

    // Reload / close tab / typed URL: the browser's own confirmation
    window.addEventListener("beforeunload", (event) => {
      if (allowUnload || !hasDraft()) return;
      event.preventDefault();
      event.returnValue = "";
    });
  }

  /* ---------------- header (who / status) ---------------- */
  const STATUS_CLASS = (status) => {
    const s = String(status || "").toLowerCase();
    if (s === "done") return "done";
    if (s === "failed" || s === "error") return "error";
    if (s === "unlicensed") return "unlicensed";
    if (s === "provisioned") return "provisioned";
    if (s === "processing") return "processing";
    return "pending";
  };

  function initials(name) {
    const parts = String(name || "").trim().split(/[\s.@_-]+/).filter(Boolean);
    if (!parts.length) return "?";
    return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase();
  }

  function avatarTone(name) {
    let hash = 0;
    for (const ch of String(name || "")) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    return (hash % 6) + 1;
  }

  function formatDate(value) {
    const v = String(value || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}/.test(v)) return v;
    const d = new Date(`${v.slice(0, 10)}T00:00:00`);
    if (Number.isNaN(d.getTime())) return v;
    return d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  }

  function selectedText(select) {
    if (!select || select.selectedIndex < 0) return "";
    const opt = select.options[select.selectedIndex];
    return opt && opt.value ? opt.textContent.trim() : "";
  }

  function val(id) {
    return String($(id)?.value || "").trim();
  }

  function renderHero() {
    const mode = currentMode();
    const st = readState();
    const hasTask = mode === "offboarding"
      ? Boolean(st?.offboardingSelectedId) || Boolean(st?.offboarding?.selectedUser)
      : Boolean(st ? st.selectedId : val("fullName"));

    let name = "";
    const meta = [];

    if (mode === "onboarding") {
      name = val("fullName") || [val("firstName"), val("lastName")].filter(Boolean).join(" ");
      if (val("email")) meta.push(val("email"));
      if (val("startDate")) meta.push(`Starts ${formatDate(val("startDate"))}`);
      const company = selectedText($("company"));
      if (company) meta.push(company);
      if (!name) name = hasTask ? "New employee" : "No task selected";
    } else {
      const box = $("offboardingSelectedUser");
      name = box?.querySelector(".assetTag")?.textContent.trim() || "";
      const upn = box?.querySelector(".assetMeta")?.textContent.trim() || "";
      if (upn) meta.push(upn);
      if (val("offboardingDateInput")) meta.push(`Leaves ${formatDate(val("offboardingDateInput"))}`);
      if (!name) name = hasTask ? "No user selected" : "New offboarding";
    }

    setText($("heroName"), name);
    setText($("heroMeta"), meta.join(" · "));

    const avatar = $("heroAvatar");
    const realName = !/^(No |New )/.test(name);
    setText(avatar, realName ? initials(name) : "");
    const tone = realName ? String(avatarTone(name)) : "0";
    if (avatar.dataset.tone !== tone) avatar.dataset.tone = tone;

    const statusSel = $("taskStatusSelect");
    const status = statusSel && statusSel.value ? statusSel.value : "";
    const pill = $("heroStatus");
    const showStatus = Boolean(status) && (mode === "onboarding" ? Boolean(st?.selectedId) : Boolean(st?.offboardingSelectedId));
    if (mode === "offboarding" && hasDraft()) {
      setClass(pill, "statusPill unsaved");
      setText(pill, "Unsaved");
    } else {
      setClass(pill, `statusPill ${showStatus ? STATUS_CLASS(status) : "pending hidden"}`);
      if (showStatus) setText(pill, selectedText(statusSel) || status);
    }
  }

  /* ---------------- tab badges ---------------- */
  function setBadge(key, text, tone = "") {
    const badge = panel.querySelector(`.tabBadge[data-badge="${key}"]`);
    if (!badge) return;
    setText(badge, text || "");
    setClass(badge, `tabBadge${text || (tone && tone !== "muted") ? " on" : ""}${tone ? ` ${tone}` : ""}`);
  }

  function countChecked(root) {
    return root ? root.querySelectorAll('input[type="checkbox"]:checked').length : 0;
  }

  function renderBadges() {
    // Onboarding
    const profilePane = onboardingDetails.querySelector('[data-pane="profile"]');
    const invalid = profilePane ? profilePane.querySelectorAll(".fieldInvalid").length : 0;
    setBadge("profile", invalid ? String(invalid) : "", invalid ? "error" : "");

    const skip = Boolean($("skipLicense")?.checked);
    const byEmail = Boolean($("licenseRequired")?.checked);
    setBadge("license", skip ? "Skip" : byEmail ? "Email" : "", "muted");

    const equipmentCount = countChecked(onboardingDetails.querySelector(".assets"))
      + ($("selectedInventoryAssets")?.querySelectorAll(".inventorySelectedItem").length || 0);
    setBadge("equipment", equipmentCount ? String(equipmentCount) : "", "muted");

    const groups = $("onboardingGroupsList")?.querySelectorAll(".groupTag").length || 0;
    setBadge("groups", groups ? String(groups) : "", "muted");

    // Worst state wins: an error in the log or a failed job > a job still waiting
    const logErrors = $("onboardingLogsContainer")?.querySelectorAll(".logsEntry.error").length || 0;
    const jobs = $("taskBackgroundJobsSection");
    const jobsShown = jobs && !jobs.classList.contains("hidden");
    // hidden blocks keep the previous task's rows (app.js only hides them), so skip them
    const failedJobs = jobsShown ? jobs.querySelectorAll(".settingsSubsection:not(.hidden) .jobRow.bad").length : 0;
    const waitingJobs = jobsShown ? jobs.querySelectorAll(".settingsSubsection:not(.hidden) .jobRow.wait").length : 0;
    if (logErrors || failedJobs) setBadge("activity", "!", "error");
    else if (waitingJobs) setBadge("activity", "", "warn");
    else setBadge("activity", "", "");

    // Offboarding
    const actions = (Boolean($("offboardingDeleteUser")?.checked) ? countChecked($("offboardingAccountsList")) : 0)
      + countChecked($("offboardingAssetsList"));
    setBadge("off-actions", actions ? String(actions) : "", "muted");
    const offErrors = $("offboardingLogsContainer")?.querySelectorAll(".logsEntry.error").length || 0;
    setBadge("off-activity", offErrors ? "!" : "", offErrors ? "error" : "");
    const noUser = !$("offboardingSelectedUser")?.querySelector(".assetTag");
    setBadge("off-employee", "", noUser ? "warn" : "");
  }

  /* ---------------- status line ---------------- */
  function renderStatusLine() {
    for (const id of ["status", "offboardingStatus"]) {
      const node = $(id);
      if (!node) continue;
      const text = node.textContent || "";
      const isError = /fail|error|required|invalid|must|cannot|can't|unable/i.test(text);
      const isInfo = !isError && /^(loading|new )/i.test(text);
      if (node.classList.contains("isError") !== isError) node.classList.toggle("isError", isError);
      if (node.classList.contains("isInfo") !== isInfo) node.classList.toggle("isInfo", isInfo);
    }
  }

  /* ---------------- refresh loop ---------------- */
  let scheduled = false;
  function refresh() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      const mode = currentMode();
      if (panel.dataset.mode !== mode) {
        panel.dataset.mode = mode;
        showTab(activeTab[mode]);
      }
      renderHero();
      renderBadges();
      renderStatusLine();
    });
  }

  // Validation marks a field in a possibly hidden tab: jump there.
  function revealInvalid(target) {
    const pane = target.closest(".tabPane");
    if (!pane || pane.classList.contains("active")) return;
    showTab(pane.dataset.pane);
    requestAnimationFrame(() => target.focus({ preventScroll: false }));
  }

  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type === "attributes" && m.attributeName === "class" && m.target.classList?.contains("fieldInvalid")) {
        revealInvalid(m.target);
        break;
      }
    }
    refresh();
  });

  observer.observe(panel, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["class", "style"] });
  const taskList = $("taskList");
  if (taskList) observer.observe(taskList, { childList: true });

  panel.addEventListener("input", refresh);
  panel.addEventListener("change", refresh);
  document.addEventListener("click", () => setTimeout(refresh, 0));
  // Values set programmatically (e.g. after async loads) fire no events.
  setInterval(refresh, 1500);

  panel.dataset.mode = currentMode();
  showTab(activeTab[panel.dataset.mode]);
  refresh();
})();
