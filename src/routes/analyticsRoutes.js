import express from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import { Email } from '../models/Email.js';
import { ScheduledEmail } from '../models/ScheduledEmail.js';
import { SmtpProvider } from '../models/SmtpProvider.js';
import { AuditLog } from '../models/AuditLog.js';
import { SuppressionList } from '../models/SuppressionList.js';
import { authenticateApiKeyOrJwt, authenticateJwt } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { getUserUsageSummary } from '../services/usageService.js';
import { getProviderQuotaStatus, resetProviderCountersIfNeeded } from '../services/smtpService.js';
import { getPlatformSettings } from '../services/platformService.js';
import { cancelQueuedEmailJob } from '../queues/emailQueue.js';
import { cleanupAttachmentFiles } from '../workers/emailWorker.js';
import { EmailEvent } from '../models/EmailEvent.js';

const router = express.Router();

// GET /api/v1/usage
router.get('/usage', authenticateApiKeyOrJwt('usage:read'), async (req, res, next) => {
  try {
    const usage = await getUserUsageSummary(req.user);
    res.json({ success: true, usage });
  } catch (err) {
    next(err);
  }
});

// GET /api/v1/analytics
router.get('/analytics', authenticateJwt, async (req, res, next) => {
  try {
    const days = Math.min(90, Math.max(1, Number(req.query.days || 14)));
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    const match = {
      userId: req.user._id,
      createdAt: { $gte: since },
    };
    if (req.query.projectId && mongoose.isValidObjectId(req.query.projectId)) {
      match.projectId = new mongoose.Types.ObjectId(req.query.projectId);
    }
    if (req.query.domain) {
      match.fromDomain = String(req.query.domain).toLowerCase();
    }
    if (req.query.providerId && mongoose.isValidObjectId(req.query.providerId)) {
      match.providerId = new mongoose.Types.ObjectId(req.query.providerId);
    }

    const [
      statusAgg,
      dailySeries,
      providerPerf,
      projectPerf,
      domainPerf,
      recentEmails,
      usage,
      settings,
      providers,
    ] = await Promise.all([
      Email.aggregate([
        { $match: match },
        {
          $group: {
            _id: '$status',
            count: { $sum: 1 },
            avgProcessingMs: { $avg: '$processingTimeMs' },
            opens: { $sum: '$openCount' },
            clicks: { $sum: '$clickCount' },
          },
        },
      ]),
      Email.aggregate([
        { $match: match },
        {
          $group: {
            _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
            total: { $sum: 1 },
            delivered: {
              $sum: { $cond: [{ $in: ['$status', ['delivered', 'accepted']] }, 1, 0] },
            },
            failed: {
              $sum: { $cond: [{ $in: ['$status', ['failed', 'bounced']] }, 1, 0] },
            },
          },
        },
        { $sort: { _id: 1 } },
      ]),
      Email.aggregate([
        { $match: { ...match, providerId: { $ne: null } } },
        {
          $group: {
            _id: '$providerId',
            total: { $sum: 1 },
            acceptedOrDelivered: {
              $sum: { $cond: [{ $in: ['$status', ['accepted', 'delivered']] }, 1, 0] },
            },
            failed: { $sum: { $cond: [{ $eq: ['$status', 'failed'] }, 1, 0] } },
            avgProcessingMs: { $avg: '$processingTimeMs' },
          },
        },
        {
          $lookup: {
            from: 'smtp_providers',
            localField: '_id',
            foreignField: '_id',
            as: 'provider',
          },
        },
        { $unwind: { path: '$provider', preserveNullAndEmptyArrays: true } },
      ]),
      Email.aggregate([
        { $match: { ...match, projectId: { $ne: null } } },
        {
          $group: {
            _id: '$projectId',
            total: { $sum: 1 },
          },
        },
        {
          $lookup: {
            from: 'projects',
            localField: '_id',
            foreignField: '_id',
            as: 'project',
          },
        },
        { $unwind: { path: '$project', preserveNullAndEmptyArrays: true } },
      ]),
      Email.aggregate([
        { $match: match },
        {
          $group: {
            _id: '$fromDomain',
            total: { $sum: 1 },
          },
        },
        { $sort: { total: -1 } },
      ]),
      Email.find({ userId: req.user._id })
        .select('publicId fromEmail to subject status priority createdAt sentAt providerMessageId')
        .sort({ createdAt: -1 })
        .limit(8)
        .lean(),
      getUserUsageSummary(req.user),
      getPlatformSettings(),
      SmtpProvider.find({
        $or: [{ ownerId: req.user._id, scope: 'user' }, { scope: 'platform', isActive: true }],
      }).sort({ priority: 1 }),
    ]);

    const statusCounts = {};
    let totalEmails = 0;
    let totalOpens = 0;
    let totalClicks = 0;
    let procSamples = 0;
    let procSum = 0;

    for (const row of statusAgg) {
      statusCounts[row._id] = row.count;
      totalEmails += row.count;
      totalOpens += row.opens || 0;
      totalClicks += row.clicks || 0;
      if (row.avgProcessingMs) {
        procSum += row.avgProcessingMs * row.count;
        procSamples += row.count;
      }
    }

    const acceptedCount = statusCounts.accepted || 0;
    const deliveredCount = statusCounts.delivered || 0;
    const failedCount = statusCounts.failed || 0;
    const bouncedCount = statusCounts.bounced || 0;
    const complainedCount = statusCounts.complained || 0;
    const pendingCount =
      (statusCounts.queued || 0) +
      (statusCounts.processing || 0) +
      (statusCounts.scheduled || 0) +
      (statusCounts.deferred || 0);

    const effectiveDelivered = deliveredCount + acceptedCount;
    const denom = totalEmails || 1;

    for (const p of providers) {
      await resetProviderCountersIfNeeded(p);
    }

    res.json({
      success: true,
      overview: {
        totalSent: totalEmails,
        delivered: deliveredCount,
        acceptedByProvider: acceptedCount,
        failed: failedCount,
        pending: pendingCount,
        bounced: bouncedCount,
        complained: complainedCount,
        cancelled: statusCounts.cancelled || 0,
        deliveryRate: Number(((effectiveDelivered / denom) * 100).toFixed(2)),
        failureRate: Number(((failedCount / denom) * 100).toFixed(2)),
        bounceRate: Number(((bouncedCount / denom) * 100).toFixed(2)),
        complaintRate: Number(((complainedCount / denom) * 100).toFixed(2)),
        avgProcessingTimeMs: procSamples ? Math.round(procSum / procSamples) : 0,
        openCount: totalOpens,
        clickCount: totalClicks,
      },
      usage,
      dailySeries: dailySeries.map((d) => ({
        date: d._id,
        total: d.total,
        delivered: d.delivered,
        failed: d.failed,
      })),
      providerPerformance: providerPerf.map((p) => ({
        providerId: String(p._id),
        name: p.provider?.name || 'Unknown Provider',
        type: p.provider?.type || 'custom',
        total: p.total,
        successful: p.acceptedOrDelivered,
        failed: p.failed,
        avgProcessingMs: p.avgProcessingMs ? Math.round(p.avgProcessingMs) : 0,
      })),
      projectUsage: projectPerf.map((p) => ({
        projectId: String(p._id),
        name: p.project?.name || 'Unnamed',
        total: p.total,
      })),
      domainUsage: domainPerf.map((d) => ({
        domain: d._id,
        total: d.total,
      })),
      providerAvailability: providers.map((p) => ({
        _id: p._id,
        name: p.name,
        type: p.type,
        scope: p.scope,
        isActive: p.isActive,
        connectionStatus: p.connectionStatus,
        quota: getProviderQuotaStatus(p, settings.alertThresholds),
      })),
      recentEmails,
      trackingNotice:
        'Open and click tracking metrics may be inaccurate because modern email clients block tracking pixels or pre-fetch links for user privacy.',
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/v1/scheduled
router.get('/scheduled', authenticateJwt, async (req, res, next) => {
  try {
    const items = await ScheduledEmail.find({ userId: req.user._id })
      .populate('emailId', 'publicId fromEmail to subject status priority scheduledFor')
      .populate('projectId', 'name')
      .sort({ scheduledFor: 1 })
      .lean();
    res.json({ success: true, scheduledEmails: items });
  } catch (err) {
    next(err);
  }
});

router.post('/scheduled/:id/cancel', authenticateJwt, async (req, res, next) => {
  try {
    const sched = await ScheduledEmail.findOne({ _id: req.params.id, userId: req.user._id });
    if (!sched || sched.status !== 'scheduled') {
      return res.status(400).json({ success: false, error: 'Scheduled email not found or already dispatched' });
    }
    const email = await Email.findOneAndUpdate(
      { _id: sched.emailId, userId: req.user._id, status: 'scheduled' },
      { $set: { status: 'cancelled' } },
      { new: true }
    );
    if (email) {
      await cancelQueuedEmailJob(email._id);
      await cleanupAttachmentFiles(email.attachmentsMeta);
      await EmailEvent.create({
        emailId: email._id,
        userId: req.user._id,
        type: 'cancelled',
        details: 'Scheduled email cancelled by user',
      });
    }
    sched.status = 'cancelled';
    sched.cancelledAt = new Date();
    await sched.save();
    res.json({ success: true, message: 'Scheduled email cancelled' });
  } catch (err) {
    next(err);
  }
});

// GET /api/v1/activity
router.get('/activity', authenticateJwt, async (req, res, next) => {
  try {
    const logs = await AuditLog.find({ actorId: req.user._id })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    res.json({ success: true, logs });
  } catch (err) {
    next(err);
  }
});

// Suppression List Management
router.get('/suppressions', authenticateJwt, async (req, res, next) => {
  try {
    const items = await SuppressionList.find({ userId: req.user._id }).sort({ createdAt: -1 }).lean();
    res.json({ success: true, suppressions: items });
  } catch (err) {
    next(err);
  }
});

router.post(
  '/suppressions',
  authenticateJwt,
  validateBody(
    z.object({
      email: z.string().email(),
      reason: z.enum(['bounce', 'complaint', 'manual', 'unsubscribe']).default('manual'),
      details: z.string().optional().default(''),
    })
  ),
  async (req, res, next) => {
    try {
      const item = await SuppressionList.findOneAndUpdate(
        { userId: req.user._id, email: req.body.email.toLowerCase().trim() },
        { $set: { reason: req.body.reason, details: req.body.details } },
        { upsert: true, new: true }
      );
      res.status(201).json({ success: true, suppression: item });
    } catch (err) {
      next(err);
    }
  }
);

router.delete('/suppressions/:id', authenticateJwt, async (req, res, next) => {
  try {
    const deleted = await SuppressionList.findOneAndDelete({ _id: req.params.id, userId: req.user._id });
    if (!deleted) return res.status(404).json({ success: false, error: 'Suppression entry not found' });
    res.json({ success: true, message: 'Removed from suppression list' });
  } catch (err) {
    next(err);
  }
});

export default router;
