import { Response } from 'express';
import { asyncHandler } from '../../../utils/asyncHandler';
import { pageMode, PageGuardedRequest } from '../../../middleware/pageAccess';
import { dashboardService } from '../services/dashboard.service';

const BILLING = ['pms_billing', 'pms_sub_billing'];

export const dashboardController = {
  get: asyncHandler(async (req: PageGuardedRequest, res: Response) => {
    const admin = req.user?.role === 'SUPER_ADMIN';
    const access = {
      money: admin || BILLING.some((p) => pageMode(req.pageAccess, p)),
      editBudget: admin || pageMode(req.pageAccess, 'pms_billing') === 'EDIT',
    };
    const data = await dashboardService.get(String(req.params.id), access, req.query.fresh === '1');
    res.json({ success: true, data });
  }),

  setBudget: asyncHandler(async (req: PageGuardedRequest, res: Response) => {
    const data = await dashboardService.setBudget(String(req.params.id), req.body?.budget_amount);
    res.json({ success: true, data, message: 'Budget saved' });
  }),
};
