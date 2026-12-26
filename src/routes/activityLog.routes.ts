import { Router, Request, Response } from 'express';
import { prisma } from '../database/prisma';
import { ApiError } from '../utils/ApiError';
import { asyncHandler } from '../utils/asyncHandler';
import type { AuthenticatedRequest } from '../middleware/auth.middleware';

const router = Router();

router.use((req: AuthenticatedRequest, _res, next) =>
  next(req.user?.role === 'SUPER_ADMIN' ? undefined : new ApiError(403, 'Only Super Admin can see activity logs')),
);

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const digits = (v: unknown) => (typeof v === 'string' && /^\d+$/.test(v) ? v : null);

// GET /?from=&to=&userId=&module=&afterId=&beforeId=   (dates are IST days)
router.get('/', asyncHandler(async (req: Request, res: Response) => {
  const { from, to, module } = req.query as Record<string, string | undefined>;
  const userId = digits(req.query.userId);
  const afterId = digits(req.query.afterId);
  const beforeId = digits(req.query.beforeId);
  const created_at: { gte?: Date; lte?: Date } = {};
  if (from && DAY.test(from)) created_at.gte = new Date(`${from}T00:00:00+05:30`);
  if (to && DAY.test(to)) created_at.lte = new Date(`${to}T23:59:59.999+05:30`);

  const rows = await prisma.activityLog.findMany({
    where: {
      ...(created_at.gte || created_at.lte ? { created_at } : {}),
      ...(userId ? { user_id: userId } : {}),
      ...(module ? { module } : {}),
      ...(afterId || beforeId
        ? { id: { ...(afterId ? { gt: BigInt(afterId) } : {}), ...(beforeId ? { lt: BigInt(beforeId) } : {}) } }
        : {}),
    },
    orderBy: { id: 'desc' },
    take: 50,
  });

  const ids = [...new Set(rows.map((r) => r.user_id).filter((id): id is string => !!digits(id)))];
  const users = ids.length
    ? await prisma.user.findMany({ where: { id: { in: ids.map((i) => BigInt(i)) } }, select: { id: true, name: true, user_name: true } })
    : [];
  const names = new Map(users.map((u) => [String(u.id), u.name || u.user_name]));

  // Nothing exists before the first row, so the date filters start there. Not needed while paging or polling.
  const first = afterId || beforeId
    ? null
    : await prisma.activityLog.findFirst({ orderBy: { created_at: 'asc' }, select: { created_at: true } });

  res.json({
    success: true,
    since: first?.created_at ?? null,
    data: rows.map((r) => ({ ...r, id: String(r.id), user_name: names.get(r.user_id || '') || `User ${r.user_id}` })),
  });
}));

export default router;
