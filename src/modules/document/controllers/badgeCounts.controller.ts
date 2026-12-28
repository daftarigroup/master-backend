import { Request, Response } from 'express';
import { prisma } from '../../../database/prisma';
import { asyncHandler } from '../../../utils/asyncHandler';

export const badgeCountsController = {
  /** Sidebar numbers, counted in the database instead of loading the three lists. */
  counts: asyncHandler(async (_req: Request, res: Response) => {
    const in30Days = new Date();
    in30Days.setDate(in30Days.getDate() + 30);
    const empty = (field: 'foreclosureStatus' | 'collectNocStatus') => [{ [field]: null }, { [field]: '' }];

    const [renewal, subscriptionApproval, subscriptionPayment, subscriptionRenewal, loanForeclosure, loanNoc] =
      await Promise.all([
        prisma.docDocument.count({
          where: { needsRenewal: true, OR: [{ renewalDate: null }, { renewalDate: { lte: in30Days } }] },
        }),
        prisma.docSubscription.count({ where: { status: { in: ['', 'Pending'] } } }),
        prisma.docSubscription.count({ where: { status: 'Approved' } }),
        prisma.docSubscription.count({ where: { status: 'Paid', endDate: { lte: in30Days } } }),
        prisma.docLoan.count({ where: { OR: empty('foreclosureStatus') } }),
        prisma.docLoan.count({ where: { documentStatus: 'Yes', OR: empty('collectNocStatus') } }),
      ]);

    res.json({
      success: true,
      data: { renewal, subscriptionApproval, subscriptionPayment, subscriptionRenewal, loanForeclosure, loanNoc },
    });
  }),
};
