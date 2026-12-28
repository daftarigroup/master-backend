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

/** A task's date as the submission page reads it: planned, else start, else created. */
const dated = (op: 'lte' | 'gt', at: Date) => ({
  OR: [
    { planned_date: { [op]: at } },
    { planned_date: null, task_start_date: { [op]: at } },
    { planned_date: null, task_start_date: null, created_at: { [op]: at } },
  ],
});

/**
 * Open checklist tasks as the submission page lists them by default: everything due today or
 * overdue, plus only the next upcoming date of each recurring task.
 */
async function checklistOpenGroups(scope: any, dueBefore: Date) {
  const open = (date: object) => ({ AND: [scope, openWhere, date] });
  const [due, upcoming] = await Promise.all([
    prisma.checklistTask.groupBy({
      by: ['firm_id', 'firm_name'],
      where: open(dated('lte', dueBefore)),
      _count: { _all: true },
    }),
    prisma.checklistTask.groupBy({
      by: ['firm_id', 'firm_name', 'doer_id', 'task_description'],
      where: open(dated('gt', dueBefore)),
    }),
  ]);

  const groups = toGroups(due);
  const seen = new Set<string>();
  for (const t of upcoming) {
    const key = `${t.firm_id ?? ''}_${t.doer_id ?? ''}_${(t.task_description || '').toLowerCase().trim()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    groups.push(...toGroups([{ firm_id: t.firm_id, firm_name: t.firm_name, _count: { _all: 1 } }]));
  }
  return groups;
}

/** End of "today" in the browser's time zone; the server's own if it is not sent. */
function endOfToday(value: unknown): Date {
  const sent = new Date(String(value ?? ''));
  if (!Number.isNaN(sent.getTime())) return sent;
  const end = new Date();
  end.setHours(23, 59, 59, 999);
  return end;
}

export class BadgeCountsController {
  counts = asyncHandler(async (req: FirmScopedRequest, res: Response) => {
    const scope = buildScopeWhere(req);
    const by: ['firm_id', 'firm_name'] = ['firm_id', 'firm_name'];
    const _count = { _all: true as const };

    const [checklistOpen, delegationOpen, checklistDone, delegationDone] = await Promise.all([
      checklistOpenGroups(scope, endOfToday(req.query.dueBefore)),
      prisma.delegationTask.groupBy({ by, where: { ...scope, ...openWhere }, _count }),
      prisma.checklistTask.groupBy({ by, where: { ...scope, status: 'done' }, _count }),
      prisma.delegationTask.groupBy({ by, where: { ...scope, status: { in: ['done', 'extend'] } }, _count }),
    ]);

    res.json({
      success: true,
      data: {
        checklistOpen,
        delegationOpen: toGroups(delegationOpen),
        approval: [...toGroups(checklistDone), ...toGroups(delegationDone)],
      },
    });
  });
}
