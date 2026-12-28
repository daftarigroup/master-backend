import { Request, Response } from 'express';
import { prisma } from '../../../database/prisma';
import { asyncHandler } from '../../../utils/asyncHandler';
import { ApiError } from '../../../utils/ApiError';
import { HrAuditService } from '../services/hrAudit.service';
import { pageMode, type PageGuardedRequest } from '../../../middleware/pageAccess';

type LeaveDay = { date: string; type: 'full' | 'half'; half?: 'first' | 'second'; decision?: 'approved' | 'rejected' };

const isGranted = (status: string) => status === 'approved' || status === 'partial';

const datesBetween = (from: Date, to: Date) => {
  const dates: string[] = [];
  for (const cur = new Date(from); cur <= to; cur.setUTCDate(cur.getUTCDate() + 1)) {
    dates.push(cur.toISOString().slice(0, 10));
  }
  return dates;
};

const countDays = (days: LeaveDay[]) => days.reduce((sum, d) => sum + (d.type === 'half' ? 0.5 : 1), 0);

export class LeaveController {
  private formatLeave(l: any) {
    return {
      id: Number(l.id),
      employeeId: l.employee_id,
      employeeName: l.employee_name,
      empCode: l.employee?.emp_code || null,
      department: l.employee?.department?.name || null,
      departmentId: l.department_id ? l.department_id.toString() : null,
      departmentName: l.employee?.department?.name || null,
      hodId: l.hod_id || null,
      hodName: l.hod_name,
      substitute: l.substitute,
      substituteId: l.substitute_id || null,
      leaveType: l.leave_type || null,
      fromDate: l.from_date.toISOString().slice(0, 10),
      toDate: l.to_date.toISOString().slice(0, 10),
      days: l.days ? Number(l.days) : null,
      leaveDays: Array.isArray(l.leave_days) ? l.leave_days : null,
      reason: l.reason,
      status: l.status,
      submittedBy: l.submitted_by || null,
      approvedBy: l.approved_by || null,
      approvedDate: l.approved_date ? l.approved_date.toISOString() : null,
      remarks: l.remarks || null,
      taskTransferStatus: l.task_transfer_status || null,
      createdAt: l.created_at?.toISOString(),
      updatedAt: l.updated_at?.toISOString(),
    };
  }

  /**
   * GET /leave
   */
  list = asyncHandler(async (req: Request, res: Response) => {
    const { status, employeeId } = req.query as any;
    const where: any = {};
    if (status && status !== 'all') where.status = status;
    if (employeeId) where.employee_id = employeeId;

    const leaves = await prisma.hrLeave.findMany({
      where,
      orderBy: { created_at: 'desc' },
      include: {
        employee: { include: { department: true } },
      },
    });

    res.json({
      success: true,
      data: leaves.map((l: any) => this.formatLeave(l)),
    });
  });

  /**
   * GET /leave/approvals/pending
   */
  getPendingApprovals = asyncHandler(async (_req: Request, res: Response) => {
    const leaves = await prisma.hrLeave.findMany({
      where: { status: 'pending' },
      orderBy: { created_at: 'desc' },
      include: {
        employee: { include: { department: true } },
      },
    });

    res.json({
      success: true,
      data: leaves.map((l: any) => this.formatLeave(l)),
    });
  });

  /**
   * GET /leave/:id
   */
  getById = asyncHandler(async (req: Request, res: Response) => {
    const id = BigInt(String(req.params.id));
    const leave = await prisma.hrLeave.findUnique({
      where: { id },
      include: {
        employee: { include: { department: true } },
      },
    });

    if (!leave) throw new ApiError(404, 'Leave request not found');

    res.json({
      success: true,
      data: this.formatLeave(leave),
    });
  });

  /**
   * GET /leave/employee/:employeeId
   */
  getByEmployee = asyncHandler(async (req: Request, res: Response) => {
    const employeeId = String(req.params.employeeId);
    const leaves = await prisma.hrLeave.findMany({
      where: { employee_id: employeeId },
      orderBy: { created_at: 'desc' },
      include: {
        employee: { include: { department: true } },
      },
    });

    res.json({
      success: true,
      data: leaves.map((l: any) => this.formatLeave(l)),
    });
  });

  /**
   * POST /leave/submit
   */
  submit = asyncHandler(async (req: Request, res: Response) => {
    const body = req.body;
    const { user, pageAccess } = req as PageGuardedRequest;
    // Only a leave approver (EDIT on Leave Approval) may apply on someone else's behalf
    if (user?.role !== 'SUPER_ADMIN' && pageMode(pageAccess, 'hr_leave') !== 'EDIT') {
      const own = user && /^\d+$/.test(String(user.id))
        ? await prisma.employee.findFirst({ where: { user_id: BigInt(user.id), employee_id: String(body.employeeId) } })
        : null;
      if (!own) throw new ApiError(403, 'Forbidden: you can apply leave only for yourself');
    }

    const fromDate = new Date(body.fromDate);
    const toDate = new Date(body.toDate);

    const diffDays = Math.max(1, Math.round((toDate.getTime() - fromDate.getTime()) / (1000 * 3600 * 24)) + 1);
    const days = body.days !== undefined ? Number(body.days) : diffDays;

    let deptId: bigint | null = null;
    if (body.departmentId && /^\d+$/.test(String(body.departmentId))) {
      deptId = BigInt(body.departmentId);
    }

    const leave = await prisma.hrLeave.create({
      data: {
        employee_id: body.employeeId,
        employee_name: body.employeeName,
        department_id: deptId,
        hod_id: body.hodId ? String(body.hodId) : null,
        hod_name: body.hodName,
        substitute: body.substitute,
        substitute_id: body.substituteId || null,
        leave_type: body.leaveType || 'Casual Leave (CL)',
        from_date: fromDate,
        to_date: toDate,
        days,
        // A new request carries no decisions: only Leave Approval can grant it
        leave_days: body.leaveDays?.map(({ decision: _ignored, ...day }: LeaveDay) => day),
        reason: body.reason,
        status: 'pending',
        submitted_by: (req as any).user?.name || body.employeeName,
      },
      include: { employee: { include: { department: true } } },
    });

    await HrAuditService.log({
      entityType: 'leave',
      entityId: leave.id.toString(),
      eventType: 'LEAVE_SUBMITTED',
      performedBy: (req as any).user?.name || body.employeeName,
      notes: `Leave requested from ${body.fromDate} to ${body.toDate} (${days} days) for: ${body.reason}`,
    });

    res.status(201).json({
      success: true,
      message: 'Leave request submitted successfully',
      data: this.formatLeave(leave),
    });
  });

  /**
   * GET /leave/:id/task-impact
   * Cross-module query to ChecklistTask and DelegationTask for tasks active during leave period
   */
  getTaskImpact = asyncHandler(async (req: Request, res: Response) => {
    const id = BigInt(String(req.params.id));
    const leave = await prisma.hrLeave.findUnique({
      where: { id },
      include: { employee: true },
    });
    if (!leave) throw new ApiError(404, 'Leave request not found');

    const empName = leave.employee_name;
    const userId = leave.employee?.user_id;

    const fromDate = leave.from_date;
    const toDate = leave.to_date;

    // 1. Query open checklist tasks
    const checklistTasks = await prisma.checklistTask.findMany({
      where: {
        AND: [
          {
            OR: userId
              ? [{ doer_id: userId }, { doer_id: null, doer_name: { equals: empName, mode: 'insensitive' } }]
              : [{ doer_name: { equals: empName, mode: 'insensitive' } }],
          },
          {
            planned_date: {
              gte: fromDate,
              lte: toDate,
            },
          },
          {
            status: { in: ['pending', 'extend', 'extended'] },
          },
        ],
      },
    });

    // 2. Query open delegation tasks
    const delegationTasks = await prisma.delegationTask.findMany({
      where: {
        AND: [
          {
            OR: userId
              ? [{ doer_id: userId }, { doer_id: null, doer_name: { equals: empName, mode: 'insensitive' } }]
              : [{ doer_name: { equals: empName, mode: 'insensitive' } }],
          },
          {
            planned_date: {
              gte: fromDate,
              lte: toDate,
            },
          },
          {
            status: { in: ['pending', 'extend', 'extended'] },
          },
        ],
      },
    });

    const items: any[] = [];
    for (const ct of checklistTasks) {
      items.push({
        taskId: `cl_${ct.task_id}`,
        rawId: ct.task_id.toString(),
        title: ct.task_description || 'Checklist Task',
        taskType: 'checklist',
        plannedDate: ct.planned_date?.toISOString().slice(0, 10) || '',
        currentDoerName: ct.doer_name || empName,
        suggestedBackupName: leave.substitute,
      });
    }

    for (const dt of delegationTasks) {
      items.push({
        taskId: `dl_${dt.task_id}`,
        rawId: dt.task_id.toString(),
        title: dt.task_description || 'Delegation Task',
        taskType: 'delegation',
        plannedDate: dt.planned_date?.toISOString().slice(0, 10) || '',
        currentDoerName: dt.doer_name || empName,
        suggestedBackupName: leave.substitute,
      });
    }

    res.json({
      success: true,
      data: {
        status: items.length > 0 ? 'needs_decision' : 'no_impact',
        totalTasks: items.length,
        items,
      },
    });
  });

  /**
   * PATCH /leave/:id/status
   */
  updateStatus = asyncHandler(async (req: Request, res: Response) => {
    const id = BigInt(String(req.params.id));
    const { status, remarks, leaveDays, taskDecisions } = req.body;
    const approverName = (req as any).user?.name || 'Admin';

    const leave = await prisma.hrLeave.findUnique({
      where: { id },
      include: { employee: true },
    });
    if (!leave) throw new ApiError(404, 'Leave request not found');

    const { user } = req as PageGuardedRequest;
    if (user?.role !== 'SUPER_ADMIN' && leave.employee?.user_id != null && String(leave.employee.user_id) === String(user?.id)) {
      throw new ApiError(403, 'Forbidden: you cannot approve or reject your own leave');
    }

    // The day list is the source of truth: sent by the edit screen, else stored, else the whole range
    const stored: LeaveDay[] = Array.isArray(leave.leave_days) ? (leave.leave_days as unknown as LeaveDay[]) : [];
    const base: LeaveDay[] = leaveDays?.length
      ? leaveDays
      : stored.length
        ? stored
        : datesBetween(leave.from_date, leave.to_date).map((date) => ({ date, type: 'full' as const }));
    const days: LeaveDay[] = base
      .map((d) => ({
        ...d,
        // A whole-request approve/reject (no day list sent) applies to every day
        decision:
          status === 'rejected'
            ? ('rejected' as const)
            : leaveDays?.length
              ? (d.decision ?? 'approved')
              : status === 'pending'
                ? d.decision
                : ('approved' as const),
      }))
      .sort((a, b) => a.date.localeCompare(b.date));

    const granted = isGranted(status) ? days.filter((d) => d.decision !== 'rejected') : [];
    if (isGranted(status) && granted.length === 0) {
      throw new ApiError(400, 'Approve at least one day, or reject the request');
    }
    const finalStatus = isGranted(status) ? (granted.length === days.length ? 'approved' : 'partial') : status;
    const grantedDates = new Set(granted.map((d) => d.date));

    // The substitute's ID picks the right person when two employees share a name
    const backup = leave.substitute_id
      ? await prisma.employee.findFirst({ where: { employee_id: leave.substitute_id } })
      : null;

    const result = await prisma.$transaction(async (tx) => {
      // 1. If approved and taskDecisions provided, apply delegation transfers
      if (isGranted(status) && Array.isArray(taskDecisions)) {
        for (const decision of taskDecisions) {
          if (decision.action === 'transfer') {
            const newDoerName = decision.newDoerName || leave.substitute;
            let newDoerId: bigint | null = null;
            if (decision.newDoerId && /^\d+$/.test(decision.newDoerId)) {
              newDoerId = BigInt(decision.newDoerId);
            } else if (!decision.newDoerName && backup?.user_id) {
              newDoerId = backup.user_id;
            }

            if (decision.taskId.startsWith('cl_')) {
              const ctId = BigInt(decision.taskId.replace('cl_', ''));
              await tx.checklistTask.update({
                where: { task_id: ctId },
                data: {
                  doer_name: newDoerName,
                  ...(newDoerId ? { doer_id: newDoerId } : {}),
                },
              });
            } else if (decision.taskId.startsWith('dl_')) {
              const dtId = BigInt(decision.taskId.replace('dl_', ''));
              await tx.delegationTask.update({
                where: { task_id: dtId },
                data: {
                  doer_name: newDoerName,
                  ...(newDoerId ? { doer_id: newDoerId } : {}),
                },
              });
            }
          }
        }
      }

      // 2. Update HrLeave
      const updatedLeave = await tx.hrLeave.update({
        where: { id },
        data: {
          status: finalStatus,
          remarks: remarks !== undefined ? remarks : leave.remarks,
          leave_days: days,
          // Days can be added or removed while editing, so range and total follow the day list
          from_date: new Date(`${days[0].date}T00:00:00Z`),
          to_date: new Date(`${days[days.length - 1].date}T00:00:00Z`),
          days: countDays(granted.length ? granted : days),
          approved_by: status !== 'pending' ? approverName : leave.approved_by,
          approved_date: status !== 'pending' ? new Date() : leave.approved_date,
          task_transfer_status: isGranted(status) ? (taskDecisions?.length ? 'RESOLVED' : 'NONE') : leave.task_transfer_status,
        },
        include: { employee: { include: { department: true } } },
      });

      // 3. Attendance must match the approved days exactly: undo days no longer approved…
      const note = `Approved leave: ${leave.reason}`;
      if (isGranted(leave.status)) {
        const previous = [...datesBetween(leave.from_date, leave.to_date), ...stored.map((d) => d.date)];
        const revoked = {
          employee_id: leave.employee_id,
          date: { in: previous.filter((d) => !grantedDates.has(d)) },
          status: 'leave',
          notes: note,
        };
        await tx.hrAttendance.deleteMany({ where: { ...revoked, check_in: null } });
        await tx.hrAttendance.updateMany({ where: revoked, data: { status: 'present' } });
      }

      // …and stamp the approved ones
      for (const date of grantedDates) {
        const mark = { status: 'leave', working_hours: 0, overtime: 0, notes: note };
        await tx.hrAttendance.upsert({
          where: { employee_id_date: { employee_id: leave.employee_id, date } },
          create: { employee_id: leave.employee_id, date, ...mark },
          update: mark,
        });
      }

      await HrAuditService.log(
        {
          entityType: 'leave',
          entityId: id.toString(),
          eventType: `LEAVE_${finalStatus.toUpperCase()}`,
          performedBy: approverName,
          notes: `Leave status updated to ${finalStatus} (${granted.length}/${days.length} days). Remarks: ${remarks || 'None'}`,
        },
        tx
      );

      return updatedLeave;
    });

    res.json({
      success: true,
      message: `Leave request ${finalStatus} successfully`,
      data: this.formatLeave(result),
    });
  });

  /**
   * DELETE /leave/:id
   */
  delete = asyncHandler(async (req: Request, res: Response) => {
    const id = BigInt(String(req.params.id));
    await prisma.hrLeave.delete({ where: { id } });
    res.json({ success: true, message: 'Leave request deleted successfully' });
  });
}
