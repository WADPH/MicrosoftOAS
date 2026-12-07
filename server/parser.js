const normalizeText = (value) => String(value || "").trim();
const { getDefaultTenantKey, normalizeTenantKey } = require("./services/tenantConfig");
const { getSettings } = require("./services/settingsService");

function normalizeCompanyKey(company) {
  return String(company || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function tokenizeAlphaNum(value) {
  return String(value || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

function normalizeCompanyCodeValue(value) {
  return String(value || "")
    .trim()
    .toUpperCase();
}

// Companies are configured in Settings (server/db/settings.json -> companies)
function buildCompanyMatchers() {
  const defaultTenant = getDefaultTenantKey();

  return getSettings().companies
    .map((company) => ({
      key: company.key,
      patterns: company.patterns.map((pattern) => String(pattern || "").trim().toLowerCase()).filter(Boolean),
      domain: String(company.domain || "").trim(),
      code: normalizeCompanyCodeValue(company.code),
      tenant: normalizeTenantKey(company.tenant || defaultTenant),
      groups: [...company.groups]
    }))
    .filter((matcher) => matcher.patterns.length > 0 || matcher.domain);
}

function findCompanyMatcherByHints({ companyCode = "", companyDomain = "", email = "" } = {}) {
  const matchers = buildCompanyMatchers();
  if (matchers.length === 0) return null;

  const normalizedCode = normalizeCompanyCodeValue(companyCode);
  if (normalizedCode) {
    const byCode = matchers.find((matcher) => normalizeCompanyCodeValue(matcher.code) === normalizedCode);
    if (byCode) return byCode;
  }

  const domainCandidate = String(companyDomain || "").trim().toLowerCase() || extractDomainFromEmail(email);
  if (domainCandidate) {
    const byDomain = pickBestMatcher(matchers, (matcher) => evaluateMatcherScoreByDomain(domainCandidate, matcher));
    if (byDomain?.matcher) return byDomain.matcher;
  }

  return null;
}

function evaluateMatcherScore(input, matcher) {
  const raw = String(input || "").trim().toLowerCase();
  const normalized = normalizeCompanyKey(raw);
  const tokens = tokenizeAlphaNum(raw);
  let best = { score: 0, reason: "no_match", pattern: "" };

  for (const rawPattern of matcher.patterns || []) {
    const pattern = String(rawPattern || "").trim().toLowerCase();
    if (!pattern) continue;
    const normalizedPattern = normalizeCompanyKey(pattern);
    if (!normalizedPattern) continue;

    if (raw === pattern) {
      return { score: 100, reason: "exact_text_pattern", pattern };
    }
    if (tokens.includes(pattern)) {
      best = best.score < 90 ? { score: 90, reason: "exact_token_pattern", pattern } : best;
      continue;
    }
    if (tokens.some((token) => token.startsWith(pattern))) {
      best = best.score < 80 ? { score: 80, reason: "token_prefix_pattern", pattern } : best;
      continue;
    }
    if (normalized.includes(normalizedPattern)) {
      const baseScore = 60 + Math.min(20, normalizedPattern.length);
      if (
        baseScore > best.score ||
        (baseScore === best.score && normalizedPattern.length > normalizeCompanyKey(best.pattern).length)
      ) {
        best = { score: baseScore, reason: "normalized_contains_pattern", pattern };
      }
    }
  }

  return best;
}

function evaluateMatcherScoreByDomain(domain, matcher) {
  const rawDomain = String(domain || "").trim().toLowerCase();
  if (!rawDomain) return { score: 0, reason: "no_domain", pattern: "" };

  const matcherDomain = String(matcher.domain || "").trim().toLowerCase();
  if (matcherDomain) {
    if (rawDomain === matcherDomain) {
      return { score: 120, reason: "exact_domain", pattern: matcherDomain };
    }
    if (rawDomain.endsWith(`.${matcherDomain}`)) {
      return { score: 110, reason: "subdomain_domain", pattern: matcherDomain };
    }
  }

  return evaluateMatcherScore(rawDomain, matcher);
}

function pickBestMatcher(matchers, scorer) {
  let chosen = null;
  for (const matcher of matchers) {
    const candidate = scorer(matcher);
    if (!chosen) {
      chosen = { matcher, ...candidate };
      continue;
    }
    const chosenPatternLen = normalizeCompanyKey(chosen.pattern).length;
    const nextPatternLen = normalizeCompanyKey(candidate.pattern).length;
    if (
      candidate.score > chosen.score ||
      (candidate.score === chosen.score && nextPatternLen > chosenPatternLen)
    ) {
      chosen = { matcher, ...candidate };
    }
  }
  return chosen && chosen.score > 0 ? chosen : null;
}

function getDefaultCompanyMatcher() {
  return buildCompanyMatchers()[0] || null;
}

function getCompanyMatcherOptions() {
  const matchers = buildCompanyMatchers();
  const seenDomains = new Set();
  const seenCodes = new Set();
  const domains = [];
  const codes = [];

  for (const matcher of matchers) {
    const domain = String(matcher.domain || "").trim();
    const code = normalizeCompanyCodeValue(matcher.code || "");
    if (domain && !seenDomains.has(domain)) {
      seenDomains.add(domain);
      domains.push(domain);
    }
    if (code && !seenCodes.has(code)) {
      seenCodes.add(code);
      codes.push(code);
    }
  }

  return { domains, codes };
}

function extractDomainFromEmail(email) {
  const raw = String(email || "").trim().toLowerCase();
  const idx = raw.lastIndexOf("@");
  if (idx < 0) return "";
  return raw.slice(idx + 1).trim();
}

function resolveTenantKeyByEmail(email) {
  const defaultTenant = getDefaultTenantKey();
  const domain = extractDomainFromEmail(email);
  if (!domain) {
    console.log(`[matcher] tenant by email="${email}" -> default=${defaultTenant} (no domain)`);
    return defaultTenant;
  }

  const matchers = buildCompanyMatchers();
  const chosen = pickBestMatcher(matchers, (matcher) => evaluateMatcherScoreByDomain(domain, matcher));
  if (chosen?.matcher?.tenant) {
    console.log(
      `[matcher] tenant by email="${email}" domain="${domain}" -> key=${chosen.matcher.key}, tenant=${chosen.matcher.tenant}, reason=${chosen.reason}, pattern=${chosen.pattern}`
    );
    return chosen.matcher.tenant;
  }
  console.log(`[matcher] tenant by email="${email}" domain="${domain}" -> default=${defaultTenant}`);
  return defaultTenant;
}

function normalizeNamePart(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ".")
    .replace(/^\.+|\.+$/g, "");
}

function splitName(fullName) {
  const clean = normalizeText(fullName).replace(/\s+/g, " ");
  const parts = clean.split(" ").filter(Boolean);

  if (parts.length === 0) return { firstName: "", lastName: "" };
  if (parts.length === 1) return { firstName: parts[0], lastName: "" };

  return {
    firstName: parts[0],
    lastName: parts.slice(1).join(" ")
  };
}

module.exports = {
  resolveTenantKeyByEmail,
  findCompanyMatcherByHints,
  getDefaultCompanyMatcher,
  getCompanyMatcherOptions,
  buildCompanyMatchers,
  normalizeNamePart,
  splitName
};
