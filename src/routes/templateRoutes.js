import express from 'express';
import { z } from 'zod';
import { EmailTemplate } from '../models/EmailTemplate.js';
import { authenticateApiKeyOrJwt } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import {
  ensurePredefinedTemplatesForUser,
  extractTemplateVariables,
  renderEmailTemplate,
} from '../services/templateService.js';
import { sanitizeTemplateHtml } from '../utils/security.js';
import { SmtpProvider } from '../models/SmtpProvider.js';
import { sendMailThroughProvider } from '../services/smtpService.js';

const router = express.Router();

function toSlug(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `tpl-${Date.now()}`;
}

router.get('/', authenticateApiKeyOrJwt('templates:read'), async (req, res, next) => {
  try {
    await ensurePredefinedTemplatesForUser(req.user._id);
    const templates = await EmailTemplate.find({ userId: req.user._id })
      .sort({ isPredefined: -1, updatedAt: -1 })
      .lean();
    res.json({ success: true, templates });
  } catch (err) {
    next(err);
  }
});

const templateSchema = z.object({
  name: z.string().min(2).max(120),
  projectId: z.string().nullable().optional(),
  category: z
    .enum([
      'otp',
      'welcome',
      'password_reset',
      'payment',
      'enrollment',
      'offer_letter',
      'certificate',
      'completion',
      'notification',
      'custom',
    ])
    .optional(),
  subject: z.string().min(1).max(300),
  html: z.string().min(1),
  text: z.string().optional().default(''),
});

router.post('/', authenticateApiKeyOrJwt('templates:write'), validateBody(templateSchema), async (req, res, next) => {
  try {
    const cleanHtml = sanitizeTemplateHtml(req.body.html);
    const variables = extractTemplateVariables(req.body.subject, cleanHtml, req.body.text);
    const baseSlug = toSlug(req.body.name);
    const exists = await EmailTemplate.findOne({ userId: req.user._id, slug: baseSlug });
    const slug = exists ? `${baseSlug}-${Date.now().toString(36)}` : baseSlug;

    const template = await EmailTemplate.create({
      userId: req.user._id,
      projectId: req.body.projectId || null,
      name: req.body.name.trim(),
      slug,
      category: req.body.category || 'custom',
      subject: req.body.subject,
      html: cleanHtml,
      text: req.body.text,
      variables,
      isPredefined: false,
      currentVersion: 1,
      versions: [
        {
          version: 1,
          subject: req.body.subject,
          html: cleanHtml,
          text: req.body.text,
          savedAt: new Date(),
        },
      ],
    });

    res.status(201).json({ success: true, template });
  } catch (err) {
    next(err);
  }
});

router.get('/:id', authenticateApiKeyOrJwt('templates:read'), async (req, res, next) => {
  try {
    const template = await EmailTemplate.findOne({ _id: req.params.id, userId: req.user._id });
    if (!template) return res.status(404).json({ success: false, error: 'Template not found' });
    res.json({ success: true, template });
  } catch (err) {
    next(err);
  }
});

router.put('/:id', authenticateApiKeyOrJwt('templates:write'), validateBody(templateSchema.partial()), async (req, res, next) => {
  try {
    const template = await EmailTemplate.findOne({ _id: req.params.id, userId: req.user._id });
    if (!template) return res.status(404).json({ success: false, error: 'Template not found' });

    if (req.body.name !== undefined) template.name = req.body.name.trim();
    if (req.body.category !== undefined) template.category = req.body.category;
    if (req.body.subject !== undefined) template.subject = req.body.subject;
    if (req.body.html !== undefined) template.html = sanitizeTemplateHtml(req.body.html);
    if (req.body.text !== undefined) template.text = req.body.text;

    template.variables = extractTemplateVariables(template.subject, template.html, template.text);
    template.currentVersion += 1;
    template.versions.push({
      version: template.currentVersion,
      subject: template.subject,
      html: template.html,
      text: template.text,
      savedAt: new Date(),
    });
    if (template.versions.length > 20) {
      template.versions = template.versions.slice(-20);
    }

    await template.save();
    res.json({ success: true, template });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/duplicate', authenticateApiKeyOrJwt('templates:write'), async (req, res, next) => {
  try {
    const orig = await EmailTemplate.findOne({ _id: req.params.id, userId: req.user._id });
    if (!orig) return res.status(404).json({ success: false, error: 'Template not found' });

    const name = `${orig.name} (Copy)`;
    const slug = `${orig.slug}-copy-${Date.now().toString(36)}`;
    const dup = await EmailTemplate.create({
      userId: req.user._id,
      projectId: orig.projectId,
      name,
      slug,
      category: orig.category,
      subject: orig.subject,
      html: orig.html,
      text: orig.text,
      variables: orig.variables,
      isPredefined: false,
      currentVersion: 1,
      versions: [{ version: 1, subject: orig.subject, html: orig.html, text: orig.text, savedAt: new Date() }],
    });
    res.status(201).json({ success: true, template: dup });
  } catch (err) {
    next(err);
  }
});

router.post(
  '/:id/restore-version',
  authenticateApiKeyOrJwt('templates:write'),
  validateBody(z.object({ version: z.number().int().min(1) })),
  async (req, res, next) => {
    try {
      const template = await EmailTemplate.findOne({ _id: req.params.id, userId: req.user._id });
      if (!template) return res.status(404).json({ success: false, error: 'Template not found' });

      const target = template.versions.find((v) => v.version === req.body.version);
      if (!target) return res.status(404).json({ success: false, error: 'Version not found' });

      template.subject = target.subject;
      template.html = target.html;
      template.text = target.text;
      template.variables = extractTemplateVariables(target.subject, target.html, target.text);
      template.currentVersion += 1;
      template.versions.push({
        version: template.currentVersion,
        subject: target.subject,
        html: target.html,
        text: target.text,
        savedAt: new Date(),
      });

      await template.save();
      res.json({ success: true, template });
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  '/:id/preview',
  authenticateApiKeyOrJwt('templates:read'),
  validateBody(z.object({ variables: z.record(z.any()).default({}) })),
  async (req, res, next) => {
    try {
      const template = await EmailTemplate.findOne({ _id: req.params.id, userId: req.user._id });
      if (!template) return res.status(404).json({ success: false, error: 'Template not found' });
      const rendered = renderEmailTemplate(template, req.body.variables);
      res.json({ success: true, rendered });
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  '/:id/test',
  authenticateApiKeyOrJwt('templates:write'),
  validateBody(
    z.object({
      to: z.string().email(),
      from: z.string().min(3),
      providerId: z.string().optional(),
      variables: z.record(z.any()).default({}),
    })
  ),
  async (req, res, next) => {
    try {
      const template = await EmailTemplate.findOne({ _id: req.params.id, userId: req.user._id });
      if (!template) return res.status(404).json({ success: false, error: 'Template not found' });

      const provider = req.body.providerId
        ? await SmtpProvider.findOne({ _id: req.body.providerId, ownerId: req.user._id })
        : await SmtpProvider.findOne({
            isActive: true,
            $or: [{ ownerId: req.user._id }, { scope: 'platform' }],
          }).sort({ scope: -1, priority: 1 });

      if (!provider) {
        return res.status(400).json({ success: false, error: 'No active SMTP provider configured to send test email' });
      }

      const rendered = renderEmailTemplate(template, req.body.variables);
      const info = await sendMailThroughProvider(provider, {
        publicId: `tpl_test_${Date.now()}`,
        from: req.body.from,
        to: [req.body.to],
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
      });

      res.json({ success: true, message: 'Test email sent', ...info });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  }
);

router.delete('/:id', authenticateApiKeyOrJwt('templates:write'), async (req, res, next) => {
  try {
    const deleted = await EmailTemplate.findOneAndDelete({ _id: req.params.id, userId: req.user._id });
    if (!deleted) return res.status(404).json({ success: false, error: 'Template not found' });
    res.json({ success: true, message: 'Template deleted' });
  } catch (err) {
    next(err);
  }
});

export default router;
