import mongoose from 'mongoose';

const templateVersionSchema = new mongoose.Schema(
  {
    version: { type: Number, required: true },
    subject: { type: String, required: true },
    html: { type: String, required: true },
    text: { type: String, default: '' },
    savedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const emailTemplateSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', default: null, index: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    slug: { type: String, required: true, trim: true, lowercase: true },
    category: {
      type: String,
      enum: [
        'otp',
        'welcome',
        'password_reset',
        'payment',
        'enrollment',
        'offer_letter',
        'certificate',
        'completion',
        'notification',
        'custom',
      ],
      default: 'custom',
    },
    subject: { type: String, required: true },
    html: { type: String, required: true },
    text: { type: String, default: '' },
    variables: { type: [String], default: [] },
    isPredefined: { type: Boolean, default: false },
    currentVersion: { type: Number, default: 1 },
    versions: { type: [templateVersionSchema], default: [] },
  },
  {
    timestamps: true,
    collection: 'email_templates',
  }
);

emailTemplateSchema.index({ userId: 1, slug: 1 }, { unique: true });

export const EmailTemplate = mongoose.model('EmailTemplate', emailTemplateSchema);
