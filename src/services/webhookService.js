import { Webhook } from '../models/Webhook.js';
import { WebhookLog } from '../models/WebhookLog.js';
import { decryptSecret, signWebhookPayload } from '../utils/crypto.js';
import { validateWebhookUrlSSRF } from '../utils/security.js';
import { env } from '../config/env.js';

async function deliverSingleWebhook(webhookDoc, event, payload, emailId = null, maxAttempts = 3) {
  const webhook = webhookDoc.secretEncrypted
    ? webhookDoc
    : await Webhook.findById(webhookDoc._id).select('+secretEncrypted');
  if (!webhook || !webhook.isActive) return null;

  const secret = decryptSecret(webhook.secretEncrypted);
  const bodyObj = {
    id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    event,
    createdAt: new Date().toISOString(),
    data: payload,
  };
  const bodyString = JSON.stringify(bodyObj);

  let lastLog = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const started = Date.now();
    try {
      await validateWebhookUrlSSRF(webhook.url, { skipDnsLookup: env.isTest });
      const timestamp = Math.floor(Date.now() / 1000);
      const signatureHeader = signWebhookPayload(secret, timestamp, bodyString);

      const response = await fetch(webhook.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'VeloMail-Webhooks/1.0',
          'X-VeloMail-Event': event,
          'X-VeloMail-Signature': signatureHeader,
          'X-VeloMail-Timestamp': String(timestamp),
        },
        body: bodyString,
        redirect: 'manual',
        signal: AbortSignal.timeout(8000),
      });

      const responseBody = await response.text().catch(() => '');
      const durationMs = Date.now() - started;
      const success = response.status >= 200 && response.status < 300;

      lastLog = await WebhookLog.create({
        webhookId: webhook._id,
        userId: webhook.userId,
        emailId,
        event,
        requestPayload: bodyObj,
        responseStatus: response.status,
        responseBody: responseBody.slice(0, 1000),
        attempt,
        success,
        errorMessage: success ? '' : `HTTP ${response.status}`,
        durationMs,
      });

      if (success) {
        await Webhook.updateOne(
          { _id: webhook._id },
          { $set: { lastSuccessAt: new Date(), consecutiveFailures: 0 } }
        );
        return lastLog;
      }
    } catch (err) {
      const durationMs = Date.now() - started;
      lastLog = await WebhookLog.create({
        webhookId: webhook._id,
        userId: webhook.userId,
        emailId,
        event,
        requestPayload: bodyObj,
        responseStatus: null,
        responseBody: '',
        attempt,
        success: false,
        errorMessage: err.message,
        durationMs,
      });
    }

    if (attempt < maxAttempts && !env.isTest) {
      await new Promise((r) => setTimeout(r, attempt * 1000));
    }
  }

  await Webhook.updateOne(
    { _id: webhook._id },
    { $set: { lastFailureAt: new Date() }, $inc: { consecutiveFailures: 1 } }
  );
  return lastLog;
}

export async function dispatchWebhookEvent(userId, projectId, event, payload, emailId = null) {
  const query = {
    userId,
    isActive: true,
    events: event,
    $or: [{ projectId: null }, ...(projectId ? [{ projectId }] : [])],
  };

  const webhooks = await Webhook.find(query).select('+secretEncrypted');
  if (!webhooks.length) return [];

  const results = [];
  for (const wh of webhooks) {
    const res = await deliverSingleWebhook(wh, event, payload, emailId, env.isTest ? 1 : 3);
    results.push(res);
  }
  return results;
}

export async function sendTestWebhook(webhookId, userId) {
  const wh = await Webhook.findOne({ _id: webhookId, userId }).select('+secretEncrypted');
  if (!wh) throw new Error('Webhook not found');
  return deliverSingleWebhook(
    wh,
    'email.delivered',
    {
      emailId: 'email_test_0001',
      to: ['test@example.com'],
      from: 'test@verified-domain.example',
      subject: 'VeloMail Webhook Test',
      status: 'delivered',
      test: true,
    },
    null,
    1
  );
}
