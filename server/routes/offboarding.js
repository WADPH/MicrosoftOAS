const express = require("express");
const { getTenantKeysFromEnv, normalizeTenantKey } = require("../services/tenantConfig");
const { listUsers, deleteUserById, getUserByEmail } = require("../services/graph");
const { getProvider: getInventoryProvider, getProviderLabel: getInventoryProviderLabel, getService: getInventoryService } = require("../services/inventory.service");
const { assetLabel, normalizeInventoryAssets } = require("../services/inventoryAsset");
const { toClientStatus } = require("../services/inventoryHttp");
const { addTask, getTasksByType, getTaskById, updateTaskById } = require("../services/taskStore");
const { sendLicenseCancellationMail, getLicenseRequestRecipients } = require("../services/mail");
const { buildOffboardingTaskPayload } = require("../services/offboardingPayload");
const { seedDefaultReminders } = require("../services/reminderWorker");
const { createLogCollector } = require("../services/executionLog");

const router = express.Router();

function normalizeIdentity(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function domainFromEmail(email) {
  const raw = String(email || "").trim().toLowerCase();
  const at = raw.indexOf("@");
  if (at < 0) return "";
  return raw.slice(at + 1);
}

function localFromEmail(email) {
  const raw = String(email || "").trim().toLowerCase();
  const at = raw.indexOf("@");
  if (at < 0) return raw;
  return raw.slice(0, at);
}

function matchRelatedAccount(referenceEmail, account) {
  const upn = String(account.userPrincipalName || account.mail || "").toLowerCase();
  const mail = String(account.mail || "").toLowerCase();
  const refEmail = String(referenceEmail || "").toLowerCase();
  const refLocal = localFromEmail(refEmail);
  const refDomain = domainFromEmail(refEmail);
  const refIdentity = normalizeIdentity(refLocal);
  const extDomainMarker = normalizeIdentity(refDomain.replace(/\./g, "-"));
  const upnIdentity = normalizeIdentity(upn);

  if (!upn) return false;
  if (upn === refEmail || mail === refEmail) return true;
  if (upn.startsWith(`${refLocal}@`)) return true;
  if (upnIdentity.startsWith(refIdentity) && upn.includes("#ext#")) return true;
  if (upnIdentity.includes(`${refIdentity}${extDomainMarker}`) && upn.includes("#ext#")) return true;
  return false;
}

function dedupeAccounts(rows) {
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    const key = `${row.tenant}:${String(row.userPrincipalName || "").toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}

router.get("/meta", (req, res) => {
  const recipients = getLicenseRequestRecipients();
  return res.json({
    ok: true,
    tenants: getTenantKeysFromEnv(),
    inventoryProvider: getInventoryProvider(),
    licenseCancelDefaults: {
      to: recipients.to,
      cc: recipients.cc
    }
  });
});

router.get("/tasks", (req, res) => {
  const tasks = getTasksByType("offboarding");
  return res.json({ ok: true, tasks });
});

router.post("/tasks", (req, res) => {
  const payload = req.body || {};
  const offboarding = buildOffboardingTaskPayload(payload);
  if (!offboarding.tenant) {
    return res.status(400).json({ ok: false, error: "tenant is required" });
  }
  if (!offboarding.email) {
    return res.status(400).json({ ok: false, error: "user/email is required" });
  }
  if (offboarding.sendLicenseCancelEmail && (!Array.isArray(offboarding.licenseCancelMail?.to) || offboarding.licenseCancelMail.to.length === 0)) {
    return res.status(400).json({ ok: false, error: "Email To is required when license cancellation email is enabled" });
  }

  const note = String(payload.note || "").trim();
  const startDate = String(payload.startDate || "").trim();

  if (payload.taskId) {
    const existing = getTaskById(String(payload.taskId));
    if (!existing) {
      return res.status(404).json({ ok: false, error: "Offboarding task not found" });
    }
    const updated = updateTaskById(existing.id, {
      taskType: "offboarding",
      status: existing.status === "done" ? "done" : "pending",
      fullName: String(offboarding.user?.displayName || offboarding.email || existing.fullName || ""),
      company: offboarding.company || existing.company || "",
      email: offboarding.email,
      note,
      ...(startDate ? { startDate } : {}),
      offboarding
    });
    if (startDate) {
      seedDefaultReminders(updated);
    }
    return res.json({ ok: true, task: updated });
  }

  const created = addTask(
    {
      taskType: "offboarding",
      status: "pending",
      fullName: String(offboarding.user?.displayName || offboarding.email || ""),
      company: offboarding.company || "",
      email: offboarding.email,
      // Fall back to "now" only as a technical placeholder when no real date was
      // provided - never treat that fallback as a genuine target date for reminders.
      startDate: startDate || new Date().toISOString(),
      note,
      offboarding
    },
    { skipDuplicate: true }
  );
  if (startDate) {
    seedDefaultReminders(created.task);
  }

  return res.status(201).json({ ok: true, task: created.task });
});

router.get("/users", async (req, res) => {
  try {
    const tenant = normalizeTenantKey(req.query.tenant || "");
    const search = String(req.query.search || "").trim();
    if (!tenant) {
      return res.status(400).json({ ok: false, error: "tenant is required" });
    }

    const users = await listUsers(search, 200, tenant, { excludeGuests: false, excludeDisabled: true });
    const rows = users
      .map((user) => ({
        id: String(user.id || ""),
        tenant,
        displayName: String(user.displayName || "").trim(),
        mail: String(user.mail || user.userPrincipalName || "").trim(),
        userPrincipalName: String(user.userPrincipalName || "").trim(),
        userType: String(user.userType || "").trim(),
        accountEnabled: user.accountEnabled !== false
      }))
      .filter((user) => {
        const identity = String(user.userPrincipalName || user.mail || "").toLowerCase();
        const displayName = String(user.displayName || "").toLowerCase();
        if (identity.includes("#ext#")) return false;
        if (displayName.includes("service account")) return false;
        if (/^(svc[-_.]|service[-_.])/.test(identity)) return false;
        return true;
      });

    return res.json({ ok: true, users: rows });
  } catch (error) {
    const status = Number(error.status || 500);
    return res.status(status).json({ ok: false, error: error.message || "Failed to load users" });
  }
});

router.get("/accounts", async (req, res) => {
  try {
    const tenant = normalizeTenantKey(req.query.tenant || "");
    const email = String(req.query.email || "").trim().toLowerCase();
    if (!tenant || !email) {
      return res.status(400).json({ ok: false, error: "tenant and email are required" });
    }

    const tenants = getTenantKeysFromEnv();
    const related = [];
    const local = localFromEmail(email);
    const seedQueries = [...new Set([local, email, local.split(".")[0]].filter(Boolean))];

    for (const t of tenants) {
      for (const query of seedQueries) {
        const users = await listUsers(query, 250, t, { excludeGuests: false, excludeDisabled: false });
        for (const user of users) {
          const candidate = {
            id: String(user.id || ""),
            tenant: t,
            displayName: String(user.displayName || "").trim(),
            mail: String(user.mail || "").trim(),
            userPrincipalName: String(user.userPrincipalName || "").trim(),
            userType: String(user.userType || "").trim(),
            accountEnabled: user.accountEnabled !== false
          };
          if (matchRelatedAccount(email, candidate)) {
            related.push(candidate);
          }
        }
      }
    }

    const sorted = dedupeAccounts(related).sort((a, b) => {
      if (a.tenant !== b.tenant) return a.tenant.localeCompare(b.tenant);
      return String(a.userPrincipalName || "").localeCompare(String(b.userPrincipalName || ""), undefined, { sensitivity: "base" });
    });

    return res.json({ ok: true, accounts: sorted });
  } catch (error) {
    const status = Number(error.status || 500);
    return res.status(status).json({ ok: false, error: error.message || "Failed to load related accounts" });
  }
});

// What the leaver holds in the inventory system. Snipe-IT: assets to pick for check-in.
// AMS: assets (phones too) and accessories, all of which check-in-all takes back.
router.get("/inventory-assets", async (req, res) => {
  const provider = getInventoryProvider();
  try {
    if (!provider) {
      return res.json({ ok: true, enabled: false, provider: "", assets: [], accessories: [] });
    }

    const email = String(req.query.email || "").trim().toLowerCase();
    if (!email) {
      return res.status(400).json({ ok: false, error: "email is required" });
    }

    if (provider === "ams") {
      const held = await getInventoryService("ams").getHeldItems(email);
      return res.json({
        ok: true,
        enabled: true,
        provider,
        personFound: Boolean(held.person),
        assets: held.assets,
        accessories: held.accessories
      });
    }

    const assets = await getInventoryService("snipeit").getAssignedAssetsByEmail(email);
    return res.json({ ok: true, enabled: true, provider, assets, accessories: [] });
  } catch (error) {
    return res
      .status(toClientStatus(error))
      .json({ ok: false, error: error.message || `Failed to load ${getInventoryProviderLabel(provider)} assets` });
  }
});

/** Snipe-IT: checks in each picked asset. */
async function checkinSnipeitAssets(assets, email, results) {
  const service = getInventoryService("snipeit");
  for (const asset of assets) {
    const tag = assetLabel(asset);
    console.log(`[offboarding] Attempting to checkin asset ${tag} for user ${email}`);
    try {
      await service.checkinAsset(asset.id);
      console.log(`[offboarding] Successfully checked in asset ${tag}`);
      results.push({ provider: "snipeit", id: asset.id, asset_tag: tag, status: "checked_in" });
    } catch (error) {
      console.error(`[offboarding] Failed to checkin asset ${tag}: ${error.message || "checkin failed"}`);
      results.push({ provider: "snipeit", id: asset.id, asset_tag: tag, status: "failed", error: error.message || "checkin failed" });
    }
  }
}

/** AMS: takes back everything the person holds, assets to "In storage". */
async function checkinAllAms(email, performedBy, results) {
  const service = getInventoryService("ams");
  console.log(`[offboarding] Attempting AMS check-in of everything ${email} holds (status ${service.CHECKIN_STATUS})`);
  try {
    const result = await service.checkinAll(email, { performedBy });
    if (!result.found) {
      console.warn(`[offboarding] ${email} is not in AMS; nothing to check in`);
      results.push({ provider: "ams", status: "not_found" });
      return;
    }
    console.log(
      `[offboarding] AMS checked in ${result.checkedIn} asset(s) and returned ${result.accessoriesReturned} accessory piece(s) for ${email}`
    );
    results.push({
      provider: "ams",
      status: "checked_in",
      checkedIn: result.checkedIn,
      accessoriesReturned: result.accessoriesReturned
    });
    for (const row of result.skipped) {
      console.error(`[offboarding] AMS could not check in ${row.asset}: ${row.reason}`);
      results.push({ provider: "ams", asset_tag: row.asset, status: "failed", error: row.reason });
    }
  } catch (error) {
    console.error(`[offboarding] AMS check-in failed for ${email}: ${error.message || "checkin failed"}`);
    results.push({ provider: "ams", status: "failed", error: error.message || "checkin failed" });
  }
}

router.post("/execute", async (req, res) => {
  const payload = req.body || {};
  const offboarding = buildOffboardingTaskPayload(payload);
  const tenant = offboarding.tenant;
  const email = offboarding.email;
  const deleteUser = offboarding.deleteUser;
  const sendLicenseCancelEmail = offboarding.sendLicenseCancelEmail;
  const accountsToDelete = offboarding.accountsToDelete;
  const assetsToCheckin = offboarding.assetsToCheckin;

  if (!tenant) {
    return res.status(400).json({ ok: false, error: "tenant is required" });
  }
  if (!email) {
    return res.status(400).json({ ok: false, error: "user/email is required" });
  }
  if (deleteUser && accountsToDelete.length === 0) {
    return res.status(400).json({ ok: false, error: "At least one account must be selected for deletion" });
  }
  if (sendLicenseCancelEmail) {
    if (!tenant) {
      return res.status(400).json({ ok: false, error: "Tenant must be defined for license cancellation email" });
    }
    if (!Array.isArray(offboarding.licenseCancelMail?.to) || offboarding.licenseCancelMail.to.length === 0) {
      return res.status(400).json({ ok: false, error: "Email To is required when license cancellation email is enabled" });
    }
  }

  const steps = {
    email: [],
    inventory: [],
    entra: []
  };
  let task = null;
  const initiatedBy = String(req.user?.email || "unknown admin").trim();

  const logCollector = createLogCollector();
  logCollector.startCapture();

  try {
    if (payload.taskId) {
      task = getTaskById(String(payload.taskId));
      if (!task) {
        logCollector.stopCapture();
        return res.status(404).json({ ok: false, error: "Offboarding task not found" });
      }
      task = updateTaskById(task.id, {
        status: "processing",
        fullName: String(offboarding.user?.displayName || email || task.fullName || ""),
        company: offboarding.company || task.company || "",
        email,
        offboarding
      });
    } else {
      const created = addTask({
        taskType: "offboarding",
        status: "processing",
        fullName: String(offboarding.user?.displayName || email || ""),
        company: offboarding.company || "",
        email,
        startDate: new Date().toISOString(),
        offboarding
      }, { skipDuplicate: true });
      task = created.task;
    }

    console.log(`[offboarding] Started by ${initiatedBy} for ${email} (tenant=${tenant})`);
    if (sendLicenseCancelEmail) {
      console.log(`[offboarding] Attempting to send license cancellation email for tenant ${tenant}`);
      try {
        await sendLicenseCancellationMail(offboarding);
        console.log("[offboarding] Successfully sent license cancellation email");
        steps.email.push({ status: "sent" });
      } catch (error) {
        console.error(`[offboarding] Failed to send license cancellation email: ${error.message || "send failed"}`);
        steps.email.push({ status: "failed", error: error.message || "send failed" });
      }
    } else {
      steps.email.push({ status: "skipped" });
    }

    // Before the accounts are deleted, while the inventory system still matches the person
    const inventoryProvider = getInventoryProvider();
    if (inventoryProvider === "snipeit") {
      const picked = normalizeInventoryAssets(assetsToCheckin, "snipeit").filter((asset) => asset.provider === "snipeit");
      if (picked.length > 0) await checkinSnipeitAssets(picked, email, steps.inventory);
    } else if (inventoryProvider === "ams") {
      // AMS takes back everything at once; safe to repeat (a person who holds nothing gets zeros)
      await checkinAllAms(email, initiatedBy, steps.inventory);
    }

    if (deleteUser) {
      for (const row of accountsToDelete) {
        const account = typeof row === "string" ? { userPrincipalName: row, tenant } : row || {};
        const accountTenant = normalizeTenantKey(account.tenant || tenant);
        const accountId = String(account.id || "").trim();
        const accountUpn = String(account.userPrincipalName || account.mail || "").trim();

        if (!accountTenant || (!accountId && !accountUpn)) {
          console.error(`[offboarding] Failed to delete user ${accountUpn || "unknown"} in tenant ${accountTenant || tenant}: invalid account payload`);
          steps.entra.push({ tenant: accountTenant || tenant, user: accountUpn || "unknown", status: "failed", error: "invalid account payload" });
          continue;
        }

        console.log(`[offboarding] Attempting to delete user ${accountUpn || accountId} in tenant ${accountTenant}`);
        try {
          await deleteUserById(accountId || accountUpn, accountTenant);
          console.log(`[offboarding] Successfully deleted user ${accountUpn || accountId} in tenant ${accountTenant}`);
          steps.entra.push({ tenant: accountTenant, user: accountUpn || accountId, status: "deleted" });
        } catch (error) {
          const status = Number(error.status || 0);
          if (status === 404 && accountUpn) {
            console.warn(`[offboarding] Delete by id failed with 404 for ${accountUpn} in ${accountTenant}. Trying UPN lookup fallback.`);
            try {
              const existing = await getUserByEmail(accountUpn, accountTenant);
              if (!existing?.id) {
                console.warn(`[offboarding] User ${accountUpn} not found in tenant ${accountTenant}; treating as already deleted`);
                steps.entra.push({ tenant: accountTenant, user: accountUpn, status: "already_deleted" });
                continue;
              }
              await deleteUserById(String(existing.id), accountTenant);
              console.log(`[offboarding] Successfully deleted user ${accountUpn} in tenant ${accountTenant} via fallback id=${existing.id}`);
              steps.entra.push({ tenant: accountTenant, user: accountUpn, status: "deleted" });
              continue;
            } catch (fallbackError) {
              const fallbackStatus = Number(fallbackError.status || 0);
              if (fallbackStatus === 404) {
                console.warn(`[offboarding] User ${accountUpn} not found in tenant ${accountTenant} after fallback; treating as already deleted`);
                steps.entra.push({ tenant: accountTenant, user: accountUpn, status: "already_deleted" });
                continue;
              }
              console.error(
                `[offboarding] Failed to delete user ${accountUpn || accountId} in tenant ${accountTenant} after fallback: ${fallbackError.message || "delete failed"}`
              );
              steps.entra.push({
                tenant: accountTenant,
                user: accountUpn || accountId,
                status: "failed",
                error: fallbackError.message || "delete failed"
              });
              continue;
            }
          }
          console.error(`[offboarding] Failed to delete user ${accountUpn || accountId} in tenant ${accountTenant}: ${error.message || "delete failed"}`);
          steps.entra.push({ tenant: accountTenant, user: accountUpn || accountId, status: "failed", error: error.message || "delete failed" });
        }
      }
    }

    const hasErrors =
      (steps.email || []).some((x) => x.status === "failed") ||
      (steps.entra || []).some((x) => x.status === "failed") ||
      (steps.inventory || []).some((x) => x.status === "failed");
    if (hasErrors) {
      console.warn("[offboarding] Offboarding task completed with errors");
      task = updateTaskById(task.id, { status: "error", offboarding, errorMessage: "Offboarding completed with partial errors", executionLogs: logCollector.logs });
    } else {
      console.log("[offboarding] Offboarding task completed");
      task = updateTaskById(task.id, { status: "done", offboarding, errorMessage: "", executionLogs: logCollector.logs });
    }

    logCollector.stopCapture();
    return res.json({ ok: true, steps, task });
  } catch (error) {
    console.error(`[offboarding] Offboarding task completed with errors: ${error.message || "unknown error"}`);
    if (task?.id) {
      try {
        updateTaskById(String(task.id), { status: "error", errorMessage: error.message || "Offboarding execution failed", executionLogs: logCollector.logs });
      } catch {
        // ignore
      }
    }
    logCollector.stopCapture();
    return res.status(500).json({ ok: false, error: error.message || "Offboarding execution failed", steps });
  }
});

module.exports = router;
