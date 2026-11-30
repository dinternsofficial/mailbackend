import mongoose from 'mongoose';

const apiKeySchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 100 },
    keyPrefix: { type: String, required: true },
    keyHash: { type: String, required: true, unique: true, select: false },
    permissions: {
      type: [String],
      default: ['emails:send', 'emails:read', 'domains:read', 'templates:read', 'usage:read'],
    },
    allowedDomains: { type: [String], default: [] },
    allowedIps: { type: [String], default: [] },
    rateLimitPerMinute: { type: Number, default: 60, min: 1, max: 10000 },
    expiresAt: { type: Date, default: null },
    lastUsedAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    collection: 'api_keys',
  }
);

apiKeySchema.index({ userId: 1, revokedAt: 1 });

export const ApiKey = mongoose.model('ApiKey', apiKeySchema);
