import nodemailer from 'nodemailer';
import { env } from '../config/env.js';
import { SmtpProvider } from '../models/SmtpProvider.js';
import {
  sendMailThroughProvider,
  sendViaBrevoHttpApi,
  sendViaHttpRelay,
} from './smtpService.js';

export async function sendSystemEmail({ to, subject, html, text }) {
  // 1. Try active platform provider (supports Brevo HTTP API, HTTPS Relay, or SMTP)
  const platformProvider = await SmtpProvider.findOne({
    scope: 'platform',
    isActive: true,
    connectionStatus: { $ne: 'down' },
  }).sort({ priority: 1 });

  if (platformProvider) {
    try {
      const from = platformProvider.authorizedSenders?.[0]?.includes('@')
        ? platformProvider.authorizedSenders[0].replace('*', 'noreply')
        : env.systemSmtp.from;
      const res = await sendMailThroughProvider(platformProvider, {
        publicId: `sys_${Date.now()}`,
        from,
        to: [to],
        subject,
        html,
        text,
      });
      return { delivered: true, mode: 'platform_provider', messageId: res.messageId };
    } catch (err) {
      if (!env.isTest) {
        console.warn('[SystemMailer] Platform provider failed:', err.message);
      }
    }
  }

  // 2. Try SYSTEM_BREVO_API_KEY over HTTPS Port 443 (works on Render Free Tier)
  if (env.systemBrevoApiKey) {
    try {
      const res = await sendViaBrevoHttpApi(env.systemBrevoApiKey, {
        publicId: `sys_${Date.now()}`,
        from: env.systemSmtp.from || env.systemSmtp.user,
        to: [to],
        subject,
        html,
        text,
      });
      return { delivered: true, mode: 'brevo_api', messageId: res.messageId };
    } catch (err) {
      if (!env.isTest) {
        console.error(`[SystemMailer] Brevo HTTP API failed for ${to}:`, err.message);
      }
      return { delivered: false, mode: 'smtp_error', error: err.message };
    }
  }

  // 3. Try SYSTEM_HTTP_RELAY_URL over HTTPS Port 443 (e.g. Google Apps Script Web App)
  if (env.systemHttpRelayUrl) {
    try {
      const res = await sendViaHttpRelay(env.systemHttpRelayUrl, env.systemHttpRelayToken, {
        publicId: `sys_${Date.now()}`,
        from: env.systemSmtp.from || env.systemSmtp.user,
        to: [to],
        subject,
        html,
        text,
      });
      return { delivered: true, mode: 'http_relay', messageId: res.messageId };
    } catch (err) {
      if (!env.isTest) {
        console.error(`[SystemMailer] HTTPS Relay failed for ${to}:`, err.message);
      }
      return { delivered: false, mode: 'smtp_error', error: err.message };
    }
  }

  // 4. Try SYSTEM_SMTP_* env fallback (note: blocked on Render Free Web Services)
  if (env.systemSmtp.host && env.systemSmtp.user && env.systemSmtp.pass) {
    const isGmail = env.systemSmtp.host.toLowerCase().includes('gmail.com');
    const smtpPass = isGmail ? env.systemSmtp.pass.replace(/\s+/g, '') : env.systemSmtp.pass;
    const transporter = nodemailer.createTransport({
      host: env.systemSmtp.host,
      port: env.systemSmtp.port,
      family: 4,
      secure: env.systemSmtp.port === 465,
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000,
      auth: {
        user: env.systemSmtp.user,
        pass: smtpPass,
      },
    });
    try {
      const info = await transporter.sendMail({
        from: env.systemSmtp.from || env.systemSmtp.user,
        to,
        subject,
        html,
        text,
      });
      if (!env.isTest) {
        console.info(`[SystemMailer] Verification/System email sent to ${to} via SYSTEM_SMTP (${info.messageId})`);
      }
      return { delivered: true, mode: 'system_smtp', messageId: info.messageId };
    } catch (err) {
      if (!env.isTest) {
        console.error(`[SystemMailer] SYSTEM_SMTP failed for ${to}:`, err.message);
      }
      return { delivered: false, mode: 'smtp_error', error: err.message };
    } finally {
      transporter.close();
    }
  }

  // 5. Zero-config dev/test fallback
  if (!env.isTest) {
    console.warn(`[SystemMailer] No active platform provider or SYSTEM_BREVO_API_KEY / SYSTEM_SMTP_* configured! Email for ${to} was NOT sent.`);
  }
  return { delivered: false, mode: 'dev_log' };
}
