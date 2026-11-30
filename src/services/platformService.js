import { PlatformSettings } from '../models/PlatformSettings.js';

export async function getPlatformSettings() {
  let settings = await PlatformSettings.findOne({ key: 'default' });
  if (!settings) {
    settings = await PlatformSettings.create({ key: 'default' });
  }
  return settings;
}
