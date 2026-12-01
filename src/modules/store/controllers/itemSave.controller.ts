import { Request, Response } from 'express';
import { prisma } from '../../../database/prisma';
import { asyncHandler } from '../../../utils/asyncHandler';
import { ApiError } from '../../../utils/ApiError';
import { limitedFirmIds } from '../../../middleware/pageAccess';
import { ItemSaveService } from '../services/itemSave.service';
import { invalidateTableCache } from './generic.controller';

const toId = (v: unknown): bigint | null => {
  if (v === null || v === undefined || v === '') return null;
  if (!/^\d+$/.test(String(v))) throw new ApiError(400, 'Invalid id');
  return BigInt(String(v));
};

export class ItemSaveController {
  // POST /api/store/items/save
  save = asyncHandler(async (req: Request, res: Response) => {
    const b = req.body ?? {};
    const itemId = toId(b.itemId);
    const firmIds = (Array.isArray(b.firmIds) ? b.firmIds : []).map(toId).filter((f: bigint | null): f is bigint => f !== null);

    const permitted = limitedFirmIds(req as any);
    if (permitted) {
      const stored = itemId ? await prisma.item.findUnique({ where: { id: itemId }, select: { firm_id: true } }) : null;
      const wanted = [...firmIds, ...(stored?.firm_id ? [stored.firm_id] : [])];
      if (firmIds.length === 0 || wanted.some((f) => !permitted.includes(f))) {
        throw new ApiError(403, 'Forbidden: this project is not assigned to you');
      }
    }

    const data = await prisma.$transaction(
      (tx) =>
        ItemSaveService.save(tx, {
          itemId,
          firmIds,
          itemName: String(b.itemName ?? ''),
          groupHead: String(b.groupHead ?? ''),
          uom: String(b.uom ?? ''),
          regularPayCondition: b.regularPayCondition ?? null,
          thirdPartyPayCondition: b.thirdPartyPayCondition ?? null,
        }),
      { timeout: 30000 },
    );

    for (const t of ['item', 'group_head', 'uom', 'inventory', 'indent', 'issue', 'store_in', 'store_in_direct', 'po_master', 'stock_transfers']) {
      invalidateTableCache(t);
    }
    res.json({ success: true, data });
  });
}
