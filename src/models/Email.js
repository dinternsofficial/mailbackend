import mongoose from 'mongoose';

const attachmentMetaSchema = new mongoose.Schema(
  {
    filename: { type: String, required: true },
    contentType: { type: String, required: true },
    size: { type: Number, required: true },
    tempPath: { type: String, default: '' },
    cid: { type: String, default: '' },
  },
  { _id: false }
);

const emailSchema = new mongoose.Schema(
  {
    publicId: { type: String, required: true, unique: true, index: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', default: null, index: true },
    domainId: { type: mongoose.Schema.Types.ObjectId, ref: 'Domain', default: null, index: true },
    providerId: { type: mongoose.Schema.Types.ObjectId, ref: 'SmtpProvider', default: null, index: true },
    apiKeyId: { type: mongoose.Schema.Types.ObjectId, ref: 'ApiKey', default: null },
    idempotencyKey: { type: String, default: undefined },
    from: { type: String, required: true },
    fromEmail: { type: String, required: true, lowercase: true, index: true },
    fromDomain: { type: String, required: true, lowercase: true, index: true },
    to: { type: [String], required: true },
    cc: { type: [String], default: [] },
    bcc: { type: [String], default: [] },
    replyTo: { type: String, default: '' },
    subject: { type: String, required: true },
    html: { type: String, default: '' },
    text: { type: String, default: '' },
    templateId: { type: mongoose.Schema.Types.ObjectId, ref: 'EmailTemplate', default: null },
    templateVariables: { type: mongoose.Schema.Types.Mixed, default: {} },
    attachmentsMeta: { type: [attachmentMetaSchema], default: [] },
    status: {
      type: String,
      enum: [
        'queued',
        'processing',
        'scheduled',
        'accepted',
        'delivered',
        'failed',
        'bounced',
        'deferred',
        'cancelled',
        'complained',
      ],
      default: 'queued',
      index: true,
    },
    priority: { type: String, enum: ['high', 'normal', 'low'], default: 'normal', index: true },
    category: { type: String, default: 'transactional' },
    retryCount: { type: Number, default: 0 },
    maxRetries: { type: Number, default: 4 },
    providerMessageId: { type: String, default: '', index: true },
    providerResponse: { type: String, default: '' },
    errorMessage: { type: String, default: '' },
    scheduledFor: { type: Date, default: null, index: true },
    expiresAt: { type: Date, default: null },
    sentAt: { type: Date, default: null },
    deliveredAt: { type: Date, default: null },
    processingTimeMs: { type: Number, default: null },
    queueJobId: { type: String, default: '' },
    trackingId: { type: String, default: '', index: true },
    trackOpens: { type: Boolean, default: false },
    trackClicks: { type: Boolean, default: false },
    openCount: { type: Number, default: 0 },
    clickCount: { type: Number, default: 0 },
    contentPurgeAt: { type: Date, default: null },
    contentPurged: { type: Boolean, default: false },
  },
  {
    timestamps: true,
    collection: 'emails',
  }
);

emailSchema.index({ userId: 1, createdAt: -1 });
emailSchema.index({ userId: 1, status: 1, createdAt: -1 });
emailSchema.index(
  { userId: 1, idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: 'string' } },
  }
);
emailSchema.index({ to: 1 });

export const Email = mongoose.model('Email', emailSchema);
