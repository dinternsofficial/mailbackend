import fs from 'node:fs/promises';
import path from 'node:path';
import multer from 'multer';
import { env } from '../config/env.js';
import { generateSecureToken } from '../utils/crypto.js';

export const ALLOWED_ATTACHMENT_MIME_TYPES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'text/plain',
  'text/csv',
]);

async function ensureTmpDir() {
  await fs.mkdir(env.tmpUploadDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: async (_req, _file, cb) => {
    try {
      await ensureTmpDir();
      cb(null, env.tmpUploadDir);
    } catch (err) {
      cb(err);
    }
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').replace(/[^a-zA-Z0-9.]/g, '').slice(0, 12);
    cb(null, `${Date.now()}_${generateSecureToken(8)}${ext}`);
  },
});

export const uploadAttachmentsMiddleware = multer({
  storage,
  limits: {
    fileSize: env.maxAttachmentSizeBytes,
    files: 5,
  },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_ATTACHMENT_MIME_TYPES.has(file.mimetype)) {
      const err = new Error(`Unsupported attachment MIME type: ${file.mimetype}`);
      err.statusCode = 400;
      return cb(err);
    }
    cb(null, true);
  },
});

function verifyMagicBytes(buffer, mimeType) {
  if (!buffer || buffer.length === 0) return false;

  if (mimeType === 'application/pdf') {
    return buffer.subarray(0, 4).toString('ascii') === '%PDF';
  }
  if (mimeType === 'image/png') {
    return (
      buffer.length >= 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47
    );
  }
  if (mimeType === 'image/jpeg') {
    return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mimeType === 'image/gif') {
    const hdr = buffer.subarray(0, 6).toString('ascii');
    return hdr === 'GIF87a' || hdr === 'GIF89a';
  }
  if (mimeType === 'image/webp') {
    return (
      buffer.length >= 12 &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  if (mimeType === 'text/plain' || mimeType === 'text/csv') {
    // Reject binary/executable headers (MZ, ELF, null bytes)
    if (buffer.includes(0x00)) return false;
    const hdr2 = buffer.subarray(0, 2).toString('ascii');
    const hdr4 = buffer.subarray(0, 4).toString('ascii');
    if (hdr2 === 'MZ' || hdr4 === '\x7fELF') return false;
    return true;
  }
  return false;
}

export async function validateUploadedAttachments(files = []) {
  if (!files || files.length === 0) return [];

  let totalBytes = 0;
  const validated = [];

  for (const file of files) {
    totalBytes += file.size;
    if (totalBytes > env.maxTotalAttachmentsBytes) {
      await cleanupFiles(files);
      const err = new Error('Total attachments size exceeds limit');
      err.statusCode = 400;
      throw err;
    }

    const fh = await fs.open(file.path, 'r');
    try {
      const head = Buffer.alloc(Math.min(512, file.size));
      await fh.read(head, 0, head.length, 0);
      if (!verifyMagicBytes(head, file.mimetype)) {
        await fh.close();
        await cleanupFiles(files);
        const err = new Error(`Attachment "${file.originalname}" failed content signature verification for ${file.mimetype}`);
        err.statusCode = 400;
        throw err;
      }
    } finally {
      await fh.close().catch(() => {});
    }

    validated.push({
      filename: path.basename(file.originalname || 'attachment'),
      contentType: file.mimetype,
      size: file.size,
      tempPath: file.path,
    });
  }

  return validated;
}

export async function cleanupFiles(files = []) {
  for (const f of files) {
    if (f?.path) await fs.unlink(f.path).catch(() => {});
    if (f?.tempPath) await fs.unlink(f.tempPath).catch(() => {});
  }
}
