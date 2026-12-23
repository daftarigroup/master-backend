import { Prisma } from '@prisma/client';
import { prisma } from '../../../database/prisma';
import { ApiError } from '../../../utils/ApiError';

// Indent pipeline: Pending → IndentApproved → VendorRated → TechnicalApproved → ManagementApproved → POCreated.
// Rejected can happen at Indent Approval or Management Approval.
export const INDENT_STAGES = [
  'Pending',
  'IndentApproved',
  'VendorRated',
  'TechnicalApproved',
  'ManagementApproved',
  'POCreated',
  'Rejected',
] as const;

// ?reviewed=<step> lists every indent that has been through that step, whatever its current stage (the History tabs)
const REVIEWED_FIELDS: Record<string, string> = {
  indent: 'indent_approved_at',
  vendor: 'vendor_rated_at',
  technical: 'technical_approved_at',
  management: 'management_approved_at',
};

const INDENT_INCLUDE = {
  items: { orderBy: { id: 'asc' } },
  vendors: { orderBy: { id: 'asc' } },
  selected_vendor: true,
  pos: { select: { id: true, po_number: true }, orderBy: { id: 'asc' } },
} satisfies Prisma.PMSIndentInclude;

type IndentWithRelations = Prisma.PMSIndentGetPayload<{ include: typeof INDENT_INCLUDE }>;

const num = (v: Prisma.Decimal | number | null | undefined) => (v === null || v === undefined ? null : Number(v));

const parseDate = (val: any): Date | null => {
  if (!val) return null;
  const d = new Date(val);
  return isNaN(d.getTime()) ? null : d;
};

const parseId = (val: any, label = 'id'): number => {
  const id = Number(val);
  if (!Number.isInteger(id) || id <= 0) throw new ApiError(400, `Invalid ${label}: ${val}`);
  return id;
};

const actorOf = (body: any, user?: any): string | null => body?.approved_by || (user?.id ? `user#${user.id}` : null);

function toVendorDTO(v: IndentWithRelations['vendors'][number]) {
  return {
    ...v,
    rate: num(v.rate),
    gst_percent: num(v.gst_percent),
    quotation_file: v.quotation_url,
  };
}

// The pages read a few fields under older names (expected_date, attachment, status, *_remarks), so those are added alongside
// the column names rather than renamed.
function toIndentDTO(ind: IndentWithRelations) {
  return {
    ...ind,
    approved_rate: num(ind.approved_rate),
    status: ind.indent_status,
    approval_remarks: ind.indent_approval_remarks,
    technical_remarks: ind.technical_approval_remarks,
    management_remarks: ind.management_approval_remarks,
    selected_vendor: ind.selected_vendor ? toVendorDTO(ind.selected_vendor) : null,
    po_number: ind.pos[0]?.po_number ?? null,
    items: ind.items.map((it) => ({
      ...it,
      // the item's own quotes; older indents only have indent-wide ones
      vendors: (ind.vendors.some((v) => v.item_id === it.id) ? ind.vendors.filter((v) => v.item_id === it.id) : ind.vendors.filter((v) => v.item_id === null)).map(toVendorDTO),
      quantity: num(it.quantity),
      approved_quantity: num(it.approved_quantity),
      approved_rate: num(it.approved_rate),
      current_stock_qty: num(it.current_stock_qty),
      day_charge: num(it.day_charge),
      min_monthly_hours: num(it.min_monthly_hours),
      expected_date: it.expected_requirement_date,
      attachment: it.attachment_url,
    })),
    vendors: ind.vendors.map(toVendorDTO),
  };
}

type POWithItems = Prisma.PMSPOGetPayload<{ include: { items: true } }>;

function toPODTO(po: POWithItems) {
  const items = po.items.map((it) => ({
    ...it,
    quantity: num(it.quantity),
    rate: num(it.rate),
    gst_percent: num(it.gst_percent),
    discount_percent: num(it.discount_percent),
    amount: num(it.amount),
  }));
  const terms = Array.isArray(po.terms) ? (po.terms as any[]) : [];
  return {
    ...po,
    sub_total: num(po.sub_total),
    gst_amount: num(po.gst_amount),
    freight_charges: num((po as any).freight_charges),
    grand_total: num(po.grand_total),
    items,
    line_items: items,
    payment_terms: items.find((it) => it.payment_terms)?.payment_terms ?? null,
    delivery_address: po.destination_address,
    terms_conditions: terms.length ? terms.map((t, i) => `${i + 1}. ${typeof t === 'string' ? t : t?.text ?? ''}`).join('\n') : null,
  };
}

// Indian financial year (Apr–Mar), e.g. "26-27"
function financialYear(date = new Date()): string {
  const start = date.getMonth() >= 3 ? date.getFullYear() : date.getFullYear() - 1;
  return `${String(start).slice(-2)}-${String(start + 1).slice(-2)}`;
}

const OWN_FLEET = 'Own Fleet';

export class PMSProcurementService {
  // Assets already used by another open equipment line cannot be picked again
  private async assertAssetsFree(db: Prisma.TransactionClient | typeof prisma, ids: string[], exceptItemId?: number) {
    const machines = await db.machine.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, isActive: true } });
    if (machines.length !== ids.length) throw new ApiError(400, 'Selected asset was not found in the asset master');
    const busy = await db.pMSIndentItem.findMany({
      where: { machine_id: { in: ids }, approval_status: { not: 'Rejected' }, indent_status: { not: 'Rejected' }, ...(exceptItemId ? { id: { not: exceptItemId } } : {}) },
      select: { machine_id: true, indent: { select: { indent_number: true } } },
    });
    if (busy.length) {
      const m = machines.find((x) => x.id === busy[0].machine_id);
      throw new ApiError(409, `Asset "${m?.name}" is already linked to indent ${busy[0].indent.indent_number}`);
    }
  }

  // Fleet assets that can be picked on an equipment line
  async listAssets() {
    const [machines, used] = await Promise.all([
      prisma.machine.findMany({
        where: { isActive: true },
        select: { id: true, name: true, assetCode: true, registrationNo: true, equipmentType: true, ownershipType: true, location: true, status: true },
        orderBy: { name: 'asc' },
      }),
      prisma.pMSIndentItem.findMany({
        where: { machine_id: { not: null }, approval_status: { not: 'Rejected' }, indent_status: { not: 'Rejected' } },
        select: { machine_id: true, indent: { select: { indent_number: true } } },
      }),
    ]);
    const usedBy = new Map(used.map((u) => [u.machine_id, u.indent.indent_number]));
    return machines.map((m) => ({ ...m, linked_indent: usedBy.get(m.id) ?? null }));
  }

  // Pick (or clear) the fleet asset for an equipment line that is still waiting for its Work Order
  async setItemAsset(itemIdParam: any, data: any) {
    const itemId = parseId(itemIdParam, 'item id');
    const machineId = data?.machine_id ? String(data.machine_id) : null;
    const item = await prisma.pMSIndentItem.findUnique({ where: { id: itemId } });
    if (!item) throw new ApiError(404, `Item not found: ${itemIdParam}`);
    if (item.indent_type !== 'Equipment') throw new ApiError(400, 'Assets can only be linked to equipment lines');
    if (item.po_number) throw new ApiError(409, `Item already has ${item.po_number}`);
    if (machineId) await this.assertAssetsFree(prisma, [machineId], itemId);
    await prisma.pMSIndentItem.update({ where: { id: itemId }, data: { machine_id: machineId } });
    return { id: itemId, machine_id: machineId };
  }

  private async loadIndent(tx: Prisma.TransactionClient, id: number, allowedStages: string[], action: string) {
    const indent = await tx.pMSIndent.findUnique({ where: { id }, include: { vendors: true } });
    if (!indent) throw new ApiError(404, `Indent not found: ${id}`);
    if (!allowedStages.includes(indent.stage)) {
      throw new ApiError(409, `Indent ${indent.indent_number} is at stage "${indent.stage}" and cannot be sent to ${action}`);
    }
    return indent;
  }

  private async getIndentDTO(tx: Prisma.TransactionClient, id: number) {
    const indent = await tx.pMSIndent.findUniqueOrThrow({ where: { id }, include: INDENT_INCLUDE });
    return toIndentDTO(indent);
  }

  // --- Indents ---
  async listIndents(query: any) {
    const where: Prisma.PMSIndentWhereInput = {};

    // `status` is the older name of `stage`
    const stageParam = query?.stage ?? query?.status;
    if (stageParam) {
      const stages = String(stageParam).split(',').map((s) => s.trim()).filter(Boolean);
      const unknown = stages.filter((s) => !(INDENT_STAGES as readonly string[]).includes(s));
      if (unknown.length) throw new ApiError(400, `Unknown stage: ${unknown.join(', ')}`);
      where.stage = { in: stages };
    }

    if (query?.reviewed) {
      const field = REVIEWED_FIELDS[String(query.reviewed)];
      if (!field) throw new ApiError(400, `Unknown reviewed step: ${query.reviewed}`);
      (where as any)[field] = { not: null };
    }

    if (query?.po_required !== undefined) where.po_required = String(query.po_required) === 'true';
    if (query?.project_id) where.project_id = BigInt(query.project_id);

    const indents = await prisma.pMSIndent.findMany({ where, include: INDENT_INCLUDE, orderBy: { created_at: 'desc' } });
    return indents.map(toIndentDTO);
  }

  async createIndent(data: any) {
    const { project_id, indenter_name, priority, indent_date, products = [], equipments = [], subcontractors = [] } = data;
    if (!project_id) throw new ApiError(400, 'project_id is required');
    if (!indenter_name) throw new ApiError(400, 'indenter_name is required');
    if (products.length + equipments.length + subcontractors.length === 0) throw new ApiError(400, 'At least one product, equipment or sub contractor item is required');

    const project = await prisma.pMSProject.findUnique({ where: { id: BigInt(project_id) } });
    if (!project) throw new ApiError(404, `Project not found: ${project_id}`);

    const productItems = products.map((p: any) => ({
      indent_type: 'Product',
      group_head: p.group_head,
      product_name: p.product_name,
      quantity: p.quantity ?? 0,
      current_stock_qty: p.current_stock_qty ?? 0,
      uom: p.uom,
      area_of_use: p.area_of_use,
      expected_requirement_date: parseDate(p.expected_requirement_date) ?? new Date(),
      attachment_url: p.attachment_url ?? null,
      specifications: p.specifications ?? null,
    }));

    // Same pipeline as products (ends in a PO). The unit column carries the number of workers.
    const subContractItems = subcontractors.map((s: any, i: number) => {
      if (!String(s?.work_name || '').trim()) throw new ApiError(400, `Sub Contractor #${i + 1}: work_name is required`);
      if (!s.uom && !(Number(s.workers) > 0)) throw new ApiError(400, `Sub Contractor #${i + 1}: unit (or number of workers) is required`);
      return {
        indent_type: 'SubContractor',
        group_head: 'Sub Contractor',
        product_name: String(s.work_name).trim(),
        quantity: s.quantity ?? 0,
        current_stock_qty: 0,
        uom: s.uom ? String(s.uom) : `${Number(s.workers)} Workers`,
        area_of_use: '',
        expected_requirement_date: parseDate(s.expected_requirement_date) ?? new Date(),
        attachment_url: s.attachment_url ?? null,
        specifications: s.specifications ?? null,
      };
    });

    // Either kind of equipment line can point at an asset that already exists in the fleet. An OWNED asset needs no vendor
    // quote and skips straight to the Work Order queue; a RENTED asset (a vehicle already on site whose hire was never put on
    // a Work Order) still goes through the vendor / rate stage, because that is where the hire rate and the minimum monthly
    // hours are captured and equipment billing cannot price the hire without them.
    const machineIds = equipments.map((e: any) => (e.machine_id ? String(e.machine_id) : null)).filter(Boolean) as string[];
    if (machineIds.length) {
      if (new Set(machineIds).size !== machineIds.length) throw new ApiError(400, 'The same asset is selected twice');
      await this.assertAssetsFree(prisma, machineIds);
    }

    const equipmentItems = equipments.map((e: any) => ({
      indent_type: 'Equipment',
      machine_id: e.machine_id ? String(e.machine_id) : null,
      group_head: e.group_head,
      product_name: e.equipment_name,
      quantity: e.machine_id ? 1 : Number(e.quantity) > 0 ? Number(e.quantity) : 1,
      current_stock_qty: 0,
      uom: 'Nos',
      area_of_use: e.area_of_use,
      expected_requirement_date: new Date(),
      equipment_type: e.type,
      expected_time: e.expected_time ?? null,
      day_charge: e.day_charge ?? null,
    }));

    return prisma.$transaction(async (tx) => {
      const last = await tx.pMSIndent.findFirst({ where: { indent_number: { startsWith: 'PI-' } }, orderBy: { id: 'desc' } });
      const n = last ? parseInt(last.indent_number.replace('PI-', ''), 10) || 0 : 0;

      const indent = await tx.pMSIndent.create({
        data: {
          indent_number: `PI-${String(n + 1).padStart(4, '0')}`,
          project_id: BigInt(project_id),
          project_name: project.project_name,
          indenter_name,
          priority: priority || 'Normal',
          indent_date: parseDate(indent_date) ?? new Date(),
          stage: 'Pending',
          items: { create: [...productItems, ...subContractItems, ...equipmentItems] },
        },
      });
      return this.getIndentDTO(tx, indent.id);
    });
  }

  async approveIndent(idParam: any, data: any, user?: any) {
    const id = parseId(idParam);
    const status = data?.status;
    if (status !== 'Approved' && status !== 'Rejected') throw new ApiError(400, 'status must be "Approved" or "Rejected"');

    return prisma.$transaction(async (tx) => {
      await this.loadIndent(tx, id, ['Pending', 'IndentApproved'], 'Indent Approval');
      const itemId = data?.item_id !== undefined && data?.item_id !== null ? Number(data.item_id) : null;
      if (itemId !== null) {
        const target = await tx.pMSIndentItem.findFirst({ where: { id: itemId, indent_id: id } });
        if (!target) throw new ApiError(400, `Item ${data.item_id} is not part of this indent`);
        if (target.indent_status) throw new ApiError(409, `Item "${target.product_name}" already has a decision (${target.indent_status})`);
      }
      // Rejected items are finished: marking approval_status too keeps them out of every later stage
      await tx.pMSIndentItem.updateMany({
        where: { indent_id: id, indent_status: null, ...(itemId !== null ? { id: itemId } : {}) },
        data: { indent_status: status, ...(status === 'Rejected' ? { approval_status: 'Rejected' } : {}) },
      });
      // An OWNED asset that already exists in the fleet needs no vendor quote: it goes straight to the Work Order queue at a
      // zero rate. A RENTED asset is deliberately NOT fast-tracked — it is paid for, so it must pass the vendor / rate stage
      // where the hire rate and minimum monthly hours are entered; without those equipment billing has nothing to price with.
      if (status === 'Approved') {
        const linkedOwned = await tx.pMSIndentItem.findMany({
          where: { indent_id: id, indent_status: 'Approved', approval_status: null, machine_id: { not: null }, indent_type: 'Equipment' },
          select: { id: true, machine_id: true },
        });
        if (linkedOwned.length) {
          const owned = await tx.machine.findMany({
            where: { id: { in: linkedOwned.map((i) => i.machine_id!) }, ownershipType: 'OWNED' },
            select: { id: true },
          });
          const ownedIds = new Set(owned.map((m) => m.id));
          const fastTrack = linkedOwned.filter((i) => ownedIds.has(i.machine_id!)).map((i) => i.id);
          if (fastTrack.length) {
            await tx.pMSIndentItem.updateMany({
              where: { id: { in: fastTrack } },
              data: { approval_status: 'Approved', approved_vendor_name: OWN_FLEET, approved_rate: 0 },
            });
          }
        }
      }
      // Rented equipment with qty > 1 is split into one line per unit, so each unit can get its own vendor, rate and PO
      const toSplit = await tx.pMSIndentItem.findMany({
        where: { indent_id: id, indent_type: 'Equipment', indent_status: 'Approved', machine_id: null, quantity: { gt: 1 } },
      });
      for (const it of toSplit) {
        const units = Math.floor(Number(it.quantity));
        if (units < 2) continue;
        const { id: _omit, quantity: _q, ...rest } = it as any;
        await tx.pMSIndentItem.update({ where: { id: it.id }, data: { quantity: 1 } });
        await tx.pMSIndentItem.createMany({ data: Array.from({ length: units - 1 }, () => ({ ...rest, quantity: 1 })) });
      }
      // An approved item moves ahead right away; items still awaiting a decision stay in the Indent Approval list
      const left = await tx.pMSIndentItem.count({ where: { indent_id: id, indent_status: null } });
      const anyApproved = (await tx.pMSIndentItem.count({ where: { indent_id: id, indent_status: 'Approved' } })) > 0;
      if (anyApproved || left === 0) {
        await tx.pMSIndent.update({
          where: { id },
          data: {
            stage: anyApproved ? 'IndentApproved' : 'Rejected',
            indent_status: anyApproved ? 'Approved' : 'Rejected',
            indent_approved_at: new Date(),
            indent_approved_by: actorOf(data, user),
            indent_approval_remarks: data.remarks || null,
          },
        });
      }
      return this.getIndentDTO(tx, id);
    });
  }

  // Replaces the indent's vendor quotes. Allowed again while still VendorRated, so a quote can be corrected before Technical Approval.
  async updateVendorRates(idParam: any, data: any) {
    const id = parseId(idParam);
    const vendors = Array.isArray(data?.vendors) ? data.vendors : [];
    if (vendors.length === 0) throw new ApiError(400, 'At least one vendor quote is required');
    vendors.forEach((v: any, i: number) => {
      if (!String(v?.vendor_name || '').trim()) throw new ApiError(400, `Vendor #${i + 1}: vendor_name is required`);
      if (!(Number(v?.rate) > 0)) throw new ApiError(400, `Vendor #${i + 1}: rate must be greater than 0`);
    });

    const rateItemId = data?.item_id !== undefined && data?.item_id !== null ? Number(data.item_id) : null;
    const minHoursRaw = data?.min_monthly_hours;
    const minHours = minHoursRaw === undefined || minHoursRaw === null || minHoursRaw === '' ? null : Number(minHoursRaw);
    if (minHours !== null && !(minHours > 0)) throw new ApiError(400, 'min_monthly_hours must be greater than 0');

    return prisma.$transaction(async (tx) => {
      await this.loadIndent(tx, id, ['IndentApproved', 'VendorRated'], 'Vendor Rate Update');
      if (rateItemId !== null) {
        const target = await tx.pMSIndentItem.findFirst({ where: { id: rateItemId, indent_id: id } });
        if (!target) throw new ApiError(400, `Item ${data.item_id} is not part of this indent`);
        if (target.approval_status) throw new ApiError(409, `Item "${target.product_name}" already has a decision (${target.approval_status})`);
        if (minHours !== null && target.indent_type === 'Equipment') {
          await tx.pMSIndentItem.update({ where: { id: rateItemId }, data: { min_monthly_hours: minHours } });
        }
      }
      await tx.pMSIndentVendor.deleteMany({ where: { indent_id: id, ...(rateItemId !== null ? { item_id: rateItemId } : {}) } });
      // Enquiry numbers are generated here (ENQ-0001, ENQ-0002, ...); a quote that already has one keeps it
      const used = await tx.pMSIndentVendor.findMany({ where: { enquiry_no: { startsWith: 'ENQ-' } }, select: { enquiry_no: true } });
      let nextEnq = used.reduce((m, r) => Math.max(m, parseInt(String(r.enquiry_no).slice(4), 10) || 0), 0);
      await tx.pMSIndentVendor.createMany({
        data: vendors.map((v: any) => ({
          indent_id: id,
          item_id: rateItemId,
          vendor_name: String(v.vendor_name).trim(),
          rate: Number(v.rate), // quoted rate per unit
          gst_percent: Number(v.gst_percent) || 0,
          payment_terms: v.payment_terms || null,
          delivery_days: v.delivery_days ? Number(v.delivery_days) : null,
          quotation_url: v.quotation_url || null,
          quotation_filename: v.quotation_filename || null,
          enquiry_no: v.enquiry_no || `ENQ-${String(++nextEnq).padStart(4, '0')}`,
          enquiry_date: v.enquiry_date ? new Date(v.enquiry_date) : null,
          rate_unit: v.rate_unit || null,
          whatsapp: v.whatsapp || null,
          email: v.email || null,
          make: v.make || null,
        })),
      });
      // The indent moves on only when every open item has its own quote
      const open = await tx.pMSIndentItem.findMany({ where: { indent_id: id, indent_status: 'Approved', approval_status: null }, select: { id: true } });
      const quoted = await tx.pMSIndentVendor.findMany({ where: { indent_id: id }, select: { item_id: true } });
      const allQuoted = rateItemId === null || open.every((it) => quoted.some((q) => q.item_id === it.id));
      await tx.pMSIndent.update({
        where: { id },
        data: {
          stage: allQuoted ? 'VendorRated' : 'IndentApproved',
          vendor_rated_at: new Date(),
          selected_vendor_id: null,
          vendor_type: data.vendor_type || null,
          product_code: data.product_code || null,
          comparison_sheet_url: data.comparison_sheet_url || null,
          comparison_sheet_filename: data.comparison_sheet_filename || null,
        },
      });
      return this.getIndentDTO(tx, id);
    });
  }

  async technicalApproval(idParam: any, data: any, user?: any) {
    const id = parseId(idParam);
    const vendorId = Number(data?.selected_vendor_id ?? data?.selected_vendor?.id);
    if (!vendorId) throw new ApiError(400, 'selected_vendor is required');

    return prisma.$transaction(async (tx) => {
      const indent = await this.loadIndent(tx, id, ['VendorRated'], 'Technical Approval');
      if (!indent.vendors.some((v) => v.id === vendorId)) {
        throw new ApiError(400, `Vendor ${vendorId} is not one of the quotes on indent ${indent.indent_number}`);
      }
      await tx.pMSIndent.update({
        where: { id },
        data: {
          stage: 'TechnicalApproved',
          selected_vendor_id: vendorId,
          technical_approved_at: new Date(),
          technical_approved_by: actorOf(data, user),
          technical_approval_remarks: data.remarks || null,
        },
      });
      return this.getIndentDTO(tx, id);
    });
  }

  async managementApproval(idParam: any, data: any, user?: any) {
    const id = parseId(idParam);
    const status = data?.status;
    const isApproved = status === 'ManagementApproved' || status === 'Approved';
    if (!isApproved && status !== 'Rejected') throw new ApiError(400, 'status must be "ManagementApproved" or "Rejected"');
    if (isApproved && !(Number(data.approved_rate) > 0)) throw new ApiError(400, 'approved_rate must be greater than 0');

    return prisma.$transaction(async (tx) => {
      const indent = await this.loadIndent(tx, id, ['TechnicalApproved'], 'Management Approval');
      const selected = indent.vendors.find((v) => v.id === indent.selected_vendor_id);
      await tx.pMSIndent.update({
        where: { id },
        data: {
          stage: isApproved ? 'ManagementApproved' : 'Rejected',
          management_approved_at: new Date(),
          management_approved_by: actorOf(data, user),
          management_approval_remarks: data.remarks || null,
          approved_vendor_name: isApproved ? data.approved_vendor_name || selected?.vendor_name || null : null,
          approved_rate: isApproved ? Number(data.approved_rate) : null,
          po_required: isApproved && data.po_required !== false,
        },
      });
      return this.getIndentDTO(tx, id);
    });
  }

  // Technical + management sign-off in ONE step, item by item. The indent stays at VendorRated until every item has a decision,
  // then moves to ManagementApproved (at least one approved) or Rejected (all rejected).
  async approval(idParam: any, data: any, user?: any) {
    const id = parseId(idParam);
    const approved = data?.decision === 'Approved' || data?.status === 'ManagementApproved';
    if (!approved && !(data?.decision === 'Rejected' || data?.status === 'Rejected')) throw new ApiError(400, 'decision must be "Approved" or "Rejected"');
    const vendorId = Number(data?.selected_vendor_id ?? data?.selected_vendor?.id);
    if (approved && !vendorId) throw new ApiError(400, 'selected_vendor is required');
    if (approved && !(Number(data.approved_rate) > 0)) throw new ApiError(400, 'approved_rate must be greater than 0');

    return prisma.$transaction(async (tx) => {
      const indent = await this.loadIndent(tx, id, ['IndentApproved', 'VendorRated'], 'Approval');
      const selected = indent.vendors.find((v) => v.id === vendorId);
      if (approved && !selected) throw new ApiError(400, `Vendor ${vendorId} is not one of the quotes on indent ${indent.indent_number}`);

      const items = await tx.pMSIndentItem.findMany({ where: { indent_id: id, indent_status: 'Approved' } });
      const itemId = data?.item_id !== undefined && data?.item_id !== null ? Number(data.item_id) : null;
      const target = itemId !== null ? items.find((i) => i.id === itemId) : null;
      if (itemId !== null && !target) throw new ApiError(400, `Item ${data.item_id} is not part of indent ${indent.indent_number}`);
      if (target?.approval_status) throw new ApiError(409, `Item "${target.product_name}" already has a decision (${target.approval_status})`);

      if (approved && selected!.item_id !== null && selected!.item_id !== itemId) throw new ApiError(400, 'This quote belongs to a different item');

      const now = new Date();
      const actor = actorOf(data, user);
      const status = approved ? 'Approved' : 'Rejected';
      const decided = { approval_status: status, approved_rate: approved ? Number(data.approved_rate) : null, approved_vendor_name: approved ? selected!.vendor_name : null };
      if (target) await tx.pMSIndentItem.update({ where: { id: target.id }, data: decided });
      else await tx.pMSIndentItem.updateMany({ where: { indent_id: id, indent_status: 'Approved', approval_status: null }, data: decided });

      const left = await tx.pMSIndentItem.count({ where: { indent_id: id, indent_status: 'Approved', approval_status: null } });
      const anyApproved = (await tx.pMSIndentItem.count({ where: { indent_id: id, approval_status: 'Approved' } })) > 0;
      await tx.pMSIndent.update({
        where: { id },
        data: {
          ...(left === 0 ? { stage: anyApproved ? 'ManagementApproved' : 'Rejected' } : {}),
          ...(approved ? { selected_vendor_id: vendorId, approved_vendor_name: selected!.vendor_name, approved_rate: Number(data.approved_rate) } : {}),
          technical_approved_at: now,
          technical_approved_by: actor,
          technical_approval_remarks: data.remarks || null,
          management_approved_at: now,
          management_approved_by: actor,
          management_approval_remarks: data.remarks || null,
          po_required: anyApproved,
        },
      });
      return this.getIndentDTO(tx, id);
    });
  }

  async deleteIndent(idParam: any) {
    const id = parseId(idParam);
    const indent = await prisma.pMSIndent.findUnique({ where: { id }, include: { pos: { select: { po_number: true } } } });
    if (!indent) throw new ApiError(404, `Indent not found: ${id}`);
    if (indent.pos.length) {
      throw new ApiError(409, `Indent ${indent.indent_number} has PO ${indent.pos.map((p) => p.po_number).join(', ')} and cannot be deleted`);
    }
    await prisma.pMSIndent.delete({ where: { id } });
  }

  // --- Purchase orders ---
  async listPOs(query: any) {
    const where: Prisma.PMSPOWhereInput = {};
    if (query?.project_id) where.project_id = BigInt(query.project_id);
    if (query?.indent_id) where.indent_id = parseId(query.indent_id, 'indent_id');
    const pos = await prisma.pMSPO.findMany({ where, include: { items: { orderBy: { id: 'asc' } } }, orderBy: { created_at: 'desc' } });
    return pos.map(toPODTO);
  }

  async getPO(idParam: any) {
    const po = await prisma.pMSPO.findUnique({ where: { id: parseId(idParam) }, include: { items: { orderBy: { id: 'asc' } } } });
    if (!po) throw new ApiError(404, `PO not found: ${idParam}`);
    return toPODTO(po);
  }

  // Same numbering as the Create PO page: "<FY>/<NN>", revisions "<FY>/<NN>-<RR>"
  private async nextPoNumber(tx: Prisma.TransactionClient, docType = 'PO'): Promise<string> {
    const prefix = `${docType === 'WO' ? 'WO/' : ''}${financialYear()}/`;
    const rows = await tx.pMSPO.findMany({ where: { po_number: { startsWith: prefix } }, select: { po_number: true } });
    const max = rows.reduce((m, r) => Math.max(m, parseInt(r.po_number.slice(prefix.length).split('-')[0], 10) || 0), 0);
    return `${prefix}${String(max + 1).padStart(2, '0')}`;
  }

  async createPO(data: any) {
    const lineItems = Array.isArray(data?.line_items) ? data.line_items : [];
    if (!String(data?.vendor_name || '').trim()) throw new ApiError(400, 'vendor_name is required');
    if (lineItems.length === 0) throw new ApiError(400, 'At least one line item is required');
    lineItems.forEach((it: any, i: number) => {
      if (!String(it?.product_name || '').trim()) throw new ApiError(400, `Line ${i + 1}: product_name is required`);
      if (!(Number(it.quantity) > 0)) throw new ApiError(400, `Line ${i + 1}: quantity must be greater than 0`);
    });

    try {
      return await prisma.$transaction(async (tx) => {
        // When the PO comes from an indent, the indent decides the project. A revision may reuse an indent that already has a PO.
        const indentId = data.indent_id ? parseId(data.indent_id, 'indent_id') : null;
        const isWO = data.doc_type === 'WO';
        // A work order can be raised while the indent's other (product) items are still in vendor / approval stages
        const itemIds: number[] = lineItems.map((it: any) => Number(it.indent_item_id)).filter((n: number) => Number.isInteger(n) && n > 0);
        const poItems = itemIds.length ? await tx.pMSIndentItem.findMany({ where: { id: { in: itemIds } } }) : [];
        const indentIds = [...new Set([...(indentId ? [indentId] : []), ...poItems.map((it) => it.indent_id)])];
        const indents: Awaited<ReturnType<PMSProcurementService['loadIndent']>>[] = [];
        for (const i of indentIds) {
          const loaded = await this.loadIndent(tx, i, ['IndentApproved', 'VendorRated', 'ManagementApproved', 'POCreated'], isWO ? 'Create Work Order' : 'Create PO');
          // before the whole indent is through approval, only individually approved items may be ordered
          if (!isWO && ['IndentApproved', 'VendorRated'].includes(loaded.stage) && !poItems.some((it) => it.indent_id === i && it.approval_status === 'Approved')) {
            throw new ApiError(409, `Indent ${loaded.indent_number} has no approved item in this PO`);
          }
          indents.push(loaded);
        }
        if (new Set(indents.map((i) => String(i.project_id))).size > 1) throw new ApiError(400, 'One PO cannot cover indents of different projects');
        if (!isWO && poItems.some((it) => it.approval_status && it.approval_status !== 'Approved')) throw new ApiError(409, 'PO has an item that is not approved');
        const indent = indents.find((i) => i.id === indentId) ?? indents[0] ?? null;

        const projectId = indent ? indent.project_id : data.project_id ? BigInt(data.project_id) : null;
        if (!projectId) throw new ApiError(400, 'project_id is required when the PO has no indent');
        const project = await tx.pMSProject.findUnique({ where: { id: projectId } });
        if (!project) throw new ApiError(404, `Project not found: ${projectId}`);

        const indentNumber = indents.length ? indents.map((i) => i.indent_number).join(', ') : String(data.indent_number || '');

        const po = await tx.pMSPO.create({
          data: {
            po_number: String(data.po_number || '').trim() || (await this.nextPoNumber(tx, isWO ? 'WO' : 'PO')),
            doc_type: isWO ? 'WO' : 'PO',
            po_date: parseDate(data.po_date) ?? new Date(),
            indent_id: indent?.id ?? null,
            indent_number: indentNumber,
            project_id: projectId,
            project_name: project.project_name,
            vendor_name: String(data.vendor_name).trim(),
            vendor_address: data.vendor_address || null,
            vendor_gstin: data.vendor_gstin || null,
            vendor_email: data.vendor_email || null,
            enquiry_no: data.enquiry_no || null,
            enquiry_date: parseDate(data.enquiry_date),
            delivery_date: parseDate(data.delivery_date),
            delivery_days: data.delivery_days ? Number(data.delivery_days) : null,
            delivery_type: data.delivery_type || null,
            destination_address: data.destination_address || null,
            site_engineer_name: data.site_engineer_name || null,
            site_engineer_phone: data.site_engineer_phone || null,
            site_engineer_email: data.site_engineer_email || null,
            site_engineer_name_2: data.site_engineer_name_2 || null,
            site_engineer_phone_2: data.site_engineer_phone_2 || null,
            site_engineer_email_2: data.site_engineer_email_2 || null,
            contractor_name: data.contractor_name || null,
            contractor_phone: data.contractor_phone || null,
            contractor_email: data.contractor_email || null,
            sub_contractor_name: data.sub_contractor_name || null,
            sub_contractor_phone: data.sub_contractor_phone || null,
            sub_contractor_email: data.sub_contractor_email || null,
            sub_total: Number(data.sub_total) || 0,
            gst_amount: Number(data.gst_amount) || 0,
            freight_charges: Math.max(Number(data.freight_charges) || 0, 0),
            grand_total: Number(data.grand_total) || 0,
            terms: Array.isArray(data.terms) ? data.terms : [],
            remarks: data.remarks || null,
            status: 'Issued',
            items: {
              create: lineItems.map((it: any) => {
                const qty = Number(it.quantity);
                const rate = Number(it.rate) || 0;
                const gst = Number(it.gst_percent) || 0;
                const disc = Number(it.discount_percent) || 0;
                const base = qty * rate * (1 - disc / 100);
                return {
                  indent_number: it.indent_number || indentNumber,
                  quotation_number: it.quotation_number || null,
                  product_name: String(it.product_name).trim(),
                  quantity: qty,
                  uom: it.uom || 'Nos',
                  rate,
                  gst_percent: gst,
                  discount_percent: disc,
                  amount: it.amount !== undefined && it.amount !== null ? Number(it.amount) : base + (base * gst) / 100,
                  payment_terms: it.payment_terms || null,
                };
              }),
            },
          },
          include: { items: { orderBy: { id: 'asc' } } },
        });

        for (const ind of indents) {
          // Mark the indent items this PO covers; the indent is only "POCreated" once every approved item has a PO
          await tx.pMSIndentItem.updateMany({
            // A work order covers exactly the items on it, even if they have no rate approval yet (own-fleet / not-yet-approved equipment);
            // a PO only covers items already approved
            where: isWO && itemIds.length
              ? { indent_id: ind.id, indent_status: 'Approved', po_number: null, id: { in: itemIds } }
              : { indent_id: ind.id, approval_status: 'Approved', po_number: null, ...(itemIds.length ? { id: { in: itemIds } } : {}) },
            data: { po_number: po.po_number },
          });
          const waiting = await tx.pMSIndentItem.count({ where: { indent_id: ind.id, approval_status: 'Approved', po_number: null } });
          const undecided = await tx.pMSIndentItem.count({ where: { indent_id: ind.id, indent_status: 'Approved', approval_status: null } });
          if (waiting === 0 && undecided === 0) await tx.pMSIndent.update({ where: { id: ind.id }, data: { stage: 'POCreated', po_required: false } });
          else if (ind.stage === 'ManagementApproved') await tx.pMSIndent.update({ where: { id: ind.id }, data: { po_required: true } });
        }

        if (indent) {
          // Work order: put the chosen fleet assets on this project
          if (isWO) {
            const linked = await tx.pMSIndentItem.findMany({ where: { po_number: po.po_number, machine_id: { not: null } } });
            for (const it of linked) {
              const m = await tx.machine.findUnique({ where: { id: it.machine_id! }, select: { specifications: true } });
              const specs = m?.specifications && typeof m.specifications === 'object' && !Array.isArray(m.specifications) ? (m.specifications as any) : {};
              await tx.machine.update({
                where: { id: it.machine_id! },
                data: { location: indent.project_name, specifications: { ...specs, 'PMS Project': indent.project_name, 'PMS Work Order': po.po_number, 'PMS Indent Item': it.id } },
              });
            }
          }
        }
        // Revision ("<base>-NN"): indent items of the earlier revisions now belong to this one
        const revMatch = po.po_number.match(/^(.*\/\d+)-(\d+)$/);
        if (revMatch) {
          const basePo = revMatch[1];
          const family = await tx.pMSPO.findMany({ where: { po_number: { startsWith: basePo } }, select: { po_number: true } });
          const earlier = family
            .map((r) => r.po_number)
            .filter((n) => n !== po.po_number && (n === basePo || new RegExp(`^${basePo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-\\d+$`).test(n)));
          if (earlier.length) {
            await tx.pMSIndentItem.updateMany({ where: { po_number: { in: earlier } }, data: { po_number: po.po_number } });
          }
        }
        return toPODTO(po);
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ApiError(409, `PO number ${data.po_number} already exists`);
      }
      throw err;
    }
  }

  // Edit an issued PO/contract in place: header fields + full replacement of line items
  async updatePO(idParam: any, data: any) {
    const id = parseId(idParam);
    const lineItems = Array.isArray(data?.line_items) ? data.line_items : [];
    if (!String(data?.vendor_name || '').trim()) throw new ApiError(400, 'vendor_name is required');
    if (lineItems.length === 0) throw new ApiError(400, 'At least one line item is required');
    lineItems.forEach((it: any, i: number) => {
      if (!String(it?.product_name || '').trim()) throw new ApiError(400, `Line ${i + 1}: product_name is required`);
      if (!(Number(it.quantity) > 0)) throw new ApiError(400, `Line ${i + 1}: quantity must be greater than 0`);
    });
    const existing = await prisma.pMSPO.findUnique({ where: { id } });
    if (!existing) throw new ApiError(404, `PO not found: ${idParam}`);
    const s = (v: any) => (v ? String(v) : null);
    const po = await prisma.$transaction(async (tx) => {
      await tx.pMSPOItem.deleteMany({ where: { po_id: id } });
      return tx.pMSPO.update({
        where: { id },
        data: {
          vendor_name: String(data.vendor_name).trim(),
          vendor_address: s(data.vendor_address),
          vendor_gstin: s(data.vendor_gstin),
          vendor_email: s(data.vendor_email),
          delivery_date: parseDate(data.delivery_date),
          destination_address: s(data.destination_address),
          site_engineer_name: s(data.site_engineer_name),
          site_engineer_phone: s(data.site_engineer_phone),
          site_engineer_email: s(data.site_engineer_email),
          contractor_name: s(data.contractor_name),
          contractor_phone: s(data.contractor_phone),
          contractor_email: s(data.contractor_email),
          sub_contractor_name: s(data.sub_contractor_name),
          sub_contractor_phone: s(data.sub_contractor_phone),
          sub_contractor_email: s(data.sub_contractor_email),
          sub_total: Number(data.sub_total) || 0,
          gst_amount: Number(data.gst_amount) || 0,
          freight_charges: Math.max(Number(data.freight_charges) || 0, 0),
          grand_total: Number(data.grand_total) || 0,
          terms: Array.isArray(data.terms) ? data.terms : [],
          remarks: s(data.remarks),
          items: {
            create: lineItems.map((it: any) => {
              const qty = Number(it.quantity);
              const rate = Number(it.rate) || 0;
              const gst = Number(it.gst_percent) || 0;
              const disc = Number(it.discount_percent) || 0;
              const base = qty * rate * (1 - disc / 100);
              return {
                indent_number: it.indent_number || existing.indent_number || '',
                quotation_number: it.quotation_number || null,
                product_name: String(it.product_name).trim(),
                quantity: qty,
                uom: it.uom || 'Nos',
                rate,
                gst_percent: gst,
                discount_percent: disc,
                amount: it.amount !== undefined && it.amount !== null ? Number(it.amount) : base + (base * gst) / 100,
                payment_terms: it.payment_terms || null,
              };
            }),
          },
        },
        include: { items: { orderBy: { id: 'asc' } } },
      });
    });
    return toPODTO(po);
  }
}

export const pmsProcurementService = new PMSProcurementService();
