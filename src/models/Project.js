import mongoose from 'mongoose';

const projectSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 100 },
    slug: { type: String, required: true, trim: true, lowercase: true },
    description: { type: String, default: '', maxlength: 500 },
    defaultFromEmail: { type: String, default: '', lowercase: true, trim: true },
    defaultFromName: { type: String, default: '', trim: true },
    isActive: { type: Boolean, default: true },
  },
  {
    timestamps: true,
    collection: 'projects',
  }
);

projectSchema.index({ userId: 1, slug: 1 }, { unique: true });

export const Project = mongoose.model('Project', projectSchema);
