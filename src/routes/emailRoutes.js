import express from 'express';
import { z } from 'zod';
import { Email } from '../models/Email.js';
import { EmailEvent } from '../models/EmailEvent.js';
import { EmailTemplate } from '../models/EmailTemplate.js';
import { Project } from '../models/Project.js';
import { ScheduledEmail } from '../models/ScheduledEmail.js';
import { authenticateApiKeyOrJwt } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import {
  cleanupFiles,
  uploadAttachmentsMiddleware,
  validateUploadedAttachments,
} from '../services/attachmentService.js';
import {
  checkQuotasBeforeEnqueue,
  filterSuppressedRecipients,
  selectAuthorizedProvider,
  validateSenderAndDomain,
} from '../services/routingService.js';
import { renderEmailTemplate } from '../services/templateService.js';
import { cancelQueuedEmailJob, enqueueEmailJob } from '../queues/emailQueue.js';
import { cleanupAttachmentFiles } from '../workers/emailWorker.js';
import { dispatchWebhookEvent } from '../services/webhookService.js';
import { recordAuditLog } from '../services/auditService.js';
import { generatePublicId, generateSecureToken } from '../utils/crypto.js';
import { sanitizeEmailHeader } from '../utils/security.js';
import { env } from '../config/env.js';

const router = express.Router();

function parseEmailArray(val) {
  if (!val) return [];
  if (Array.isArray(val)) return val.map((v) => String(v).trim()).filter(Boolean);
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed.map(String);
      } catch {
        // fall through
      }
    }
    return trimmed.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

function resolvePriority(explicitPriority, category, subject) {
  if (explicitPriority && ['high', 'normal', 'low'].includes(explicitPriority)) {
    return explicitPriority;
  }
  const cat = String(category || '').toLowerCase();
  const sub = String(subject || '').toLowerCase();
  if (
    ['otp', 'password_reset'].includes(cat) ||
    /\b(otp|verification code|verify your|password reset|reset your password|2fa)\b/i.test(sub)
  ) {
    return 'high';
  }
  return 'normal';
}

async function prepareAndEnqueueSingleEmail({ req, body, attachmentsMeta = [] }) {
  const user = req.user;
  const idempotencyKey =
    req.headers['idempotency-key']?.toString().trim() ||
    body.idempotencyKey?.trim() ||
    undefined;

  if (idempotencyKey) {
    const existing = await Email.findOne({ userId: user._id, idempotencyKey });
    if (existing) {
      await cleanupFiles(attachmentsMeta);
      return { email: existing, deduplicated: true };
    }
  }

  // Resolve project
  let projectId = req.apiKey?.projectId || body.projectId || null;
  if (projectId) {
    const proj = await Project.findOne({ _id: projectId, userId: user._id });
    if (!proj) {
      const err = new Error('Project not found');
      err.statusCode = 404;
      throw err;
    }
    projectId = proj._id;
  } else {
    const defProj = await Project.findOne({ userId: user._id }).sort({ createdAt: 1 });
    projectId = defProj?._id || null;
  }

  // Validate sender & verified domain ownership
  const { fromEmail, fromDomain, domain } = await validateSenderAndDomain({
    user,
    from: body.from,
    apiKey: req.apiKey,
  });

  // Parse & filter recipients
  const rawTo = parseEmailArray(body.to);
  if (rawTo.length === 0) {
    const err = new Error('At least one recipient in "to" is required');
    err.statusCode = 400;
    throw err;
  }
  const { allowed: allowedTo, suppressed } = await filterSuppressedRecipients(user._id, rawTo);
  if (allowedTo.length === 0) {
    const err = new Error(`All recipients are on the suppression list: ${suppressed.join(', ')}`);
    err.statusCode = 400;
    throw err;
  }

  // Render template if templateId or templateSlug provided
  let subject = body.subject || '';
  let html = body.html || '';
  let text = body.text || '';
  let templateId = null;
  let category = body.category || 'transactional';
  let variables = body.variables || {};
  if (typeof variables === 'string') {
    try {
      variables = JSON.parse(variables);
    } catch {
      variables = {};
    }
  }

  if (body.templateId || body.templateSlug) {
    const tpl = await EmailTemplate.findOne({
      userId: user._id,
      ...(body.templateId ? { _id: body.templateId } : { slug: body.templateSlug }),
    });
    if (!tpl) {
      const err = new Error('Email template not found');
      err.statusCode = 404;
      throw err;
    }
    templateId = tpl._id;
    category = tpl.category || category;
    const rendered = renderEmailTemplate(tpl, variables);
    subject = subject || rendered.subject;
    html = html || rendered.html;
    text = text || rendered.text;
  }

  subject = sanitizeEmailHeader(subject);
  if (!subject) {
    const err = new Error('Email subject is required');
    err.statusCode = 400;
    throw err;
  }
  if (!html && !text) {
    const err = new Error('Either "html", "text", or a template is required');
    err.statusCode = 400;
    throw err;
  }

  // Quotas check
  const { settings } = await checkQuotasBeforeEnqueue(user, allowedTo.length);

  // Pre-flight authorized provider availability check
  const preSelection = await selectAuthorizedProvider({
    userId: user._id,
    fromEmail,
    category,
    preferredProviderId: body.providerId || null,
  });
  if (!preSelection.provider && preSelection.reason !== 'providers_unavailable') {
    const err = new Error(preSelection.message);
    err.statusCode = preSelection.reason === 'provider_quota_exhausted' ? 429 : 403;
    throw err;
  }

  const scheduledFor = body.scheduledFor ? new Date(body.scheduledFor) : null;
  if (scheduledFor && Number.isNaN(scheduledFor.getTime())) {
    const err = new Error('Invalid scheduledFor timestamp');
    err.statusCode = 400;
    throw err;
  }
  const isScheduled = Boolean(scheduledFor && scheduledFor.getTime() > Date.now() + 2000);
  const delayMs = isScheduled ? scheduledFor.getTime() - Date.now() : 0;

  const expiresAt = body.expiresAt
    ? new Date(body.expiresAt)
    : new Date(Date.now() + 24 * 60 * 60 * 1000);

  const priority = resolvePriority(body.priority, category, subject);
  const publicId = generatePublicId('email');
  const trackingAllowed = Boolean(settings.enableOpenClickTracking || user.trackingPrivacyOptIn);
  const trackOpens = Boolean(trackingAllowed && body.trackOpens);
  const trackClicks = Boolean(trackingAllowed && body.trackClicks);
  const trackingId = trackOpens || trackClicks ? generateSecureToken(12) : '';
  const retentionDays = user.retentionDays || settings.defaultRetentionDays || 30;

  const emailDoc = await Email.create({
    publicId,
    userId: user._id,
    projectId,
    domainId: domain._id,
    apiKeyId: req.apiKey?._id || null,
    idempotencyKey,
    from: sanitizeEmailHeader(body.from),
    fromEmail,
    fromDomain,
    to: allowedTo,
    cc: parseEmailArray(body.cc),
    bcc: parseEmailArray(body.bcc),
    replyTo: body.replyTo ? sanitizeEmailHeader(body.replyTo) : '',
    subject,
    html,
    text,
    templateId,
    templateVariables: variables,
    attachmentsMeta,
    status: isScheduled ? 'scheduled' : 'queued',
    priority,
    category,
    scheduledFor: isScheduled ? scheduledFor : null,
    expiresAt,
    trackingId,
    trackOpens,
    trackClicks,
    contentPurgeAt: new Date(Date.now() + retentionDays * 24 * 60 * 60 * 1000),
  });

  await EmailEvent.create({
    emailId: emailDoc._id,
    userId: user._id,
    type: isScheduled ? 'scheduled' : 'queued',
    details: isScheduled
      ? `Scheduled for ${scheduledFor.toISOString()}`
      : `Queued with ${priority} priority${suppressed.length ? ` (skipped suppressed: ${suppressed.join(', ')})` : ''}`,
  });

  const { jobId } = await enqueueEmailJob({
    emailId: emailDoc._id,
    priority,
    delayMs,
    maxRetries: emailDoc.maxRetries,
  });

  emailDoc.queueJobId = jobId;
  await emailDoc.save();

  if (isScheduled) {
    await ScheduledEmail.create({
      userId: user._id,
      projectId,
      emailId: emailDoc._id,
      scheduledFor,
      status: 'scheduled',
      jobId,
    });
  }

  if (!isScheduled) {
    dispatchWebhookEvent(
      user._id,
      projectId,
      'email.queued',
      {
        emailId: emailDoc.publicId,
        from: emailDoc.fromEmail,
        to: emailDoc.to,
        subject: emailDoc.subject,
        status: emailDoc.status,
      },
      emailDoc._id
    ).catch(() => {});
  }

  return { email: emailDoc, deduplicated: false, skippedSuppressed: suppressed };
}

// POST /api/v1/emails (supports JSON or multipart/form-data with attachments)
router.post(
  '/',
  authenticateApiKeyOrJwt('emails:send'),
  (req, res, next) => {
    if (req.is('multipart/form-data')) {
      return uploadAttachmentsMiddleware.array('attachments', 5)(req, res, next);
    }
    return next();
  },
  async (req, res, next) => {
    let attachmentsMeta = [];
    try {
      if (req.files && req.files.length > 0) {
        attachmentsMeta = await validateUploadedAttachments(req.files);
      }

      const result = await prepareAndEnqueueSingleEmail({
        req,
        body: req.body,
        attachmentsMeta,
      });

      res.status(result.deduplicated ? 200 : 202).json({
        success: true,
        id: result.email.publicId,
        status: result.email.status,
        deduplicated: result.deduplicated,
        ...(result.skippedSuppressed?.length ? { skippedSuppressed: result.skippedSuppressed } : {}),
      });
    } catch (err) {
      await cleanupFiles(req.files || attachmentsMeta);
      next(err);
    }
  }
);

const batchSchema = z.object({
  emails: z.array(z.record(z.any())).min(1).max(env.maxEmailsPerBatch),
});

router.post(
  '/batch',
  authenticateApiKeyOrJwt('emails:send'),
  validateBody(batchSchema),
  async (req, res, next) => {
    try {
      const results = [];
      for (const item of req.body.emails) {
        try {
          const r = await prepareAndEnqueueSingleEmail({ req, body: item });
          results.push({
            success: true,
            id: r.email.publicId,
            status: r.email.status,
            deduplicated: r.deduplicated,
          });
        } catch (err) {
          results.push({
            success: false,
            error: err.message,
          });
        }
      }
      const anySuccess = results.some((r) => r.success);
      res.status(anySuccess ? 207 : 400).json({
        success: anySuccess,
        results,
      });
    } catch (err) {
      next(err);
    }
  }
);

router.get('/', authenticateApiKeyOrJwt('emails:read'), async (req, res, next) => {
  try {
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.min(100, Math.max(1, Number(req.query.limit || 20)));
    const filter = { userId: req.user._id };

    if (req.query.status) filter.status = String(req.query.status);
    if (req.query.projectId) filter.projectId = String(req.query.projectId);
    if (req.query.domain) filter.fromDomain = String(req.query.domain).toLowerCase();
    if (req.query.providerId) filter.providerId = String(req.query.providerId);
    if (req.query.search) {
      const q = String(req.query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter.$or = [
        { publicId: { $regex: q, $options: 'i' } },
        { subject: { $regex: q, $options: 'i' } },
        { to: { $regex: q, $options: 'i' } },
        { fromEmail: { $regex: q, $options: 'i' } },
      ];
    }

    const [emails, total] = await Promise.all([
      Email.find(filter)
        .select('-html -text')
        .populate('projectId', 'name slug')
        .populate('providerId', 'name type')
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Email.countDocuments(filter),
    ]);

    res.json({
      success: true,
      emails,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
    });
  } catch (err) {
    next(err);
  }
});

router.get('/:id', authenticateApiKeyOrJwt('emails:read'), async (req, res, next) => {
  try {
    const idParam = req.params.id;
    const query = idParam.startsWith('email_')
      ? { publicId: idParam, userId: req.user._id }
      : { _id: idParam, userId: req.user._id };

    const email = await Email.findOne(query)
      .populate('projectId', 'name slug')
      .populate('providerId', 'name type')
      .lean();
    if (!email) {
      return res.status(404).json({ success: false, error: 'Email not found' });
    }

    const events = await EmailEvent.find({ emailId: email._id }).sort({ createdAt: 1 }).lean();
    res.json({ success: true, email, events });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/cancel', authenticateApiKeyOrJwt('emails:send'), async (req, res, next) => {
  try {
    const idParam = req.params.id;
    const query = idParam.startsWith('email_')
      ? { publicId: idParam, userId: req.user._id }
      : { _id: idParam, userId: req.user._id };

    const email = await Email.findOneAndUpdate(
      { ...query, status: { $in: ['queued', 'scheduled', 'deferred'] } },
      { $set: { status: 'cancelled' } },
      { new: true }
    );

    if (!email) {
      return res.status(400).json({
        success: false,
        error: 'Email not found or already processing/completed and cannot be cancelled',
      });
    }

    await cancelQueuedEmailJob(email._id);
    await ScheduledEmail.updateOne(
      { emailId: email._id },
      { $set: { status: 'cancelled', cancelledAt: new Date() } }
    );
    await EmailEvent.create({
      emailId: email._id,
      userId: req.user._id,
      type: 'cancelled',
      details: 'Cancelled by user before delivery',
    });
    await cleanupAttachmentFiles(email.attachmentsMeta);

    await dispatchWebhookEvent(
      req.user._id,
      email.projectId,
      'email.cancelled',
      { emailId: email.publicId, status: 'cancelled' },
      email._id
    );

    await recordAuditLog({
      actorId: req.user._id,
      actorEmail: req.user.email,
      actorRole: req.user.role,
      action: 'email.cancel',
      resourceType: 'email',
      resourceId: email.publicId,
      req,
    });

    res.json({ success: true, id: email.publicId, status: 'cancelled' });
  } catch (err) {
    next(err);
  }
});

export default router;
