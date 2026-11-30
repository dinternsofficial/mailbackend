import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { env } from '../config/env.js';
import { User } from '../models/User.js';
import { Session } from '../models/Session.js';
import { Project } from '../models/Project.js';
import { validateBody } from '../middleware/validate.js';
import { authenticateJwt, getRequestIp } from '../middleware/auth.js';
import { getPlatformSettings } from '../services/platformService.js';
import { ensurePredefinedTemplatesForUser } from '../services/templateService.js';
import { sendSystemEmail } from '../services/systemMailer.js';
import { recordAuditLog } from '../services/auditService.js';
import {
  decryptSecret,
  encryptSecret,
  generateSecureToken,
  generateTotpSecret,
  getTotpUri,
  hashToken,
  verifyTotpCode,
} from '../utils/crypto.js';

const router = express.Router();

function sanitizeUser(user) {
  return {
    id: String(user._id),
    name: user.name,
    email: user.email,
    role: user.role,
    isEmailVerified: user.isEmailVerified,
    approvalStatus: user.approvalStatus,
    twoFactorEnabled: user.twoFactorEnabled,
    dailyLimit: user.dailyLimit,
    monthlyLimit: user.monthlyLimit,
    retentionDays: user.retentionDays,
    trackingPrivacyOptIn: user.trackingPrivacyOptIn,
    lastLoginAt: user.lastLoginAt,
    createdAt: user.createdAt,
  };
}

function setAuthCookies(res, accessToken, refreshToken) {
  const base = {
    httpOnly: true,
    secure: env.cookieSecure,
    sameSite: env.cookieSecure ? 'none' : 'lax',
    domain: env.cookieDomain,
  };
  res.cookie('accessToken', accessToken, { ...base, maxAge: 15 * 60 * 1000 });
  res.cookie('refreshToken', refreshToken, { ...base, maxAge: 7 * 24 * 60 * 60 * 1000 });
}

function clearAuthCookies(res) {
  const base = {
    httpOnly: true,
    secure: env.cookieSecure,
    sameSite: env.cookieSecure ? 'none' : 'lax',
    domain: env.cookieDomain,
  };
  res.clearCookie('accessToken', base);
  res.clearCookie('refreshToken', base);
}

async function issueSessionTokens(user, req, res) {
  const accessToken = jwt.sign(
    { sub: String(user._id), role: user.role },
    env.jwtAccessSecret,
    { expiresIn: env.accessTokenExpiresIn }
  );
  const rawRefresh = generateSecureToken(32);
  const refreshToken = jwt.sign(
    { sub: String(user._id), jti: rawRefresh },
    env.jwtRefreshSecret,
    { expiresIn: env.refreshTokenExpiresIn }
  );

  await Session.create({
    userId: user._id,
    tokenHash: hashToken(refreshToken),
    ipAddress: getRequestIp(req),
    userAgent: req.headers['user-agent'] || '',
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
  });

  setAuthCookies(res, accessToken, refreshToken);
  return { accessToken };
}

router.get('/setup-status', async (_req, res, next) => {
  try {
    const [adminCount, settings] = await Promise.all([
      User.countDocuments({ role: 'super_admin' }),
      getPlatformSettings(),
    ]);
    res.json({
      success: true,
      needsAdminSetup: adminCount === 0,
      requireSetupToken: Boolean(env.adminSetupToken),
      registrationEnabled: settings.registrationEnabled,
      maintenanceMode: settings.maintenanceMode,
    });
  } catch (err) {
    next(err);
  }
});

const setupAdminSchema = z.object({
  name: z.string().min(2).max(100),
  email: z.string().email(),
  password: z.string().min(10).max(128),
  setupToken: z.string().optional(),
});

router.post('/setup-admin', validateBody(setupAdminSchema), async (req, res, next) => {
  try {
    if (!env.allowWebInitialSetup) {
      return res.status(403).json({ success: false, error: 'Web initial admin setup is disabled' });
    }
    const existingAdmin = await User.countDocuments({ role: 'super_admin' });
    if (existingAdmin > 0) {
      return res.status(409).json({ success: false, error: 'Super Admin already configured' });
    }
    if (env.adminSetupToken && req.body.setupToken !== env.adminSetupToken) {
      return res.status(403).json({ success: false, error: 'Invalid admin setup token' });
    }

    const passwordHash = await bcrypt.hash(req.body.password, 12);
    const admin = await User.create({
      name: req.body.name.trim(),
      email: req.body.email.toLowerCase().trim(),
      passwordHash,
      role: 'super_admin',
      isEmailVerified: true,
      approvalStatus: 'approved',
      dailyLimit: 50000,
      monthlyLimit: 1000000,
    });

    await Project.create({
      userId: admin._id,
      name: 'Default Project',
      slug: 'default-project',
      description: 'Initial Super Admin project',
    });
    await ensurePredefinedTemplatesForUser(admin._id);
    await getPlatformSettings();

    await recordAuditLog({
      actorId: admin._id,
      actorEmail: admin.email,
      actorRole: admin.role,
      action: 'admin.initial_setup',
      req,
    });

    await issueSessionTokens(admin, req, res);
    res.status(201).json({ success: true, user: sanitizeUser(admin) });
  } catch (err) {
    next(err);
  }
});

const registerSchema = z.object({
  name: z.string().min(2).max(100),
  email: z.string().email(),
  password: z.string().min(8).max(128),
});

router.post('/register', validateBody(registerSchema), async (req, res, next) => {
  try {
    const settings = await getPlatformSettings();
    if (!settings.registrationEnabled) {
      return res.status(403).json({ success: false, error: 'New user registrations are currently disabled' });
    }

    const email = req.body.email.toLowerCase().trim();
    const existing = await User.findOne({ email });
    if (existing) {
      return res.status(409).json({ success: false, error: 'An account with this email already exists' });
    }

    const passwordHash = await bcrypt.hash(req.body.password, 12);
    const rawVerifyToken = generateSecureToken(24);
    const verifyHash = hashToken(rawVerifyToken);

    const approvalStatus = settings.requireAdminApproval ? 'pending' : 'approved';
    const dailyLimit = settings.requireAdminApproval
      ? settings.sandboxDailyLimit
      : settings.defaultDailyLimit;
    const monthlyLimit = settings.requireAdminApproval
      ? settings.sandboxMonthlyLimit
      : settings.defaultMonthlyLimit;

    const user = await User.create({
      name: req.body.name.trim(),
      email,
      passwordHash,
      role: 'user',
      isEmailVerified: false,
      emailVerificationTokenHash: verifyHash,
      emailVerificationExpires: new Date(Date.now() + 24 * 60 * 60 * 1000),
      approvalStatus,
      dailyLimit,
      monthlyLimit,
      retentionDays: settings.defaultRetentionDays,
    });

    await Project.create({
      userId: user._id,
      name: 'Default Project',
      slug: 'default-project',
      description: 'Auto-created default workspace project',
    });
    await ensurePredefinedTemplatesForUser(user._id);

    const verifyUrl = `${env.frontendUrl}/verify-email?token=${rawVerifyToken}`;
    const mailInfo = await sendSystemEmail({
      to: email,
      subject: `Verify your ${env.appName} account`,
      html: `<p>Hi ${user.name},</p><p>Verify your email by clicking <a href="${verifyUrl}">here</a>.</p>`,
      text: `Hi ${user.name}, verify your email at: ${verifyUrl}`,
    });

    await recordAuditLog({
      actorId: user._id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'auth.register',
      req,
    });

    res.status(201).json({
      success: true,
      message: 'Account registered. Please verify your email address.',
      user: sanitizeUser(user),
      ...(mailInfo.mode === 'dev_log' && !env.isProd ? { devVerificationToken: rawVerifyToken } : {}),
    });
  } catch (err) {
    next(err);
  }
});

router.post('/verify-email', validateBody(z.object({ token: z.string().min(10) })), async (req, res, next) => {
  try {
    const tokenHash = hashToken(req.body.token);
    const user = await User.findOne({
      emailVerificationTokenHash: tokenHash,
      emailVerificationExpires: { $gt: new Date() },
    }).select('+emailVerificationTokenHash +emailVerificationExpires');

    if (!user) {
      return res.status(400).json({ success: false, error: 'Invalid or expired verification token' });
    }

    user.isEmailVerified = true;
    user.emailVerificationTokenHash = undefined;
    user.emailVerificationExpires = undefined;
    await user.save();

    await recordAuditLog({
      actorId: user._id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'auth.verify_email',
      req,
    });

    res.json({ success: true, message: 'Email verified successfully' });
  } catch (err) {
    next(err);
  }
});

router.post('/resend-verification', validateBody(z.object({ email: z.string().email() })), async (req, res, next) => {
  try {
    const user = await User.findOne({ email: req.body.email.toLowerCase().trim() });
    if (user && !user.isEmailVerified) {
      const rawToken = generateSecureToken(24);
      user.emailVerificationTokenHash = hashToken(rawToken);
      user.emailVerificationExpires = new Date(Date.now() + 24 * 60 * 60 * 1000);
      await user.save();

      const verifyUrl = `${env.frontendUrl}/verify-email?token=${rawToken}`;
      const mailInfo = await sendSystemEmail({
        to: user.email,
        subject: `Verify your ${env.appName} account`,
        html: `<p>Verify your email: <a href="${verifyUrl}">Verify Email</a></p>`,
        text: `Verify your email: ${verifyUrl}`,
      });
      if (mailInfo.mode === 'smtp_error') {
        return res.status(502).json({
          success: false,
          error: `SMTP failed to send verification email: ${mailInfo.error}`,
        });
      }
      if (mailInfo.mode === 'dev_log' && env.isProd) {
        return res.status(503).json({
          success: false,
          error: 'System SMTP is not configured. Please configure SYSTEM_SMTP or a Platform SMTP Provider.',
        });
      }
      return res.json({
        success: true,
        message: 'Verification email sent! Please check your inbox and spam folder.',
        ...(mailInfo.mode === 'dev_log' && !env.isProd ? { devVerificationToken: rawToken } : {}),
      });
    }
    res.json({
      success: true,
      message: 'If the account exists and is unverified, a verification email has been sent.',
    });
  } catch (err) {
    next(err);
  }
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
  totpCode: z.string().optional(),
});

router.post('/login', validateBody(loginSchema), async (req, res, next) => {
  try {
    const email = req.body.email.toLowerCase().trim();
    const user = await User.findOne({ email }).select('+passwordHash +twoFactorSecretEncrypted');

    if (!user) {
      await recordAuditLog({
        actorEmail: email,
        action: 'auth.login_failed',
        req,
        status: 'failure',
        details: { reason: 'user_not_found' },
      });
      return res.status(401).json({ success: false, error: 'Invalid email or password' });
    }

    if (user.lockUntil && user.lockUntil.getTime() > Date.now()) {
      return res.status(423).json({
        success: false,
        error: 'Account temporarily locked due to multiple failed login attempts. Try again later.',
      });
    }

    const passwordValid = await bcrypt.compare(req.body.password, user.passwordHash);
    if (!passwordValid) {
      const attempts = (user.failedLoginAttempts || 0) + 1;
      const lockUntil = attempts >= 5 ? new Date(Date.now() + 15 * 60 * 1000) : null;
      await User.updateOne(
        { _id: user._id },
        { $set: { failedLoginAttempts: attempts, lockUntil } }
      );
      await recordAuditLog({
        actorId: user._id,
        actorEmail: user.email,
        actorRole: user.role,
        action: 'auth.login_failed',
        req,
        status: attempts >= 5 ? 'flagged' : 'failure',
        suspicious: attempts >= 5,
        details: { attempts },
      });
      return res.status(401).json({ success: false, error: 'Invalid email or password' });
    }

    if (user.approvalStatus === 'suspended' || user.approvalStatus === 'blocked') {
      return res.status(403).json({
        success: false,
        error: `Account is ${user.approvalStatus}${user.suspensionReason ? `: ${user.suspensionReason}` : ''}`,
      });
    }

    if (!user.isEmailVerified) {
      return res.status(403).json({
        success: false,
        error: 'Please verify your email address before signing in',
        requiresEmailVerification: true,
      });
    }

    if (user.twoFactorEnabled) {
      if (!req.body.totpCode) {
        return res.status(200).json({
          success: false,
          requiresTwoFactor: true,
          message: 'Two-factor authentication code required',
        });
      }
      const secret = decryptSecret(user.twoFactorSecretEncrypted);
      if (!verifyTotpCode(secret, req.body.totpCode)) {
        return res.status(401).json({ success: false, error: 'Invalid two-factor authentication code' });
      }
    }

    user.failedLoginAttempts = 0;
    user.lockUntil = null;
    user.lastLoginAt = new Date();
    user.lastLoginIp = getRequestIp(req);
    await user.save();

    await issueSessionTokens(user, req, res);
    await recordAuditLog({
      actorId: user._id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'auth.login',
      req,
    });

    res.json({ success: true, user: sanitizeUser(user) });
  } catch (err) {
    next(err);
  }
});

router.post('/refresh', async (req, res, next) => {
  try {
    const refreshToken = req.cookies?.refreshToken;
    if (!refreshToken) {
      return res.status(401).json({ success: false, error: 'Refresh token missing' });
    }
    const payload = jwt.verify(refreshToken, env.jwtRefreshSecret);
    const tokenHash = hashToken(refreshToken);
    const session = await Session.findOne({ tokenHash, revokedAt: null });
    if (!session || session.expiresAt.getTime() <= Date.now()) {
      return res.status(401).json({ success: false, error: 'Session expired or revoked' });
    }

    const user = await User.findById(payload.sub);
    if (!user || user.approvalStatus === 'suspended' || user.approvalStatus === 'blocked') {
      return res.status(403).json({ success: false, error: 'Account unavailable' });
    }

    session.revokedAt = new Date();
    await session.save();
    await issueSessionTokens(user, req, res);
    res.json({ success: true, user: sanitizeUser(user) });
  } catch {
    return res.status(401).json({ success: false, error: 'Invalid refresh token' });
  }
});

router.post('/logout', async (req, res) => {
  const refreshToken = req.cookies?.refreshToken;
  if (refreshToken) {
    await Session.updateOne(
      { tokenHash: hashToken(refreshToken) },
      { $set: { revokedAt: new Date() } }
    ).catch(() => {});
  }
  clearAuthCookies(res);
  res.json({ success: true, message: 'Logged out' });
});

router.post('/logout-all', authenticateJwt, async (req, res, next) => {
  try {
    await Session.updateMany(
      { userId: req.user._id, revokedAt: null },
      { $set: { revokedAt: new Date() } }
    );
    clearAuthCookies(res);
    res.json({ success: true, message: 'All active sessions revoked' });
  } catch (err) {
    next(err);
  }
});

router.post('/forgot-password', validateBody(z.object({ email: z.string().email() })), async (req, res, next) => {
  try {
    const user = await User.findOne({ email: req.body.email.toLowerCase().trim() });
    let devResetToken;
    if (user) {
      const rawToken = generateSecureToken(24);
      user.passwordResetTokenHash = hashToken(rawToken);
      user.passwordResetExpires = new Date(Date.now() + 60 * 60 * 1000);
      await user.save();

      const resetUrl = `${env.frontendUrl}/reset-password?token=${rawToken}`;
      const info = await sendSystemEmail({
        to: user.email,
        subject: `Reset your ${env.appName} password`,
        html: `<p>Reset your password: <a href="${resetUrl}">Reset Password</a> (valid 60 mins).</p>`,
        text: `Reset your password: ${resetUrl}`,
      });
      if (info.mode === 'dev_log' && !env.isProd) devResetToken = rawToken;
    }

    res.json({
      success: true,
      message: 'If an account matches that email, a password reset link has been sent.',
      ...(devResetToken ? { devResetToken } : {}),
    });
  } catch (err) {
    next(err);
  }
});

router.post(
  '/reset-password',
  validateBody(z.object({ token: z.string().min(10), newPassword: z.string().min(8).max(128) })),
  async (req, res, next) => {
    try {
      const user = await User.findOne({
        passwordResetTokenHash: hashToken(req.body.token),
        passwordResetExpires: { $gt: new Date() },
      }).select('+passwordResetTokenHash +passwordResetExpires');

      if (!user) {
        return res.status(400).json({ success: false, error: 'Invalid or expired reset token' });
      }

      user.passwordHash = await bcrypt.hash(req.body.newPassword, 12);
      user.passwordResetTokenHash = undefined;
      user.passwordResetExpires = undefined;
      user.failedLoginAttempts = 0;
      user.lockUntil = null;
      await user.save();

      await Session.updateMany({ userId: user._id }, { $set: { revokedAt: new Date() } });
      await recordAuditLog({
        actorId: user._id,
        actorEmail: user.email,
        actorRole: user.role,
        action: 'auth.reset_password',
        req,
      });

      res.json({ success: true, message: 'Password reset successfully' });
    } catch (err) {
      next(err);
    }
  }
);

router.get('/me', authenticateJwt, async (req, res) => {
  res.json({ success: true, user: sanitizeUser(req.user) });
});

router.put(
  '/profile',
  authenticateJwt,
  validateBody(
    z.object({
      name: z.string().min(2).max(100).optional(),
      retentionDays: z.number().int().min(1).max(365).optional(),
      trackingPrivacyOptIn: z.boolean().optional(),
    })
  ),
  async (req, res, next) => {
    try {
      if (req.body.name !== undefined) req.user.name = req.body.name.trim();
      if (req.body.retentionDays !== undefined) req.user.retentionDays = req.body.retentionDays;
      if (req.body.trackingPrivacyOptIn !== undefined) {
        req.user.trackingPrivacyOptIn = req.body.trackingPrivacyOptIn;
      }
      await req.user.save();
      res.json({ success: true, user: sanitizeUser(req.user) });
    } catch (err) {
      next(err);
    }
  }
);

router.put(
  '/password',
  authenticateJwt,
  validateBody(
    z.object({
      currentPassword: z.string().min(1),
      newPassword: z.string().min(8).max(128),
    })
  ),
  async (req, res, next) => {
    try {
      const userWithHash = await User.findById(req.user._id).select('+passwordHash');
      const ok = await bcrypt.compare(req.body.currentPassword, userWithHash.passwordHash);
      if (!ok) {
        return res.status(400).json({ success: false, error: 'Current password is incorrect' });
      }
      userWithHash.passwordHash = await bcrypt.hash(req.body.newPassword, 12);
      await userWithHash.save();
      await recordAuditLog({
        actorId: req.user._id,
        actorEmail: req.user.email,
        actorRole: req.user.role,
        action: 'auth.change_password',
        req,
      });
      res.json({ success: true, message: 'Password updated successfully' });
    } catch (err) {
      next(err);
    }
  }
);

router.post('/2fa/setup', authenticateJwt, async (req, res, next) => {
  try {
    const secret = generateTotpSecret();
    await User.updateOne(
      { _id: req.user._id },
      { $set: { twoFactorSecretEncrypted: encryptSecret(secret) } }
    );
    const otpauthUrl = getTotpUri(secret, req.user.email);
    res.json({ success: true, secret, otpauthUrl });
  } catch (err) {
    next(err);
  }
});

router.post(
  '/2fa/verify',
  authenticateJwt,
  validateBody(z.object({ code: z.string().regex(/^\d{6}$/) })),
  async (req, res, next) => {
    try {
      const user = await User.findById(req.user._id).select('+twoFactorSecretEncrypted');
      if (!user.twoFactorSecretEncrypted) {
        return res.status(400).json({ success: false, error: '2FA setup has not been initiated' });
      }
      const secret = decryptSecret(user.twoFactorSecretEncrypted);
      if (!verifyTotpCode(secret, req.body.code)) {
        return res.status(400).json({ success: false, error: 'Invalid verification code' });
      }
      user.twoFactorEnabled = true;
      await user.save();
      res.json({ success: true, message: 'Two-factor authentication enabled', user: sanitizeUser(user) });
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  '/2fa/disable',
  authenticateJwt,
  validateBody(z.object({ code: z.string().regex(/^\d{6}$/) })),
  async (req, res, next) => {
    try {
      const user = await User.findById(req.user._id).select('+twoFactorSecretEncrypted');
      if (!user.twoFactorEnabled) {
        return res.status(400).json({ success: false, error: '2FA is not enabled' });
      }
      const secret = decryptSecret(user.twoFactorSecretEncrypted);
      if (!verifyTotpCode(secret, req.body.code)) {
        return res.status(400).json({ success: false, error: 'Invalid verification code' });
      }
      user.twoFactorEnabled = false;
      user.twoFactorSecretEncrypted = '';
      await user.save();
      res.json({ success: true, message: 'Two-factor authentication disabled', user: sanitizeUser(user) });
    } catch (err) {
      next(err);
    }
  }
);

export default router;
