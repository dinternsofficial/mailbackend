import express from 'express';
import mongoose from 'mongoose';
import { Email } from '../models/Email.js';
import { EmailEvent } from '../models/EmailEvent.js';
import { flushDueEmails, getQueueStats } from '../queues/emailQueue.js';
import { env } from '../config/env.js';

const router = express.Router();

const TRANSPARENT_GIF = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64'
);

router.get('/health', async (_req, res) => {
  const dbConnected = mongoose.connection.readyState === 1;
  const queue = await Promise.race([
    getQueueStats().catch(() => ({ driver: 'unavailable' })),
    new Promise((resolve) => setTimeout(() => resolve({ driver: 'timeout' }), 2000)),
  ]);
  res.json({
    success: true,
    service: env.appName,
    status: dbConnected ? 'operational' : 'degraded',
    database: dbConnected ? 'connected' : 'disconnected',
    queueDriver: queue.driver,
    timestamp: new Date().toISOString(),
  });
});

// Privacy-aware 1x1 open tracking pixel
router.get('/track/open/:trackingId.gif', async (req, res) => {
  try {
    const email = await Email.findOneAndUpdate(
      { trackingId: req.params.trackingId, trackOpens: true },
      { $inc: { openCount: 1 } }
    );
    if (email) {
      await EmailEvent.create({
        emailId: email._id,
        userId: email.userId,
        type: 'opened',
        details: 'Open tracking pixel loaded (subject to client privacy protections)',
      });
    }
  } catch {
    // Never fail image delivery
  }
  res.setHeader('Content-Type', 'image/gif');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.send(TRANSPARENT_GIF);
});

// Privacy-aware click redirect tracker
router.get('/track/click/:trackingId', async (req, res) => {
  const rawUrl = String(req.query.url || '');
  let safeUrl = null;
  try {
    const parsed = new URL(rawUrl);
    if (['http:', 'https:'].includes(parsed.protocol)) {
      safeUrl = parsed.toString();
    }
  } catch {
    safeUrl = null;
  }

  if (!safeUrl) {
    return res.status(400).json({ success: false, error: 'Invalid redirect URL' });
  }

  try {
    const email = await Email.findOneAndUpdate(
      { trackingId: req.params.trackingId, trackClicks: true },
      { $inc: { clickCount: 1 } }
    );
    if (email) {
      await EmailEvent.create({
        emailId: email._id,
        userId: email.userId,
        type: 'clicked',
        details: `Link clicked: ${safeUrl}`,
      });
    }
  } catch {
    // Continue redirect
  }

  return res.redirect(302, safeUrl);
});

// Serverless / Free-Tier Cron Fallback endpoint to flush due/scheduled emails
router.post('/internal/cron/flush', async (req, res, next) => {
  try {
    if (env.cronSecret && req.headers['x-cron-secret'] !== env.cronSecret) {
      return res.status(401).json({ success: false, error: 'Invalid cron secret' });
    }
    const results = await flushDueEmails(50);
    res.json({ success: true, processed: results.length, results });
  } catch (err) {
    next(err);
  }
});

export default router;
