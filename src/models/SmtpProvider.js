import mongoose from 'mongoose';

const smtpProviderSchema = new mongoose.Schema(
  {
    ownerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    scope: { type: String, enum: ['platform', 'user'], default: 'user', index: true },
    name: { type: String, required: true, trim: true, maxlength: 100 },
    type: {
      type: String,
      enum: ['gmail', 'outlook', 'custom', 'external', 'self_hosted', 'brevo_api', 'resend_api', 'http_relay'],
      required: true,
    },
    host: { type: String, required: true, trim: true },
    port: { type: Number, required: true, min: 1, max: 65535 },
    encryption: { type: String, enum: ['tls', 'starttls', 'none'], default: 'starttls' },
    username: { type: String, default: '', trim: true },
    credentialsEncrypted: { type: String, default: '', select: false },
    authorizedSenders: { type: [String], required: true, default: [] },
    allowedCategories: { type: [String], default: ['*'] },
    dailyLimit: { type: Number, required: true, default: 100, min: 1 },
    monthlyLimit: { type: Number, required: true, default: 3000, min: 1 },
    dailySent: { type: Number, default: 0, min: 0 },
    monthlySent: { type: Number, default: 0, min: 0 },
    lastDailyReset: { type: String, default: '' },
    lastMonthlyReset: { type: String, default: '' },
    priority: { type: Number, default: 10, min: 1, max: 1000 },
    connectionStatus: {
      type: String,
      enum: ['unknown', 'healthy', 'degraded', 'down'],
      default: 'unknown',
    },
    isActive: { type: Boolean, default: true, index: true },
    lastTestedAt: { type: Date, default: null },
    lastError: { type: String, default: '' },
    recommendedSpfInclude: { type: String, default: '' },
    dkimSelector: { type: String, default: 'velomail' },
    dkimPublicKey: { type: String, default: '' },
    allowInsecureTlsInDev: { type: Boolean, default: false },
  },
  {
    timestamps: true,
    collection: 'smtp_providers',
  }
);

smtpProviderSchema.index({ scope: 1, isActive: 1, priority: 1 });
smtpProviderSchema.index({ ownerId: 1, isActive: 1, priority: 1 });

export const SmtpProvider = mongoose.model('SmtpProvider', smtpProviderSchema);
