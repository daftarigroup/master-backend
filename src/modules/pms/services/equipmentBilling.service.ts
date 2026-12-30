import { prisma } from '../../../database/prisma';
import { ApiError } from '../../../utils/ApiError';
import { billPaymentService } from './billPayment.service';

const n = (v: any) => (v === null || v === undefined ? 0 : Number(v));
const r2 = (v: number) => Math.round(v * 100) / 100;
const DAY = 86400000;
// The rate is quoted per day; one day is this many hours. Bills store the hourly figure (day rate / 8).
const HOURS_PER_DAY = 8;
const iso = (d: Date) => d.toISOString().slice(0, 10);

function financialYear(date = new Date()): string {
  const start = date.getMonth() >= 3 ? date.getFullYear() : date.getFullYear() - 1;
  return `${String(start).slice(-2)}-${String(start + 1).slice(-2)}`;
}

// Hired equipment is billed for a From–To date range: the vendor is paid for max(actual runtime hours, minimum hours) at the
// day rate (8 hours = 1 day). The minimum is agreed per month, for 30 days: a full calendar month = the monthly figure,
// a part month = days x (monthly / 30), i.e. 8 hours a day for 240 hours, and never more than the monthly figure.
// Actual hours are the APPROVED work logs (machine_usage_logs, the Assets > Work Logs screen) of the machine in the range.
// The legacy `daily_machine_logs` table is NOT read: nothing writes to it any more (no UI posts to it and it holds no
// rows in production), and reading it is what made every bill come out with actual_hours = 0.
// Only a machine whose meter counts HOURS can have runtime hours. For a KM or no-meter machine the preview returns 0 actual
// hours with a warning, so the bill falls back to the minimum hours visibly instead of silently.
class EquipmentBillingService {
  // Work orders that cover a machine from the asset master
  async contracts() {
    const items = await prisma.pMSIndentItem.findMany({
      where: { indent_type: 'Equipment', machine_id: { not: null }, po_number: { not: null } },
      include: { indent: { include: { pos: { include: { items: true } } } } },
      orderBy: { id: 'desc' },
    });
    const machines = await prisma.machine.findMany({
      where: { id: { in: items.map((i) => i.machine_id!) } },
      select: { id: true, name: true, registrationNo: true, equipmentType: true, readingUnit: true, ownershipType: true },
    });
    return items.flatMap((it) => {
      const po = it.indent.pos.find((p) => p.po_number === it.po_number);
      if (!po || po.status === 'Cancelled') return [];
      const m = machines.find((x) => x.id === it.machine_id);
      if (!m) return [];
      const line = po.items.find((l) => l.product_name === it.product_name) ?? po.items[0];
      const monthlyRate = n(line?.rate) || n(it.approved_rate);
      const minHours = n(it.min_monthly_hours);
      const ratePerHour = minHours > 0 && monthlyRate > 0 ? r2(monthlyRate / minHours) : null;
      return [{
        indent_item_id: it.id,
        machine_id: m.id,
        machine_name: m.name,
        registration_no: m.registrationNo,
        equipment_type: m.equipmentType,
        reading_unit: m.readingUnit,
        ownership_type: m.ownershipType,
        po_number: po.po_number,
        po_date: po.po_date,
        project_id: it.indent.project_id.toString(),
        project_name: it.indent.project_name,
        vendor_name: po.vendor_name,
        min_monthly_hours: minHours || null,
        monthly_rate: monthlyRate || null,
        rate_per_hour: ratePerHour,
        rate_per_day: ratePerHour === null ? null : r2((monthlyRate / minHours) * HOURS_PER_DAY),
        gst_percent: n(line?.gst_percent),
        // The Work Order carries no rate or minimum hours (own-fleet / fast-tracked line): the biller has to enter both by hand.
        ready: ratePerHour !== null,
        blocked_reason: ratePerHour !== null ? null
          : minHours > 0 ? 'The Work Order has no approved rate'
          : monthlyRate > 0 ? 'The Work Order has no minimum monthly hours'
          : 'The Work Order has neither a rate nor minimum monthly hours',
      }];
    });
  }

  // Both dates are inclusive; `end` is the day after `to`, for `lt` queries.
  private range(fromStr: any, toStr: any) {
    const parse = (v: any) => {
      const s = String(v || '');
      const d = new Date(`${s}T00:00:00Z`);
      return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(d.getTime()) && iso(d) === s ? d : null;
    };
    const start = parse(fromStr);
    const to = parse(toStr);
    if (!start || !to) throw new ApiError(400, 'Valid From and To dates are required');
    if (to < start) throw new ApiError(400, 'To date cannot be before From date');
    const end = new Date(to.getTime() + DAY);
    const days = Math.round((end.getTime() - start.getTime()) / DAY);
    if (days > 366) throw new ApiError(400, 'A bill cannot cover more than one year');
    return { start, end, to, days };
  }

  // Minimum hours for the range, worked out calendar month by calendar month
  private minimumFor(start: Date, end: Date, monthlyMin: number) {
    let total = 0;
    for (let t = start.getTime(); t < end.getTime(); ) {
      const d = new Date(t);
      const monthStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
      const nextMonth = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
      const stop = Math.min(nextMonth, end.getTime());
      const fullMonth = t === monthStart && stop === nextMonth;
      const days = Math.round((stop - t) / DAY);
      total += fullMonth ? monthlyMin : Math.min(monthlyMin, (days * monthlyMin) / 30);
      t = stop;
    }
    return r2(total);
  }

  // Bills made before date ranges have no period_from/to: they cover their whole calendar month
  private periodOf(b: { period_from: Date | null; period_to: Date | null; period_year: number; period_month: number }) {
    return {
      from: b.period_from ?? new Date(Date.UTC(b.period_year, b.period_month - 1, 1)),
      to: b.period_to ?? new Date(Date.UTC(b.period_year, b.period_month, 0)),
    };
  }

  private async overlapping(db: any, machineId: string, start: Date, to: Date): Promise<string | null> {
    const bills = await db.pMSEquipmentBill.findMany({
      where: { machine_id: machineId },
      select: { bill_no: true, period_from: true, period_to: true, period_year: true, period_month: true },
    });
    const hit = bills.find((b: any) => {
      const p = this.periodOf(b);
      return p.from <= to && p.to >= start;
    });
    return hit?.bill_no ?? null;
  }

  async preview(q: any) {
    const machineId = String(q?.machine_id || '');
    const minHours = n(q?.min_hours);
    const dayRate = n(q?.rate_per_day);
    const rate = dayRate / HOURS_PER_DAY;
    const gstPct = n(q?.gst_percent);
    if (!machineId) throw new ApiError(400, 'machine_id is required');
    if (!(minHours > 0)) throw new ApiError(400, 'Minimum monthly hours must be greater than 0');
    if (!(rate > 0)) throw new ApiError(400, 'Rate per day must be greater than 0');
    const { start, end, to, days } = this.range(q?.from_date, q?.to_date);

    const machine = await prisma.machine.findUnique({
      where: { id: machineId },
      select: { id: true, name: true, registrationNo: true, readingUnit: true, ownershipType: true, rentalStartAt: true, rentalEndAt: true },
    });
    if (!machine) throw new ApiError(404, 'Asset not found');

    const warnings: string[] = [];
    const hoursMachine = machine.readingUnit === 'HOURS';
    if (!hoursMachine) {
      warnings.push(
        machine.readingUnit === 'KM'
          ? `${machine.name} is metered in KM, so its work logs hold kilometres, not runtime hours. Actual hours are shown as 0 and the minimum hours will be billed — confirm the hours with the site before generating.`
          : `${machine.name} has no meter, so its work logs carry no runtime hours. Actual hours are shown as 0 and the minimum hours will be billed.`
      );
    }
    if (machine.ownershipType !== 'RENTED') {
      warnings.push(`${machine.name} is marked ${machine.ownershipType} in the asset master, not RENTED. Equipment billing pays a hire vendor — check the asset's ownership before generating.`);
    }

    // APPROVED, non-voided, closed work logs only. Pending and rejected logs are left out of a bill that turns into money;
    // they are reported below so the biller can get them approved first instead of silently under-billing.
    const where = { machineId, logDate: { gte: start, lt: end }, voidedAt: null };
    const [logs, pendingCount, rejectedCount, openCount] = await Promise.all([
      prisma.machineUsageLog.findMany({
        where: { ...where, status: 'APPROVED' as const, stopReading: { not: null } },
        orderBy: [{ logDate: 'asc' }, { startedAt: 'asc' }],
        select: {
          id: true, logDate: true, shift: true, usage: true, remarks: true, logNumber: true,
          startReading: true, stopReading: true, isFlagged: true, flagReasons: true,
          operator: { select: { name: true, user_name: true } },
        },
      }),
      prisma.machineUsageLog.count({ where: { ...where, status: 'PENDING' as const } }),
      prisma.machineUsageLog.count({ where: { ...where, status: 'REJECTED' as const } }),
      prisma.machineUsageLog.count({ where: { ...where, status: 'APPROVED' as const, stopReading: null } }),
    ]);
    if (pendingCount) warnings.push(`${pendingCount} work log(s) in this period are still awaiting approval and are NOT in this bill. Approve them first if they belong here.`);
    if (rejectedCount) warnings.push(`${rejectedCount} rejected work log(s) in this period were left out.`);
    if (openCount) warnings.push(`${openCount} work log(s) in this period are still open (no stop reading) and were left out.`);
    const flagged = logs.filter((l) => l.isFlagged).length;
    if (flagged) warnings.push(`${flagged} of the billed log(s) are flagged (meter reset or continuity gap) — verify the readings.`);

    const actual = hoursMachine ? r2(logs.reduce((s, l) => s + n(l.usage), 0)) : 0;
    const periodMin = this.minimumFor(start, end, minHours);
    const billable = Math.max(actual, periodMin);
    const base = r2(billable * rate);
    const gst = r2((base * gstPct) / 100);
    const existing = await this.overlapping(prisma, machineId, start, to);

    // The machine was on hire for only part of the range: show the covered days so the biller can shorten the dates.
    // Hire start/end carry a time of day; count them as whole days (Indian date), both inclusive.
    const istDay = (d: Date) => Math.floor((d.getTime() + 5.5 * 3600000) / DAY) * DAY;
    const hireFrom = machine.rentalStartAt ? new Date(istDay(machine.rentalStartAt)) : null;
    const hireTo = machine.rentalEndAt ? new Date(istDay(machine.rentalEndAt) + DAY) : null;
    const coveredFrom = hireFrom && hireFrom > start ? hireFrom : start;
    const coveredTo = hireTo && hireTo < end ? hireTo : end;
    const coveredDays = Math.max(0, Math.min(days, Math.round((coveredTo.getTime() - coveredFrom.getTime()) / DAY)));
    if (coveredDays > 0 && coveredDays < days) {
      warnings.push(`${machine.name} was on hire for ${coveredDays} of the ${days} days selected. Adjust the From / To dates if only the hired days should be billed.`);
    }
    if (coveredDays === 0) warnings.push(`${machine.name} has no hire period covering these dates in the asset master.`);

    return {
      machine: { id: machine.id, name: machine.name, registrationNo: machine.registrationNo, readingUnit: machine.readingUnit, ownershipType: machine.ownershipType },
      from_date: iso(start),
      to_date: iso(to),
      days,
      logs: logs.map((l) => ({
        id: l.id,
        date: l.logDate,
        log_number: l.logNumber,
        shift: l.shift,
        runtimeHours: hoursMachine ? n(l.usage) : 0,
        meterFrom: n(l.startReading),
        meterTo: n(l.stopReading),
        operatorName: l.operator?.name ?? l.operator?.user_name ?? null,
        remarks: l.remarks,
        flagged: l.isFlagged,
        flagReasons: l.flagReasons,
      })),
      log_count: logs.length,
      excluded_logs: { pending: pendingCount, rejected: rejectedCount, open: openCount },
      actual_hours: actual,
      monthly_min_hours: minHours,
      min_hours: periodMin,
      billable_hours: billable,
      extra_hours: r2(Math.max(0, actual - periodMin)),
      shortfall_hours: r2(Math.max(0, periodMin - actual)),
      rate_per_hour: r2(rate),
      rate_per_day: dayRate,
      base_amount: base,
      gst_percent: gstPct,
      gst_amount: gst,
      total_amount: r2(base + gst),
      already_billed: existing,
      warnings,
    };
  }

  async create(body: any) {
    const p = await this.preview(body);
    if (p.already_billed) throw new ApiError(409, `${p.machine.name} is already billed for some of these dates (${p.already_billed})`);
    const contract = (await this.contracts()).find((c) => c.machine_id === p.machine.id && (!body.po_number || c.po_number === body.po_number));
    if (!contract) throw new ApiError(400, 'This asset has no Work Order. Raise a Work Order for it first');

    const prefix = `EQB/${financialYear()}/`;
    const { start, to } = this.range(p.from_date, p.to_date);
    return prisma.$transaction(async (tx) => {
      // serialise per machine, so two requests cannot both pass the overlap check
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${p.machine.id}))`;
      const clash = await this.overlapping(tx, p.machine.id, start, to);
      if (clash) throw new ApiError(409, `${p.machine.name} is already billed for some of these dates (${clash})`);
      const rows = await tx.pMSEquipmentBill.findMany({ where: { bill_no: { startsWith: prefix } }, select: { bill_no: true } });
      const max = rows.reduce((m, r) => Math.max(m, parseInt(r.bill_no.slice(prefix.length), 10) || 0), 0);
      return tx.pMSEquipmentBill.create({
        data: {
          bill_no: `${prefix}${String(max + 1).padStart(3, '0')}`,
          machine_id: p.machine.id,
          machine_name: p.machine.name,
          registration_no: p.machine.registrationNo,
          po_number: contract.po_number,
          project_id: BigInt(contract.project_id),
          project_name: contract.project_name,
          vendor_name: contract.vendor_name,
          period_year: start.getUTCFullYear(),
          period_month: start.getUTCMonth() + 1,
          period_from: start,
          period_to: to,
          actual_hours: p.actual_hours,
          min_hours: p.min_hours,
          billable_hours: p.billable_hours,
          extra_hours: p.extra_hours,
          rate_per_hour: p.rate_per_hour,
          base_amount: p.base_amount,
          gst_percent: p.gst_percent,
          gst_amount: p.gst_amount,
          total_amount: p.total_amount,
          log_count: p.log_count,
          remarks: body.remarks ? String(body.remarks) : null,
        },
      });
    });
  }

  async list(q: any) {
    const where: any = {};
    if (q?.project_id) where.project_id = BigInt(q.project_id);
    if (q?.status) where.status = String(q.status);
    if (q?.year) where.period_year = Number(q.year);
    if (q?.month) where.period_month = Number(q.month);
    const rows = await prisma.pMSEquipmentBill.findMany({ where, orderBy: [{ period_year: 'desc' }, { period_month: 'desc' }, { id: 'desc' }] });
    return rows.map((r) => ({
      ...r,
      period_from: iso(this.periodOf(r).from),
      period_to: iso(this.periodOf(r).to),
      project_id: r.project_id?.toString() ?? null,
      actual_hours: n(r.actual_hours), min_hours: n(r.min_hours), billable_hours: n(r.billable_hours), extra_hours: n(r.extra_hours),
      rate_per_hour: n(r.rate_per_hour), base_amount: n(r.base_amount), gst_percent: n(r.gst_percent), gst_amount: n(r.gst_amount), total_amount: n(r.total_amount),
    }));
  }

  /**
   * One bill with the work logs behind it, for the bill document / PDF. The amounts are the ones STORED on the bill, never
   * recomputed — a bill that has been issued does not change. The logs are read back for the same machine and month so the
   * document can show what the hours rest on; if they no longer add up to the figure on the bill (a log was approved, voided or
   * corrected afterwards), `logs_changed` says so instead of quietly showing a different number.
   */
  async get(idParam: any) {
    const id = Number(idParam);
    if (!Number.isInteger(id) || id <= 0) throw new ApiError(400, 'Valid bill id is required');
    const bill = await prisma.pMSEquipmentBill.findUnique({ where: { id } });
    if (!bill) throw new ApiError(404, 'Bill not found');

    const period = this.periodOf(bill);
    const start = period.from;
    const end = new Date(period.to.getTime() + DAY);
    const [machine, logs] = await Promise.all([
      prisma.machine.findUnique({
        where: { id: bill.machine_id },
        select: { id: true, name: true, registrationNo: true, readingUnit: true, ownershipType: true, equipmentType: true, location: true },
      }),
      prisma.machineUsageLog.findMany({
        where: { machineId: bill.machine_id, logDate: { gte: start, lt: end }, voidedAt: null, status: 'APPROVED', stopReading: { not: null } },
        orderBy: [{ logDate: 'asc' }, { startedAt: 'asc' }],
        select: {
          id: true, logDate: true, shift: true, usage: true, remarks: true, logNumber: true,
          startReading: true, stopReading: true, isFlagged: true, flagReasons: true,
          operator: { select: { name: true, user_name: true } },
        },
      }),
    ]);

    const hoursMachine = machine?.readingUnit === 'HOURS';
    const currentHours = hoursMachine ? r2(logs.reduce((s, l) => s + n(l.usage), 0)) : 0;

    return {
      ...bill,
      period_from: iso(period.from),
      period_to: iso(period.to),
      project_id: bill.project_id?.toString() ?? null,
      actual_hours: n(bill.actual_hours), min_hours: n(bill.min_hours), billable_hours: n(bill.billable_hours), extra_hours: n(bill.extra_hours),
      rate_per_hour: n(bill.rate_per_hour), base_amount: n(bill.base_amount), gst_percent: n(bill.gst_percent), gst_amount: n(bill.gst_amount), total_amount: n(bill.total_amount),
      shortfall_hours: r2(Math.max(0, n(bill.min_hours) - n(bill.actual_hours))),
      machine: machine ? { ...machine, id: machine.id } : null,
      logs: logs.map((l) => ({
        id: l.id,
        date: l.logDate,
        log_number: l.logNumber,
        shift: l.shift,
        runtimeHours: hoursMachine ? n(l.usage) : 0,
        meterFrom: n(l.startReading),
        meterTo: n(l.stopReading),
        operatorName: l.operator?.name ?? l.operator?.user_name ?? null,
        remarks: l.remarks,
        flagged: l.isFlagged,
        flagReasons: l.flagReasons,
      })),
      current_log_count: logs.length,
      current_actual_hours: currentHours,
      logs_changed: currentHours !== n(bill.actual_hours) || logs.length !== bill.log_count,
    };
  }

  async setStatus(idParam: any, status: string) {
    const id = Number(idParam);
    if (!['Generated', 'Applied'].includes(status)) throw new ApiError(400, 'status must be Generated or Applied');
    return prisma.pMSEquipmentBill.update({ where: { id }, data: { status } }).then((r) => ({ id: r.id, status: r.status }));
  }

  async remove(idParam: any) {
    const id = Number(idParam);
    const bill = await prisma.pMSEquipmentBill.findUnique({ where: { id } });
    if (!bill) throw new ApiError(404, 'Bill not found');
    if (bill.status === 'Applied') throw new ApiError(409, `${bill.bill_no} is already applied on a sub contractor bill`);
    if ((await billPaymentService.paid('EQUIPMENT', String(id))) > 0) throw new ApiError(409, `${bill.bill_no} has payments. Cancel them before deleting it`);
    await prisma.pMSEquipmentBill.delete({ where: { id } });
  }
}

export const equipmentBillingService = new EquipmentBillingService();
