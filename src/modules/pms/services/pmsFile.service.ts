import { execFile } from 'child_process';
import { promisify } from 'util';
import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { ApiError } from '../../../utils/ApiError';
import { putObjectToS3, getPresignedGetUrl } from '../../../services/s3.service';
import { getAwsConfigStatus } from '../../../config/index';

const run = promisify(execFile);

export const MAX_FILE_BYTES = 25 * 1024 * 1024;

const ALLOWED: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
  'application/pdf': 'pdf',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'text/csv': 'csv',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
};

export const isAllowedType = (mime: string) => Object.prototype.hasOwnProperty.call(ALLOWED, mime);

export const safeName = (name: string) =>
  (name || 'file').normalize('NFKD').replace(/[^\w.\-]+/g, '_').replace(/_+/g, '_').slice(-80) || 'file';

/** Compresses what can be compressed; always returns usable bytes (original on any failure or if not smaller). */
export async function compress(buf: Buffer, mime: string): Promise<{ body: Buffer; contentType: string }> {
  try {
    if (mime === 'image/jpeg' || mime === 'image/png' || mime === 'image/webp') {
      let img = sharp(buf, { failOn: 'none' }).rotate().resize({ width: 2400, height: 2400, fit: 'inside', withoutEnlargement: true });
      if (mime === 'image/jpeg') img = img.jpeg({ quality: 80, mozjpeg: true });
      else if (mime === 'image/png') img = img.png({ compressionLevel: 9, palette: true });
      else img = img.webp({ quality: 80 });
      const out = await img.toBuffer();
      return out.length < buf.length ? { body: out, contentType: mime } : { body: buf, contentType: mime };
    }
    if (mime === 'application/pdf') {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pmspdf-'));
      const inp = path.join(dir, 'in.pdf');
      const outp = path.join(dir, 'out.pdf');
      try {
        await fs.writeFile(inp, buf);
        await run('gs', ['-sDEVICE=pdfwrite', '-dCompatibilityLevel=1.5', '-dPDFSETTINGS=/ebook', '-dNOPAUSE', '-dBATCH', '-dQUIET', `-sOutputFile=${outp}`, inp], { timeout: 60_000 });
        const out = await fs.readFile(outp);
        return out.length > 0 && out.length < buf.length ? { body: out, contentType: mime } : { body: buf, contentType: mime };
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  } catch (err) {
    console.warn('PMS file compression skipped:', (err as Error).message);
  }
  return { body: buf, contentType: mime };
}

export const pmsFileService = {
  async upload(file: { buffer: Buffer; mimetype: string; originalname: string; size: number }, scope: { project?: string; kind?: string }) {
    if (!getAwsConfigStatus().configured) throw new ApiError(503, 'File storage (S3) is not configured on the server');
    if (!isAllowedType(file.mimetype)) throw ApiError.badRequest(`File type ${file.mimetype} is not allowed`);
    if (file.size > MAX_FILE_BYTES) throw ApiError.badRequest('File is larger than 25 MB');
    const project = safeName(scope.project || 'general');
    const kind = safeName(scope.kind || 'misc');
    const { body, contentType } = await compress(file.buffer, file.mimetype);
    const name = safeName(file.originalname);
    const key = `pms/${project}/${kind}/${randomUUID()}-${name}`;
    await putObjectToS3(key, body, contentType);
    return { key, name, content_type: contentType, original_size: file.size, stored_size: body.length };
  },

  async url(key: string, download?: boolean, expiresInSeconds = 900) {
    if (!key.startsWith('pms/') || key.includes('..')) throw ApiError.badRequest('Invalid file key');
    return getPresignedGetUrl(key, expiresInSeconds, download ? { filename: key.split('/').pop() } : undefined);
  },
};
