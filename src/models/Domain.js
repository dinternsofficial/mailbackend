import mongoose from 'mongoose';

const domainSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', default: null, index: true },
    domain: { type: String, required: true, lowercase: true, trim: true, index: true },
    verificationToken: { type: String, required: true },
    dkimSelector: { type: String, default: 'velomail' },
    dkimPublicKey: { type: String, default: '' },
    status: {
      type: String,
      enum: ['pending', 'verified', 'failed'],
      default: 'pending',
      index: true,
    },
    dnsRecords: {
      txt: {
        host: { type: String, default: '' },
        value: { type: String, default: '' },
        verified: { type: Boolean, default: false },
      },
      spf: {
        host: { type: String, default: '@' },
        value: { type: String, default: '' },
        verified: { type: Boolean, default: false },
      },
      dkim: {
        host: { type: String, default: '' },
        value: { type: String, default: '' },
        verified: { type: Boolean, default: false },
      },
      dmarc: {
        host: { type: String, default: '_dmarc' },
        value: { type: String, default: '' },
        verified: { type: Boolean, default: false },
      },
    },
    providerAlignmentNote: { type: String, default: '' },
    lastCheckedAt: { type: Date, default: null },
    verifiedAt: { type: Date, default: null },
    lastError: { type: String, default: '' },
  },
  {
    timestamps: true,
    collection: 'domains',
  }
);

domainSchema.index({ userId: 1, domain: 1 }, { unique: true });

export const Domain = mongoose.model('Domain', domainSchema);
