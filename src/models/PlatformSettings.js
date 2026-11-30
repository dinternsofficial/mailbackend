import mongoose from 'mongoose';

const platformSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, default: 'default', unique: true },
    registrationEnabled: { type: Boolean, default: true },
    maintenanceMode: { type: Boolean, default: false },
    requireAdminApproval: { type: Boolean, default: true },
    sandboxDailyLimit: { type: Number, default: 50, min: 0 },
    sandboxMonthlyLimit: { type: Number, default: 500, min: 0 },
    defaultDailyLimit: { type: Number, default: 500, min: 0 },
    defaultMonthlyLimit: { type: Number, default: 10000, min: 0 },
    globalDailyLimit: { type: Number, default: 50000, min: 0 },
    globalMonthlyLimit: { type: Number, default: 1000000, min: 0 },
    defaultRetentionDays: { type: Number, default: 30, min: 1, max: 365 },
    alertThresholds: { type: [Number], default: [70, 85, 95] },
    allowUserSmtp: { type: Boolean, default: true },
    enableOpenClickTracking: { type: Boolean, default: false },
    queuePaused: { type: Boolean, default: false },
  },
  {
    timestamps: true,
    collection: 'platform_settings',
  }
);

export const PlatformSettings = mongoose.model('PlatformSettings', platformSettingsSchema);
