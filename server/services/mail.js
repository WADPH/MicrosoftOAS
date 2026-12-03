const { graphRequest } = require("./graph");
const { getSettings } = require("./settingsService");

// Recipient groups from Settings (server/db/settings.json)
const RECIPIENT_SOURCES = {
  LICENSE_REQUEST: (settings) => settings.mail.licenseRequest,
  ASSETS_REQUEST: (settings) => settings.mail.assetsRequest,
  REMINDER_NOTIFICATION: (settings) => settings.reminders.notify
};

function getRecipientConfig(key) {
  // TEST_RECIPIENT (.env, debug only) redirects every mail to one address
  const testRecipient = String(process.env.TEST_RECIPIENT || "").trim();
  if (testRecipient) {
    return {
      to: [testRecipient],
      cc: []
    };
  }

  const group = RECIPIENT_SOURCES[key](getSettings());
  return { to: [...group.to], cc: [...group.cc] };
}

function getLicenseRequestRecipients() {
  return getRecipientConfig("LICENSE_REQUEST");
}

function toRecipients(addresses) {
  return addresses.map((address) => ({ emailAddress: { address } }));
}

function normalizeRecipients(value) {
  const list = Array.isArray(value) ? value : [];
  return list.map((x) => String(x || "").trim()).filter(Boolean);
}

function buildDefaultLicenseCancellationBody(companyName, tenantName) {
  const tenantLabel = companyName ? `${companyName} ${tenantName} tenant` : `${tenantName} tenant`;
  return `Hello,\n\nPlease stop the renewal of 1 Microsoft Business Premium license (Monthly) from the ${tenantLabel}.\n\nBest regards,\nIT Team`;
}

function isLegacyLicenseCancellationBody(body) {
  const text = String(body || "").trim();
  if (!text) return false;
  return /Please stop the renewal of \d+ Microsoft Business Premium(?: \(Monthly\))? license/i.test(text) &&
    /for the tenant/i.test(text);
}

async function sendMail({ subject, body, to, cc }) {
  const sender = process.env.MAIL_SENDER_UPN;
  if (!sender) throw new Error("MAIL_SENDER_UPN is not configured");

  return graphRequest("POST", `/users/${encodeURIComponent(sender)}/sendMail`, {
    message: {
      subject,
      body: {
        contentType: "Text",
        content: body
      },
      toRecipients: toRecipients(to),
      ccRecipients: toRecipients(cc)
    },
    saveToSentItems: "true"
  });
}

function buildLicenseMail(task) {
  const recipients = getRecipientConfig("LICENSE_REQUEST");
  return {
    to: normalizeRecipients(task.licenseMail?.to).length ? normalizeRecipients(task.licenseMail?.to) : recipients.to,
    cc: normalizeRecipients(task.licenseMail?.cc).length ? normalizeRecipients(task.licenseMail?.cc) : recipients.cc,
    subject: String(task.licenseMail?.subject || "License request for new employee"),
    body: String(
      task.licenseMail?.body ||
        `Hello,\nWe need 1 Microsoft Business Premium license with monthly payment on ${task.company} balance.\n\nBest regards,\nIT Team`
    )
  };
}

async function sendLicenseRequestMail(task) {
  const mail = buildLicenseMail(task);
  if (mail.to.length === 0) {
    console.warn("[mail] LICENSE_REQUEST_TO is empty, skipping email");
    return;
  }
  await sendMail({
    subject: mail.subject,
    body: mail.body,
    to: mail.to,
    cc: mail.cc
  });
}

function humanizeAssetList(assets) {
  const selected = Object.entries(assets || {})
    .filter(([, enabled]) => Boolean(enabled))
    .map(([name]) => name);

  if (selected.length === 0) return "no assets selected";
  if (selected.length === 1) return selected[0];
  if (selected.length === 2) return `${selected[0]} and ${selected[1]}`;

  return `${selected.slice(0, -1).join(", ")} and ${selected[selected.length - 1]}`;
}

function buildAssetsMail(task) {
  const recipients = getRecipientConfig("ASSETS_REQUEST");
  const assetsSentence = humanizeAssetList(task.assets || {});
  return {
    to: normalizeRecipients(task.assetsMail?.to).length ? normalizeRecipients(task.assetsMail?.to) : recipients.to,
    cc: normalizeRecipients(task.assetsMail?.cc).length ? normalizeRecipients(task.assetsMail?.cc) : recipients.cc,
    subject: String(task.assetsMail?.subject || `Assets request: ${task.fullName}`),
    body: String(task.assetsMail?.body || `Hello,\nWe need ${assetsSentence} for our new employee ${task.fullName}. From ${task.company} balance.\n\nBest regards,\nIT Team`)
  };
}

async function sendAssetsMail(task) {
  const mail = buildAssetsMail(task);
  if (mail.to.length === 0) {
    console.warn("[mail] ASSETS_REQUEST_TO is empty, skipping email");
    return;
  }
  await sendMail({
    subject: mail.subject,
    body: mail.body,
    to: mail.to,
    cc: mail.cc
  });
}

function buildLicenseCancellationMail(offboarding = {}) {
  const recipients = getLicenseRequestRecipients();
  const mail = offboarding.licenseCancelMail || {};
  const companyName = String(offboarding.company || "").trim();
  const tenantName = String(offboarding.tenant || "").trim().toUpperCase();
  const defaultBody = buildDefaultLicenseCancellationBody(companyName, tenantName);
  const providedBody = String(mail.body || "");
  const body = !providedBody || isLegacyLicenseCancellationBody(providedBody) ? defaultBody : providedBody;
  return {
    to: normalizeRecipients(mail.to).length ? normalizeRecipients(mail.to) : recipients.to,
    cc: normalizeRecipients(mail.cc).length ? normalizeRecipients(mail.cc) : recipients.cc,
    subject: String(mail.subject || `License cancel for ${tenantName}`),
    body
  };
}

async function sendLicenseCancellationMail(offboarding = {}) {
  const mail = buildLicenseCancellationMail(offboarding);
  if (mail.to.length === 0) {
    console.warn("[mail] LICENSE_REQUEST_TO is empty, skipping cancellation email");
    return;
  }
  await sendMail({
    subject: mail.subject,
    body: mail.body,
    to: mail.to,
    cc: mail.cc
  });
}

function buildReminderMail(task, reminder) {
  const recipients = getRecipientConfig("REMINDER_NOTIFICATION");
  const taskLabel = String(task.taskType || "onboarding").trim().toLowerCase() === "offboarding" ? "Offboarding" : "Onboarding";
  const daysBefore = Number(reminder?.daysBefore || 0);
  const dayLabel = daysBefore === 1 ? "1 day" : `${daysBefore} days`;
  const targetDate = String(task.startDate || "").trim();
  return {
    to: recipients.to,
    cc: recipients.cc,
    subject: `Reminder: ${task.fullName || "Employee"} — ${dayLabel} until target date`,
    body: `Hello,\n\nThis is a reminder that the ${taskLabel.toLowerCase()} task for ${task.fullName || "an employee"} (${task.company || "not specified"}) has its target date in ${dayLabel} (${targetDate}).\n\nBest regards,\nOAS`
  };
}

async function sendReminderMail(task, reminder) {
  const mail = buildReminderMail(task, reminder);
  if (mail.to.length === 0) {
    console.warn("[mail] REMINDER_NOTIFICATION_TO is empty, skipping reminder email");
    return;
  }
  await sendMail({
    subject: mail.subject,
    body: mail.body,
    to: mail.to,
    cc: mail.cc
  });
}

module.exports = {
  sendLicenseRequestMail,
  sendAssetsMail,
  sendLicenseCancellationMail,
  sendReminderMail,
  humanizeAssetList,
  buildLicenseMail,
  buildAssetsMail,
  buildLicenseCancellationMail,
  buildReminderMail,
  getLicenseRequestRecipients
};
