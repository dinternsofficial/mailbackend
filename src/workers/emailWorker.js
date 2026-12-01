import fs from 'node:fs/promises';
import path from 'node:path';
import { Email } from '../models/Email.js';
import { EmailEvent } from '../models/EmailEvent.js';
import { ScheduledEmail } from '../models/ScheduledEmail.js';
import { SuppressionList } from '../models/SuppressionList.js';
import { getPlatformSettings } from '../services/platformService.js';
import { selectAuthorizedProvider } from '../services/routingService.js';
import { sendMailThroughProvider } from '../services/smtpService.js';
import { incrementProviderCounters, recordEmailUsage } from '../services/usageService.js';
import { dispatchWebhookEvent } from '../services/webhookService.js';
import { env } from '../config/env.js';

export async function cleanupAttachmentFiles(attachmentsMeta = []) {
  for (const att of attachmentsMeta) {
    if (att.tempPath) {
      await fs.unlink(att.tempPath).catch(() => {});
    }
  }
}

function injectTrackingIfEnabled(html, email) {
  if (!html) return html;
  let output = html;
  if (email.trackClicks && email.trackingId) {
    output = output.replace(
      /href="(https?:\/\/[^"]+)"/gi,
      (_m, targetUrl) => {
        const encoded = encodeURIComponent(targetUrl);
        return `href="${env.backendUrl}/api/v1/track/click/${email.trackingId}?url=${encoded}"`;
      }
    );
  }
  if (email.trackOpens && email.trackingId) {
    const pixel = `<img src="${env.backendUrl}/api/v1/track/open/${email.trackingId}.gif" width="1" height="1" alt="" style="display:none;border:0;" />`;
    if (output.includes('</body>')) {
      output = output.replace('</body>', `${pixel}</body>`);
    } else {
      output = `${output}${pixel}`;
    }
  }
  return output;
}

export async function processEmailJob(emailObjectId) {
  const startedAt = Date.now();
  const settings = await getPlatformSettings();
  if (settings.queuePaused) {
    return { status: 'paused' };
  }

  // Atomic job claiming prevents duplicate processing across concurrent workers
  const email = await Email.findOneAndUpdate(
    {
      _id: emailObjectId,
      status: { $in: ['queued', 'scheduled', 'deferred'] },
    },
    { $set: { status: 'processing' } },
    { new: true }
  );

  if (!email) {
    return { status: 'skipped_already_claimed_or_cancelled' };
  }

  // Check expiration
  if (email.expiresAt && email.expiresAt.getTime() <= Date.now()) {
    await Email.updateOne(
      { _id: email._id },
      { $set: { status: 'failed', errorMessage: 'Job expired before processing' } }
    );
    await EmailEvent.create({
      emailId: email._id,
      userId: email.userId,
      type: 'failed',
      details: 'Email expired before delivery could be attempted',
    });
    await cleanupAttachmentFiles(email.attachmentsMeta);
    await dispatchWebhookEvent(email.userId, email.projectId, 'email.failed', {
      emailId: email.publicId,
      status: 'failed',
      reason: 'expired',
    }, email._id);
    return { status: 'expired' };
  }

  await EmailEvent.create({
    emailId: email._id,
    userId: email.userId,
    type: 'processing',
    details: `Processing attempt ${email.retryCount + 1}`,
  });

  if (email.scheduledFor) {
    await ScheduledEmail.updateOne(
      { emailId: email._id, status: 'scheduled' },
      { $set: { status: 'dispatched' } }
    );
  }

  // Select authorized provider (respecting limits and sender rules)
  const triedProviderIds = [];
  let lastError = null;
  let classification = null;

  for (let hop = 0; hop < 3; hop++) {
    const selection = await selectAuthorizedProvider({
      userId: email.userId,
      fromEmail: email.fromEmail,
      category: email.category || 'transactional',
      excludeProviderIds: triedProviderIds,
    });

    if (!selection.provider) {
      if (triedProviderIds.length > 0) {
        break;
      }
      const isDeferred = selection.reason === 'providers_unavailable';
      const msg = selection.message || 'No authorized SMTP provider available';

      if (isDeferred && email.retryCount < email.maxRetries) {
        await Email.updateOne(
          { _id: email._id },
          { $set: { status: 'deferred', errorMessage: msg }, $inc: { retryCount: 1 } }
        );
        await EmailEvent.create({
          emailId: email._id,
          userId: email.userId,
          type: 'deferred',
          details: msg,
        });
        const retryErr = new Error(msg);
        retryErr.shouldRetry = true;
        throw retryErr;
      }

      await Email.updateOne(
        { _id: email._id },
        { $set: { status: 'failed', errorMessage: msg } }
      );
      await EmailEvent.create({
        emailId: email._id,
        userId: email.userId,
        type: 'failed',
        details: msg,
      });
      await recordEmailUsage({
        userId: email.userId,
        projectId: email.projectId,
        domain: email.fromDomain,
        field: 'failedCount',
      });
      await cleanupAttachmentFiles(email.attachmentsMeta);
      await dispatchWebhookEvent(email.userId, email.projectId, 'email.failed', {
        emailId: email.publicId,
        status: 'failed',
        error: msg,
      }, email._id);
      return { status: 'failed', error: msg };
    }

    const provider = selection.provider;
    triedProviderIds.push(provider._id);

    try {
      const attachments = [];
      for (const att of email.attachmentsMeta || []) {
        if (att.tempPath) {
          const content = await fs.readFile(att.tempPath);
          attachments.push({
            filename: path.basename(att.filename),
            content,
            contentType: att.contentType,
          });
        }
      }

      const trackedHtml = injectTrackingIfEnabled(email.html, email);
      const sendResult = await sendMailThroughProvider(provider, {
        publicId: email.publicId,
        from: email.from,
        to: email.to,
        cc: email.cc,
        bcc: email.bcc,
        replyTo: email.replyTo,
        subject: email.subject,
        html: trackedHtml,
        text: email.text,
        attachments,
      });

      const processingTimeMs = Date.now() - startedAt;

      // SMTP acceptance only -> mark 'accepted' (not 'delivered' until provider delivery webhook confirms)
      await Email.updateOne(
        { _id: email._id },
        {
          $set: {
            status: 'accepted',
            providerId: provider._id,
            providerMessageId: sendResult.messageId,
            providerResponse: sendResult.response,
            sentAt: new Date(),
            processingTimeMs,
            errorMessage: '',
          },
        }
      );

      await EmailEvent.create({
        emailId: email._id,
        userId: email.userId,
        type: 'accepted',
        details: `Accepted by SMTP provider "${provider.name}" (${sendResult.response})`,
        metadata: {
          providerId: String(provider._id),
          providerMessageId: sendResult.messageId,
        },
      });

      await incrementProviderCounters(provider._id);
      await recordEmailUsage({
        userId: email.userId,
        projectId: email.projectId,
        domain: email.fromDomain,
        providerId: provider._id,
        field: 'sentCount',
        processingTimeMs,
      });
      await recordEmailUsage({
        userId: email.userId,
        projectId: email.projectId,
        domain: email.fromDomain,
        providerId: provider._id,
        field: 'acceptedCount',
      });

      await cleanupAttachmentFiles(email.attachmentsMeta);

      await dispatchWebhookEvent(
        email.userId,
        email.projectId,
        'email.sent',
        {
          emailId: email.publicId,
          from: email.fromEmail,
          to: email.to,
          subject: email.subject,
          status: 'accepted',
          providerMessageId: sendResult.messageId,
          sentAt: new Date().toISOString(),
        },
        email._id
      );

      return { status: 'accepted', providerId: String(provider._id), messageId: sendResult.messageId };
    } catch (err) {
      lastError = err;
      classification = err.smtpClassification || { isPermanent: false, isBounce: false, message: err.message };
      // Only fall back to another healthy authorized provider on transient transport errors, NOT permanent 5xx rejections
      if (classification.isPermanent) {
        break;
      }
    }
  }

  // All attempts in this pass failed
  if (classification?.isPermanent) {
    const finalStatus = classification.isBounce ? 'bounced' : 'failed';
    await Email.updateOne(
      { _id: email._id },
      { $set: { status: finalStatus, errorMessage: classification.message } }
    );
    await EmailEvent.create({
      emailId: email._id,
      userId: email.userId,
      type: finalStatus,
      details: `Permanent SMTP rejection: ${classification.message}`,
    });

    if (classification.isBounce) {
      for (const recipient of email.to) {
        await SuppressionList.updateOne(
          { userId: email.userId, email: recipient.toLowerCase() },
          { $setOnInsert: { reason: 'bounce', details: classification.message } },
          { upsert: true }
        );
      }
    }

    await recordEmailUsage({
      userId: email.userId,
      projectId: email.projectId,
      domain: email.fromDomain,
      field: finalStatus === 'bounced' ? 'bouncedCount' : 'failedCount',
    });

    await cleanupAttachmentFiles(email.attachmentsMeta);

    await dispatchWebhookEvent(
      email.userId,
      email.projectId,
      finalStatus === 'bounced' ? 'email.bounced' : 'email.failed',
      {
        emailId: email.publicId,
        to: email.to,
        status: finalStatus,
        error: classification.message,
      },
      email._id
    );

    return { status: finalStatus, error: classification.message };
  }

  // Transient failure: allow queue retry with exponential backoff up to maxRetries
  if (email.retryCount + 1 <= email.maxRetries) {
    await Email.updateOne(
      { _id: email._id },
      {
        $set: {
          status: 'deferred',
          errorMessage: lastError?.message || 'Transient delivery failure',
        },
        $inc: { retryCount: 1 },
      }
    );
    await EmailEvent.create({
      emailId: email._id,
      userId: email.userId,
      type: 'deferred',
      details: `Retry scheduled (${email.retryCount + 1}/${email.maxRetries}): ${lastError?.message}`,
    });
    const retryErr = new Error(lastError?.message || 'Transient failure');
    retryErr.shouldRetry = true;
    throw retryErr;
  }

  // Max retries exhausted -> permanent failed
  await Email.updateOne(
    { _id: email._id },
    { $set: { status: 'failed', errorMessage: lastError?.message || 'Max retries exhausted' } }
  );
  await EmailEvent.create({
    emailId: email._id,
    userId: email.userId,
    type: 'failed',
    details: `Failed after ${email.maxRetries} retries: ${lastError?.message}`,
  });
  await recordEmailUsage({
    userId: email.userId,
    projectId: email.projectId,
    domain: email.fromDomain,
    field: 'failedCount',
  });
  await cleanupAttachmentFiles(email.attachmentsMeta);
  await dispatchWebhookEvent(
    email.userId,
    email.projectId,
    'email.failed',
    {
      emailId: email.publicId,
      status: 'failed',
      error: lastError?.message || 'Max retries exhausted',
    },
    email._id
  );
  return { status: 'failed', error: lastError?.message };
}
