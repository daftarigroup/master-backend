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
   */
  stats = asyncHandler(async (_req: Request, res: Response) => {
    const todayStr = new Date().toISOString().slice(0, 10);
    const todayStart = new Date(`${todayStr}T00:00:00.000Z`);

    const [
      totalEmployees,
      activeEmployees,
      presentToday,
      onLeaveToday,
      activeCandidates,
      pendingLeaves,
      pendingAdvances,
      todayGatePasses,
      allCandidates,
      departments,
      employeesWithDates,
    ] = await Promise.all([
      prisma.employee.count(),
      prisma.employee.count({ where: { status: 'active' } }),
      prisma.hrAttendance.count({ where: { date: todayStr, status: 'present' } }),
      prisma.hrAttendance.count({ where: { date: todayStr, status: 'leave' } }),
      prisma.hrCandidate.count({ where: { status: { notIn: ['rejected', 'joined'] } } }),
      prisma.hrLeave.count({ where: { status: 'pending' } }),
      prisma.hrAdvanceRequest.count({ where: { status: 'pending' } }),
      prisma.hrGatePass.count({ where: { created_at: { gte: todayStart } } }),
      prisma.hrCandidate.findMany({ select: { status: true } }),
      prisma.department.findMany({
        select: {
          name: true,
          _count: { select: { employees: true } },
        },
      }),
      prisma.employee.findMany({
        where: { status: 'active' },
        select: { name: true, dob: true, joining_date: true, department: { select: { name: true } } },
      }),
    ]);

    // Funnel counts
    const funnelCounts: Record<string, number> = {
      pending: 0,
      shortlisted: 0,
      interview_scheduled: 0,
      interviewed: 0,
      selected: 0,
      joining_initiated: 0,
      joined: 0,
      rejected: 0,
    };
    for (const c of allCandidates) {
      const st = c.status?.toLowerCase() || 'pending';
      if (funnelCounts[st] !== undefined) {
        funnelCounts[st]++;
      } else {
        funnelCounts[st] = (funnelCounts[st] || 0) + 1;
      }
    }

    // Work anniversaries this month
    const curMonth = new Date().getMonth();
    const curYear = new Date().getFullYear();
    const workAnniversaries = employeesWithDates
      .filter((e) => e.joining_date && e.joining_date.getMonth() === curMonth)
      .map((e) => {
        const joinYear = e.joining_date!.getFullYear();
        const years = Math.max(1, curYear - joinYear);
        return {
          name: e.name,
          years,
          date: `${e.joining_date!.getDate()}th ${e.joining_date!.toLocaleString('en-US', { month: 'short' })}`,
          department: e.department?.name || 'Operations',
        };
      })
      .slice(0, 5);

    const upcomingBirthdays = birthdaysWithin(employeesWithDates);

    const departmentBreakdown = departments.map((d) => ({
      department: d.name,
      count: d._count.employees,
    }));

    res.json({
      success: true,
      data: {
        totalEmployees,
        activeEmployees,
        presentToday,
        onLeaveToday,
        openIndents: 2,
        activeCandidates,
        pendingLeaves,
        pendingAdvances,
        todayGatePasses,
        upcomingBirthdays,
        workAnniversaries,
        funnelCounts,
        departmentBreakdown,
      },
    });
  });
}
