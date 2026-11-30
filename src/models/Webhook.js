import mongoose from 'mongoose';

export const WEBHOOK_EVENTS = [
  'email.queued',
  'email.sent',
  'email.delivered',
  'email.failed',
  'email.bounced',
  'email.complained',
  'email.cancelled',
];

const webhookSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', default: null, index: true },
    name: { type: String, required: true, trim: true, maxlength: 100 },
    url: { type: String, required: true, trim: true },
    events: {
      type: [String],
      enum: WEBHOOK_EVENTS,
      default: ['email.sent', 'email.delivered', 'email.failed', 'email.bounced'],
    },
    secretEncrypted: { type: String, required: true, select: false },
    secretPrefix: { type: String, required: true },
    isActive: { type: Boolean, default: true, index: true },
    lastSuccessAt: { type: Date, default: null },
    lastFailureAt: { type: Date, default: null },
    consecutiveFailures: { type: Number, default: 0 },
  },
  {
    timestamps: true,
    collection: 'webhooks',
  }
);

export const Webhook = mongoose.model('Webhook', webhookSchema);
