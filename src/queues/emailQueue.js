import { Queue, Worker } from 'bullmq';
import IORedis from 'ioredis';
import { env } from '../config/env.js';
import { processEmailJob } from '../workers/emailWorker.js';
import { Email } from '../models/Email.js';

const QUEUE_NAME = 'velomail-emails';
const PRIORITY_MAP = { high: 1, normal: 5, low: 10 };

let redisConnection = null;
let workerRedisConnection = null;
let bullQueue = null;
let bullWorker = null;
let mode = 'in_memory';

// In-memory fallback scheduler for local dev/testing when REDIS_URL is not configured
const localTimers = new Map();

function normalizeRedisUrl(rawUrl) {
  let u = String(rawUrl || '').trim();
  if (!u) return '';
  if (u.includes('upstash.io') && u.startsWith('redis://')) {
    u = 'rediss://' + u.slice('redis://'.length);
  }
  return u;
}

function getPriorityValue(priority) {
  return PRIORITY_MAP[priority] ?? 5;
}

async function runLocalJobWithBackoff(emailId, attempt = 0, maxRetries = 4) {
  try {
    await processEmailJob(emailId);
  } catch (err) {
    if (err?.shouldRetry && attempt < maxRetries) {
      const delayMs = env.isTest ? 50 * Math.pow(2, attempt) : Math.min(60000, 3000 * Math.pow(2, attempt));
      const timer = setTimeout(() => {
        localTimers.delete(String(emailId));
        runLocalJobWithBackoff(emailId, attempt + 1, maxRetries);
      }, delayMs);
      localTimers.set(String(emailId), timer);
    }
  }
}

export async function initEmailQueue() {
  const normalizedRedisUrl = normalizeRedisUrl(env.redisUrl);
  if (normalizedRedisUrl && !env.isTest) {
    try {
      const parsed = new URL(normalizedRedisUrl);
      const useTls = normalizedRedisUrl.startsWith('rediss://');
      const tlsConfig = useTls ? { servername: parsed.hostname } : undefined;

      // Test connection first with fast-fail timeout so bad/unreachable Redis falls back cleanly
      const probe = new IORedis(normalizedRedisUrl, {
        maxRetriesPerRequest: 1,
        connectTimeout: 5000,
        enableReadyCheck: true,
        retryStrategy: () => null,
        tls: tlsConfig,
      });
      probe.on('error', () => {});

      await Promise.race([
        probe.ping(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Redis ping timeout')), 5000)),
      ]);
      await probe.quit().catch(() => probe.disconnect());

      redisConnection = new IORedis(normalizedRedisUrl, {
        maxRetriesPerRequest: 2,
        connectTimeout: 8000,
        keepAlive: 10000,
        enableReadyCheck: false,
        tls: tlsConfig,
      });
      redisConnection.on('error', (err) => {
        if (!env.isTest) console.error('[Redis] Connection error:', err.message);
      });

      bullQueue = new Queue(QUEUE_NAME, {
        connection: redisConnection,
        defaultJobOptions: {
          attempts: 5,
          backoff: { type: 'exponential', delay: 5000 },
          removeOnComplete: { count: 500 },
          removeOnFail: { count: 1000 },
        },
      });
      bullQueue.on('error', (err) => {
        if (!env.isTest) console.error('[BullMQ Queue] Error:', err.message);
      });

      workerRedisConnection = new IORedis(normalizedRedisUrl, {
        maxRetriesPerRequest: null,
        connectTimeout: 8000,
        keepAlive: 10000,
        enableReadyCheck: false,
        tls: tlsConfig,
      });
      workerRedisConnection.on('error', (err) => {
        if (!env.isTest) console.error('[Redis Worker] Connection error:', err.message);
      });

      bullWorker = new Worker(
        QUEUE_NAME,
        async (job) => processEmailJob(job.data.emailId),
        {
          connection: workerRedisConnection,
          concurrency: 5,
          drainDelay: 5,
        }
      );
      bullWorker.on('error', (err) => {
        if (!env.isTest) console.error('[BullMQ Worker] Error:', err.message);
      });

      bullWorker.on('failed', (job, err) => {
        if (!env.isTest) {
          console.error(`[BullMQ Worker] Job ${job?.id} failed:`, err.message);
        }
      });

      mode = 'bullmq_redis';
      return { mode };
    } catch (err) {
      console.warn('[Queue] Redis unavailable, using in-memory queue fallback:', err.message);
      if (redisConnection) {
        redisConnection.disconnect();
        redisConnection = null;
      }
      if (workerRedisConnection) {
        workerRedisConnection.disconnect();
        workerRedisConnection = null;
      }
      bullQueue = null;
      bullWorker = null;
      mode = 'in_memory';
    }
  }

  mode = 'in_memory';
  return { mode };
}

export async function enqueueEmailJob({ emailId, priority = 'normal', delayMs = 0, maxRetries = 4 }) {
  const idStr = String(emailId);

  if (mode === 'bullmq_redis' && bullQueue) {
    const job = await bullQueue.add(
      'send-email',
      { emailId: idStr },
      {
        jobId: `email_${idStr}`,
        priority: getPriorityValue(priority),
        delay: Math.max(0, delayMs),
        attempts: maxRetries + 1,
        backoff: { type: 'exponential', delay: 5000 },
      }
    );
    return { jobId: String(job.id), mode };
  }

  const jobId = `local_${idStr}`;
  const effectiveDelay = Math.max(0, delayMs);
  const timer = setTimeout(() => {
    localTimers.delete(idStr);
    runLocalJobWithBackoff(idStr, 0, maxRetries);
  }, effectiveDelay);
  localTimers.set(idStr, timer);
  return { jobId, mode };
}

export async function cancelQueuedEmailJob(emailId) {
  const idStr = String(emailId);
  if (mode === 'bullmq_redis' && bullQueue) {
    const job = await bullQueue.getJob(`email_${idStr}`);
    if (job) {
      await job.remove().catch(() => {});
      return true;
    }
    return false;
  }
  const timer = localTimers.get(idStr);
  if (timer) {
    clearTimeout(timer);
    localTimers.delete(idStr);
    return true;
  }
  return false;
}

export async function flushDueEmails(limit = 25) {
  const now = new Date();
  const due = await Email.find({
    $or: [
      { status: 'queued' },
      { status: 'deferred' },
      { status: 'scheduled', scheduledFor: { $lte: now } },
    ],
  })
    .sort({ priority: 1, createdAt: 1 })
    .limit(limit)
    .select('_id');

  const results = [];
  for (const item of due) {
    try {
      const r = await processEmailJob(item._id);
      results.push({ emailId: String(item._id), ...r });
    } catch (err) {
      results.push({ emailId: String(item._id), status: 'deferred_error', error: err.message });
    }
  }
  return results;
}

export async function getQueueStats() {
  const [queuedCount, processingCount, scheduledCount, deferredCount, failedCount] =
    await Promise.all([
      Email.countDocuments({ status: 'queued' }),
      Email.countDocuments({ status: 'processing' }),
      Email.countDocuments({ status: 'scheduled' }),
      Email.countDocuments({ status: 'deferred' }),
      Email.countDocuments({ status: 'failed' }),
    ]);

  let bullCounts = null;
  if (mode === 'bullmq_redis' && bullQueue) {
    bullCounts = await Promise.race([
      bullQueue.getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed').catch(() => null),
      new Promise((resolve) => setTimeout(() => resolve(null), 1500)),
    ]);
  }

  return {
    driver: mode,
    inMemoryPendingTimers: localTimers.size,
    bullCounts,
    dbCounts: {
      queued: queuedCount,
      processing: processingCount,
      scheduled: scheduledCount,
      deferred: deferredCount,
      failed: failedCount,
    },
  };
}

export async function closeEmailQueue() {
  for (const timer of localTimers.values()) {
    clearTimeout(timer);
  }
  localTimers.clear();
  if (bullWorker) {
    await bullWorker.close().catch(() => {});
    bullWorker = null;
  }
  if (bullQueue) {
    await bullQueue.close().catch(() => {});
    bullQueue = null;
  }
  if (workerRedisConnection) {
    await workerRedisConnection.quit().catch(() => workerRedisConnection.disconnect());
    workerRedisConnection = null;
  }
  if (redisConnection) {
    await redisConnection.quit().catch(() => redisConnection.disconnect());
    redisConnection = null;
  }
}
