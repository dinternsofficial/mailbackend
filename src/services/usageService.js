import { UsageRecord } from '../models/UsageRecord.js';
import { SmtpProvider } from '../models/SmtpProvider.js';
import { todayKey, monthKey } from './smtpService.js';

export async function recordEmailUsage({
  userId,
  projectId = null,
  domain = '',
  providerId = null,
  field = 'sentCount',
  processingTimeMs = 0,
}) {
  const date = todayKey();
  const month = monthKey();

  const inc = { [field]: 1 };
  if (processingTimeMs > 0) {
    inc.totalProcessingMs = processingTimeMs;
  }

  await UsageRecord.updateOne(
    {
      userId,
      projectId: projectId || null,
      domain: domain || '',
      providerId: providerId || null,
      date,
    },
    {
      $setOnInsert: { month },
      $inc: inc,
    },
    { upsert: true }
  );
}

export async function incrementProviderCounters(providerId) {
  const today = todayKey();
  const month = monthKey();
  const provider = await SmtpProvider.findById(providerId);
  if (!provider) return;

  const dailySent = provider.lastDailyReset === today ? provider.dailySent + 1 : 1;
  const monthlySent = provider.lastMonthlyReset === month ? provider.monthlySent + 1 : 1;

  await SmtpProvider.updateOne(
    { _id: providerId },
    {
      $set: {
        dailySent,
        monthlySent,
        lastDailyReset: today,
        lastMonthlyReset: month,
      },
    }
  );
}

export async function getUserUsageSummary(user) {
  const today = todayKey();
  const month = monthKey();

  const [dailyAgg, monthlyAgg] = await Promise.all([
    UsageRecord.aggregate([
      { $match: { userId: user._id, date: today } },
      { $group: { _id: null, totalSent: { $sum: '$sentCount' }, delivered: { $sum: '$deliveredCount' }, failed: { $sum: '$failedCount' }, bounced: { $sum: '$bouncedCount' } } },
    ]),
    UsageRecord.aggregate([
      { $match: { userId: user._id, month } },
      { $group: { _id: null, totalSent: { $sum: '$sentCount' }, delivered: { $sum: '$deliveredCount' }, failed: { $sum: '$failedCount' }, bounced: { $sum: '$bouncedCount' } } },
    ]),
  ]);

  const dailyUsed = dailyAgg[0]?.totalSent || 0;
  const monthlyUsed = monthlyAgg[0]?.totalSent || 0;
  const dailyLimit = user.dailyLimit ?? 50;
  const monthlyLimit = user.monthlyLimit ?? 1000;

  return {
    date: today,
    month,
    dailyUsed,
    dailyLimit,
    dailyRemaining: Math.max(0, dailyLimit - dailyUsed),
    monthlyUsed,
    monthlyLimit,
    monthlyRemaining: Math.max(0, monthlyLimit - monthlyUsed),
  };
}

export async function getPlatformDailyMonthlyUsage() {
  const today = todayKey();
  const month = monthKey();

  const [dailyAgg, monthlyAgg] = await Promise.all([
    UsageRecord.aggregate([
      { $match: { date: today } },
      { $group: { _id: null, totalSent: { $sum: '$sentCount' } } },
    ]),
    UsageRecord.aggregate([
      { $match: { month } },
      { $group: { _id: null, totalSent: { $sum: '$sentCount' } } },
    ]),
  ]);

  return {
    dailySent: dailyAgg[0]?.totalSent || 0,
    monthlySent: monthlyAgg[0]?.totalSent || 0,
  };
}
