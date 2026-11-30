import { AuditLog } from '../models/AuditLog.js';

export async function recordAuditLog({
  actorId = null,
  actorEmail = '',
  actorRole = 'anonymous',
  action,
  resourceType = '',
  resourceId = '',
  req = null,
  status = 'success',
  suspicious = false,
  details = {},
}) {
  try {
    const ipAddress = req
      ? (req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || '')
      : '';
    const userAgent = req ? (req.headers['user-agent'] || '') : '';
    await AuditLog.create({
      actorId,
      actorEmail,
      actorRole,
      action,
      resourceType,
      resourceId: resourceId ? String(resourceId) : '',
      ipAddress,
      userAgent,
      status,
      suspicious,
      details,
    });
  } catch (err) {
    // Audit logging should never crash request flow
    console.error('AuditLog write error:', err.message);
  }
}
