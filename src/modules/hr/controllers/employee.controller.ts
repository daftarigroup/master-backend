import { Response } from 'express';
import { prisma } from '../../../database/prisma';
import { asyncHandler } from '../../../utils/asyncHandler';
import { ApiError } from '../../../utils/ApiError';
import { limitedFirmIds, type PageGuardedRequest } from '../../../middleware/pageAccess';
import { ensureEmployeeLogin } from '../services/employeeLogin.service';
import { FirmScopedRequest, assertFirmAllowed } from '../../checklist/middleware/scopeToFirmAccess.middleware';

const parseTimingType = (value: unknown): string | null => {
  if (value === undefined || value === null || value === '') return null;
  if (value === 'Site' || value === 'Office') return value;
  throw new ApiError(400, "Employee timing must be 'Site' or 'Office'");
};

const parseShiftTime = (value: unknown): string | null => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return value;
  throw new ApiError(400, 'Employee timing must be in HH:MM format');
};

const parseDob = (value: unknown): string | null => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value))) return value;
  throw new ApiError(400, 'Date of birth must be in YYYY-MM-DD format');
};

export class EmployeeController {
  /**
   * Helper to format Employee into frontend-friendly shape
   */
  private formatEmployee(e: any) {
    return {
      ...e,
      id: e.id.toString(),
      employeeId: e.employee_id,
      empCode: e.emp_code,
      departmentId: e.department_id?.toString() || null,
      departmentName: e.department?.name || null,
      homeFirmId: e.home_firm_id ? Number(e.home_firm_id) : null,
      homeFirmName: e.home_firm?.firm_name || null,
      userId: e.user_id?.toString() || null,
      timingType: e.timing_type || null,
      dob: e.dob || null,
      shiftStart: e.shift_start || null,
      shiftEnd: e.shift_end || null,
      joiningDate: e.joining_date?.toISOString() || null,
      lastWorkingDay: e.last_working_day?.toISOString() || null,
      terminationDate: e.termination_date?.toISOString() || null,
      monthlySalary: e.monthly_salary != null ? Number(e.monthly_salary) : null,
      createdAt: e.created_at?.toISOString(),
      updatedAt: e.updated_at?.toISOString(),
      activeAssignment: e.project_assignments && e.project_assignments.length > 0
        ? {
            id: e.project_assignments[0].id.toString(),
            firmId: Number(e.project_assignments[0].firm_id),
            firmName: e.project_assignments[0].firm_name,
            roleOnProject: e.project_assignments[0].role_on_project,
            status: e.project_assignments[0].status,
            assignedDate: e.project_assignments[0].assigned_date?.toISOString(),
          }
        : null,
    };
  }

  /** Pay, identity and bank details are for HR ticks (and the employee themself); everyone else gets the directory fields. */
  private visibleTo(req: FirmScopedRequest, e: any) {
    const full = this.formatEmployee(e);
    const hr = req.user?.role === 'SUPER_ADMIN' || Object.keys(((req as PageGuardedRequest).pageAccess as object) || {}).some((k) => k.startsWith('hr_'));
    if (hr || String(e.user_id) === String(req.user?.id)) return full;
    return Object.fromEntries(Object.entries(full).filter(([key]) => !/salary|aadha?ar|(^|_)pan($|_|[A-Z])|bank|account|ifsc|(^|_)uan|(^|_)(pf|esic?)(_|$|[A-Z])|dob/i.test(key)));
  }

  /**
   * GET /api/hr/employees/stats
   */
  stats = asyncHandler(async (req: FirmScopedRequest, res: Response) => {
    const total = await prisma.employee.count();
    const active = await prisma.employee.count({ where: { status: 'active' } });
    const onNotice = await prisma.employee.count({ where: { status: 'on_notice' } });
    const left = await prisma.employee.count({ where: { status: 'left' } });
    const deployed = await prisma.projectAssignment.count({ where: { status: 'active' } });

    res.json({
      success: true,
      data: {
        totalEmployees: total,
        activeEmployees: active,
        onNoticeEmployees: onNotice,
        separatedEmployees: left,
        deployedEmployees: deployed,
        presentToday: active,
        onLeaveToday: 0,
        openIndents: 0,
        activeCandidates: 0,
        pendingLeaves: 0,
        pendingAdvances: 0,
        todayGatePasses: 0,
        upcomingBirthdays: [],
        workAnniversaries: [],
      },
    });
  });

  /**
   * GET /api/hr/employees/leaving
   */
  leaving = asyncHandler(async (req: FirmScopedRequest, res: Response) => {
    const leavingEmployees = await prisma.employee.findMany({
      where: {
        status: { in: ['on_notice', 'left', 'terminated', 'resigned'] },
      },
      orderBy: { updated_at: 'desc' },
      include: {
        department: true,
        home_firm: true,
      },
    });

    res.json({
      success: true,
      data: leavingEmployees.map((e) => this.formatEmployee(e)),
    });
  });

  /**
   * GET /api/hr/employees
   * List all employees with active deployment status
   */
  list = asyncHandler(async (req: FirmScopedRequest, res: Response) => {
    const where: any = {};

    if (req.query.status && req.query.status !== 'all') {
      where.status = String(req.query.status);
    }

    if (req.query.department_id) {
      where.department_id = BigInt(String(req.query.department_id));
    }

    if (req.query.home_firm_id) {
      where.home_firm_id = BigInt(String(req.query.home_firm_id));
    }

    if (req.query.search) {
      const q = String(req.query.search).trim();
      where.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { emp_code: { contains: q, mode: 'insensitive' } },
        { phone: { contains: q, mode: 'insensitive' } },
        { email: { contains: q, mode: 'insensitive' } },
        { designation: { contains: q, mode: 'insensitive' } },
      ];
    }

    // Only the caller's projects (and employees not tied to any project, and themself)
    const firms = limitedFirmIds(req);
    if (firms) {
      where.AND = [{
        OR: [
          { home_firm_id: { in: firms } },
          { home_firm_id: null },
          { project_assignments: { some: { firm_id: { in: firms }, status: { in: ['active', 'on_leave'] } } } },
          { user_id: BigInt(req.user!.id) },
        ],
      }];
    }

    const employees = await prisma.employee.findMany({
      where,
      orderBy: { created_at: 'desc' },
      include: {
        department: true,
        home_firm: true,
        project_assignments: {
          where: { status: { in: ['active', 'on_leave'] } },
          take: 1,
        },
      },
    });

    res.json({
      success: true,
      data: employees.map((e) => this.visibleTo(req, e)),
    });
  });

  /**
   * GET /api/hr/employees/:id
   */
  getById = asyncHandler(async (req: FirmScopedRequest, res: Response) => {
    const param = String(req.params.id);

    const employee = await prisma.employee.findFirst({
      where: {
        OR: [
          { employee_id: param },
          { emp_code: param },
          /^\d+$/.test(param) ? { id: BigInt(param) } : {},
        ],
      },
      include: {
        department: true,
        home_firm: true,
        user: {
          select: { id: true, user_name: true, role: true },
        },
        project_assignments: {
          orderBy: { created_at: 'desc' },
          include: { firm: true, events: true },
        },
      },
    });

    if (!employee) {
      throw new ApiError(404, 'Employee not found');
    }

    res.json({
      success: true,
      data: this.visibleTo(req, employee),
    });
  });

  /**
   * POST /api/hr/employees
   * Create a new employee record
   */
  create = asyncHandler(async (req: FirmScopedRequest, res: Response) => {
    const body = req.body;
    const name = String(body.name || '').trim();
    if (!name) {
      throw new ApiError(400, 'Employee name is required');
    }

    const empCode = body.empCode || body.emp_code || `EMP${Date.now().toString().slice(-4)}`;
    const phone = body.phone || null;
    const email = body.email || null;
    const designation = body.designation || null;
    const departmentId = body.departmentId || body.department_id ? BigInt(body.departmentId || body.department_id) : null;
    const homeFirmId = body.homeFirmId || body.home_firm_id || body.firm_id ? BigInt(body.homeFirmId || body.home_firm_id || body.firm_id) : null;
    const joiningDate = body.joiningDate || body.joining_date ? new Date(body.joiningDate || body.joining_date) : new Date();

    const employee = await prisma.employee.create({
      data: {
        name,
        emp_code: empCode,
        phone,
        email,
        designation,
        department_id: departmentId,
        home_firm_id: homeFirmId,
        joining_date: joiningDate,
        status: body.status || 'active',
        timing_type: parseTimingType(body.timingType),
        dob: parseDob(body.dob),
        shift_start: parseShiftTime(body.shiftStart),
        shift_end: parseShiftTime(body.shiftEnd),
        work_location: body.workLocation || body.work_location || null,
        manager_name: body.managerName || body.manager_name || null,
        blood_group: body.bloodGroup || body.blood_group || null,
        bank_account: body.bankAccount || body.bank_account || null,
        ifsc_code: body.ifscCode || body.ifsc_code || null,
        bank_branch_name: body.bankBranchName || body.bank_branch_name || null,
        payment_mode: body.paymentMode || body.payment_mode || null,
        monthly_salary: body.monthlySalary || body.monthly_salary ? Number(body.monthlySalary || body.monthly_salary) : null,
        offered_ctc: body.offeredCTC || body.offered_ctc || null,
        aadhar_no: body.aadharNo || body.aadhar_no || null,
        aadhar_address: body.aadharAddress || body.aadhar_address || null,
        current_address: body.currentAddress || body.current_address || null,
        father_name: body.fatherName || body.father_name || null,
        highest_qualification: body.highestQualification || body.highest_qualification || null,
        emergency_contact_name: body.emergencyContactName || body.emergency_contact_name || null,
        emergency_contact_phone: body.emergencyContactPhone || body.emergency_contact_phone || null,
        emergency_contact_relation: body.emergencyContactRelation || body.emergency_contact_relation || null,
        pf_eligible: body.pfEligible ?? body.pf_eligible ?? false,
        esic_eligible: body.esicEligible ?? body.esic_eligible ?? false,
        email_to_be_issued: body.emailToBeIssued ?? body.email_to_be_issued ?? false,
        mobile_to_be_issued: body.mobileToBeIssued ?? body.mobile_to_be_issued ?? false,
        laptop_to_be_issued: body.laptopToBeIssued ?? body.laptop_to_be_issued ?? false,
      },
      include: {
        department: true,
        home_firm: true,
      },
    });

    if (!employee.user_id) await ensureEmployeeLogin(prisma, employee);

    res.status(201).json({
      success: true,
      message: 'Employee created successfully',
      data: this.formatEmployee(employee),
    });
  });

  /**
   * PATCH /api/hr/employees/:id
   */
  update = asyncHandler(async (req: FirmScopedRequest, res: Response) => {
    const param = String(req.params.id);
    const body = req.body;

    const existing = await prisma.employee.findFirst({
      where: {
        OR: [
          { employee_id: param },
          { emp_code: param },
          /^\d+$/.test(param) ? { id: BigInt(param) } : {},
        ],
      },
    });

    if (!existing) {
      throw new ApiError(404, 'Employee not found');
    }

    const separationKeys = ['status', 'lastWorkingDay', 'last_working_day', 'leavingReason', 'leaving_reason', 'separationType', 'separation_type'];
    if (req.user?.role === 'HO' && separationKeys.some((k) => body[k] !== undefined)) {
      throw new ApiError(403, 'Head Office cannot change employment status');
    }

    const updateData: any = {};
    if (body.name !== undefined) updateData.name = body.name;
    if (body.designation !== undefined) updateData.designation = body.designation;
    if (body.status !== undefined) updateData.status = body.status;
    if (body.phone !== undefined) updateData.phone = body.phone;
    if (body.email !== undefined) updateData.email = body.email;
    if (body.workLocation || body.work_location) updateData.work_location = body.workLocation || body.work_location;
    if (body.departmentId || body.department_id) updateData.department_id = BigInt(body.departmentId || body.department_id);
    if (body.homeFirmId || body.home_firm_id) updateData.home_firm_id = BigInt(body.homeFirmId || body.home_firm_id);
    if (body.lastWorkingDay || body.last_working_day) updateData.last_working_day = new Date(body.lastWorkingDay || body.last_working_day);
    if (body.leavingReason || body.leaving_reason) updateData.leaving_reason = body.leavingReason || body.leaving_reason;
    if (body.separationType || body.separation_type) updateData.separation_type = body.separationType || body.separation_type;
    if (body.joiningDate || body.joining_date) updateData.joining_date = new Date(body.joiningDate || body.joining_date);
    if (body.managerName !== undefined) updateData.manager_name = body.managerName;
    if (body.bloodGroup !== undefined) updateData.blood_group = body.bloodGroup;

    if (body.timingType !== undefined) updateData.timing_type = parseTimingType(body.timingType);
    if (body.dob !== undefined) updateData.dob = parseDob(body.dob);
    if (body.shiftStart !== undefined) updateData.shift_start = parseShiftTime(body.shiftStart);
    if (body.shiftEnd !== undefined) updateData.shift_end = parseShiftTime(body.shiftEnd);

    const updated = await prisma.employee.update({
      where: { id: existing.id },
      data: updateData,
      include: {
        department: true,
        home_firm: true,
      },
    });

    res.json({
      success: true,
      message: 'Employee updated successfully',
      data: this.formatEmployee(updated),
    });
  });


  /**
   * PATCH /api/hr/employees/:id/leaving
   */
  recordSeparation = asyncHandler(async (req: FirmScopedRequest, res: Response) => {
    const param = String(req.params.id);
    const body = req.body;

    const existing = await prisma.employee.findFirst({
      where: {
        OR: [
          { employee_id: param },
          { emp_code: param },
          /^\d+$/.test(param) ? { id: BigInt(param) } : {},
        ],
      },
    });

    if (!existing) {
      throw new ApiError(404, 'Employee not found');
    }

    const updated = await prisma.employee.update({
      where: { id: existing.id },
      data: {
        status: body.status || 'on_notice',
        separation_type: body.separationType || body.separation_type || 'Resignation',
        leaving_reason: body.leavingReason || body.leaving_reason || body.reason || null,
        last_working_day: body.lastWorkingDay || body.last_working_day ? new Date(body.lastWorkingDay || body.last_working_day) : null,
      },
      include: {
        department: true,
        home_firm: true,
      },
    });

    res.json({
      success: true,
      message: 'Separation recorded successfully',
      data: this.formatEmployee(updated),
    });
  });

  /**
   * DELETE /api/hr/employees/:id
   */
  delete = asyncHandler(async (req: FirmScopedRequest, res: Response) => {
    const param = String(req.params.id);

    const existing = await prisma.employee.findFirst({
      where: {
        OR: [
          { employee_id: param },
          { emp_code: param },
          /^\d+$/.test(param) ? { id: BigInt(param) } : {},
        ],
      },
    });

    if (!existing) {
      throw new ApiError(404, 'Employee not found');
    }

    await prisma.employee.update({
      where: { id: existing.id },
      data: { status: 'left' },
    });

    res.json({
      success: true,
      message: 'Employee archived successfully',
    });
  });
}

