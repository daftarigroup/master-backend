import { LRUCache } from 'lru-cache';
import { prisma } from '../../../database/prisma';
import { ApiError } from '../../../utils/ApiError';
import { pmsRepository } from '../repositories/project.repository';
import { INDENT_STAGES } from './procurement.service';

const n = (v: any) => (v === null || v === undefined ? 0 : Number(v));
const r2 = (v: number) => Math.round(v * 100) / 100;
const day = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);

const cache = new LRUCache<string, any>({ max: 50, ttl: 60_000 });

// one row per minor (day is null) and one per entry date (minor_id is null)
interface ProgressRow {
  minor_id: string | null;
  day: string | null;
  entries: number;
  exc_m: unknown; pl_m: unknown; bf_m: unknown;
  exc_m3: unknown; bf_m3: unknown;
  gaps: number;
  last_entry: string | null;
}

/**
 * Per-minor lengths and volumes. Length follows MinorsDPRTable.tsx; volumes follow utils/backFillingCalc.ts
 * (a row after a missing serial number counts as length 0 for volumes). The saved backFillingValue is stale, so it is not read.
 */
const progress = (projectId: bigint) => prisma.$queryRaw<ProgressRow[]>`
  WITH e AS (
    SELECT x.id, x.project_no AS minor_id, upper(trim(coalesce(x.data->>'alignment',''))) al,
      substring(x.data->>'serialNo' from '^-?[0-9]*[.]?[0-9]+')::numeric sn,
      coalesce(substring(x.data->'execution'->>'chainage' from '^-?[0-9]*[.]?[0-9]+')::numeric, 0) ch,
      coalesce(substring(x.data->'execution'->>'pipeDia' from '^-?[0-9]*[.]?[0-9]+')::numeric, 0) / 1000 dia,
      coalesce(substring(x.data->'execution'->>'elevation' from '^-?[0-9]*[.]?[0-9]+')::numeric, 0)
        - coalesce(substring(x.data->'design'->>'cuttingLevel' from '^-?[0-9]*[.]?[0-9]+')::numeric, 0) depth,
      CASE WHEN x.data->>'isHardRock' = 'true'
        THEN coalesce(substring(x.data->>'hardRockValue' from '^-?[0-9]*[.]?[0-9]+')::numeric, 0) ELSE 0 END hard,
      x.data->>'excavation' IS DISTINCT FROM 'false' exc,
      x.data->>'pipeLaying' IS DISTINCT FROM 'false' pl,
      x.data->>'backFilling' IS DISTINCT FROM 'false' bf,
      x.data->>'submitDate' d
    FROM pms_project_execution x WHERE x.project_id = ${projectId}
  ), a AS (
    SELECT *, round(1.5 * dia + 0.3, 2) w, lag(sn) OVER g psn,
      CASE WHEN ch = 0 THEN 0 WHEN lag(ch) OVER g IS NULL THEN ch ELSE greatest(0, ch - lag(ch) OVER g) END len
    FROM e WINDOW g AS (PARTITION BY minor_id, al ORDER BY sn, id)
  ), b AS (
    SELECT *, CASE WHEN sn - psn > 1 THEN 0 ELSE len END vlen, sn - psn > 1 gap,
      round((depth - hard) * w, 2) sa, round(hard * w, 2) ha, w * 0.3 * 1.1 ma FROM a
  ), c AS (
    SELECT *,
      round((sa + coalesce(lag(sa) OVER g, 0)) / 2 * vlen, 2) + round((ha + coalesce(lag(ha) OVER g, 0)) / 2 * vlen, 2) exq,
      vlen * (ma + coalesce(lag(ma) OVER g, 0)) / 2 mq,
      pi()::numeric / 4 * dia * dia * vlen pq
    FROM b WINDOW g AS (PARTITION BY minor_id, al ORDER BY sn, id)
  )
  SELECT minor_id, CASE WHEN GROUPING(d) = 0 THEN d END AS day, count(*)::int entries,
    sum(len) FILTER (WHERE exc) exc_m, sum(len) FILTER (WHERE pl) pl_m, sum(len) FILTER (WHERE bf) bf_m,
    round(sum(exq) FILTER (WHERE exc)) exc_m3, round(sum(exq - mq - pq) FILTER (WHERE bf)) bf_m3,
    (count(*) FILTER (WHERE gap))::int gaps, max(d) last_entry
  FROM c GROUP BY GROUPING SETS ((minor_id), (d))`;

/** Design length per owner: the largest chainage of each alignment, added up. */
const designLengths = (projectId: bigint) => prisma.$queryRaw<{ owner: string; design_m: unknown }[]>`
  SELECT owner, sum(m) design_m FROM (
    SELECT d.project_no owner, upper(trim(coalesce(r->>'alignment',''))) al,
      max(substring(r->>'chainage' from '^[0-9]*[.]?[0-9]+')::numeric) m
    FROM pms_project_design d, jsonb_array_elements(CASE WHEN jsonb_typeof(d.rows) = 'array' THEN d.rows ELSE '[]'::jsonb END) r
    WHERE d.project_id = ${projectId}
    GROUP BY 1, 2
  ) x GROUP BY owner`;

const twinKey = (name: string) => name.toLowerCase().replace(/minor/g, '').replace(/[^a-z0-9]/g, '');

async function minorProgress(projectId: bigint, serial: string) {
  const [minors, rows, designs] = await Promise.all([
    prisma.pMSProjectMinor.findMany({ where: { project_id: projectId }, select: { id: true, minor_name: true }, orderBy: { created_at: 'asc' } }),
    progress(projectId),
    designLengths(projectId),
  ]);
  const byId = new Map(rows.filter((r) => r.minor_id !== null).map((r) => [r.minor_id as string, r]));
  const daily = rows
    .filter((r) => r.minor_id === null && /^\d{4}-\d{2}-\d{2}$/.test(r.day ?? ''))
    .map((r) => ({ day: r.day as string, metres: n(r.pl_m) }))
    .sort((a, b) => a.day.localeCompare(b.day));
  const design = new Map(designs.map((d) => [d.owner, n(d.design_m)]));
  // entries or a design kept directly on the project (no minors)
  const owners = byId.has(serial) || design.has(serial) ? [{ id: serial, minor_name: 'Main line' }, ...minors] : minors;

  const withEntries = new Set(owners.filter((m) => byId.has(m.id)).map((m) => twinKey(m.minor_name)));
  const list = owners.map((m) => {
    const p = byId.get(m.id);
    return {
      id: m.id,
      name: m.minor_name,
      design_m: design.get(m.id) ?? 0,
      exc_m: n(p?.exc_m), pl_m: n(p?.pl_m), bf_m: n(p?.bf_m),
      exc_m3: n(p?.exc_m3), bf_m3: n(p?.bf_m3),
      entries: p?.entries ?? 0,
      gaps: p?.gaps ?? 0,
      last_entry: p?.last_entry ?? null,
      // an empty copy of a minor that does have entries
      hidden: !p && withEntries.has(twinKey(m.minor_name)),
    };
  });
  return { list, daily };
}

async function money(projectId: bigint, budget: unknown) {
  const [subBills, eqBills, orders] = await Promise.all([
    prisma.$queryRaw<{ id: bigint; status: string; total: unknown; vendor: string | null; bill_no: string | null; bill_type: string }[]>`
      SELECT id, status, total_amount total, bill_type, coalesce(bill_no, rm_no) bill_no,
        coalesce(nullif(calculations->'__bill'->>'subContractorName',''), nullif(calculations->'__bill'->>'contractorName','')) vendor
      FROM pms_rm_bill WHERE project_id = ${projectId}`,
    prisma.pMSEquipmentBill.findMany({
      where: { project_id: projectId },
      select: { id: true, total_amount: true, vendor_name: true, machine_id: true, bill_no: true },
    }),
    prisma.pMSPO.aggregate({ where: { project_id: projectId, status: { not: 'Cancelled' } }, _count: true, _sum: { grand_total: true } }),
  ]);

  const actual = subBills.filter((b) => b.bill_type === 'Actual');
  const billed = actual.filter((b) => b.status === 'billed');
  const payments = await prisma.pMSBillPayment.findMany({
    where: {
      cancelled_at: null,
      OR: [
        { bill_type: 'SUBCON', bill_ref: { in: actual.map((b) => String(b.id)) } },
        { bill_type: 'EQUIPMENT', bill_ref: { in: eqBills.map((b) => String(b.id)) } },
      ],
    },
    orderBy: [{ paid_on: 'desc' }, { id: 'desc' }],
    select: { bill_type: true, bill_ref: true, amount: true, paid_on: true, mode: true },
  });

  const vendors = new Map<string, { name: string; billed: number; paid: number; balance: number }>();
  const names = new Map<string, string>();
  const paidFor = (type: string, ref: string) =>
    r2(payments.filter((p) => p.bill_type === type && p.bill_ref === ref).reduce((s, p) => s + n(p.amount), 0));

  const total = (type: 'SUBCON' | 'EQUIPMENT', bills: { id: bigint | number; amount: unknown; vendor: string | null }[]) => {
    const sum = { bills: bills.length, billed: 0, paid: 0, balance: 0, unpaid: 0 };
    for (const b of bills) {
      const amount = n(b.amount);
      const paid = paidFor(type, String(b.id));
      const balance = r2(Math.max(0, amount - paid));
      const name = b.vendor || 'Not named';
      names.set(`${type}:${b.id}`, name);
      const v = vendors.get(name) ?? { name, billed: 0, paid: 0, balance: 0 };
      vendors.set(name, { name, billed: r2(v.billed + amount), paid: r2(v.paid + paid), balance: r2(v.balance + balance) });
      sum.billed = r2(sum.billed + amount);
      sum.paid = r2(sum.paid + paid);
      sum.balance = r2(sum.balance + balance);
      if (balance > 0) sum.unpaid += 1;
    }
    return sum;
  };

  const subcon = total('SUBCON', billed.map((b) => ({ id: b.id, amount: b.total, vendor: b.vendor })));
  const equipment = total('EQUIPMENT', eqBills.map((b) => ({ id: b.id, amount: b.total_amount, vendor: b.vendor_name })));
  // department bills are money coming in: never added to spend
  const department = subBills.filter((b) => b.bill_type === 'Execution');

  return {
    budget: budget === null || budget === undefined ? null : Number(budget),
    subcon: { ...subcon, to_calculate: actual.filter((b) => b.status === 'pending').length },
    equipment,
    department: { bills: department.length, amount: r2(department.reduce((s, b) => s + n(b.total), 0)) },
    orders: { count: orders._count, value: n(orders._sum.grand_total) },
    vendors: [...vendors.values()].sort((a, b) => b.balance - a.balance || b.billed - a.billed),
    recent_payments: payments.slice(0, 5).map((p) => ({
      paid_on: day(p.paid_on),
      name: names.get(`${p.bill_type}:${p.bill_ref}`) ?? 'Not named',
      amount: n(p.amount),
      mode: p.mode,
      type: p.bill_type,
    })),
    machine_billed: eqBills.reduce<Record<string, number>>((m, b) => ({ ...m, [b.machine_id]: r2((m[b.machine_id] ?? 0) + n(b.total_amount)) }), {}),
  };
}

async function equipment(projectId: bigint) {
  const items = await prisma.pMSIndentItem.findMany({
    where: { indent_type: 'Equipment', indent: { project_id: projectId } },
    select: { quantity: true, po_number: true, machine_id: true, approved_vendor_name: true },
  });
  const ids = [...new Set(items.map((i) => i.machine_id).filter((id): id is string => !!id))];
  // this calendar month in India; log_date is a plain date
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const monthStart = new Date(`${today.slice(0, 7)}-01T00:00:00Z`);
  const approved = { machineId: { in: ids }, status: 'APPROVED' as const, voidedAt: null };
  const [machines, hours, last] = ids.length
    ? await Promise.all([
        prisma.machine.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, registrationNo: true, readingUnit: true } }),
        prisma.machineUsageLog.groupBy({ by: ['machineId'], where: { ...approved, logDate: { gte: monthStart } }, _sum: { usage: true } }),
        prisma.machineUsageLog.groupBy({ by: ['machineId'], where: approved, _max: { logDate: true } }),
      ])
    : [[], [], []];

  return {
    requested: items.reduce((s, i) => s + n(i.quantity), 0),
    wo_issued: items.filter((i) => i.po_number).length,
    linked: items.filter((i) => i.machine_id).length,
    machines: ids.map((id) => {
      const m = machines.find((x) => x.id === id);
      const item = items.find((i) => i.machine_id === id && i.po_number) ?? items.find((i) => i.machine_id === id);
      return {
        id,
        name: m?.name ?? id,
        reg_no: m?.registrationNo ?? null,
        unit: m?.readingUnit ?? null,
        vendor: item?.approved_vendor_name ?? null,
        wo: item?.po_number ?? null,
        usage_month: n(hours.find((h) => h.machineId === id)?._sum.usage),
        last_log: day(last.find((l) => l.machineId === id)?._max.logDate),
      };
    }),
  };
}

async function build(projectId: bigint, serial: string) {
  // budget_amount is omitted everywhere unless selected
  const project = await prisma.pMSProject.findUniqueOrThrow({
      where: { id: projectId },
      select: { serial_no: true, project_name: true, start_date: true, planned_end_date: true, budget_amount: true },
  });
  const [{ list: minors, daily }, equip, stages, cash] = await Promise.all([
    minorProgress(projectId, serial),
    equipment(projectId),
    prisma.pMSIndent.groupBy({ by: ['stage'], where: { project_id: projectId }, _count: true }),
    money(projectId, project.budget_amount),
  ]);

  const order = [...INDENT_STAGES] as string[];
  const rank = (s: string) => (order.indexOf(s) + 1 || order.length + 1);
  return {
    generated_at: new Date().toISOString(),
    project: { serial_no: project.serial_no, name: project.project_name, start_date: day(project.start_date), planned_end_date: day(project.planned_end_date) },
    minors,
    daily,
    equipment: equip,
    pipeline: stages.map((s) => ({ stage: s.stage, count: s._count })).sort((a, b) => rank(a.stage) - rank(b.stage)),
    money: cash,
  };
}

async function find(identifier: string) {
  const project = await pmsRepository.findProjectByIdOrSerial(identifier);
  if (!project) throw new ApiError(404, `Project not found with identifier: ${identifier}`);
  return project;
}

export const dashboardService = {
  async get(identifier: string, access: { money: boolean; editBudget: boolean }, fresh: boolean) {
    const project = await find(identifier);
    const key = String(project.id);
    let data = fresh ? undefined : cache.get(key);
    if (!data) {
      data = await build(project.id, project.serial_no);
      cache.set(key, data);
    }
    // the cache holds everything; what this user may not see is removed here
    if (access.money) return { ...data, can_edit_budget: access.editBudget };
    return {
      ...data,
      money: null,
      can_edit_budget: false,
    };
  },

  async setBudget(identifier: string, amount: unknown) {
    const value = amount === null || amount === '' ? null : Number(amount);
    if (value !== null && !(Number.isFinite(value) && value >= 0 && value < 1e13)) throw new ApiError(400, 'Budget must be a number, 0 or more');
    const project = await find(identifier);
    await prisma.pMSProject.update({ where: { id: project.id }, data: { budget_amount: value }, select: { id: true } });
    cache.delete(String(project.id));
    return { budget: value };
  },
};
