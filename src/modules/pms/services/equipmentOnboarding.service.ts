import { prisma } from '../../../database/prisma';
import { ApiError } from '../../../utils/ApiError';
import { machineService } from '../../maintenance/services/machine.service';
import { EQUIPMENT_TYPE_VALUES } from '../../fleet/lib/equipment';

// Equipment ordered on a PMS PO waits here until it arrives on site and is added to the Equipment Master.
// The link back to the PO line is kept in the machine's specifications, so no schema change is needed.
const ITEM_KEY = 'PMS Indent Item';

class EquipmentOnboardingService {
  async list() {
    const items = await prisma.pMSIndentItem.findMany({
      where: { indent_type: 'Equipment', po_number: { not: null } },
      include: { indent: { include: { pos: true } } },
      orderBy: { id: 'desc' },
    });
    const machines = await prisma.machine.findMany({ select: { specifications: true } });
    const done = new Map<number, number>();
    for (const m of machines) {
      const id = Number((m.specifications as any)?.[ITEM_KEY]);
      if (id) done.set(id, (done.get(id) ?? 0) + 1);
    }

    return items.flatMap((it) => {
      const po = it.indent.pos.find((p) => p.po_number === it.po_number);
      if (po?.status === 'Cancelled') return [];
      const quantity = Math.max(1, Math.round(Number(it.quantity)));
      const onboarded = (done.get(it.id) ?? 0) + (it.machine_id ? 1 : 0); // an asset picked from the fleet is already onboarded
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
    return machineService.create(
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
  }
}

export const equipmentOnboardingService = new EquipmentOnboardingService();
