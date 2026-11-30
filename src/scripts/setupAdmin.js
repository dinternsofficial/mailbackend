import readline from 'node:readline/promises';
import bcrypt from 'bcryptjs';
import { connectDatabase, disconnectDatabase } from '../config/db.js';
import { User } from '../models/User.js';
import { Project } from '../models/Project.js';
import { ensurePredefinedTemplatesForUser } from '../services/templateService.js';
import { getPlatformSettings } from '../services/platformService.js';

async function main() {
  await connectDatabase();
  const existingAdmin = await User.findOne({ role: 'super_admin' });
  if (existingAdmin) {
    console.error(`A super_admin already exists (${existingAdmin.email}). Aborting.`);
    await disconnectDatabase();
    process.exit(1);
  }

  let email = process.env.ADMIN_EMAIL || '';
  let name = process.env.ADMIN_NAME || '';
  let password = process.env.ADMIN_PASSWORD || '';

  if (!email || !name || !password) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      name = name || (await rl.question('Super Admin Name: '));
      email = email || (await rl.question('Super Admin Email: '));
      password = password || (await rl.question('Super Admin Password (min 10 chars): '));
    } finally {
      rl.close();
    }
  }

  if (!email || !name || password.length < 10) {
    console.error('Invalid input. Name, email, and password (>= 10 characters) are required.');
    await disconnectDatabase();
    process.exit(1);
  }

  const passwordHash = await bcrypt.hash(password, 12);
  const admin = await User.create({
    name: name.trim(),
    email: email.trim().toLowerCase(),
    passwordHash,
    role: 'super_admin',
    isEmailVerified: true,
    approvalStatus: 'approved',
    dailyLimit: 50000,
    monthlyLimit: 1000000,
  });

  await Project.create({
    userId: admin._id,
    name: 'Platform System',
    slug: 'platform-system',
    description: 'Default super admin project',
  });
  await ensurePredefinedTemplatesForUser(admin._id);
  await getPlatformSettings();

  console.log(`Super Admin created successfully: ${admin.email}`);
  await disconnectDatabase();
}

main().catch(async (err) => {
  console.error(err);
  await disconnectDatabase();
  process.exit(1);
});
