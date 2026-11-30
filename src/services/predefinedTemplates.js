export const PREDEFINED_TEMPLATES = [
  {
    name: 'OTP Verification',
    slug: 'otp-verification',
    category: 'otp',
    subject: 'Your {{company}} verification code: {{otp}}',
    variables: ['name', 'otp', 'company', 'expiry_minutes'],
    html: `<div style="font-family:Inter,Arial,sans-serif;max-width:560px;margin:0 auto;padding:32px;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;">
  <h2 style="margin:0 0 12px;color:#111827;font-size:20px;">Verify your identity</h2>
  <p style="color:#4b5563;font-size:15px;line-height:1.6;">Hi {{name}}, use the one-time verification code below to complete your sign-in to <strong>{{company}}</strong>.</p>
  <div style="margin:24px 0;padding:18px;background:#f3f4f6;border-radius:8px;text-align:center;font-size:30px;font-weight:700;letter-spacing:6px;color:#111827;">{{otp}}</div>
  <p style="color:#6b7280;font-size:13px;">This code expires in {{expiry_minutes}} minutes. If you did not request this, you can safely ignore this email.</p>
</div>`,
    text: 'Hi {{name}}, your {{company}} verification code is {{otp}}. It expires in {{expiry_minutes}} minutes.',
  },
  {
    name: 'Welcome Email',
    slug: 'welcome-email',
    category: 'welcome',
    subject: 'Welcome to {{company}}, {{name}}!',
    variables: ['name', 'company', 'dashboard_url'],
    html: `<div style="font-family:Inter,Arial,sans-serif;max-width:560px;margin:0 auto;padding:32px;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;">
  <h1 style="margin:0 0 12px;color:#111827;font-size:22px;">Welcome to {{company}}!</h1>
  <p style="color:#4b5563;font-size:15px;line-height:1.6;">Hi {{name}}, we are thrilled to have you on board. Your account is ready to go.</p>
  <p style="margin:24px 0;"><a href="{{dashboard_url}}" style="display:inline-block;padding:12px 20px;background:#2563eb;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;">Open Dashboard</a></p>
  <p style="color:#6b7280;font-size:13px;">Need help? Reply to this email and our support team will assist you.</p>
</div>`,
    text: 'Welcome to {{company}}, {{name}}! Visit your dashboard: {{dashboard_url}}',
  },
  {
    name: 'Password Reset',
    slug: 'password-reset',
    category: 'password_reset',
    subject: 'Reset your {{company}} password',
    variables: ['name', 'company', 'reset_url', 'expiry_minutes'],
    html: `<div style="font-family:Inter,Arial,sans-serif;max-width:560px;margin:0 auto;padding:32px;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;">
  <h2 style="margin:0 0 12px;color:#111827;font-size:20px;">Password Reset Request</h2>
  <p style="color:#4b5563;font-size:15px;line-height:1.6;">Hi {{name}}, we received a request to reset your {{company}} password.</p>
  <p style="margin:24px 0;"><a href="{{reset_url}}" style="display:inline-block;padding:12px 20px;background:#111827;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;">Reset Password</a></p>
  <p style="color:#6b7280;font-size:13px;">This link is valid for {{expiry_minutes}} minutes. If you did not request a reset, no action is needed.</p>
</div>`,
    text: 'Hi {{name}}, reset your {{company}} password here: {{reset_url}} (valid for {{expiry_minutes}} minutes).',
  },
  {
    name: 'Payment Confirmation',
    slug: 'payment-confirmation',
    category: 'payment',
    subject: 'Payment received — Receipt #{{invoice_id}}',
    variables: ['name', 'company', 'amount', 'invoice_id', 'date'],
    html: `<div style="font-family:Inter,Arial,sans-serif;max-width:560px;margin:0 auto;padding:32px;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;">
  <h2 style="margin:0 0 12px;color:#059669;font-size:20px;">Payment Confirmed</h2>
  <p style="color:#4b5563;font-size:15px;">Hi {{name}}, thank you for your payment to <strong>{{company}}</strong>.</p>
  <table style="width:100%;border-collapse:collapse;margin:20px 0;font-size:14px;">
    <tr><td style="padding:8px 0;color:#6b7280;">Receipt Number</td><td style="padding:8px 0;text-align:right;font-weight:600;">#{{invoice_id}}</td></tr>
    <tr><td style="padding:8px 0;color:#6b7280;">Amount Paid</td><td style="padding:8px 0;text-align:right;font-weight:600;">{{amount}}</td></tr>
    <tr><td style="padding:8px 0;color:#6b7280;">Date</td><td style="padding:8px 0;text-align:right;">{{date}}</td></tr>
  </table>
</div>`,
    text: 'Hi {{name}}, payment of {{amount}} to {{company}} is confirmed (Receipt #{{invoice_id}} on {{date}}).',
  },
  {
    name: 'Internship Enrollment',
    slug: 'internship-enrollment',
    category: 'enrollment',
    subject: 'Enrollment Confirmed: {{internship_domain}} at {{company}}',
    variables: ['name', 'company', 'internship_domain', 'start_date'],
    html: `<div style="font-family:Inter,Arial,sans-serif;max-width:560px;margin:0 auto;padding:32px;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;">
  <h2 style="margin:0 0 12px;color:#111827;font-size:20px;">Enrollment Confirmed</h2>
  <p style="color:#4b5563;font-size:15px;line-height:1.6;">Congratulations {{name}}! You are officially enrolled in the <strong>{{internship_domain}}</strong> internship program at <strong>{{company}}</strong>.</p>
  <p style="color:#4b5563;font-size:14px;">Batch Start Date: <strong>{{start_date}}</strong></p>
</div>`,
    text: 'Congratulations {{name}}! Your enrollment in {{internship_domain}} at {{company}} starting {{start_date}} is confirmed.',
  },
  {
    name: 'Internship Offer Letter',
    slug: 'internship-offer-letter',
    category: 'offer_letter',
    subject: 'Official Offer Letter — {{internship_domain}} Intern at {{company}}',
    variables: ['name', 'company', 'internship_domain', 'offer_url', 'duration'],
    html: `<div style="font-family:Inter,Arial,sans-serif;max-width:560px;margin:0 auto;padding:32px;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;">
  <h2 style="margin:0 0 12px;color:#111827;font-size:20px;">Internship Offer Letter</h2>
  <p style="color:#4b5563;font-size:15px;line-height:1.6;">Dear {{name}}, we are delighted to offer you an internship position in <strong>{{internship_domain}}</strong> at <strong>{{company}}</strong> for a duration of <strong>{{duration}}</strong>.</p>
  <p style="margin:24px 0;"><a href="{{offer_url}}" style="display:inline-block;padding:12px 20px;background:#2563eb;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;">Download Offer Letter</a></p>
</div>`,
    text: 'Dear {{name}}, congratulations on your {{internship_domain}} internship offer ({{duration}}) at {{company}}. Offer letter: {{offer_url}}',
  },
  {
    name: 'Certificate Approval',
    slug: 'certificate-approval',
    category: 'certificate',
    subject: 'Your {{internship_domain}} Certificate is Approved!',
    variables: ['name', 'company', 'internship_domain', 'certificate_url'],
    html: `<div style="font-family:Inter,Arial,sans-serif;max-width:560px;margin:0 auto;padding:32px;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;">
  <h2 style="margin:0 0 12px;color:#059669;font-size:20px;">Certificate Approved</h2>
  <p style="color:#4b5563;font-size:15px;line-height:1.6;">Hi {{name}}, your verified certificate for completing <strong>{{internship_domain}}</strong> with <strong>{{company}}</strong> has been approved.</p>
  <p style="margin:24px 0;"><a href="{{certificate_url}}" style="display:inline-block;padding:12px 20px;background:#059669;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;">View & Download Certificate</a></p>
</div>`,
    text: 'Hi {{name}}, your {{internship_domain}} certificate at {{company}} is approved: {{certificate_url}}',
  },
  {
    name: 'Internship Completion',
    slug: 'internship-completion',
    category: 'completion',
    subject: 'Congratulations on Completing Your {{internship_domain}} Internship!',
    variables: ['name', 'company', 'internship_domain', 'certificate_url'],
    html: `<div style="font-family:Inter,Arial,sans-serif;max-width:560px;margin:0 auto;padding:32px;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;">
  <h2 style="margin:0 0 12px;color:#111827;font-size:20px;">Internship Successfully Completed</h2>
  <p style="color:#4b5563;font-size:15px;line-height:1.6;">Dear {{name}}, congratulations on successfully completing the <strong>{{internship_domain}}</strong> internship at <strong>{{company}}</strong>. Thank you for your dedication and contributions.</p>
  <p style="margin:24px 0;"><a href="{{certificate_url}}" style="display:inline-block;padding:12px 20px;background:#2563eb;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;">Access Completion Certificate</a></p>
</div>`,
    text: 'Congratulations {{name}} on completing {{internship_domain}} at {{company}}! Certificate: {{certificate_url}}',
  },
  {
    name: 'General Notification',
    slug: 'general-notification',
    category: 'notification',
    subject: '{{title}} — {{company}}',
    variables: ['name', 'company', 'title', 'message', 'action_url', 'action_label'],
    html: `<div style="font-family:Inter,Arial,sans-serif;max-width:560px;margin:0 auto;padding:32px;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;">
  <h2 style="margin:0 0 12px;color:#111827;font-size:20px;">{{title}}</h2>
  <p style="color:#4b5563;font-size:15px;line-height:1.6;">Hi {{name}},</p>
  <p style="color:#4b5563;font-size:15px;line-height:1.6;">{{message}}</p>
  <p style="margin:24px 0;"><a href="{{action_url}}" style="display:inline-block;padding:12px 20px;background:#2563eb;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;">{{action_label}}</a></p>
  <p style="color:#9ca3af;font-size:12px;">Sent via {{company}}</p>
</div>`,
    text: 'Hi {{name}}, {{title}}: {{message}} ({{action_url}})',
  },
];
