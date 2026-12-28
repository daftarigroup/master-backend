import { Response } from 'express';
import { prisma } from '../../../database/prisma';
import { asyncHandler } from '../../../utils/asyncHandler';
import { FirmScopedRequest } from '../middleware/scopeToFirmAccess.middleware';

/** Same row visibility as the checklist and delegation task lists. */
function buildScopeWhere(req: FirmScopedRequest): any {
  if (req.firmScope === null || req.firmScope === undefined) return {};
  if (req.doerScope) return { doer_id: BigInt(req.doerScope) };
  const ids = req.firmScope.filter((f) => /^\d+$/.test(f)).map(BigInt);
  return { firm_id: { in: ids.length > 0 ? ids : [-1n] } };
}

const openWhere = {
  OR: [{ status: null }, { status: { in: ['pending' as const, 'rejected' as const] } }],
  submission_date: null,
};

// Grouped by project so the sidebar can apply its project filter without loading the tasks.
const toGroups = (rows: { firm_id: bigint | null; firm_name: string | null; _count: { _all: number } }[]) =>
  rows.map((r) => ({
    firm_id: r.firm_id === null ? null : String(r.firm_id),
    firm_name: r.firm_name,
    count: r._count._all,
  }));

export class BadgeCountsController {
  counts = asyncHandler(async (req: FirmScopedRequest, res: Response) => {
    const scope = buildScopeWhere(req);
    const by: ['firm_id', 'firm_name'] = ['firm_id', 'firm_name'];
    const _count = { _all: true as const };

    const [checklistOpen, delegationOpen, checklistDone, delegationDone] = await Promise.all([
      prisma.checklistTask.groupBy({ by, where: { ...scope, ...openWhere }, _count }),
      prisma.delegationTask.groupBy({ by, where: { ...scope, ...openWhere }, _count }),
      prisma.checklistTask.groupBy({ by, where: { ...scope, status: 'done' }, _count }),
      prisma.delegationTask.groupBy({ by, where: { ...scope, status: { in: ['done', 'extend'] } }, _count }),
    ]);

    res.json({
      success: true,
      data: {
        checklistOpen: toGroups(checklistOpen),
        delegationOpen: toGroups(delegationOpen),
        approval: [...toGroups(checklistDone), ...toGroups(delegationDone)],
      },
    });
  });
}
