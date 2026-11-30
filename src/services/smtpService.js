import nodemailer from 'nodemailer';
import { decryptSecret } from '../utils/crypto.js';
import { extractEmailAddress, extractDomain, sanitizeEmailHeader } from '../utils/security.js';
import { SmtpProvider } from '../models/SmtpProvider.js';

export const PROVIDER_PRESETS = {
  gmail: { host: 'smtp.gmail.com', port: 465, encryption: 'tls', recommendedSpfInclude: '_spf.google.com' },
  outlook: { host: 'smtp-mail.outlook.com', port: 587, encryption: 'starttls', recommendedSpfInclude: 'spf.protection.outlook.com' },
  custom: { host: '', port: 587, encryption: 'starttls', recommendedSpfInclude: '' },
  external: { host: '', port: 587, encryption: 'starttls', recommendedSpfInclude: '' },
  self_hosted: { host: '', port: 587, encryption: 'starttls', recommendedSpfInclude: 'a mx' },
};

export function todayKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

export function monthKey(date = new Date()) {
  return date.toISOString().slice(0, 7);
}

export async function resetProviderCountersIfNeeded(provider) {
  const today = todayKey();
  const month = monthKey();
  const updates = {};
  if (provider.lastDailyReset !== today) {
    updates.dailySent = 0;
    updates.lastDailyReset = today;
    provider.dailySent = 0;
    provider.lastDailyReset = today;
  }
  if (provider.lastMonthlyReset !== month) {
    updates.monthlySent = 0;
    updates.lastMonthlyReset = month;
    provider.monthlySent = 0;
    provider.lastMonthlyReset = month;
  }
  if (Object.keys(updates).length > 0) {
    await SmtpProvider.updateOne({ _id: provider._id }, { $set: updates });
  }
  return provider;
}

export function getProviderQuotaStatus(provider, alertThresholds = [70, 85, 95]) {
  const dailyPct = provider.dailyLimit > 0 ? Math.round((provider.dailySent / provider.dailyLimit) * 100) : 100;
  const monthlyPct = provider.monthlyLimit > 0 ? Math.round((provider.monthlySent / provider.monthlyLimit) * 100) : 100;
  const maxPct = Math.max(dailyPct, monthlyPct);
  const triggeredAlerts = alertThresholds
    .filter((t) => maxPct >= t)
    .map((t) => `Usage reached ${t}% (${maxPct}%)`);

  return {
    dailySent: provider.dailySent,
    dailyLimit: provider.dailyLimit,
    dailyRemaining: Math.max(0, provider.dailyLimit - provider.dailySent),
    dailyPercent: dailyPct,
    monthlySent: provider.monthlySent,
    monthlyLimit: provider.monthlyLimit,
    monthlyRemaining: Math.max(0, provider.monthlyLimit - provider.monthlySent),
    monthlyPercent: monthlyPct,
    exhausted: provider.dailySent >= provider.dailyLimit || provider.monthlySent >= provider.monthlyLimit,
    alerts: triggeredAlerts,
  };
}

export function isSenderAuthorizedForProvider(provider, fromAddress) {
  const email = extractEmailAddress(fromAddress);
  const domain = extractDomain(email);
  if (!email || !domain) return false;
  const list = provider.authorizedSenders || [];
  if (list.length === 0) return false;

  return list.some((pattern) => {
    const p = String(pattern).trim().toLowerCase();
    if (!p) return false;
    if (p === '*') return true;
    if (p === email) return true;
    if (p.startsWith('*@')) return domain === p.slice(2);
    if (p.startsWith('@')) return domain === p.slice(1);
    return false;
  });
}

export async function createTransporterForProvider(providerDoc) {
  const provider = providerDoc.credentialsEncrypted !== undefined
    ? providerDoc
    : await SmtpProvider.findById(providerDoc._id).select('+credentialsEncrypted');

  const rawPassword = provider.credentialsEncrypted ? decryptSecret(provider.credentialsEncrypted) : '';
  const isGmail = provider.type === 'gmail' || String(provider.host || '').toLowerCase().includes('gmail.com');
  const password = isGmail ? rawPassword.replace(/\s+/g, '') : rawPassword;
  const secure = provider.encryption === 'tls';
  const requireTLS = provider.encryption === 'starttls';

  const transportConfig = {
    host: provider.host,
    port: provider.port,
    secure,
    requireTLS,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 20000,
    tls: {
      rejectUnauthorized: !provider.allowInsecureTlsInDev && process.env.NODE_ENV === 'production'
        ? true
        : !provider.allowInsecureTlsInDev,
    },
  };

  if (provider.username || password) {
    transportConfig.auth = {
      user: provider.username,
      pass: password,
    };
  }

  return nodemailer.createTransport(transportConfig);
}

export function classifySmtpError(err) {
  const code = Number(err?.responseCode || 0);
  const msg = String(err?.message || err?.response || 'SMTP delivery error');

  // Permanent 5xx rejections (invalid mailbox, auth error, policy block)
  const permanentCodes = [500, 501, 502, 503, 504, 530, 535, 550, 551, 552, 553, 554];
  const isBounce = [550, 551, 552, 553].includes(code) || /user unknown|no such user|mailbox unavailable|recipient rejected/i.test(msg);
  const isPermanent =
    (code >= 500 && code < 600 && !/try again|rate limit|temporarily/i.test(msg)) ||
    permanentCodes.includes(code) ||
    err?.code === 'EAUTH';

  return {
    isPermanent,
    isBounce,
    responseCode: code || null,
    message: msg,
  };
}

export async function testProviderConnection(providerDoc) {
  const provider = await SmtpProvider.findById(providerDoc._id).select('+credentialsEncrypted');
  if (!provider) throw new Error('Provider not found');

  const transporter = await createTransporterForProvider(provider);
  try {
    await transporter.verify();
    provider.connectionStatus = 'healthy';
    provider.lastTestedAt = new Date();
    provider.lastError = '';
    await provider.save();
    return { ok: true, status: 'healthy', message: 'SMTP connection verified successfully' };
  } catch (err) {
    provider.connectionStatus = 'down';
    provider.lastTestedAt = new Date();
    provider.lastError = err.message;
    await provider.save();
    return { ok: false, status: 'down', message: err.message };
  } finally {
    transporter.close();
  }
}

export async function sendMailThroughProvider(providerDoc, mailPayload) {
  const provider = await SmtpProvider.findById(providerDoc._id).select('+credentialsEncrypted');
  if (!provider) throw new Error('Provider not found');

  const transporter = await createTransporterForProvider(provider);
  try {
    const info = await transporter.sendMail({
      from: sanitizeEmailHeader(mailPayload.from),
      to: mailPayload.to.map(sanitizeEmailHeader),
      cc: (mailPayload.cc || []).map(sanitizeEmailHeader),
      bcc: (mailPayload.bcc || []).map(sanitizeEmailHeader),
      replyTo: mailPayload.replyTo ? sanitizeEmailHeader(mailPayload.replyTo) : undefined,
      subject: sanitizeEmailHeader(mailPayload.subject),
      html: mailPayload.html || undefined,
      text: mailPayload.text || undefined,
      attachments: mailPayload.attachments || undefined,
      headers: {
        'X-VeloMail-ID': mailPayload.publicId || '',
      },
    });

    await SmtpProvider.updateOne(
      { _id: provider._id },
      { $set: { connectionStatus: 'healthy', lastError: '' } }
    );

    return {
      messageId: info.messageId || '',
      response: info.response || '250 OK',
      accepted: info.accepted || [],
      rejected: info.rejected || [],
    };
  } catch (err) {
    const classified = classifySmtpError(err);
    if (!classified.isPermanent) {
      await SmtpProvider.updateOne(
        { _id: provider._id },
        { $set: { connectionStatus: 'degraded', lastError: classified.message } }
      );
    }
    throw Object.assign(new Error(classified.message), { smtpClassification: classified });
  } finally {
    transporter.close();
  }
}
