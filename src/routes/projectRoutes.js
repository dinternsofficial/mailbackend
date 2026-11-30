import express from 'express';
import { z } from 'zod';
import { Project } from '../models/Project.js';
import { Email } from '../models/Email.js';
import { ApiKey } from '../models/ApiKey.js';
import { authenticateJwt } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { recordAuditLog } from '../services/auditService.js';

const router = express.Router();
router.use(authenticateJwt);

function toSlug(name) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || `project-${Date.now()}`;
}

router.get('/', async (req, res, next) => {
  try {
    const projects = await Project.find({ userId: req.user._id }).sort({ createdAt: -1 }).lean();
    const counts = await Email.aggregate([
      { $match: { userId: req.user._id } },
      { $group: { _id: '$projectId', totalEmails: { $sum: 1 } } },
    ]);
    const keyCounts = await ApiKey.aggregate([
      { $match: { userId: req.user._id, revokedAt: null } },
      { $group: { _id: '$projectId', activeKeys: { $sum: 1 } } },
    ]);

    const emailMap = new Map(counts.map((c) => [String(c._id), c.totalEmails]));
    const keyMap = new Map(keyCounts.map((c) => [String(c._id), c.activeKeys]));

    res.json({
      success: true,
      projects: projects.map((p) => ({
        ...p,
        totalEmails: emailMap.get(String(p._id)) || 0,
        activeApiKeys: keyMap.get(String(p._id)) || 0,
      })),
    });
  } catch (err) {
    next(err);
  }
});

const projectSchema = z.object({
  name: z.string().min(2).max(100),
  description: z.string().max(500).optional(),
  defaultFromEmail: z.string().email().or(z.literal('')).optional(),
  defaultFromName: z.string().max(100).optional(),
});

router.post('/', validateBody(projectSchema), async (req, res, next) => {
  try {
    const baseSlug = toSlug(req.body.name);
    const exists = await Project.findOne({ userId: req.user._id, slug: baseSlug });
    const slug = exists ? `${baseSlug}-${Date.now().toString(36)}` : baseSlug;

    const project = await Project.create({
      userId: req.user._id,
      name: req.body.name.trim(),
      slug,
      description: req.body.description || '',
      defaultFromEmail: req.body.defaultFromEmail || '',
      defaultFromName: req.body.defaultFromName || '',
    });

    await recordAuditLog({
      actorId: req.user._id,
      actorEmail: req.user.email,
      actorRole: req.user.role,
      action: 'project.create',
      resourceType: 'project',
      resourceId: project._id,
      req,
    });

    res.status(201).json({ success: true, project });
  } catch (err) {
    next(err);
  }
});

router.put('/:id', validateBody(projectSchema.partial()), async (req, res, next) => {
  try {
    const project = await Project.findOne({ _id: req.params.id, userId: req.user._id });
    if (!project) {
      return res.status(404).json({ success: false, error: 'Project not found' });
    }
    if (req.body.name !== undefined) project.name = req.body.name.trim();
    if (req.body.description !== undefined) project.description = req.body.description;
    if (req.body.defaultFromEmail !== undefined) project.defaultFromEmail = req.body.defaultFromEmail;
    if (req.body.defaultFromName !== undefined) project.defaultFromName = req.body.defaultFromName;
    await project.save();
    res.json({ success: true, project });
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const project = await Project.findOneAndDelete({ _id: req.params.id, userId: req.user._id });
    if (!project) {
      return res.status(404).json({ success: false, error: 'Project not found' });
    }
    res.json({ success: true, message: 'Project deleted' });
  } catch (err) {
    next(err);
  }
});

export default router;
