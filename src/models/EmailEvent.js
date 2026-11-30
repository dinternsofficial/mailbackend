import mongoose from 'mongoose';

const emailEventSchema = new mongoose.Schema(
  {
    emailId: { type: mongoose.Schema.Types.ObjectId, ref: 'Email', required: true, index: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    type: {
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
        'opened',
        'clicked',
      ],
      required: true,
      index: true,
    },
    details: { type: String, default: '' },
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
    createdAt: { type: Date, default: Date.now, index: { expires: 60 * 60 * 24 * 90 } },
  },
  {
    collection: 'email_events',
  }
);

emailEventSchema.index({ emailId: 1, createdAt: 1 });

export const EmailEvent = mongoose.model('EmailEvent', emailEventSchema);
