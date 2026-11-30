import mongoose from 'mongoose';

const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 100 },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true, index: true },
    passwordHash: { type: String, required: true, select: false },
    role: { type: String, enum: ['user', 'super_admin'], default: 'user', index: true },
    isEmailVerified: { type: Boolean, default: false },
    emailVerificationTokenHash: { type: String, select: false },
    emailVerificationExpires: { type: Date, select: false },
    passwordResetTokenHash: { type: String, select: false },
    passwordResetExpires: { type: Date, select: false },
    approvalStatus: {
      type: String,
      enum: ['pending', 'approved', 'suspended', 'blocked'],
      default: 'pending',
      index: true,
    },
    suspensionReason: { type: String, default: '' },
    twoFactorEnabled: { type: Boolean, default: false },
    twoFactorSecretEncrypted: { type: String, select: false, default: '' },
    dailyLimit: { type: Number, default: 50, min: 0 },
    monthlyLimit: { type: Number, default: 1000, min: 0 },
    failedLoginAttempts: { type: Number, default: 0 },
    lockUntil: { type: Date, default: null },
    retentionDays: { type: Number, default: 30, min: 1, max: 365 },
    trackingPrivacyOptIn: { type: Boolean, default: false },
    lastLoginAt: { type: Date, default: null },
    lastLoginIp: { type: String, default: '' },
  },
  {
    timestamps: true,
    collection: 'users',
  }
);

userSchema.index({ createdAt: -1 });

export const User = mongoose.model('User', userSchema);
