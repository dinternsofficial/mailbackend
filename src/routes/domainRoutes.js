import express from 'express';
import { z } from 'zod';
import { Domain } from '../models/Domain.js';
import { authenticateApiKeyOrJwt } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import { buildExpectedDnsRecords, verifyDomainDns } from '../services/domainService.js';
import { recordAuditLog } from '../services/auditService.js';

const router = express.Router();

const domainRegex = /^(?!-)[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

router.get('/', authenticateApiKeyOrJwt('domains:read'), async (req, res, next) => {
  try {
    const domains = await Domain.find({ userId: req.user._id }).sort({ createdAt: -1 }).lean();
    res.json({ success: true, domains });
  } catch (err) {
    next(err);
  }
});

router.post(
  '/',
  authenticateApiKeyOrJwt('domains:write'),
  validateBody(
    z.object({
      domain: z.string().regex(domainRegex, 'Invalid domain format'),
      projectId: z.string().optional(),
    })
  ),
  async (req, res, next) => {
    try {
      const domainName = req.body.domain.trim().toLowerCase();
      const existing = await Domain.findOne({ userId: req.user._id, domain: domainName });
      if (existing) {
        return res.status(409).json({ success: false, error: 'Domain already registered for your account' });
      }

      const dnsMeta = await buildExpectedDnsRecords(domainName, req.user._id);
      const domainDoc = await Domain.create({
        userId: req.user._id,
        projectId: req.body.projectId || null,
        domain: domainName,
        verificationToken: dnsMeta.verificationToken,
        dkimSelector: dnsMeta.dkimSelector,
        dnsRecords: dnsMeta.dnsRecords,
        providerAlignmentNote: dnsMeta.providerAlignmentNote,
        status: 'pending',
      });

      await recordAuditLog({
        actorId: req.user._id,
        actorEmail: req.user.email,
        actorRole: req.user.role,
        action: 'domain.add',
        resourceType: 'domain',
        resourceId: domainDoc._id,
        req,
        details: { domain: domainName },
      });

      res.status(201).json({ success: true, domain: domainDoc });
    } catch (err) {
      next(err);
    }
  }
);

router.get('/:id', authenticateApiKeyOrJwt('domains:read'), async (req, res, next) => {
  try {
    const domain = await Domain.findOne({ _id: req.params.id, userId: req.user._id });
    if (!domain) {
      return res.status(404).json({ success: false, error: 'Domain not found' });
    }
    res.json({ success: true, domain });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/verify', authenticateApiKeyOrJwt('domains:write'), async (req, res, next) => {
  try {
    const domain = await Domain.findOne({ _id: req.params.id, userId: req.user._id });
    if (!domain) {
      return res.status(404).json({ success: false, error: 'Domain not found' });
    }

    const updated = await verifyDomainDns(domain);
    await recordAuditLog({
      actorId: req.user._id,
      actorEmail: req.user.email,
      actorRole: req.user.role,
      action: 'domain.verify',
      resourceType: 'domain',
      resourceId: domain._id,
      req,
      details: { domain: domain.domain, status: updated.status },
    });

    res.json({ success: true, domain: updated });
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', authenticateApiKeyOrJwt('domains:write'), async (req, res, next) => {
  try {
    const deleted = await Domain.findOneAndDelete({ _id: req.params.id, userId: req.user._id });
    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Domain not found' });
    }
    res.json({ success: true, message: 'Domain removed' });
  } catch (err) {
    next(err);
  }
});

export default router;
