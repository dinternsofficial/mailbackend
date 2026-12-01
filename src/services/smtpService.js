import nodemailer from 'nodemailer';
import { decryptSecret } from '../utils/crypto.js';
import { extractEmailAddress, extractDomain, sanitizeEmailHeader } from '../utils/security.js';
import { SmtpProvider } from '../models/SmtpProvider.js';

export const PROVIDER_PRESETS = {
  gmail: { host: 'smtp.gmail.com', port: 465, encryption: 'tls', recommendedSpfInclude: '_spf.google.com' },
  outlook: { host: 'smtp-mail.outlook.com', port: 587, encryption: 'starttls', recommendedSpfInclude: 'spf.protection.outlook.com' },
  brevo_api: { host: 'https://api.brevo.com/v3/smtp/email', port: 443, encryption: 'tls', recommendedSpfInclude: 'spf.brevo.com' },
  resend_api: { host: 'https://api.resend.com/emails', port: 443, encryption: 'tls', recommendedSpfInclude: 'amazonses.com' },
  http_relay: { host: 'https://script.google.com/macros/s/YOUR_DEPLOY_ID/exec', port: 443, encryption: 'tls', recommendedSpfInclude: '' },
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

function parseDisplayAndEmail(fromStr) {
  const cleaned = sanitizeEmailHeader(fromStr);
  const match = cleaned.match(/^(.*?)<([^>]+)>$/);
  if (match) {
    return {
      name: match[1].trim().replace(/^"|"$/g, ''),
      email: match[2].trim().toLowerCase(),
    };
  }
  return { name: '', email: cleaned.toLowerCase() };
}

export async function sendViaBrevoHttpApi(apiKey, mailPayload) {
  const sender = parseDisplayAndEmail(mailPayload.from);
  const body = {
    sender: sender.name ? { name: sender.name, email: sender.email } : { email: sender.email },
    to: (mailPayload.to || []).map((addr) => ({ email: extractEmailAddress(addr) })),
    subject: sanitizeEmailHeader(mailPayload.subject),
    ...(mailPayload.html ? { htmlContent: mailPayload.html } : {}),
    ...(mailPayload.text ? { textContent: mailPayload.text } : {}),
    ...(mailPayload.replyTo ? { replyTo: { email: extractEmailAddress(mailPayload.replyTo) } } : {}),
  };

  if (mailPayload.cc?.length) {
    body.cc = mailPayload.cc.map((addr) => ({ email: extractEmailAddress(addr) }));
  }
  if (mailPayload.bcc?.length) {
    body.bcc = mailPayload.bcc.map((addr) => ({ email: extractEmailAddress(addr) }));
  }
  if (mailPayload.attachments?.length) {
    body.attachment = mailPayload.attachments.map((att) => ({
      name: att.filename,
      content: Buffer.isBuffer(att.content)
        ? att.content.toString('base64')
        : Buffer.from(att.content || '').toString('base64'),
    }));
  }

  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'api-key': apiKey,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const isPermanent = [400, 401, 403, 404].includes(res.status);
    const err = new Error(data.message || `Brevo API error (${res.status})`);
    err.smtpClassification = {
      isPermanent,
      isBounce: false,
      responseCode: res.status,
      message: err.message,
    };
    throw err;
  }

  return {
    messageId: data.messageId || `brevo_${Date.now()}`,
    response: '201 Accepted via Brevo HTTP API',
    accepted: mailPayload.to,
    rejected: [],
  };
}

export async function sendViaResendHttpApi(apiKey, mailPayload) {
  const body = {
    from: sanitizeEmailHeader(mailPayload.from),
    to: (mailPayload.to || []).map(sanitizeEmailHeader),
    subject: sanitizeEmailHeader(mailPayload.subject),
    ...(mailPayload.html ? { html: mailPayload.html } : {}),
    ...(mailPayload.text ? { text: mailPayload.text } : {}),
    ...(mailPayload.replyTo ? { reply_to: sanitizeEmailHeader(mailPayload.replyTo) } : {}),
    ...(mailPayload.cc?.length ? { cc: mailPayload.cc.map(sanitizeEmailHeader) } : {}),
    ...(mailPayload.bcc?.length ? { bcc: mailPayload.bcc.map(sanitizeEmailHeader) } : {}),
    ...(mailPayload.attachments?.length
      ? {
          attachments: mailPayload.attachments.map((att) => ({
            filename: att.filename,
            content: Buffer.isBuffer(att.content)
              ? att.content.toString('base64')
              : Buffer.from(att.content || '').toString('base64'),
          })),
        }
      : {}),
  };

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const isPermanent = [400, 401, 403, 422].includes(res.status);
    const err = new Error(data.message || `Resend API error (${res.status})`);
    err.smtpClassification = {
      isPermanent,
      isBounce: false,
      responseCode: res.status,
      message: err.message,
    };
    throw err;
  }

  return {
    messageId: data.id || `resend_${Date.now()}`,
    response: '200 Accepted via Resend HTTP API',
    accepted: mailPayload.to,
    rejected: [],
  };
}

export async function sendViaHttpRelay(relayUrl, token, mailPayload) {
  let parsed;
  try {
    parsed = new URL(relayUrl);
  } catch {
    throw new Error('Invalid HTTPS relay URL');
  }
  if (!['https:', 'http:'].includes(parsed.protocol)) {
    throw new Error('HTTP relay must use https://');
  }

  const body = {
    token,
    publicId: mailPayload.publicId,
    from: sanitizeEmailHeader(mailPayload.from),
    to: (mailPayload.to || []).map(sanitizeEmailHeader),
    cc: (mailPayload.cc || []).map(sanitizeEmailHeader),
    bcc: (mailPayload.bcc || []).map(sanitizeEmailHeader),
    replyTo: mailPayload.replyTo ? sanitizeEmailHeader(mailPayload.replyTo) : undefined,
    subject: sanitizeEmailHeader(mailPayload.subject),
    html: mailPayload.html || '',
    text: mailPayload.text || '',
    attachments: (mailPayload.attachments || []).map((att) => ({
      filename: att.filename,
      contentType: att.contentType,
      contentBase64: Buffer.isBuffer(att.content)
        ? att.content.toString('base64')
        : Buffer.from(att.content || '').toString('base64'),
    })),
  };

  const res = await fetch(parsed.toString(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });

  const rawText = await res.text().catch(() => '');
  let data = {};
  try {
    data = JSON.parse(rawText);
  } catch {
    data = { message: rawText };
  }

  if (!res.ok || data.success === false) {
    const err = new Error(data.error || data.message || `HTTP Relay error (${res.status})`);
    err.smtpClassification = {
      isPermanent: [400, 401, 403].includes(res.status),
      isBounce: false,
      responseCode: res.status,
      message: err.message,
    };
    throw err;
  }

  return {
    messageId: data.messageId || `relay_${Date.now()}`,
    response: '200 Accepted via HTTPS Relay',
    accepted: mailPayload.to,
    rejected: [],
  };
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
    family: 4,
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
  if (err?.smtpClassification) return err.smtpClassification;
  const code = Number(err?.responseCode || 0);
  const msg = String(err?.message || err?.response || 'SMTP delivery error');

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

  if (provider.type === 'brevo_api') {
    const apiKey = provider.credentialsEncrypted ? decryptSecret(provider.credentialsEncrypted) : '';
    try {
      const res = await fetch('https://api.brevo.com/v3/account', {
        headers: { 'api-key': apiKey, Accept: 'application/json' },
        signal: AbortSignal.timeout(10000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || `Brevo returned HTTP ${res.status}`);
      provider.connectionStatus = 'healthy';
      provider.lastTestedAt = new Date();
      provider.lastError = '';
      await provider.save();
      return { ok: true, status: 'healthy', message: `Brevo HTTP API connected (${data.email || 'OK'})` };
    } catch (err) {
      provider.connectionStatus = 'down';
      provider.lastTestedAt = new Date();
      provider.lastError = err.message;
      await provider.save();
      return { ok: false, status: 'down', message: err.message };
    }
  }

  if (provider.type === 'resend_api') {
    const apiKey = provider.credentialsEncrypted ? decryptSecret(provider.credentialsEncrypted) : '';
    try {
      const res = await fetch('https://api.resend.com/domains', {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(10000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || `Resend returned HTTP ${res.status}`);
      provider.connectionStatus = 'healthy';
      provider.lastTestedAt = new Date();
      provider.lastError = '';
      await provider.save();
      return { ok: true, status: 'healthy', message: 'Resend HTTP API connected' };
    } catch (err) {
      provider.connectionStatus = 'down';
      provider.lastTestedAt = new Date();
      provider.lastError = err.message;
      await provider.save();
      return { ok: false, status: 'down', message: err.message };
    }
  }

  if (provider.type === 'http_relay') {
    try {
      const parsed = new URL(provider.host);
      if (!['https:', 'http:'].includes(parsed.protocol)) {
        throw new Error('Relay URL must start with https://');
      }
      const token = provider.credentialsEncrypted ? decryptSecret(provider.credentialsEncrypted) : '';
      const res = await fetch(parsed.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'ping', token }),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) throw new Error(`HTTP Relay returned ${res.status}`);
      provider.connectionStatus = 'healthy';
      provider.lastTestedAt = new Date();
      provider.lastError = '';
      await provider.save();
      return { ok: true, status: 'healthy', message: 'HTTPS Mail Relay reachable' };
    } catch (err) {
      provider.connectionStatus = 'down';
      provider.lastTestedAt = new Date();
      provider.lastError = err.message;
      await provider.save();
      return { ok: false, status: 'down', message: err.message };
    }
  }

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

  if (provider.type === 'brevo_api') {
    const apiKey = provider.credentialsEncrypted ? decryptSecret(provider.credentialsEncrypted) : '';
    try {
      const result = await sendViaBrevoHttpApi(apiKey, mailPayload);
      await SmtpProvider.updateOne(
        { _id: provider._id },
        { $set: { connectionStatus: 'healthy', lastError: '' } }
      );
      return result;
    } catch (err) {
      const classified = classifySmtpError(err);
      if (!classified.isPermanent) {
        await SmtpProvider.updateOne(
          { _id: provider._id },
          { $set: { connectionStatus: 'degraded', lastError: classified.message } }
        );
      }
      throw Object.assign(new Error(classified.message), { smtpClassification: classified });
    }
  }

  if (provider.type === 'resend_api') {
    const apiKey = provider.credentialsEncrypted ? decryptSecret(provider.credentialsEncrypted) : '';
    try {
      const result = await sendViaResendHttpApi(apiKey, mailPayload);
      await SmtpProvider.updateOne(
        { _id: provider._id },
        { $set: { connectionStatus: 'healthy', lastError: '' } }
      );
      return result;
    } catch (err) {
      const classified = classifySmtpError(err);
      if (!classified.isPermanent) {
        await SmtpProvider.updateOne(
          { _id: provider._id },
          { $set: { connectionStatus: 'degraded', lastError: classified.message } }
        );
      }
      throw Object.assign(new Error(classified.message), { smtpClassification: classified });
    }
  }

  if (provider.type === 'http_relay') {
    const token = provider.credentialsEncrypted ? decryptSecret(provider.credentialsEncrypted) : '';
    try {
      const result = await sendViaHttpRelay(provider.host, token, mailPayload);
      await SmtpProvider.updateOne(
        { _id: provider._id },
        { $set: { connectionStatus: 'healthy', lastError: '' } }
      );
      return result;
    } catch (err) {
      const classified = classifySmtpError(err);
      if (!classified.isPermanent) {
        await SmtpProvider.updateOne(
          { _id: provider._id },
          { $set: { connectionStatus: 'degraded', lastError: classified.message } }
        );
      }
      throw Object.assign(new Error(classified.message), { smtpClassification: classified });
    }
  }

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
