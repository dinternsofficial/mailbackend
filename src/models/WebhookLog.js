import mongoose from 'mongoose';

const webhookLogSchema = new mongoose.Schema(
  {
    webhookId: { type: mongoose.Schema.Types.ObjectId, ref: 'Webhook', required: true, index: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    emailId: { type: mongoose.Schema.Types.ObjectId, ref: 'Email', default: null },
    event: { type: String, required: true },
    requestPayload: { type: mongoose.Schema.Types.Mixed, default: {} },
    responseStatus: { type: Number, default: null },
    responseBody: { type: String, default: '' },
    attempt: { type: Number, default: 1 },
    success: { type: Boolean, default: false, index: true },
    errorMessage: { type: String, default: '' },
    durationMs: { type: Number, default: 0 },
    createdAt: { type: Date, default: Date.now, index: { expires: 60 * 60 * 24 * 30 } },
  },
  {
    collection: 'webhook_logs',
  }
);

webhookLogSchema.index({ webhookId: 1, createdAt: -1 });

export const WebhookLog = mongoose.model('WebhookLog', webhookLogSchema);
