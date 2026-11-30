import mongoose from 'mongoose';

const scheduledEmailSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', default: null },
    emailId: { type: mongoose.Schema.Types.ObjectId, ref: 'Email', required: true, unique: true },
    scheduledFor: { type: Date, required: true, index: true },
    status: {
      type: String,
      enum: ['scheduled', 'dispatched', 'cancelled', 'failed'],
      default: 'scheduled',
      index: true,
    },
    jobId: { type: String, default: '' },
    cancelledAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    collection: 'scheduled_emails',
  }
);

export const ScheduledEmail = mongoose.model('ScheduledEmail', scheduledEmailSchema);
