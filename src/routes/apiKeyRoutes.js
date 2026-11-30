import express from 'express';
import { z } from 'zod';
import { ApiKey } from '../models/ApiKey.js';
import { Project } from '../models/Project.js';
import { authenticateApiKeyOrJwt } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { generateApiKey } from '../utils/crypto.js';
import { recordAuditLog } from '../services/auditService.js';

const router = express.Router();

const createKeySchema = z.object({
  name: z.string().min(2).max(100),
  projectId: z.string().optional(),
  permissions: z.array(z.string()).optional(),
  allowedDomains: z.array(z.string()).optional(),
  allowedIps: z.array(z.string()).optional(),
  rateLimitPerMinute: z.number().int().min(1).max(10000).optional(),
  expiresAt: z.string().datetime().nullable().optional(),
});

router.get('/', authenticateApiKeyOrJwt('api_keys:read'), async (req, res, next) => {
  try {
    const keys = await ApiKey.find({ userId: req.user._id })
      .populate('projectId', 'name slug')
      .sort({ createdAt: -1 })
      .lean();
    res.json({ success: true, apiKeys: keys });
  } catch (err) {
    next(err);
  }
});

router.post('/', authenticateApiKeyOrJwt('api_keys:write'), validateBody(createKeySchema), async (req, res, next) => {
  try {
    let project;
    if (req.body.projectId) {
      project = await Project.findOne({ _id: req.body.projectId, userId: req.user._id });
      if (!project) {
        return res.status(404).json({ success: false, error: 'Project not found' });
      }
    } else {
      project = await Project.findOne({ userId: req.user._id }).sort({ createdAt: 1 });
      if (!project) {
        project = await Project.create({
          userId: req.user._id,
          name: 'Default Project',
          slug: 'default-project',
        });
      }
    }

    const { fullKey, keyPrefix, keyHash } = generateApiKey();
    const apiKey = await ApiKey.create({
      userId: req.user._id,
      projectId: project._id,
      name: req.body.name.trim(),
      keyPrefix,
      keyHash,
      permissions: req.body.permissions?.length
        ? req.body.permissions
        : ['emails:send', 'emails:read', 'domains:read', 'templates:read', 'usage:read'],
      allowedDomains: (req.body.allowedDomains || []).map((d) => d.trim().toLowerCase()).filter(Boolean),
      allowedIps: (req.body.allowedIps || []).map((ip) => ip.trim()).filter(Boolean),
      rateLimitPerMinute: req.body.rateLimitPerMinute || 60,
      expiresAt: req.body.expiresAt ? new Date(req.body.expiresAt) : null,
    });

    await recordAuditLog({
      actorId: req.user._id,
      actorEmail: req.user.email,
      actorRole: req.user.role,
      action: 'api_key.create',
      resourceType: 'api_key',
      resourceId: apiKey._id,
      req,
      details: { name: apiKey.name, keyPrefix },
    });

    res.status(201).json({
      success: true,
      key: fullKey, // Shown ONLY ONCE during creation
      apiKey: {
        _id: apiKey._id,
        name: apiKey.name,
        keyPrefix: apiKey.keyPrefix,
        projectId: apiKey.projectId,
        permissions: apiKey.permissions,
        allowedDomains: apiKey.allowedDomains,
        allowedIps: apiKey.allowedIps,
        rateLimitPerMinute: apiKey.rateLimitPerMinute,
        expiresAt: apiKey.expiresAt,
        createdAt: apiKey.createdAt,
      },
    });
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', authenticateApiKeyOrJwt('api_keys:write'), async (req, res, next) => {
  try {
    const key = await ApiKey.findOne({ _id: req.params.id, userId: req.user._id });
    if (!key) {
      return res.status(404).json({ success: false, error: 'API key not found' });
    }
    key.revokedAt = new Date();
    await key.save();

    await recordAuditLog({
      actorId: req.user._id,
      actorEmail: req.user.email,
      actorRole: req.user.role,
      action: 'api_key.revoke',
      resourceType: 'api_key',
      resourceId: key._id,
      req,
    });

    res.json({ success: true, message: 'API key revoked' });
  } catch (err) {
    next(err);
  }
});

export default router;
