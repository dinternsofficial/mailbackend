import express from 'express';
import { z } from 'zod';
import { User } from '../models/User.js';
import { Project } from '../models/Project.js';
import { Domain } from '../models/Domain.js';
import { Email } from '../models/Email.js';
import { SmtpProvider } from '../models/SmtpProvider.js';
import { AuditLog } from '../models/AuditLog.js';
import { authenticateJwt, requireRole } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { getDatabaseStats } from '../config/db.js';
import { enqueueEmailJob, flushDueEmails, getQueueStats } from '../queues/emailQueue.js';
import { getPlatformSettings } from '../services/platformService.js';
import { getPlatformDailyMonthlyUsage } from '../services/usageService.js';
import {
  getProviderQuotaStatus,
  PROVIDER_PRESETS,
  resetProviderCountersIfNeeded,
  testProviderConnection,
} from '../services/smtpService.js';
import { encryptSecret } from '../utils/crypto.js';
import { recordAuditLog } from '../services/auditService.js';

const router = express.Router();
router.use(authenticateJwt, requireRole('super_admin'));

router.get('/overview', async (_req, res, next) => {
  try {
    const [
      totalUsers,
      activeUsers,
      pendingUsers,
      totalProjects,
      verifiedDomains,
      totalEmailsProcessed,
      failedEmailsCount,
      suspiciousCount,
      platformUsage,
      settings,
      dbStats,
      queueStats,
      providers,
    ] = await Promise.all([
      User.countDocuments({}),
      User.countDocuments({ approvalStatus: 'approved' }),
      User.countDocuments({ approvalStatus: 'pending' }),
      Project.countDocuments({}),
      Domain.countDocuments({ status: 'verified' }),
      Email.countDocuments({}),
      Email.countDocuments({ status: { $in: ['failed', 'bounced'] } }),
      AuditLog.countDocuments({ suspicious: true }),
      getPlatformDailyMonthlyUsage(),
      getPlatformSettings(),
      getDatabaseStats(),
      getQueueStats(),
      SmtpProvider.find({}).sort({ scope: 1, priority: 1 }),
    ]);

    for (const p of providers) {
      await resetProviderCountersIfNeeded(p);
    }

    res.json({
      success: true,
      overview: {
        totalUsers,
        activeUsers,
        pendingUsers,
        totalProjects,
        verifiedDomains,
        totalEmailsProcessed,
        failedEmailsCount,
        suspiciousCount,
        dailyPlatformUsage: platformUsage.dailySent,
        monthlyPlatformUsage: platformUsage.monthlySent,
        globalDailyLimit: settings.globalDailyLimit,
        globalMonthlyLimit: settings.globalMonthlyLimit,
      },
      dbStats,
      queueStats,
      providers: providers.map((p) => ({
        _id: p._id,
        name: p.name,
        type: p.type,
        scope: p.scope,
        host: p.host,
        port: p.port,
        isActive: p.isActive,
        connectionStatus: p.connectionStatus,
        lastError: p.lastError,
        quota: getProviderQuotaStatus(p, settings.alertThresholds),
      })),
    });
  } catch (err) {
    next(err);
  }
});

router.get('/users', async (req, res, next) => {
  try {
    const filter = {};
    if (req.query.approvalStatus) filter.approvalStatus = String(req.query.approvalStatus);
    if (req.query.search) {
      const q = String(req.query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter.$or = [{ name: { $regex: q, $options: 'i' } }, { email: { $regex: q, $options: 'i' } }];
    }
    const users = await User.find(filter).sort({ createdAt: -1 }).lean();
    res.json({ success: true, users });
  } catch (err) {
    next(err);
  }
});

router.patch(
  '/users/:id',
  validateBody(
    z.object({
      approvalStatus: z.enum(['pending', 'approved', 'suspended', 'blocked']).optional(),
      isEmailVerified: z.boolean().optional(),
      suspensionReason: z.string().max(300).optional(),
      dailyLimit: z.number().int().min(0).optional(),
      monthlyLimit: z.number().int().min(0).optional(),
      role: z.enum(['user', 'super_admin']).optional(),
    })
  ),
  async (req, res, next) => {
    try {
      const target = await User.findById(req.params.id);
      if (!target) return res.status(404).json({ success: false, error: 'User not found' });

      if (String(target._id) === String(req.user._id) && req.body.approvalStatus && req.body.approvalStatus !== 'approved') {
        return res.status(400).json({ success: false, error: 'Cannot suspend or block your own Super Admin account' });
      }

      const prevStatus = target.approvalStatus;
      if (req.body.approvalStatus !== undefined) target.approvalStatus = req.body.approvalStatus;
      if (req.body.isEmailVerified !== undefined) {
        target.isEmailVerified = req.body.isEmailVerified;
        if (req.body.isEmailVerified) {
          target.emailVerificationTokenHash = undefined;
          target.emailVerificationExpires = undefined;
        }
      }
      if (req.body.suspensionReason !== undefined) target.suspensionReason = req.body.suspensionReason;

      // Apply platform default approved limits automatically when approving a pending user unless explicit limits are passed
      if (req.body.approvalStatus === 'approved' && prevStatus === 'pending') {
        const settings = await getPlatformSettings();
        if (req.body.dailyLimit === undefined) target.dailyLimit = settings.defaultDailyLimit;
        if (req.body.monthlyLimit === undefined) target.monthlyLimit = settings.defaultMonthlyLimit;
      }

      if (req.body.dailyLimit !== undefined) target.dailyLimit = req.body.dailyLimit;
      if (req.body.monthlyLimit !== undefined) target.monthlyLimit = req.body.monthlyLimit;
      if (req.body.role !== undefined) target.role = req.body.role;

      await target.save();
      await recordAuditLog({
        actorId: req.user._id,
        actorEmail: req.user.email,
        actorRole: req.user.role,
        action: 'admin.update_user',
        resourceType: 'user',
        resourceId: target._id,
        req,
        details: req.body,
      });

      res.json({ success: true, user: target });
    } catch (err) {
      next(err);
    }
  }
);

// Platform-wide SMTP providers
const adminProviderSchema = z.object({
  name: z.string().min(2).max(100),
  type: z.enum(['gmail', 'outlook', 'custom', 'external', 'self_hosted', 'brevo_api', 'resend_api', 'http_relay']),
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  encryption: z.enum(['tls', 'starttls', 'none']).default('starttls'),
  username: z.string().optional().default(''),
  password: z.string().optional().default(''),
  authorizedSenders: z.array(z.string().min(1)).min(1),
  dailyLimit: z.number().int().min(1).default(500),
  monthlyLimit: z.number().int().min(1).default(10000),
  priority: z.number().int().min(1).max(1000).default(10),
  isActive: z.boolean().default(true),
  recommendedSpfInclude: z.string().optional().default(''),
  dkimSelector: z.string().optional().default('velomail'),
  dkimPublicKey: z.string().optional().default(''),
  allowInsecureTlsInDev: z.boolean().optional().default(false),
});

router.get('/providers', async (_req, res, next) => {
  try {
    const settings = await getPlatformSettings();
    const providers = await SmtpProvider.find({}).sort({ scope: 1, priority: 1 });
    res.json({
      success: true,
      providers: providers.map((p) => ({
        ...p.toObject(),
        credentialsEncrypted: undefined,
        quota: getProviderQuotaStatus(p, settings.alertThresholds),
      })),
    });
  } catch (err) {
    next(err);
  }
});

router.post('/providers', validateBody(adminProviderSchema), async (req, res, next) => {
  try {
    const preset = PROVIDER_PRESETS[req.body.type] || {};
    const provider = await SmtpProvider.create({
      ownerId: null,
      scope: 'platform',
      name: req.body.name.trim(),
      type: req.body.type,
      host: req.body.host.trim(),
      port: req.body.port,
      encryption: req.body.encryption,
      username: req.body.username.trim(),
      credentialsEncrypted: req.body.password ? encryptSecret(req.body.password) : '',
      authorizedSenders: req.body.authorizedSenders.map((s) => s.trim().toLowerCase()),
      dailyLimit: req.body.dailyLimit,
      monthlyLimit: req.body.monthlyLimit,
      priority: req.body.priority,
      isActive: req.body.isActive,
      recommendedSpfInclude: req.body.recommendedSpfInclude || preset.recommendedSpfInclude || '',
      dkimSelector: req.body.dkimSelector || 'velomail',
      dkimPublicKey: req.body.dkimPublicKey || '',
      allowInsecureTlsInDev: req.body.allowInsecureTlsInDev,
    });
    res.status(201).json({ success: true, provider });
  } catch (err) {
    next(err);
  }
});

router.post('/providers/:id/test', async (req, res, next) => {
  try {
    const provider = await SmtpProvider.findById(req.params.id);
    if (!provider) return res.status(404).json({ success: false, error: 'Provider not found' });
    const result = await testProviderConnection(provider);
    res.json({ success: result.ok, ...result });
  } catch (err) {
    next(err);
  }
});

router.delete('/providers/:id', async (req, res, next) => {
  try {
    const deleted = await SmtpProvider.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ success: false, error: 'Provider not found' });
    res.json({ success: true, message: 'Provider deleted' });
  } catch (err) {
    next(err);
  }
});

// Failed email monitoring & queue controls
router.get('/emails/failed', async (_req, res, next) => {
  try {
    const emails = await Email.find({ status: { $in: ['failed', 'bounced', 'deferred'] } })
      .populate('userId', 'name email')
      .sort({ updatedAt: -1 })
      .limit(100)
      .lean();
    res.json({ success: true, emails });
  } catch (err) {
    next(err);
  }
});

router.post('/queue/retry/:emailId', async (req, res, next) => {
  try {
    const email = await Email.findById(req.params.emailId);
    if (!email) return res.status(404).json({ success: false, error: 'Email not found' });
    email.status = 'queued';
    email.retryCount = 0;
    email.expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    await email.save();
    await enqueueEmailJob({ emailId: email._id, priority: email.priority });
    res.json({ success: true, message: 'Email re-queued' });
  } catch (err) {
    next(err);
  }
});

router.post('/queue/pause', async (req, res, next) => {
  try {
    const settings = await getPlatformSettings();
    settings.queuePaused = true;
    await settings.save();
    await recordAuditLog({
      actorId: req.user._id,
      actorEmail: req.user.email,
      actorRole: req.user.role,
      action: 'admin.queue_pause',
      req,
    });
    res.json({ success: true, queuePaused: true });
  } catch (err) {
    next(err);
  }
});

router.post('/queue/resume', async (req, res, next) => {
  try {
    const settings = await getPlatformSettings();
    settings.queuePaused = false;
    await settings.save();
    await flushDueEmails(25);
    await recordAuditLog({
      actorId: req.user._id,
      actorEmail: req.user.email,
      actorRole: req.user.role,
      action: 'admin.queue_resume',
      req,
    });
    res.json({ success: true, queuePaused: false });
  } catch (err) {
    next(err);
  }
});

router.get('/security/logs', async (req, res, next) => {
  try {
    const filter = req.query.suspiciousOnly === 'true' ? { suspicious: true } : {};
    const logs = await AuditLog.find(filter).sort({ createdAt: -1 }).limit(150).lean();
    res.json({ success: true, logs });
  } catch (err) {
    next(err);
  }
});

router.get('/settings', async (_req, res, next) => {
  try {
    const settings = await getPlatformSettings();
    res.json({ success: true, settings });
  } catch (err) {
    next(err);
  }
});

router.put(
  '/settings',
  validateBody(
    z.object({
      registrationEnabled: z.boolean().optional(),
      maintenanceMode: z.boolean().optional(),
      requireAdminApproval: z.boolean().optional(),
      sandboxDailyLimit: z.number().int().min(0).optional(),
      sandboxMonthlyLimit: z.number().int().min(0).optional(),
      defaultDailyLimit: z.number().int().min(0).optional(),
      defaultMonthlyLimit: z.number().int().min(0).optional(),
      globalDailyLimit: z.number().int().min(0).optional(),
      globalMonthlyLimit: z.number().int().min(0).optional(),
      defaultRetentionDays: z.number().int().min(1).max(365).optional(),
      allowUserSmtp: z.boolean().optional(),
      enableOpenClickTracking: z.boolean().optional(),
    })
  ),
  async (req, res, next) => {
    try {
      const settings = await getPlatformSettings();
      Object.assign(settings, req.body);
      await settings.save();
      await recordAuditLog({
        actorId: req.user._id,
        actorEmail: req.user.email,
        actorRole: req.user.role,
        action: 'admin.update_settings',
        req,
        details: req.body,
      });
      res.json({ success: true, settings });
    } catch (err) {
      next(err);
    }
  }
);

export default router;
