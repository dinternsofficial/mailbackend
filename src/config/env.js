import dotenv from 'dotenv';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.resolve(__dirname, '../..');
const repoRoot = path.resolve(backendRoot, '..');

for (const candidate of [path.join(backendRoot, '.env'), path.join(repoRoot, '.env')]) {
  if (fs.existsSync(candidate)) {
    dotenv.config({ path: candidate });
    break;
  }
}

const isTest = process.env.NODE_ENV === 'test';
const isProd = process.env.NODE_ENV === 'production';

// Ephemeral random secrets only for automated test runs or explicit local dev without .env
const ephemeralSecrets = {
  jwtAccess: crypto.randomBytes(32).toString('hex'),
  jwtRefresh: crypto.randomBytes(32).toString('hex'),
  encryptionKey: crypto.randomBytes(32).toString('hex'),
  webhookSalt: crypto.randomBytes(16).toString('hex'),
};

function requireSecret(envName, fallback) {
  const value = process.env[envName];
  if (value && value.trim().length >= 16) {
    return value.trim();
  }
  if (isProd) {
    throw new Error(`Missing or weak required production secret: ${envName}`);
  }
  return fallback;
}

export const env = {
  nodeEnv: process.env.NODE_ENV || 'development',
  isTest,
  isProd,
  port: Number(process.env.PORT || 5000),
  appName: process.env.APP_NAME || 'VeloMail',
  frontendUrl: (process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/+$/, ''),
  backendUrl: (process.env.BACKEND_URL || 'http://localhost:5000').replace(/\/+$/, ''),
  mongodbUri: process.env.MONGODB_URI || '',
  useInMemoryDb: process.env.USE_IN_MEMORY_DB === 'true' || isTest,
  redisUrl: process.env.REDIS_URL || '',
  jwtAccessSecret: requireSecret('JWT_ACCESS_SECRET', ephemeralSecrets.jwtAccess),
  jwtRefreshSecret: requireSecret('JWT_REFRESH_SECRET', ephemeralSecrets.jwtRefresh),
  encryptionKey: requireSecret('ENCRYPTION_KEY', ephemeralSecrets.encryptionKey),
  webhookHmacSalt: process.env.WEBHOOK_HMAC_GLOBAL_SALT || ephemeralSecrets.webhookSalt,
  adminSetupToken: process.env.ADMIN_SETUP_TOKEN || '',
  cronSecret: process.env.CRON_SECRET || '',
  allowWebInitialSetup: process.env.ALLOW_WEB_INITIAL_SETUP !== 'false',
  accessTokenExpiresIn: process.env.ACCESS_TOKEN_EXPIRES_IN || '15m',
  refreshTokenExpiresIn: process.env.REFRESH_TOKEN_EXPIRES_IN || '7d',
  cookieDomain: process.env.COOKIE_DOMAIN || undefined,
  cookieSecure: process.env.COOKIE_SECURE === 'true' || isProd,
  systemBrevoApiKey: process.env.SYSTEM_BREVO_API_KEY || '',
  systemHttpRelayUrl: process.env.SYSTEM_HTTP_RELAY_URL || '',
  systemHttpRelayToken: process.env.SYSTEM_HTTP_RELAY_TOKEN || '',
  systemSmtp: {
    host: process.env.SYSTEM_SMTP_HOST || '',
    port: Number(process.env.SYSTEM_SMTP_PORT || 587),
    user: process.env.SYSTEM_SMTP_USER || '',
    pass: process.env.SYSTEM_SMTP_PASS || '',
    from: process.env.SYSTEM_SMTP_FROM || 'noreply@velomail.local',
  },
  maxAttachmentSizeBytes: Number(process.env.MAX_ATTACHMENT_SIZE_MB || 5) * 1024 * 1024,
  maxTotalAttachmentsBytes: Number(process.env.MAX_TOTAL_ATTACHMENTS_MB || 10) * 1024 * 1024,
  maxEmailsPerBatch: Number(process.env.MAX_EMAILS_PER_BATCH || 100),
  defaultRetentionDays: Number(process.env.DEFAULT_CONTENT_RETENTION_DAYS || 30),
  tmpUploadDir: path.join(backendRoot, 'uploads', 'tmp'),
};
