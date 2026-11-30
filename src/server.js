import { env } from './config/env.js';
import { connectDatabase, disconnectDatabase } from './config/db.js';
import { createApp } from './app.js';
import { closeEmailQueue, initEmailQueue } from './queues/emailQueue.js';
import { Email } from './models/Email.js';
import { getPlatformSettings } from './services/platformService.js';

let retentionTimer = null;

async function runRetentionCleanup() {
  try {
    await Email.updateMany(
      { contentPurged: false, contentPurgeAt: { $lte: new Date() } },
      { $set: { html: '', text: '', contentPurged: true } }
    );
  } catch (err) {
    console.error('[RetentionCleanup] Error:', err.message);
  }
}

async function start() {
  await connectDatabase();
  await getPlatformSettings();
  const queueStatus = await initEmailQueue();
  const app = createApp();

  const server = app.listen(env.port, '0.0.0.0', () => {
    console.log(
      `[${env.appName}] Backend running on port ${env.port} (${env.nodeEnv}) | Queue driver: ${queueStatus.mode}`
    );
    console.log(`[${env.appName}] Swagger Docs: ${env.backendUrl}/api/docs`);
  });

  retentionTimer = setInterval(runRetentionCleanup, 60 * 60 * 1000);

  const shutdown = async () => {
    console.log('Shutting down gracefully...');
    if (retentionTimer) clearInterval(retentionTimer);
    server.close(async () => {
      await closeEmailQueue();
      await disconnectDatabase();
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

start().catch((err) => {
  console.error('Failed to start backend:', err);
  process.exit(1);
});
