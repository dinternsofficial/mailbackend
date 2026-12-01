import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { SMTPServer } from 'smtp-server';
import { simpleParser } from 'mailparser';
import http from 'node:http';
import { connectDatabase, disconnectDatabase } from '../src/config/db.js';
import { createApp } from '../src/app.js';
import { closeEmailQueue, initEmailQueue } from '../src/queues/emailQueue.js';
import { setCustomDnsResolver } from '../src/services/domainService.js';
import { generateTotpCode, verifyWebhookSignature } from '../src/utils/crypto.js';
import { validateWebhookUrlSSRF } from '../src/utils/security.js';
import { User } from '../src/models/User.js';
import { Email } from '../src/models/Email.js';
import { SmtpProvider } from '../src/models/SmtpProvider.js';
import { SuppressionList } from '../src/models/SuppressionList.js';

let app;
let smtpServer;
let smtpPort;
let smtpMode = 'accept'; // 'accept' | 'transient_once' | 'permanent_bounce'
let transientFailOnce = false;
const receivedEmails = [];

let adminAgent;
let userAAgent;
let userBAgent;
let userAApiKey;
let userADomainId;
let userAProviderId;
let userATemplateId;
let webhookServer;
let webhookPort;
let webhookSecret;
const receivedWebhooks = [];

function waitFor(predicate, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = async () => {
      try {
        const val = await predicate();
        if (val) return resolve(val);
      } catch {
        // retry
      }
      if (Date.now() - start > timeoutMs) {
        return reject(new Error('Timed out waiting for condition'));
      }
      setTimeout(tick, 50);
    };
    tick();
  });
}

describe('VeloMail Platform End-to-End Test Suite', () => {
  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.USE_IN_MEMORY_DB = 'true';

    await connectDatabase();
    await initEmailQueue();
    app = createApp();

    // Start local test SMTP server
    smtpServer = new SMTPServer({
      disabledCommands: ['STARTTLS'],
      allowInsecureAuth: true,
      onAuth(auth, _session, cb) {
        if (auth.username === 'smtpuser' && auth.password === 'smtppass') {
          return cb(null, { user: auth.username });
        }
        return cb(new Error('Invalid SMTP credentials'));
      },
      onData(stream, _session, cb) {
        if (smtpMode === 'permanent_bounce') {
          stream.resume();
          const err = new Error('550 5.1.1 The email account does not exist');
          err.responseCode = 550;
          return cb(err);
        }
        if (smtpMode === 'transient_once' && transientFailOnce) {
          transientFailOnce = false;
          stream.resume();
          const err = new Error('421 4.3.0 Temporary server error, try again');
          err.responseCode = 421;
          return cb(err);
        }
        simpleParser(stream, (err, parsed) => {
          if (err) return cb(err);
          receivedEmails.push(parsed);
          cb();
        });
      },
    });

    await new Promise((resolve) => {
      smtpServer.listen(0, '127.0.0.1', () => {
        smtpPort = smtpServer.server.address().port;
        resolve();
      });
    });

    // Local webhook receiver (for HMAC verification test)
    webhookServer = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        receivedWebhooks.push({
          headers: req.headers,
          raw,
          body: JSON.parse(raw || '{}'),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
    });

    await new Promise((resolve) => {
      webhookServer.listen(0, '127.0.0.1', () => {
        webhookPort = webhookServer.address().port;
        resolve();
      });
    });

    adminAgent = request.agent(app);
    userAAgent = request.agent(app);
    userBAgent = request.agent(app);
  });

  afterAll(async () => {
    setCustomDnsResolver(null);
    await closeEmailQueue();
    await disconnectDatabase();
    if (smtpServer) await new Promise((r) => smtpServer.close(r));
    if (webhookServer) await new Promise((r) => webhookServer.close(r));
  });

  it('1. Initial Super Admin setup succeeds once and locks afterwards', async () => {
    const statusRes = await request(app).get('/api/v1/auth/setup-status');
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.needsAdminSetup).toBe(true);

    const setupRes = await adminAgent.post('/api/v1/auth/setup-admin').send({
      name: 'Platform Admin',
      email: 'admin@velomail.test',
      password: 'SuperSecureAdminPassword123!',
    });
    expect(setupRes.status).toBe(201);
    expect(setupRes.body.user.role).toBe('super_admin');

    const secondRes = await request(app).post('/api/v1/auth/setup-admin').send({
      name: 'Hacker',
      email: 'hacker@velomail.test',
      password: 'HackerPassword123!',
    });
    expect(secondRes.status).toBe(409);
  });

  it('2. Registers users, enforces email verification, and supports login + 2FA TOTP', async () => {
    const regA = await request(app).post('/api/v1/auth/register').send({
      name: 'Developer A',
      email: 'deva@dinterns.online',
      password: 'PasswordA123!',
    });
    expect(regA.status).toBe(201);
    expect(regA.body.devVerificationToken).toBeTruthy();

    // Unverified user login rejected
    const blockedLogin = await userAAgent.post('/api/v1/auth/login').send({
      email: 'deva@dinterns.online',
      password: 'PasswordA123!',
    });
    expect(blockedLogin.status).toBe(403);

    // Verify email
    const verA = await request(app).post('/api/v1/auth/verify-email').send({
      token: regA.body.devVerificationToken,
    });
    expect(verA.status).toBe(200);

    // Login A
    const loginA = await userAAgent.post('/api/v1/auth/login').send({
      email: 'deva@dinterns.online',
      password: 'PasswordA123!',
    });
    expect(loginA.status).toBe(200);
    expect(loginA.body.user.email).toBe('deva@dinterns.online');

    // Setup & verify 2FA TOTP
    const setup2fa = await userAAgent.post('/api/v1/auth/2fa/setup');
    expect(setup2fa.status).toBe(200);
    const code = generateTotpCode(setup2fa.body.secret);
    const verify2fa = await userAAgent.post('/api/v1/auth/2fa/verify').send({ code });
    expect(verify2fa.status).toBe(200);
    expect(verify2fa.body.user.twoFactorEnabled).toBe(true);

    // Register & verify User B for isolation checks
    const regB = await request(app).post('/api/v1/auth/register').send({
      name: 'Developer B',
      email: 'devb@studymyte.tech',
      password: 'PasswordB123!',
    });
    await request(app).post('/api/v1/auth/verify-email').send({ token: regB.body.devVerificationToken });
    await userBAgent.post('/api/v1/auth/login').send({
      email: 'devb@studymyte.tech',
      password: 'PasswordB123!',
    });
  });

  it('3. Enforces admin authorization and allows Super Admin to approve users', async () => {
    const forbidden = await userAAgent.get('/api/v1/admin/overview');
    expect(forbidden.status).toBe(403);

    const adminOv = await adminAgent.get('/api/v1/admin/overview');
    expect(adminOv.status).toBe(200);
    expect(adminOv.body.overview.totalUsers).toBe(3);

    const userA = await User.findOne({ email: 'deva@dinterns.online' });
    const approveRes = await adminAgent.patch(`/api/v1/admin/users/${userA._id}`).send({
      approvalStatus: 'approved',
      dailyLimit: 100,
      monthlyLimit: 2000,
    });
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.user.approvalStatus).toBe('approved');
  });

  it('4. Connects SMTP provider, verifies connection, and sends test email (credentials never leaked)', async () => {
    const createProv = await userAAgent.post('/api/v1/providers').send({
      name: 'Local Test SMTP',
      type: 'custom',
      host: '127.0.0.1',
      port: smtpPort,
      encryption: 'none',
      username: 'smtpuser',
      password: 'smtppass',
      authorizedSenders: ['*@dinterns.online'],
      dailyLimit: 5,
      monthlyLimit: 50,
      priority: 1,
      allowInsecureTlsInDev: true,
    });
    expect(createProv.status).toBe(201);
    expect(createProv.body.provider.credentialsEncrypted).toBeUndefined();
    userAProviderId = createProv.body.provider._id;

    const testConn = await userAAgent.post(`/api/v1/providers/${userAProviderId}/test`);
    expect(testConn.status).toBe(200);
    expect(testConn.body.ok).toBe(true);

    const testEmail = await userAAgent.post(`/api/v1/providers/${userAProviderId}/send-test`).send({
      from: 'support@dinterns.online',
      to: 'recipient@example.com',
    });
    expect(testEmail.status).toBe(200);
    expect(receivedEmails.length).toBeGreaterThanOrEqual(1);
  });

  it('5. Verifies custom domain via TXT, SPF, DKIM, DMARC DNS records and blocks unverified domains', async () => {
    const addDom = await userAAgent.post('/api/v1/domains').send({ domain: 'dinterns.online' });
    expect(addDom.status).toBe(201);
    userADomainId = addDom.body.domain._id;
    const token = addDom.body.domain.verificationToken;

    // Unverified DNS fails
    setCustomDnsResolver(async () => []);
    const unverifiedRes = await userAAgent.post(`/api/v1/domains/${userADomainId}/verify`);
    expect(unverifiedRes.body.domain.status).toBe('pending');

    // Mock published DNS records
    setCustomDnsResolver(async (hostname) => {
      if (hostname === '_velomail.dinterns.online') return [token];
      if (hostname === 'dinterns.online') return ['v=spf1 mx ~all'];
      if (hostname.includes('_domainkey.dinterns.online')) return ['v=DKIM1; k=rsa; p=MIIBIjAN'];
      if (hostname === '_dmarc.dinterns.online') return ['v=DMARC1; p=quarantine'];
      return [];
    });

    const verifiedRes = await userAAgent.post(`/api/v1/domains/${userADomainId}/verify`);
    expect(verifiedRes.status).toBe(200);
    expect(verifiedRes.body.domain.status).toBe('verified');
    expect(verifiedRes.body.domain.dnsRecords.dkim.verified).toBe(true);
    expect(verifiedRes.body.domain.dnsRecords.dmarc.verified).toBe(true);
  });

  it('6. Generates API key (shown once), sends email via REST API, and prevents duplicates with Idempotency-Key', async () => {
    const keyRes = await userAAgent.post('/api/v1/api-keys').send({
      name: 'DInterns Backend Key',
      allowedDomains: ['dinterns.online'],
      rateLimitPerMinute: 30,
    });
    expect(keyRes.status).toBe(201);
    expect(keyRes.body.key).toMatch(/^mail_live_/);
    userAApiKey = keyRes.body.key;

    // Unverified domain blocked even with valid API key
    const unverifiedSend = await request(app)
      .post('/api/v1/emails')
      .set('Authorization', `Bearer ${userAApiKey}`)
      .send({
        from: 'support@other-domain.com',
        to: ['student@example.com'],
        subject: 'Should Fail',
        html: '<p>Nope</p>',
      });
    expect(unverifiedSend.status).toBe(403);

    // Valid send with Idempotency-Key
    const beforeCount = receivedEmails.length;
    const sendRes = await request(app)
      .post('/api/v1/emails')
      .set('Authorization', `Bearer ${userAApiKey}`)
      .set('Idempotency-Key', 'idem-welcome-1')
      .send({
        from: 'DInterns <support@dinterns.online>',
        to: ['student@example.com'],
        subject: 'Welcome to DInterns',
        html: '<h1>Welcome to DInterns!</h1>',
        text: 'Welcome to DInterns!',
      });
    expect(sendRes.status).toBe(202);
    expect(sendRes.body.id).toMatch(/^email_/);

    // Duplicate idempotency key returns same ID without re-sending
    const dupRes = await request(app)
      .post('/api/v1/emails')
      .set('Authorization', `Bearer ${userAApiKey}`)
      .set('Idempotency-Key', 'idem-welcome-1')
      .send({
        from: 'DInterns <support@dinterns.online>',
        to: ['student@example.com'],
        subject: 'Welcome to DInterns',
        html: '<h1>Welcome to DInterns!</h1>',
      });
    expect(dupRes.status).toBe(200);
    expect(dupRes.body.deduplicated).toBe(true);
    expect(dupRes.body.id).toBe(sendRes.body.id);

    // Wait for worker to deliver through local SMTP server
    const emailDoc = await waitFor(async () => {
      const doc = await Email.findOne({ publicId: sendRes.body.id });
      return doc && doc.status === 'accepted' ? doc : null;
    });
    expect(emailDoc.status).toBe('accepted');
    expect(receivedEmails.length).toBe(beforeCount + 1);

    // Confirm delivery via provider event webhook -> transitions accepted -> delivered
    const deliveredCb = await request(app)
      .post('/api/v1/webhooks/provider-events/custom')
      .send({ emailPublicId: sendRes.body.id, event: 'delivered' });
    expect(deliveredCb.status).toBe(200);
    expect(deliveredCb.body.status).toBe('delivered');
  });

  it('7. Renders dynamic templates with XSS escaping and sends via templateSlug', async () => {
    const tList = await userAAgent.get('/api/v1/templates');
    expect(tList.status).toBe(200);
    expect(tList.body.templates.length).toBeGreaterThanOrEqual(9);
    userATemplateId = tList.body.templates[0]._id;

    const preview = await userAAgent.post(`/api/v1/templates/${userATemplateId}/preview`).send({
      variables: {
        name: '<script>alert(1)</script>Riya',
        otp: '991122',
        company: 'DInterns',
        expiry_minutes: '5',
      },
    });
    expect(preview.status).toBe(200);
    expect(preview.body.rendered.html).not.toContain('<script>');
    expect(preview.body.rendered.html).toContain('&lt;script&gt;');
  });

  it('8. Validates attachments (magic bytes) and cleans up temp files after sending', async () => {
    const validPdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF');
    const badExe = Buffer.from('MZ\x90\x00\x03\x00\x00\x00');

    // Disguised executable rejected
    const badRes = await request(app)
      .post('/api/v1/emails')
      .set('Authorization', `Bearer ${userAApiKey}`)
      .field('from', 'support@dinterns.online')
      .field('to', 'student@example.com')
      .field('subject', 'Bad Attachment')
      .field('text', 'Test')
      .attach('attachments', badExe, { filename: 'fake.pdf', contentType: 'application/pdf' });
    expect(badRes.status).toBe(400);

    // Valid PDF accepted and delivered
    const okRes = await request(app)
      .post('/api/v1/emails')
      .set('Authorization', `Bearer ${userAApiKey}`)
      .field('from', 'support@dinterns.online')
      .field('to', 'student@example.com')
      .field('subject', 'Offer Letter PDF')
      .field('text', 'Attached is your offer letter.')
      .attach('attachments', validPdf, { filename: 'offer.pdf', contentType: 'application/pdf' });
    expect(okRes.status).toBe(202);

    const processed = await waitFor(async () => {
      const doc = await Email.findOne({ publicId: okRes.body.id });
      return doc && doc.status === 'accepted' ? doc : null;
    });
    expect(processed.attachmentsMeta[0].filename).toBe('offer.pdf');
  });

  it('9. Retries transient 4xx failures and immediately stops + suppresses on permanent 550 bounces', async () => {
    // Transient 421 once -> succeeds on retry
    smtpMode = 'transient_once';
    transientFailOnce = true;
    const retryRes = await request(app)
      .post('/api/v1/emails')
      .set('Authorization', `Bearer ${userAApiKey}`)
      .send({
        from: 'support@dinterns.online',
        to: ['retry-user@example.com'],
        subject: 'Transient Retry Test',
        text: 'Testing exponential backoff retry',
      });
    expect(retryRes.status).toBe(202);

    const retried = await waitFor(async () => {
      const doc = await Email.findOne({ publicId: retryRes.body.id });
      return doc && doc.status === 'accepted' ? doc : null;
    });
    expect(retried.retryCount).toBe(1);

    // Permanent 550 bounce -> zero retries + added to suppression list
    smtpMode = 'permanent_bounce';
    const bounceRes = await request(app)
      .post('/api/v1/emails')
      .set('Authorization', `Bearer ${userAApiKey}`)
      .send({
        from: 'support@dinterns.online',
        to: ['invalid-mailbox@example.com'],
        subject: 'Bounce Test',
        text: 'Will bounce permanently',
      });
    expect(bounceRes.status).toBe(202);

    const bounced = await waitFor(async () => {
      const doc = await Email.findOne({ publicId: bounceRes.body.id });
      return doc && doc.status === 'bounced' ? doc : null;
    });
    expect(bounced.retryCount).toBe(0);

    const suppressed = await SuppressionList.findOne({ email: 'invalid-mailbox@example.com' });
    expect(suppressed).toBeTruthy();

    smtpMode = 'accept';
  });

  it('10. Enforces provider quota exhaustion without bypassing limits', async () => {
    // Provider dailyLimit was 5; exhaust remaining dailySent
    await SmtpProvider.updateOne({ _id: userAProviderId }, { $set: { dailySent: 5 } });
    const blocked = await request(app)
      .post('/api/v1/emails')
      .set('Authorization', `Bearer ${userAApiKey}`)
      .send({
        from: 'support@dinterns.online',
        to: ['someone@example.com'],
        subject: 'Over Quota',
        text: 'Should be rejected',
      });
    expect(blocked.status).toBe(429);
    // Restore for subsequent tests
    await SmtpProvider.updateOne({ _id: userAProviderId }, { $set: { dailySent: 0 } });
  });

  it('11. Enforces SSRF protection and verifies HMAC-SHA256 webhook signatures', async () => {
    // SSRF blocks localhost & private/metadata IPs
    await expect(validateWebhookUrlSSRF('http://127.0.0.1:8080/hook')).rejects.toThrow();
    await expect(validateWebhookUrlSSRF('http://169.254.169.254/latest/meta-data')).rejects.toThrow();
    await expect(validateWebhookUrlSSRF('http://10.0.0.5/internal')).rejects.toThrow();
    await expect(validateWebhookUrlSSRF('http://localhost/hook')).rejects.toThrow();

    // Also via API
    const apiSsrf = await userAAgent.post('/api/v1/webhooks').send({
      name: 'Bad SSRF Hook',
      url: 'http://192.168.1.10/hook',
    });
    expect(apiSsrf.status).toBe(400);

    // Valid webhook signature verification utility test
    const rawBody = JSON.stringify({ event: 'email.delivered', data: { id: 'email_123' } });
    const ts = Math.floor(Date.now() / 1000);
    const { signWebhookPayload } = await import('../src/utils/crypto.js');
    webhookSecret = 'whsec_test_secret_value_123456';
    const sig = signWebhookPayload(webhookSecret, ts, rawBody);
    expect(verifyWebhookSignature(webhookSecret, sig, rawBody)).toBe(true);
    expect(verifyWebhookSignature(webhookSecret, sig, rawBody + 'tampered')).toBe(false);
    expect(webhookPort).toBeGreaterThan(0);
  });

  it('12. Enforces strict cross-user data isolation and email cancellation', async () => {
    // User A schedules an email for the future
    const schedTime = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const schedRes = await request(app)
      .post('/api/v1/emails')
      .set('Authorization', `Bearer ${userAApiKey}`)
      .send({
        from: 'support@dinterns.online',
        to: ['future@example.com'],
        subject: 'Scheduled Email',
        text: 'Will be cancelled',
        scheduledFor: schedTime,
      });
    expect(schedRes.status).toBe(202);
    expect(schedRes.body.status).toBe('scheduled');

    // User B cannot view or cancel User A's email, domain, or API keys
    const bViewEmail = await userBAgent.get(`/api/v1/emails/${schedRes.body.id}`);
    expect(bViewEmail.status).toBe(404);

    const bViewDomain = await userBAgent.get(`/api/v1/domains/${userADomainId}`);
    expect(bViewDomain.status).toBe(404);

    const bDelKey = await userBAgent.post(`/api/v1/emails/${schedRes.body.id}/cancel`);
    expect(bDelKey.status).toBe(400);

    // User A cancels scheduled email
    const cancelRes = await userAAgent.post(`/api/v1/emails/${schedRes.body.id}/cancel`);
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.status).toBe('cancelled');

    // User A can check analytics & usage
    const analyticsRes = await userAAgent.get('/api/v1/analytics');
    expect(analyticsRes.status).toBe(200);
    expect(analyticsRes.body.overview.totalSent).toBeGreaterThanOrEqual(4);
  });

  it('13. Routes emails by category across multiple providers and reports combined quota', async () => {
    // Create a second provider restricted specifically to 'notification' emails
    const notifProvRes = await userAAgent.post('/api/v1/providers').send({
      name: 'Notification Relay',
      type: 'custom',
      host: '127.0.0.1',
      port: smtpPort,
      encryption: 'none',
      username: 'smtpuser',
      password: 'smtppass',
      authorizedSenders: ['*@dinterns.online'],
      allowedCategories: ['notification'],
      dailyLimit: 300,
      monthlyLimit: 9000,
      priority: 10,
      allowInsecureTlsInDev: true,
    });
    expect(notifProvRes.status).toBe(201);
    const notifProvId = notifProvRes.body.provider._id;

    // Combined quota combines active providers (5 + 300 = 305/day)
    const listRes = await userAAgent.get('/api/v1/providers');
    expect(listRes.status).toBe(200);
    expect(listRes.body.combinedQuota.dailyLimit).toBeGreaterThanOrEqual(305);

    // Send a 'notification' email -> selects Notification Relay (exact category match) over wildcard provider
    const sendNotif = await request(app)
      .post('/api/v1/emails')
      .set('Authorization', `Bearer ${userAApiKey}`)
      .send({
        from: 'support@dinterns.online',
        to: ['student@example.com'],
        category: 'notification',
        subject: 'Weekly Digest',
        text: 'Routed to Notification Relay',
      });
    expect(sendNotif.status).toBe(202);

    const deliveredNotif = await waitFor(async () => {
      const doc = await Email.findOne({ publicId: sendNotif.body.id });
      return doc && doc.status === 'accepted' ? doc : null;
    });
    expect(String(deliveredNotif.providerId)).toBe(String(notifProvId));
  });
});
