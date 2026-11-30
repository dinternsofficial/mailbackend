import mongoose from 'mongoose';

const suppressionListSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    email: { type: String, required: true, lowercase: true, trim: true, index: true },
    reason: {
      type: String,
      enum: ['bounce', 'complaint', 'manual', 'unsubscribe'],
      default: 'manual',
    },
    details: { type: String, default: '' },
  },
  {
    timestamps: true,
    collection: 'suppression_lists',
  }
);

suppressionListSchema.index({ userId: 1, email: 1 }, { unique: true });

export const SuppressionList = mongoose.model('SuppressionList', suppressionListSchema);
