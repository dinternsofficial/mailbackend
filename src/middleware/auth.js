import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { User } from '../models/User.js';
import { ApiKey } from '../models/ApiKey.js';
import { hashToken } from '../utils/crypto.js';
import { getPlatformSettings } from '../services/platformService.js';
import { recordAuditLog } from '../services/auditService.js';

// Sliding-window in-memory rate tracker for per-API-key custom rate limits
const apiKeyRateBuckets = new Map();

function checkApiKeyRateLimit(keyId, limitPerMinute) {
  const now = Date.now();
  const windowStart = now - 60_000;
  const bucket = (apiKeyRateBuckets.get(keyId) || []).filter((ts) => ts > windowStart);
  if (bucket.length >= limitPerMinute) {
    apiKeyRateBuckets.set(keyId, bucket);
    return false;
  }
  bucket.push(now);
  apiKeyRateBuckets.set(keyId, bucket);
  return true;
}

export function getRequestIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  return req.ip || req.socket?.remoteAddress || '';
}

export async function authenticateJwt(req, res, next) {
  try {
    let token = req.cookies?.accessToken;
    if (!token && req.headers.authorization?.startsWith('Bearer ')) {
      const candidate = req.headers.authorization.slice(7).trim();
      if (!candidate.startsWith('mail_live_')) {
        token = candidate;
      }
    }

    if (!token) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }

    const payload = jwt.verify(token, env.jwtAccessSecret);
    const user = await User.findById(payload.sub);
    if (!user) {
      return res.status(401).json({ success: false, error: 'User account not found' });
    }
    if (user.approvalStatus === 'suspended' || user.approvalStatus === 'blocked') {
      return res.status(403).json({
        success: false,
        error: `Account is ${user.approvalStatus}${user.suspensionReason ? `: ${user.suspensionReason}` : ''}`,
      });
    }

    req.user = user;
    req.authType = 'jwt';
    next();
  } catch {
    return res.status(401).json({ success: false, error: 'Invalid or expired session token' });
  }
}

export function authenticateApiKeyOrJwt(requiredPermission = null) {
  return async (req, res, next) => {
    try {
      const authHeader = req.headers.authorization || '';
      if (authHeader.startsWith('Bearer mail_live_')) {
        const rawKey = authHeader.slice(7).trim();
        const keyHash = hashToken(rawKey);
        const apiKey = await ApiKey.findOne({ keyHash }).select('+keyHash');
        if (!apiKey || apiKey.revokedAt) {
          return res.status(401).json({ success: false, error: 'Invalid or revoked API key' });
        }
        if (apiKey.expiresAt && apiKey.expiresAt.getTime() <= Date.now()) {
          return res.status(401).json({ success: false, error: 'API key has expired' });
        }

        if (requiredPermission && !apiKey.permissions.includes(requiredPermission) && !apiKey.permissions.includes('*')) {
          return res.status(403).json({
            success: false,
            error: `API key lacks required permission: ${requiredPermission}`,
          });
        }

        // IP restriction check
        const clientIp = getRequestIp(req).replace(/^::ffff:/, '');
        if (apiKey.allowedIps && apiKey.allowedIps.length > 0) {
          if (!apiKey.allowedIps.includes(clientIp)) {
            await recordAuditLog({
              actorId: apiKey.userId,
              action: 'api_key.ip_blocked',
              resourceType: 'api_key',
              resourceId: apiKey._id,
              req,
              status: 'flagged',
              suspicious: true,
              details: { clientIp, allowedIps: apiKey.allowedIps },
            });
            return res.status(403).json({ success: false, error: 'Client IP not allowed for this API key' });
          }
        }

        // Per-key rate limit check
        if (!checkApiKeyRateLimit(String(apiKey._id), apiKey.rateLimitPerMinute || 60)) {
          return res.status(429).json({
            success: false,
            error: 'API key rate limit exceeded. Please retry later.',
          });
        }

        const user = await User.findById(apiKey.userId);
        if (!user) {
          return res.status(401).json({ success: false, error: 'API key owner not found' });
        }
        if (user.approvalStatus === 'suspended' || user.approvalStatus === 'blocked') {
          return res.status(403).json({ success: false, error: `Account is ${user.approvalStatus}` });
        }

        // Update lastUsedAt asynchronously
        ApiKey.updateOne({ _id: apiKey._id }, { $set: { lastUsedAt: new Date() } }).catch(() => {});

        req.user = user;
        req.apiKey = apiKey;
        req.authType = 'api_key';
        return next();
      }

      // Fallback to JWT cookie/token for dashboard usage
      return authenticateJwt(req, res, next);
    } catch (err) {
      return next(err);
    }
  };
}

export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ success: false, error: 'Insufficient privileges' });
    }
    next();
  };
}

export async function checkMaintenanceMode(req, res, next) {
  try {
    if (
      req.path.startsWith('/api/v1/auth') ||
      req.path.startsWith('/api/v1/health') ||
      req.path.startsWith('/api/v1/admin') ||
      req.path.startsWith('/api/docs')
    ) {
      return next();
    }
    const settings = await getPlatformSettings();
    if (settings.maintenanceMode && req.user?.role !== 'super_admin') {
      return res.status(503).json({
        success: false,
        error: 'Platform is currently in maintenance mode. Please try again shortly.',
      });
    }
    next();
  } catch (err) {
    next(err);
  }
}
