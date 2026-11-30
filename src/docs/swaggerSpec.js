export const swaggerSpec = {
  openapi: '3.0.3',
  info: {
    title: 'VeloMail Transactional Email API',
    version: '1.0.0',
    description:
      'Zero-cost, multi-tenant transactional email delivery platform API supporting SMTP routing, BullMQ queues, custom domain verification, templates, attachments, webhooks, and analytics.',
  },
  servers: [
    { url: '/api/v1', description: 'API v1' },
  ],
  components: {
    securitySchemes: {
      bearerApiKey: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'mail_live_xxx',
        description: 'API Key in format Authorization: Bearer mail_live_...',
      },
      cookieAuth: {
        type: 'apiKey',
        in: 'cookie',
        name: 'accessToken',
      },
    },
  },
  security: [{ bearerApiKey: [] }],
  paths: {
    '/health': {
      get: {
        summary: 'System health status',
        security: [],
        responses: { 200: { description: 'Operational status' } },
      },
    },
    '/emails': {
      post: {
        summary: 'Send or schedule an email',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['from', 'to'],
                properties: {
                  from: { type: 'string', example: 'DInterns <support@dinterns.online>' },
                  to: { type: 'array', items: { type: 'string' }, example: ['student@example.com'] },
                  subject: { type: 'string', example: 'Welcome to DInterns' },
                  html: { type: 'string', example: '<h1>Welcome!</h1>' },
                  text: { type: 'string', example: 'Welcome!' },
                  templateId: { type: 'string' },
                  variables: { type: 'object' },
                  scheduledFor: { type: 'string', format: 'date-time' },
                  idempotencyKey: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          202: { description: 'Email queued' },
          400: { description: 'Validation error' },
          403: { description: 'Unverified domain or unauthorized sender' },
          429: { description: 'Quota or rate limit exceeded' },
        },
      },
      get: {
        summary: 'List email history',
        parameters: [
          { name: 'page', in: 'query', schema: { type: 'integer' } },
          { name: 'limit', in: 'query', schema: { type: 'integer' } },
          { name: 'status', in: 'query', schema: { type: 'string' } },
          { name: 'search', in: 'query', schema: { type: 'string' } },
        ],
        responses: { 200: { description: 'Paginated email list' } },
      },
    },
    '/emails/batch': {
      post: {
        summary: 'Send multiple emails in a single request',
        responses: { 207: { description: 'Per-email batch results' } },
      },
    },
    '/emails/{id}': {
      get: {
        summary: 'Get email status and event history',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: 'Email details and events' } },
      },
    },
    '/emails/{id}/cancel': {
      post: {
        summary: 'Cancel a queued or scheduled email',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: 'Cancelled' } },
      },
    },
    '/api-keys': {
      get: { summary: 'List API keys', responses: { 200: { description: 'API keys' } } },
      post: { summary: 'Create API key', responses: { 201: { description: 'Key created' } } },
    },
    '/api-keys/{id}': {
      delete: {
        summary: 'Revoke API key',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: 'Revoked' } },
      },
    },
    '/domains': {
      get: { summary: 'List domains', responses: { 200: { description: 'Domains' } } },
      post: { summary: 'Add custom domain', responses: { 201: { description: 'Domain added with DNS records' } } },
    },
    '/domains/{id}/verify': {
      post: {
        summary: 'Verify DNS records for domain',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: 'Verification status' } },
      },
    },
    '/usage': {
      get: { summary: 'Get daily and monthly usage and remaining quota', responses: { 200: { description: 'Usage summary' } } },
    },
    '/templates': {
      get: { summary: 'List templates', responses: { 200: { description: 'Templates' } } },
      post: { summary: 'Create template', responses: { 201: { description: 'Template created' } } },
    },
    '/webhooks': {
      get: { summary: 'List webhooks', responses: { 200: { description: 'Webhooks' } } },
      post: { summary: 'Register webhook', responses: { 201: { description: 'Webhook created' } } },
    },
  },
};
