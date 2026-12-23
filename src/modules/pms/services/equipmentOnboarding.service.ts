import { prisma } from '../../../database/prisma';
import { ApiError } from '../../../utils/ApiError';
import { machineService } from '../../maintenance/services/machine.service';
import { EQUIPMENT_TYPE_VALUES } from '../../fleet/lib/equipment';

// Equipment ordered on a PMS PO waits here until it arrives on site and is added to the Equipment Master.
// Onboarding writes the link BOTH ways: `pms_indent_item.machine_id` (the real link, which equipment billing reads) and the
// machine's specifications (readable on the asset itself). Writing only the specifications used to leave `machine_id` null, and
// equipment billing filters on `machine_id`, so onboarded equipment never reached billing.
// A line ordered in quantity > 1 is peeled one unit at a time: each onboarded unit gets its own indent item row carrying its own
// machine_id, because a single column cannot hold several machines. The original row keeps the units still to come.
const ITEM_KEY = 'PMS Indent Item';

class EquipmentOnboardingService {
  async list() {
    const items = await prisma.pMSIndentItem.findMany({
      where: { indent_type: 'Equipment', po_number: { not: null } },
      include: { indent: { include: { pos: true } } },
      orderBy: { id: 'desc' },
    });
    // An onboarded unit is counted once even though the link is written twice: collect machine ids per item from the
    // specifications and from machine_id, then count distinct machines.
    const machines = await prisma.machine.findMany({ select: { id: true, specifications: true } });
    const done = new Map<number, Set<string>>();
    const mark = (itemId: number, machineId: string) => {
      if (!itemId) return;
      const set = done.get(itemId) ?? new Set<string>();
      set.add(machineId);
      done.set(itemId, set);
    };
    for (const m of machines) mark(Number((m.specifications as any)?.[ITEM_KEY]), m.id);
    for (const it of items) if (it.machine_id) mark(it.id, it.machine_id);

    return items.flatMap((it) => {
      const po = it.indent.pos.find((p) => p.po_number === it.po_number);
      if (po?.status === 'Cancelled') return [];
      const quantity = Math.max(1, Math.round(Number(it.quantity)));
      const onboarded = done.get(it.id)?.size ?? 0; // an asset picked from the fleet, or already onboarded, counts here
      return [{
        indent_item_id: it.id,
        equipment_name: it.product_name,
        equipment_type: it.equipment_type, // Rent / Owned, as chosen on the indent
        expected_time: it.expected_time,
        quantity,
        onboarded,
        pending: Math.max(0, quantity - onboarded),
        indent_number: it.indent.indent_number,
        po_number: it.po_number,
        po_date: po?.po_date ?? null,
        vendor_name: po?.vendor_name ?? it.approved_vendor_name ?? null,
        project_name: it.indent.project_name,
      }];
    });
  }

  async onboard(body: any, ctx: any) {
    const itemId = Number(body?.indent_item_id);
    const row = (await this.list()).find((r) => r.indent_item_id === itemId);
    if (!row) throw new ApiError(404, 'This equipment has no PO');
    if (row.pending <= 0) throw new ApiError(409, 'All units of this equipment are already onboarded');

    const text = (v: any) => String(v ?? '').trim();
    const firmId = text(body.firmId);
    const registrationNo = text(body.registrationNo);
    const reading = Number(body.openingReading);
    const onboardedOn = new Date(body.onboardedOn);
    if (!/^\d+$/.test(firmId)) throw new ApiError(400, 'Project is required');
    if (!registrationNo) throw new ApiError(400, 'Vehicle / registration number is required');
    if (text(body.openingReading) === '' || !(reading >= 0)) throw new ApiError(400, 'Meter reading is required');
    if (Number.isNaN(onboardedOn.getTime())) throw new ApiError(400, 'Onboarding date is required');
    if (!(EQUIPMENT_TYPE_VALUES as readonly string[]).includes(body.equipmentType)) throw new ApiError(400, 'Equipment type is required');
    if (!['KM', 'HOURS', 'NONE'].includes(body.readingUnit)) throw new ApiError(400, 'Meter type is required');

    const rented = row.equipment_type === 'Rent';
    const machine = await machineService.create(
      {
        name: row.equipment_name,
        ownershipType: rented ? 'RENTED' : 'OWNED',
        firmId: BigInt(firmId),
        equipmentType: body.equipmentType,
        readingUnit: body.readingUnit,
        openingReading: reading,
        registrationNo,
        serialNumber: text(body.serialNumber) || undefined,
        location: row.project_name,
        ...(rented
          ? { rentalStartAt: onboardedOn, rentalVendorName: row.vendor_name ?? undefined, hireType: body.hireType === 'WET' ? 'WET' : 'DRY' }
          : { installationDate: onboardedOn, supplier: row.vendor_name ?? undefined }),
        additionalSpecifications: [
          { name: ITEM_KEY, value: itemId },
          { name: 'PMS Project', value: row.project_name },
          { name: 'PMS PO Number', value: row.po_number },
          ...(text(body.remarks) ? [{ name: 'Onboarding Remarks', value: text(body.remarks) }] : []),
        ],
      },
      ctx
    );

    await this.linkToIndentItem(itemId, machine.id);
    return machine;
  }

  /**
   * Points the indent item at the machine just onboarded. `machine_id` holds one machine, so a line ordered in quantity > 1 is
   * peeled: one unit moves onto a row of its own carrying this machine, and the original row keeps the remaining units. The
   * machine's `PMS Indent Item` specification is re-stamped with the row it ends up on, so both links name the same row.
   */
  private async linkToIndentItem(itemId: number, machineId: string) {
    await prisma.$transaction(async (tx) => {
      const item = await tx.pMSIndentItem.findUnique({ where: { id: itemId } });
      if (!item) throw new ApiError(404, 'Indent item not found');
      if (item.machine_id === machineId) return;

      let rowId = itemId;
      const units = Math.max(1, Math.round(Number(item.quantity)));
      if (item.machine_id || units > 1) {
        // The row is taken (or still covers more units): peel this unit onto a copy of the line.
        const { id: _id, quantity: _q, machine_id: _m, ...rest } = item as any;
        const unit = await tx.pMSIndentItem.create({ data: { ...rest, quantity: 1, machine_id: machineId } });
        rowId = unit.id;
        if (units > 1) await tx.pMSIndentItem.update({ where: { id: itemId }, data: { quantity: units - 1 } });
      } else {
        await tx.pMSIndentItem.update({ where: { id: itemId }, data: { machine_id: machineId } });
      }

      if (rowId !== itemId) {
        const m = await tx.machine.findUnique({ where: { id: machineId }, select: { specifications: true } });
        const specs = m?.specifications && typeof m.specifications === 'object' && !Array.isArray(m.specifications) ? (m.specifications as any) : {};
        await tx.machine.update({ where: { id: machineId }, data: { specifications: { ...specs, [ITEM_KEY]: rowId } } });
      }
    });
  }
}

export const equipmentOnboardingService = new EquipmentOnboardingService();
