import mongoose from 'mongoose';
import { env } from './env.js';

let memoryServer = null;

export async function connectDatabase() {
  if (mongoose.connection.readyState === 1) {
    return mongoose.connection;
  }

  let uri = env.mongodbUri;
  if (!uri && env.useInMemoryDb) {
    const { MongoMemoryServer } = await import('mongodb-memory-server');
    memoryServer = await MongoMemoryServer.create();
    uri = memoryServer.getUri();
  }

  if (!uri) {
    throw new Error('MONGODB_URI is not configured and USE_IN_MEMORY_DB is false.');
  }

  mongoose.set('strictQuery', true);
  await mongoose.connect(uri, {
    maxPoolSize: 10,
    serverSelectionTimeoutMS: 10000,
  });

  return mongoose.connection;
}

export async function disconnectDatabase() {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
  if (memoryServer) {
    await memoryServer.stop();
    memoryServer = null;
  }
}

export async function getDatabaseStats() {
  if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) {
    return { connected: false };
  }
  try {
    const stats = await mongoose.connection.db.stats();
    return {
      connected: true,
      dbName: stats.db,
      collections: stats.collections,
      objects: stats.objects,
      dataSizeBytes: stats.dataSize,
      storageSizeBytes: stats.storageSize,
      indexSizeBytes: stats.indexSize,
      freeTierLimitBytes: 512 * 1024 * 1024,
    };
  } catch (err) {
    return { connected: true, error: err.message };
  }
}
