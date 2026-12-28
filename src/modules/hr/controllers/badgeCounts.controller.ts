import { Request, Response } from 'express';
import { prisma } from '../../../database/prisma';
import { asyncHandler } from '../../../utils/asyncHandler';
import { loadIndents } from './indent.controller';

const pendingStatus = { status: { equals: 'pending', mode: 'insensitive' as const } };

const send = (res: Response, count: number) => res.json({ success: true, data: { count } });

/** Sidebar numbers. Each has its own path so it keeps the same page permission as the list it counts. */
export class BadgeCountsController {
  indent = asyncHandler(async (_req: Request, res: Response) => {
    // Same rule as GET /indent/get-pending
    send(res, loadIndents().filter((i) => i.status === 'open' || (i._count?.candidates ?? 0) < i.noOfPost).length);
  });

  candidate = asyncHandler(async (_req: Request, res: Response) => {
    send(res, await prisma.hrCandidate.count({ where: pendingStatus }));
  });

  leave = asyncHandler(async (_req: Request, res: Response) => {
    send(res, await prisma.hrLeave.count({ where: pendingStatus }));
  });

  gatePass = asyncHandler(async (_req: Request, res: Response) => {
    send(res, await prisma.hrGatePass.count({ where: pendingStatus }));
  });

  advance = asyncHandler(async (_req: Request, res: Response) => {
    send(res, await prisma.hrAdvanceRequest.count({ where: pendingStatus }));
  });

  /**
   * Active employees with nothing ticked: the "Not Started" figure on the After Joining screen.
   * `keys` are the screen's standard checklist items; disabled and custom items come from the saved settings.
   */
  afterJoining = asyncHandler(async (req: Request, res: Response) => {
    const standard = String(req.query.keys || '').split(',').filter(Boolean);

    const [configRow, employees] = await Promise.all([
      prisma.hrConfig.findUnique({ where: { key: 'hr_checklist_config' }, select: { value: true } }),
      prisma.employee.findMany({
        where: { status: 'active' },
        select: { onboarding_checklist: true, custom_checklist_items: true },
      }),
    ]);

    const config = (configRow?.value || {}) as any;
    const disabled: string[] = Array.isArray(config.disabledStandardKeys) ? config.disabledStandardKeys : [];
    const globalKeys: string[] = Array.isArray(config.globalCustomItems)
      ? config.globalCustomItems.map((i: any) => i?.key)
      : [];
    const shared = [...standard.filter((k) => !disabled.includes(k)), ...globalKeys];

    const notStarted = employees.filter((e: any) => {
      const done = e.onboarding_checklist || {};
      const own = Array.isArray(e.custom_checklist_items) ? e.custom_checklist_items.map((i: any) => i?.key) : [];
      return ![...shared, ...own].some((k) => done[k]);
    });

    send(res, notStarted.length);
  });
}
