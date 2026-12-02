import { prisma } from '../../../database/prisma';
import { ApiError } from '../../../utils/ApiError';

const n = (v: any) => (v === null || v === undefined ? 0 : Number(v));
const r2 = (v: number) => Math.round(v * 100) / 100;

function financialYear(date = new Date()): string {
  const start = date.getMonth() >= 3 ? date.getFullYear() : date.getFullYear() - 1;
  return `${String(start).slice(-2)}-${String(start + 1).slice(-2)}`;
}

// Hired equipment is billed monthly: the vendor is paid for max(actual runtime hours, minimum monthly hours) at the hourly rate.
// Actual hours are the runtime hours of the machine's daily logs in the calendar month.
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
      select: { id: true, name: true, registrationNo: true, equipmentType: true },
    });
    return items.flatMap((it) => {
      const po = it.indent.pos.find((p) => p.po_number === it.po_number);
      if (!po || po.status === 'Cancelled') return [];
      const m = machines.find((x) => x.id === it.machine_id);
      if (!m) return [];
      const line = po.items.find((l) => l.product_name === it.product_name) ?? po.items[0];
      const monthlyRate = n(line?.rate) || n(it.approved_rate);
      const minHours = n(it.min_monthly_hours);
      return [{
        indent_item_id: it.id,
        machine_id: m.id,
        machine_name: m.name,
        registration_no: m.registrationNo,
        equipment_type: m.equipmentType,
        po_number: po.po_number,
        po_date: po.po_date,
        project_id: it.indent.project_id.toString(),
        project_name: it.indent.project_name,
        vendor_name: po.vendor_name,
        min_monthly_hours: minHours || null,
        monthly_rate: monthlyRate || null,
        rate_per_hour: minHours > 0 && monthlyRate > 0 ? r2(monthlyRate / minHours) : null,
        gst_percent: n(line?.gst_percent),
      }];
    });
  }

  private range(year: number, month: number) {
    if (!(year >= 2000 && year <= 2100) || !(month >= 1 && month <= 12)) throw new ApiError(400, 'Valid year and month are required');
    return { start: new Date(Date.UTC(year, month - 1, 1)), end: new Date(Date.UTC(year, month, 1)) };
  }

  async preview(q: any) {
    const machineId = String(q?.machine_id || '');
    const year = Number(q?.year);
    const month = Number(q?.month);
    const minHours = n(q?.min_hours);
    const rate = n(q?.rate_per_hour);
    const gstPct = n(q?.gst_percent);
    if (!machineId) throw new ApiError(400, 'machine_id is required');
    if (!(minHours > 0)) throw new ApiError(400, 'Minimum monthly hours must be greater than 0');
    if (!(rate > 0)) throw new ApiError(400, 'Rate per hour must be greater than 0');
    const { start, end } = this.range(year, month);

    const machine = await prisma.machine.findUnique({ where: { id: machineId }, select: { id: true, name: true, registrationNo: true } });
    if (!machine) throw new ApiError(404, 'Asset not found');
    const logs = await prisma.dailyMachineLog.findMany({
      where: { machineId, date: { gte: start, lt: end } },
      orderBy: { date: 'asc' },
      select: { id: true, date: true, shift: true, runtimeHours: true, operatorName: true, remarks: true },
    });
    const actual = r2(logs.reduce((s, l) => s + n(l.runtimeHours), 0));
    const billable = Math.max(actual, minHours);
    const base = r2(billable * rate);
    const gst = r2((base * gstPct) / 100);
    const existing = await prisma.pMSEquipmentBill.findUnique({
      where: { machine_id_period_year_period_month: { machine_id: machineId, period_year: year, period_month: month } },
      select: { bill_no: true },
    });
    return {
      machine, year, month,
      logs: logs.map((l) => ({ ...l, runtimeHours: n(l.runtimeHours) })),
      log_count: logs.length,
      actual_hours: actual,
      min_hours: minHours,
      billable_hours: billable,
      extra_hours: r2(Math.max(0, actual - minHours)),
      shortfall_hours: r2(Math.max(0, minHours - actual)),
      rate_per_hour: rate,
      base_amount: base,
      gst_percent: gstPct,
      gst_amount: gst,
      total_amount: r2(base + gst),
      already_billed: existing?.bill_no ?? null,
    };
  }

  async create(body: any) {
    const p = await this.preview(body);
    if (p.already_billed) throw new ApiError(409, `${p.machine.name} is already billed for ${p.month}/${p.year} (${p.already_billed})`);
    const contract = (await this.contracts()).find((c) => c.machine_id === p.machine.id && (!body.po_number || c.po_number === body.po_number));
    if (!contract) throw new ApiError(400, 'This asset has no Work Order. Raise a Work Order for it first');

    const prefix = `EQB/${financialYear()}/`;
    return prisma.$transaction(async (tx) => {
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
          period_year: p.year,
          period_month: p.month,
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
      project_id: r.project_id?.toString() ?? null,
      actual_hours: n(r.actual_hours), min_hours: n(r.min_hours), billable_hours: n(r.billable_hours), extra_hours: n(r.extra_hours),
      rate_per_hour: n(r.rate_per_hour), base_amount: n(r.base_amount), gst_percent: n(r.gst_percent), gst_amount: n(r.gst_amount), total_amount: n(r.total_amount),
    }));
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
    await prisma.pMSEquipmentBill.delete({ where: { id } });
  }
}

export const equipmentBillingService = new EquipmentBillingService();
