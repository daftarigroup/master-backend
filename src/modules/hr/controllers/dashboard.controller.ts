import { Request, Response } from 'express';
import { prisma } from '../../../database/prisma';
import { asyncHandler } from '../../../utils/asyncHandler';

/** Birthdays of current employees falling within the next `days` days (India date), soonest first. */
const birthdaysWithin = (
  employees: { name: string; dob: string | null; department: { name: string } | null }[],
  days = 30
) => {
  const today = Date.parse(new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }));
  const thisYear = new Date(today).getUTCFullYear();
  // 29 February is celebrated on 28 February in other years
  const dateIn = (year: number, month: number, day: number) =>
    Date.UTC(year, month - 1, Math.min(day, new Date(Date.UTC(year, month, 0)).getUTCDate()));

  return employees
    .flatMap((e) => {
      if (!e.dob) return [];
      const [, month, day] = e.dob.split('-').map(Number);
      let next = dateIn(thisYear, month, day);
      if (next < today) next = dateIn(thisYear + 1, month, day);
      const daysLeft = Math.round((next - today) / 86_400_000);
      if (daysLeft > days) return [];
      return [{
        name: e.name,
        date: new Date(next).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' }),
        department: e.department?.name || undefined,
        daysLeft,
      }];
    })
    .sort((a, b) => a.daysLeft - b.daysLeft || a.name.localeCompare(b.name));
};

export class DashboardController {
  /**
   * GET /dashboard/stats
   * The web dashboard builds its figures from the list endpoints; birthdays are all it takes from here.
   */
  stats = asyncHandler(async (_req: Request, res: Response) => {
    const employees = await prisma.employee.findMany({
      where: { status: 'active', dob: { not: null } },
      select: { name: true, dob: true, department: { select: { name: true } } },
    });

    res.json({ success: true, data: { upcomingBirthdays: birthdaysWithin(employees) } });
  });
}
