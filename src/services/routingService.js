import { Domain } from '../models/Domain.js';
import { SmtpProvider } from '../models/SmtpProvider.js';
import { SuppressionList } from '../models/SuppressionList.js';
import { getPlatformSettings } from './platformService.js';
import {
  isSenderAuthorizedForProvider,
  resetProviderCountersIfNeeded,
} from './smtpService.js';
import { getPlatformDailyMonthlyUsage, getUserUsageSummary } from './usageService.js';
import { extractDomain, extractEmailAddress } from '../utils/security.js';

export async function validateSenderAndDomain({ user, from, apiKey }) {
  const fromEmail = extractEmailAddress(from);
  const fromDomain = extractDomain(fromEmail);
  if (!fromEmail || !fromDomain) {
    const err = new Error('Invalid sender email address');
    err.statusCode = 400;
    throw err;
  }

  // API key domain restriction check
  if (apiKey?.allowedDomains?.length > 0) {
    const allowed = apiKey.allowedDomains.map((d) => d.toLowerCase());
    if (!allowed.includes(fromDomain)) {
      const err = new Error(`API key is restricted to domains: ${allowed.join(', ')}`);
      err.statusCode = 403;
      throw err;
    }
  }

  // Verified domain ownership check
  const domain = await Domain.findOne({ userId: user._id, domain: fromDomain });
  if (!domain || domain.status !== 'verified') {
    const err = new Error(`Sender domain "${fromDomain}" is not verified for your account`);
    err.statusCode = 403;
    throw err;
  }

  return { fromEmail, fromDomain, domain };
}

export async function filterSuppressedRecipients(userId, recipients) {
  const normalized = recipients.map((r) => extractEmailAddress(r)).filter(Boolean);
  const suppressedDocs = await SuppressionList.find({
    userId,
    email: { $in: normalized },
  }).lean();
  const suppressedSet = new Set(suppressedDocs.map((s) => s.email));

  return {
    allowed: normalized.filter((e) => !suppressedSet.has(e)),
    suppressed: normalized.filter((e) => suppressedSet.has(e)),
  };
}

export async function checkQuotasBeforeEnqueue(user, recipientCount = 1) {
  const settings = await getPlatformSettings();
  const userUsage = await getUserUsageSummary(user);

  if (userUsage.dailyUsed + recipientCount > userUsage.dailyLimit) {
    const err = new Error(`Daily sending quota exceeded (${userUsage.dailyUsed}/${userUsage.dailyLimit})`);
    err.statusCode = 429;
    throw err;
  }
  if (userUsage.monthlyUsed + recipientCount > userUsage.monthlyLimit) {
    const err = new Error(`Monthly sending quota exceeded (${userUsage.monthlyUsed}/${userUsage.monthlyLimit})`);
    err.statusCode = 429;
    throw err;
  }

  const platformUsage = await getPlatformDailyMonthlyUsage();
  if (platformUsage.dailySent + recipientCount > settings.globalDailyLimit) {
    const err = new Error('Platform daily sending limit reached');
    err.statusCode = 429;
    throw err;
  }
  if (platformUsage.monthlySent + recipientCount > settings.globalMonthlyLimit) {
    const err = new Error('Platform monthly sending limit reached');
    err.statusCode = 429;
    throw err;
  }

  return { settings, userUsage };
}

function isCategoryAllowed(provider, category) {
  const allowed = (provider.allowedCategories && provider.allowedCategories.length > 0)
    ? provider.allowedCategories.map((c) => String(c).trim().toLowerCase())
    : ['*'];
  const target = String(category || 'transactional').trim().toLowerCase();
  return allowed.includes('*') || allowed.includes(target);
}

function isExactCategoryMatch(provider, category) {
  const allowed = (provider.allowedCategories || []).map((c) => String(c).trim().toLowerCase());
  const target = String(category || 'transactional').trim().toLowerCase();
  return allowed.includes(target);
}

/**
 * Intelligent provider selection:
 * 1. Considers user's own active providers first, then platform active providers.
 * 2. Strictly filters to providers whose authorizedSenders allow `fromEmail` (never bypasses restrictions).
 * 3. Filters by email `category` (`allowedCategories`), preferring providers explicitly mapped to that email type.
 * 4. Strictly checks remaining daily & monthly limits (never rotates past limits).
 * 5. Skips providers marked 'down' unless fallback is explicitly needed; orders by priority ASC.
 */
export async function selectAuthorizedProvider({
  userId,
  fromEmail,
  category = 'transactional',
  preferredProviderId = null,
  excludeProviderIds = [],
}) {
  const candidates = await SmtpProvider.find({
    isActive: true,
    _id: { $nin: excludeProviderIds },
    ...(preferredProviderId ? { _id: preferredProviderId } : {}),
    $or: [
      { scope: 'user', ownerId: userId },
      { scope: 'platform' },
    ],
  }).sort({ scope: -1, priority: 1, createdAt: 1 }); // 'user' > 'platform' lexicographically, then priority ASC

  const authorized = [];
  for (const p of candidates) {
    await resetProviderCountersIfNeeded(p);
    if (!isSenderAuthorizedForProvider(p, fromEmail)) continue;
    if (!preferredProviderId && !isCategoryAllowed(p, category)) continue;
    authorized.push(p);
  }

  if (authorized.length === 0) {
    return {
      provider: null,
      reason: 'no_authorized_provider',
      message: `No active provider is authorized for sender "${fromEmail}" and category "${category}"`,
    };
  }

  // Prefer providers explicitly configured for this email category over wildcard ('*') providers
  authorized.sort((a, b) => {
    const aExact = isExactCategoryMatch(a, category) ? 0 : 1;
    const bExact = isExactCategoryMatch(b, category) ? 0 : 1;
    if (aExact !== bExact) return aExact - bExact;
    return 0;
  });

  const withinQuota = authorized.filter(
    (p) => p.dailySent < p.dailyLimit && p.monthlySent < p.monthlyLimit
  );
  if (withinQuota.length === 0) {
    return {
      provider: null,
      reason: 'provider_quota_exhausted',
      message: 'All authorized SMTP providers have exhausted their daily or monthly free quotas',
    };
  }

  const healthy = withinQuota.filter((p) => p.connectionStatus !== 'down');
  if (healthy.length === 0) {
    return {
      provider: null,
      reason: 'providers_unavailable',
      message: 'Authorized SMTP providers are temporarily unavailable',
    };
  }

  return { provider: healthy[0], reason: 'ok' };
}
