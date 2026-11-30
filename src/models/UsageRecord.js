import mongoose from 'mongoose';

const usageRecordSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', default: null },
    domain: { type: String, default: '' },
    providerId: { type: mongoose.Schema.Types.ObjectId, ref: 'SmtpProvider', default: null },
    date: { type: String, required: true }, // YYYY-MM-DD
    month: { type: String, required: true, index: true }, // YYYY-MM
    sentCount: { type: Number, default: 0 },
    acceptedCount: { type: Number, default: 0 },
    deliveredCount: { type: Number, default: 0 },
    failedCount: { type: Number, default: 0 },
    bouncedCount: { type: Number, default: 0 },
    complainedCount: { type: Number, default: 0 },
    totalProcessingMs: { type: Number, default: 0 },
  },
  {
    timestamps: true,
    collection: 'usage_records',
  }
);

usageRecordSchema.index(
  { userId: 1, projectId: 1, domain: 1, providerId: 1, date: 1 },
  { unique: true }
);
usageRecordSchema.index({ userId: 1, month: 1 });
usageRecordSchema.index({ date: 1 });

export const UsageRecord = mongoose.model('UsageRecord', usageRecordSchema);
