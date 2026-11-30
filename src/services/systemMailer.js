import nodemailer from 'nodemailer';
import { env } from '../config/env.js';
import { SmtpProvider } from '../models/SmtpProvider.js';
import { sendMailThroughProvider } from './smtpService.js';

export async function sendSystemEmail({ to, subject, html, text }) {
  // 1. Try active platform SMTP provider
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

  // 2. Try SYSTEM_SMTP_* env fallback
  if (env.systemSmtp.host && env.systemSmtp.user && env.systemSmtp.pass) {
    const isGmail = env.systemSmtp.host.toLowerCase().includes('gmail.com');
    const smtpPass = isGmail ? env.systemSmtp.pass.replace(/\s+/g, '') : env.systemSmtp.pass;
    const transporter = nodemailer.createTransport({
      host: env.systemSmtp.host,
      port: env.systemSmtp.port,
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

  // 3. Zero-config dev/test fallback
  if (!env.isTest) {
    console.warn(`[SystemMailer] No active platform SMTP or SYSTEM_SMTP_* configured! Verification email for ${to} was NOT sent.\n${text}`);
  }
  return { delivered: false, mode: 'dev_log' };
}
