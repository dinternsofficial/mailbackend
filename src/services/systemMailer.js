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
  if (env.systemSmtp.host && env.systemSmtp.user) {
    const transporter = nodemailer.createTransport({
      host: env.systemSmtp.host,
      port: env.systemSmtp.port,
      secure: env.systemSmtp.port === 465,
      auth: {
        user: env.systemSmtp.user,
        pass: env.systemSmtp.pass,
      },
    });
    const info = await transporter.sendMail({
      from: env.systemSmtp.from,
      to,
      subject,
      html,
      text,
    });
    transporter.close();
    return { delivered: true, mode: 'system_smtp', messageId: info.messageId };
  }

  // 3. Zero-config dev/test fallback
  if (!env.isTest) {
    console.info(`[SystemMailer DEV] To: ${to} | Subject: ${subject}\n${text}`);
  }
  return { delivered: false, mode: 'dev_log' };
}
