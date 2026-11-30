import { Queue, Worker } from 'bullmq';
import IORedis from 'ioredis';
import { env } from '../config/env.js';
import { processEmailJob } from '../workers/emailWorker.js';
import { Email } from '../models/Email.js';

const QUEUE_NAME = 'velomail-emails';
const PRIORITY_MAP = { high: 1, normal: 5, low: 10 };

let redisConnection = null;
let bullQueue = null;
let bullWorker = null;
let mode = 'in_memory';

// In-memory fallback scheduler for local dev/testing when REDIS_URL is not configured
const localTimers = new Map();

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
  if (env.redisUrl && !env.isTest) {
    try {
      redisConnection = new IORedis(env.redisUrl, {
        maxRetriesPerRequest: null,
        enableReadyCheck: false,
        tls: env.redisUrl.startsWith('rediss://') ? {} : undefined,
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

      const workerConn = redisConnection.duplicate();
      workerConn.on('error', (err) => {
        if (!env.isTest) console.error('[Redis Worker] Connection error:', err.message);
      });

      bullWorker = new Worker(
        QUEUE_NAME,
        async (job) => processEmailJob(job.data.emailId),
        {
          connection: workerConn,
          concurrency: 5,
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
      console.warn('[Queue] Redis connection failed, falling back to in-memory queue:', err.message);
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
    bullCounts = await bullQueue.getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed').catch(() => null);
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
  if (redisConnection) {
    await redisConnection.quit().catch(() => {});
    redisConnection = null;
  }
}
