import express from 'express';
import { z } from 'zod';
import { SmtpProvider } from '../models/SmtpProvider.js';
import { authenticateJwt } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { encryptSecret } from '../utils/crypto.js';
import {
  getProviderQuotaStatus,
  PROVIDER_PRESETS,
  resetProviderCountersIfNeeded,
  sendMailThroughProvider,
  testProviderConnection,
} from '../services/smtpService.js';
import { getPlatformSettings } from '../services/platformService.js';
import { recordAuditLog } from '../services/auditService.js';

const router = express.Router();
router.use(authenticateJwt);

function formatProvider(p, thresholds = [70, 85, 95]) {
  return {
    _id: p._id,
    scope: p.scope,
    isOwnedByMe: Boolean(p.ownerId),
    name: p.name,
    type: p.type,
    host: p.scope === 'platform' ? '(Platform Managed)' : p.host,
    port: p.port,
    encryption: p.encryption,
    username: p.scope === 'platform' ? '' : p.username,
    authorizedSenders: p.authorizedSenders,
    allowedCategories: p.allowedCategories?.length ? p.allowedCategories : ['*'],
    dailyLimit: p.dailyLimit,
    monthlyLimit: p.monthlyLimit,
    dailySent: p.dailySent,
    monthlySent: p.monthlySent,
    priority: p.priority,
    connectionStatus: p.connectionStatus,
    isActive: p.isActive,
    lastTestedAt: p.lastTestedAt,
    lastError: p.scope === 'platform' ? '' : p.lastError,
    recommendedSpfInclude: p.recommendedSpfInclude,
    dkimSelector: p.dkimSelector,
    quota: getProviderQuotaStatus(p, thresholds),
    createdAt: p.createdAt,
  };
}

router.get('/presets', (_req, res) => {
  res.json({ success: true, presets: PROVIDER_PRESETS });
});

router.get('/', async (req, res, next) => {
  try {
    const settings = await getPlatformSettings();
    const providers = await SmtpProvider.find({
      $or: [{ ownerId: req.user._id, scope: 'user' }, { scope: 'platform', isActive: true }],
    }).sort({ scope: -1, priority: 1 });

    for (const p of providers) {
      await resetProviderCountersIfNeeded(p);
    }

    const activeProviders = providers.filter((p) => p.isActive && p.connectionStatus !== 'down');
    const combinedQuota = activeProviders.reduce(
      (acc, p) => {
        acc.dailyLimit += p.dailyLimit || 0;
        acc.dailySent += p.dailySent || 0;
        acc.monthlyLimit += p.monthlyLimit || 0;
        acc.monthlySent += p.monthlySent || 0;
        return acc;
      },
      { dailyLimit: 0, dailySent: 0, monthlyLimit: 0, monthlySent: 0 }
    );
    combinedQuota.dailyRemaining = Math.max(0, combinedQuota.dailyLimit - combinedQuota.dailySent);
    combinedQuota.monthlyRemaining = Math.max(0, combinedQuota.monthlyLimit - combinedQuota.monthlySent);

    res.json({
      success: true,
      providers: providers.map((p) => formatProvider(p, settings.alertThresholds)),
      combinedQuota,
    });
  } catch (err) {
    next(err);
  }
});

const providerSchema = z.object({
  name: z.string().min(2).max(100),
  type: z.enum(['gmail', 'outlook', 'custom', 'external', 'self_hosted', 'brevo_api', 'resend_api', 'http_relay']),
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  encryption: z.enum(['tls', 'starttls', 'none']).default('starttls'),
  username: z.string().optional().default(''),
  password: z.string().optional().default(''),
  authorizedSenders: z.array(z.string().min(1)).min(1),
  allowedCategories: z.array(z.string().min(1)).optional().default(['*']),
  dailyLimit: z.number().int().min(1).default(100),
  monthlyLimit: z.number().int().min(1).default(3000),
  priority: z.number().int().min(1).max(1000).default(10),
  isActive: z.boolean().default(true),
  recommendedSpfInclude: z.string().optional().default(''),
  dkimSelector: z.string().optional().default('velomail'),
  dkimPublicKey: z.string().optional().default(''),
  allowInsecureTlsInDev: z.boolean().optional().default(false),
});

router.post('/', validateBody(providerSchema), async (req, res, next) => {
  try {
    const settings = await getPlatformSettings();
    if (!settings.allowUserSmtp && req.user.role !== 'super_admin') {
      return res.status(403).json({ success: false, error: 'User SMTP providers are disabled by administrator' });
    }

    const preset = PROVIDER_PRESETS[req.body.type] || {};
    const provider = await SmtpProvider.create({
      ownerId: req.user._id,
      scope: 'user',
      name: req.body.name.trim(),
      type: req.body.type,
      host: req.body.host.trim(),
      port: req.body.port,
      encryption: req.body.encryption,
      username: req.body.username.trim(),
      credentialsEncrypted: req.body.password ? encryptSecret(req.body.password) : '',
      authorizedSenders: req.body.authorizedSenders.map((s) => s.trim().toLowerCase()),
      allowedCategories: (req.body.allowedCategories?.length ? req.body.allowedCategories : ['*']).map((c) => c.trim().toLowerCase()),
      dailyLimit: req.body.dailyLimit,
      monthlyLimit: req.body.monthlyLimit,
      priority: req.body.priority,
      isActive: req.body.isActive,
      recommendedSpfInclude: req.body.recommendedSpfInclude || preset.recommendedSpfInclude || '',
      dkimSelector: req.body.dkimSelector || 'velomail',
      dkimPublicKey: req.body.dkimPublicKey || '',
      allowInsecureTlsInDev: req.body.allowInsecureTlsInDev,
    });

    await recordAuditLog({
      actorId: req.user._id,
      actorEmail: req.user.email,
      actorRole: req.user.role,
      action: 'provider.create',
      resourceType: 'smtp_provider',
      resourceId: provider._id,
      req,
    });

    res.status(201).json({ success: true, provider: formatProvider(provider, settings.alertThresholds) });
  } catch (err) {
    next(err);
  }
});

router.put('/:id', validateBody(providerSchema.partial()), async (req, res, next) => {
  try {
    const provider = await SmtpProvider.findOne({ _id: req.params.id, ownerId: req.user._id, scope: 'user' });
    if (!provider) {
      return res.status(404).json({ success: false, error: 'Provider not found' });
    }

    const fields = [
      'name',
      'type',
      'host',
      'port',
      'encryption',
      'username',
      'dailyLimit',
      'monthlyLimit',
      'priority',
      'isActive',
      'recommendedSpfInclude',
      'dkimSelector',
      'dkimPublicKey',
      'allowInsecureTlsInDev',
    ];
    for (const f of fields) {
      if (req.body[f] !== undefined) provider[f] = req.body[f];
    }
    if (req.body.authorizedSenders !== undefined) {
      provider.authorizedSenders = req.body.authorizedSenders.map((s) => s.trim().toLowerCase());
    }
    if (req.body.allowedCategories !== undefined) {
      provider.allowedCategories = (req.body.allowedCategories.length ? req.body.allowedCategories : ['*']).map((c) => c.trim().toLowerCase());
    }
    if (req.body.password) {
      provider.credentialsEncrypted = encryptSecret(req.body.password);
    }

    await provider.save();
    res.json({ success: true, provider: formatProvider(provider) });
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const deleted = await SmtpProvider.findOneAndDelete({
      _id: req.params.id,
      ownerId: req.user._id,
      scope: 'user',
    });
    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Provider not found' });
    }
    res.json({ success: true, message: 'Provider deleted' });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/test', async (req, res, next) => {
  try {
    const provider = await SmtpProvider.findOne({ _id: req.params.id, ownerId: req.user._id, scope: 'user' });
    if (!provider) {
      return res.status(404).json({ success: false, error: 'Provider not found' });
    }
    const result = await testProviderConnection(provider);
    res.json({ success: result.ok, ...result });
  } catch (err) {
    next(err);
  }
});

router.post(
  '/:id/send-test',
  validateBody(
    z.object({
      from: z.string().min(3),
      to: z.string().email(),
      subject: z.string().optional(),
    })
  ),
  async (req, res, next) => {
    try {
      const provider = await SmtpProvider.findOne({ _id: req.params.id, ownerId: req.user._id, scope: 'user' });
      if (!provider) {
        return res.status(404).json({ success: false, error: 'Provider not found' });
      }
      const info = await sendMailThroughProvider(provider, {
        publicId: `test_${Date.now()}`,
        from: req.body.from,
        to: [req.body.to],
        subject: req.body.subject || 'VeloMail SMTP Provider Test',
        html: '<p>This is a test email from <strong>VeloMail</strong> verifying your SMTP provider configuration.</p>',
        text: 'This is a test email from VeloMail verifying your SMTP provider configuration.',
      });
      res.json({ success: true, message: 'Test email sent', ...info });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  }
);

export default router;
