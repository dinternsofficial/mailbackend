import express from 'express';
import { z } from 'zod';
import { Webhook, WEBHOOK_EVENTS } from '../models/Webhook.js';
import { WebhookLog } from '../models/WebhookLog.js';
import { Email } from '../models/Email.js';
import { EmailEvent } from '../models/EmailEvent.js';
import { SuppressionList } from '../models/SuppressionList.js';
import { authenticateApiKeyOrJwt } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { encryptSecret, generateSecureToken } from '../utils/crypto.js';
import { validateWebhookUrlSSRF } from '../utils/security.js';
import { sendTestWebhook, dispatchWebhookEvent } from '../services/webhookService.js';
import { recordEmailUsage } from '../services/usageService.js';
import { env } from '../config/env.js';

const router = express.Router();

const webhookSchema = z.object({
  name: z.string().min(2).max(100),
  url: z.string().url(),
  projectId: z.string().nullable().optional(),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1).optional(),
  isActive: z.boolean().optional().default(true),
});

// Provider delivery/bounce/complaint confirmation webhook ingestion
router.post(
  '/provider-events/:provider',
  validateBody(
    z.object({
      providerMessageId: z.string().optional(),
      emailPublicId: z.string().optional(),
      event: z.enum(['delivered', 'bounced', 'complained', 'deferred']),
      recipient: z.string().email().optional(),
      reason: z.string().optional(),
    })
  ),
  async (req, res, next) => {
    try {
      const token = req.headers['x-provider-webhook-secret'];
      if (env.webhookHmacSalt && token !== env.webhookHmacSalt && env.isProd) {
        return res.status(401).json({ success: false, error: 'Unauthorized provider event callback' });
      }

      const query = req.body.emailPublicId
        ? { publicId: req.body.emailPublicId }
        : { providerMessageId: req.body.providerMessageId };
      if (!query.publicId && !query.providerMessageId) {
        return res.status(400).json({ success: false, error: 'emailPublicId or providerMessageId required' });
      }

      const email = await Email.findOne(query);
      if (!email) {
        return res.status(404).json({ success: false, error: 'Email record not found' });
      }

      email.status = req.body.event;
      if (req.body.event === 'delivered') {
        email.deliveredAt = new Date();
      } else if (req.body.reason) {
        email.errorMessage = req.body.reason;
      }
      await email.save();

      await EmailEvent.create({
        emailId: email._id,
        userId: email.userId,
        type: req.body.event,
        details: req.body.reason || `Provider confirmed ${req.body.event} via ${req.params.provider}`,
      });

      const fieldMap = {
        delivered: 'deliveredCount',
        bounced: 'bouncedCount',
        complained: 'complainedCount',
      };
      if (fieldMap[req.body.event]) {
        await recordEmailUsage({
          userId: email.userId,
          projectId: email.projectId,
          domain: email.fromDomain,
          providerId: email.providerId,
          field: fieldMap[req.body.event],
        });
      }

      if (['bounced', 'complained'].includes(req.body.event)) {
        const recipients = req.body.recipient ? [req.body.recipient] : email.to;
        for (const r of recipients) {
          await SuppressionList.updateOne(
            { userId: email.userId, email: r.toLowerCase() },
            {
              $set: {
                reason: req.body.event === 'bounced' ? 'bounce' : 'complaint',
                details: req.body.reason || '',
              },
            },
            { upsert: true }
          );
        }
      }

      await dispatchWebhookEvent(
        email.userId,
        email.projectId,
        `email.${req.body.event}`,
        {
          emailId: email.publicId,
          status: req.body.event,
          reason: req.body.reason || '',
        },
        email._id
      );

      res.json({ success: true, status: email.status });
    } catch (err) {
      next(err);
    }
  }
);

router.get('/', authenticateApiKeyOrJwt('webhooks:read'), async (req, res, next) => {
  try {
    const webhooks = await Webhook.find({ userId: req.user._id }).sort({ createdAt: -1 }).lean();
    res.json({ success: true, webhooks, availableEvents: WEBHOOK_EVENTS });
  } catch (err) {
    next(err);
  }
});

router.post('/', authenticateApiKeyOrJwt('webhooks:write'), validateBody(webhookSchema), async (req, res, next) => {
  try {
    await validateWebhookUrlSSRF(req.body.url, { skipDnsLookup: env.isTest });
    const rawSecret = `whsec_${generateSecureToken(24)}`;

    const webhook = await Webhook.create({
      userId: req.user._id,
      projectId: req.body.projectId || null,
      name: req.body.name.trim(),
      url: req.body.url.trim(),
      events: req.body.events || ['email.sent', 'email.delivered', 'email.failed', 'email.bounced'],
      secretEncrypted: encryptSecret(rawSecret),
      secretPrefix: rawSecret.slice(0, 14),
      isActive: req.body.isActive,
    });

    res.status(201).json({
      success: true,
      secret: rawSecret, // Shown once on creation
      webhook: {
        _id: webhook._id,
        name: webhook.name,
        url: webhook.url,
        events: webhook.events,
        secretPrefix: webhook.secretPrefix,
        isActive: webhook.isActive,
        createdAt: webhook.createdAt,
      },
    });
  } catch (err) {
    if (err.message?.includes('Webhook')) err.statusCode = 400;
    next(err);
  }
});

router.put('/:id', authenticateApiKeyOrJwt('webhooks:write'), validateBody(webhookSchema.partial()), async (req, res, next) => {
  try {
    const webhook = await Webhook.findOne({ _id: req.params.id, userId: req.user._id });
    if (!webhook) return res.status(404).json({ success: false, error: 'Webhook not found' });

    if (req.body.url) {
      await validateWebhookUrlSSRF(req.body.url, { skipDnsLookup: env.isTest });
      webhook.url = req.body.url.trim();
    }
    if (req.body.name !== undefined) webhook.name = req.body.name.trim();
    if (req.body.events !== undefined) webhook.events = req.body.events;
    if (req.body.isActive !== undefined) webhook.isActive = req.body.isActive;
    await webhook.save();
    res.json({ success: true, webhook });
  } catch (err) {
    if (err.message?.includes('Webhook')) err.statusCode = 400;
    next(err);
  }
});

router.post('/:id/rotate-secret', authenticateApiKeyOrJwt('webhooks:write'), async (req, res, next) => {
  try {
    const webhook = await Webhook.findOne({ _id: req.params.id, userId: req.user._id });
    if (!webhook) return res.status(404).json({ success: false, error: 'Webhook not found' });

    const newSecret = `whsec_${generateSecureToken(24)}`;
    webhook.secretEncrypted = encryptSecret(newSecret);
    webhook.secretPrefix = newSecret.slice(0, 14);
    await webhook.save();

    res.json({ success: true, secret: newSecret, secretPrefix: webhook.secretPrefix });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/test', authenticateApiKeyOrJwt('webhooks:write'), async (req, res, next) => {
  try {
    const log = await sendTestWebhook(req.params.id, req.user._id);
    res.json({ success: Boolean(log?.success), log });
  } catch (err) {
    next(err);
  }
});

router.get('/:id/logs', authenticateApiKeyOrJwt('webhooks:read'), async (req, res, next) => {
  try {
    const logs = await WebhookLog.find({ webhookId: req.params.id, userId: req.user._id })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    res.json({ success: true, logs });
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', authenticateApiKeyOrJwt('webhooks:write'), async (req, res, next) => {
  try {
    const deleted = await Webhook.findOneAndDelete({ _id: req.params.id, userId: req.user._id });
    if (!deleted) return res.status(404).json({ success: false, error: 'Webhook not found' });
    res.json({ success: true, message: 'Webhook deleted' });
  } catch (err) {
    next(err);
  }
});

export default router;
