import { Request, Response } from 'express';
import { asyncHandler } from '../../../utils/asyncHandler';
import { ApiError } from '../../../utils/ApiError';
import { pmsFileService } from '../services/pmsFile.service';

class FileController {
  // POST /pms/attachments  (multipart: file, project, kind)
  upload = asyncHandler(async (req: Request, res: Response) => {
    const file = (req as any).file;
    if (!file) throw ApiError.badRequest('file is required');
    const data = await pmsFileService.upload(file, { project: String(req.body?.project || ''), kind: String(req.body?.kind || '') });
    res.status(201).json({ success: true, data });
  });

  // GET /pms/attachments/url?key=pms/...  -> short-lived signed link
  url = asyncHandler(async (req: Request, res: Response) => {
    const key = String(req.query.key || '');
    if (!key) throw ApiError.badRequest('key is required');
    res.json({ success: true, data: { url: await pmsFileService.url(key, req.query.download === '1') } });
  });

  // POST /pms/attachments/urls { keys: [...] } -> { key: signedUrl } (8 hour links, for screens that list many files)
  urls = asyncHandler(async (req: Request, res: Response) => {
    const keys: string[] = Array.isArray(req.body?.keys) ? req.body.keys.map(String).slice(0, 500) : [];
    const out: Record<string, string> = {};
    await Promise.all(keys.map(async (k) => { try { out[k] = await pmsFileService.url(k, false, 8 * 3600); } catch { /* skip bad keys */ } }));
    res.json({ success: true, data: out });
  });
}
export const fileController = new FileController();
