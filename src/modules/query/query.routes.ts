import { Router, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../database/prisma';
import { AuthenticatedRequest } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import { ApiError } from '../../utils/ApiError';
import { asyncHandler } from '../../utils/asyncHandler';

// Query System: any logged-in user raises a ticket; admins assign and resolve them.
const router = Router();

const STATUSES = ['Pending', 'In Progress', 'Resolved'] as const;
const text = z.string().trim().min(1).max(5000);

const createSchema = z.object({
  body: z.object({
    reportedById: z.string().regex(/^\d+$/).optional(),
    systemName: text,
    stage: text,
    problem: text,
    expectedSolution: text,
    expectedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  }),
});

const updateSchema = z.object({
  body: z.object({
    status: z.enum(STATUSES).optional(),
    assignedToId: z.string().regex(/^\d*$/).optional(), // '' clears the assignee
  }),
});

const isAdmin = (req: AuthenticatedRequest) =>
  req.user?.role === 'SUPER_ADMIN' || req.user?.role === 'ADMIN';

const userName = async (id: bigint) => {
  const user = await prisma.user.findUnique({ where: { id }, select: { name: true, user_name: true } });
  if (!user) throw new ApiError(400, 'User not found');
  return user.name || user.user_name || 'User';
};

const format = (q: any) => ({
  id: String(q.id),
  ticketNo: `QRY-${String(q.id).padStart(5, '0')}`,
  reportedById: String(q.reported_by_id),
  reportedByName: q.reported_by_name,
  raisedById: String(q.raised_by_id),
  assignedToId: q.assigned_to_id ? String(q.assigned_to_id) : '',
  assignedToName: q.assigned_to_name,
  systemName: q.system_name,
  stage: q.stage,
  problem: q.problem,
  expectedSolution: q.expected_solution,
  expectedDate: q.expected_date,
  status: q.status,
  resolvedAt: q.resolved_at?.toISOString() ?? null,
  createdAt: q.created_at.toISOString(),
});

router.get(
  '/',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const me = BigInt(req.user!.id);
    // Everyone sees tickets they raised, are named on, or are assigned; only admins may see all
    const where =
      isAdmin(req) && req.query.scope === 'all'
        ? {}
        : { OR: [{ raised_by_id: me }, { reported_by_id: me }, { assigned_to_id: me }] };
    const rows = await prisma.supportQuery.findMany({ where, orderBy: { id: 'desc' } });
    res.json({ success: true, data: rows.map(format) });
  })
);

router.post(
  '/',
  validate(createSchema),
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const b = req.body;
    const me = BigInt(req.user!.id);
    const reportedBy = isAdmin(req) && b.reportedById ? BigInt(b.reportedById) : me;
    const row = await prisma.supportQuery.create({
      data: {
        raised_by_id: me,
        reported_by_id: reportedBy,
        reported_by_name: await userName(reportedBy),
        system_name: b.systemName.trim(),
        stage: b.stage.trim(),
        problem: b.problem.trim(),
        expected_solution: b.expectedSolution.trim(),
        expected_date: b.expectedDate,
      },
    });
    res.status(201).json({ success: true, data: format(row) });
  })
);

router.patch(
  '/:id',
  validate(updateSchema),
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const id = String(req.params.id);
    if (!/^\d+$/.test(id)) throw new ApiError(400, 'Invalid ticket id');
    const existing = await prisma.supportQuery.findUnique({ where: { id: BigInt(id) } });
    if (!existing) throw new ApiError(404, 'Ticket not found');

    const { status, assignedToId } = req.body;
    const isAssignee = String(existing.assigned_to_id) === req.user!.id;
    if (status !== undefined && !isAdmin(req) && !isAssignee) {
      throw new ApiError(403, 'Only an admin or the assignee can change the status');
    }
    if (assignedToId !== undefined && !isAdmin(req)) {
      throw new ApiError(403, 'Only an admin can assign a ticket');
    }

    const assignee = assignedToId ? BigInt(assignedToId) : null;
    const row = await prisma.supportQuery.update({
      where: { id: existing.id },
      data: {
        ...(status !== undefined && status !== existing.status
          ? { status, resolved_at: status === 'Resolved' ? new Date() : null }
          : {}),
        ...(assignedToId !== undefined
          ? { assigned_to_id: assignee, assigned_to_name: assignee ? await userName(assignee) : null }
          : {}),
      },
    });
    res.json({ success: true, data: format(row) });
  })
);

export default router;
