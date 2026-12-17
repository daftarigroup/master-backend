import { Prisma } from '@prisma/client';
import { ApiError } from '../../../utils/ApiError';
import { normalizeItemName as norm } from './itemRef.service';
import { StockService } from './stock.service';

// Master Registry item save (add and edit), one transaction.
// - The master list on screen is one row per NAME across projects, so an edit applies to every selected project.
// - The master shows ONE group head per name, so on edit every copy of the name in a project (whatever group head it carries)
//   is brought to the edited group head, and so are that project's transaction rows and inventory. Otherwise a stray copy
//   under another group head keeps showing its old group head in Inventory / Indent / Issue.
// - Existing copies are not merged or deleted, and an item never moves to another project.
type Db = Prisma.TransactionClient;

export interface ItemSaveInput {
  itemId?: bigint | null; // the record being edited; empty = add
  firmIds: bigint[];
  itemName: string;
  groupHead: string;
  uom: string;
  regularPayCondition?: string | null;
  thirdPartyPayCondition?: string | null;
}

const include = { group_head: true, uom: true } as const;

/** The project's own group head / UOM with this name; otherwise any with the name; otherwise a new one for the project. */
async function lookupId(db: Db, kind: 'group_head' | 'uom', name: string, firmId: bigint | null): Promise<bigint | null> {
  if (!norm(name)) return null;
  const model: any = kind === 'group_head' ? db.groupHead : db.uom;
  const all: any[] = await model.findMany({ orderBy: { id: 'asc' } });
  const same = all.filter((r) => norm(r.name) === norm(name));
  const hit = same.find((r) => r.firm_id === firmId) ?? same.find((r) => r.firm_id === null) ?? same[0];
  if (hit) return hit.id;
  const firm = firmId === null ? null : await db.firm.findUnique({ where: { id: firmId } });
  const made = await model.create({ data: { name: name.trim(), firm_id: firmId, firm_name: firm?.firm_name ?? null } });
  return made.id;
}

/** [table, name column, firm columns, has group_head] */
const TX_TABLES: Array<[string, string, string[], boolean]> = [
  ['indent', 'product_name', ['firm_id'], true],
  ['issue', 'product_name', ['firm_id'], true],
  ['inventory', 'item_name', ['firm_id'], true],
  ['store_in', 'product_name', ['firm_id'], false],
  ['store_in_direct', 'product_name', ['firm_id'], false],
  ['po_master', 'product', ['firm_id'], false],
  ['stock_transfers', 'product_name', ['from_firm_id', 'to_firm_id'], true],
];

/**
 * Rows of one project that belong to the updated item: linked to it by item_id, or unlinked rows with the old name when no other
 * item of the project still carries that name.
 */
async function renameRows(db: Db, firmId: bigint, ids: bigint[], oldName: string, newName: string, newGroupHead: string | null) {
  const others = await db.item.findMany({ where: { firm_id: firmId, id: { notIn: ids } }, select: { item_name: true } });
  const unlinkedToo = !others.some((o) => norm(o.item_name) === norm(oldName));
  for (const [table, col, firmCols, hasGroupHead] of TX_TABLES) {
    const params: unknown[] = [newName, String(firmId), ids.map(String), norm(oldName), unlinkedToo];
    let set = `"${col}" = $1`;
    if (hasGroupHead && newGroupHead) {
      params.push(newGroupHead);
      set += `, group_head = $${params.length}`;
    }
    const firm = firmCols.map((c) => `"${c}" = $2::bigint`).join(' OR ');
    await db.$executeRawUnsafe(
      `UPDATE "${table}" SET ${set}
       WHERE (${firm}) AND lower(btrim(regexp_replace("${col}", '[[:space:]]+', ' ', 'g'))) = $4
         AND (item_id = ANY($3::bigint[]) OR (item_id IS NULL AND $5::boolean))`,
      ...params,
    );
    // link the rows that were unlinked
    await db.$executeRawUnsafe(
      `UPDATE "${table}" SET item_id = $3::bigint
       WHERE (${firmCols[0] === 'firm_id' ? 'firm_id' : 'from_firm_id'} = $1::bigint) AND "${col}" = $2 AND item_id IS NULL`,
      String(firmId), newName, String(ids.reduce((a, b) => (b < a ? b : a))),
    );
  }
}

export class ItemSaveService {
  static async save(db: Db, input: ItemSaveInput) {
    const itemName = String(input.itemName ?? '').replace(/\s+/g, ' ').trim();
    if (!itemName) throw new ApiError(400, 'Item name is required');

    const base = input.itemId ? await db.item.findUnique({ where: { id: input.itemId }, include }) : null;
    if (input.itemId && !base) throw new ApiError(404, 'Item not found');
    const oldName = base?.item_name ?? itemName;
    const oldGh = norm(base ? base.group_head?.name : input.groupHead);
    const nameChanged = !!base && norm(oldName) !== norm(itemName);
    const ghChanged = !!base && oldGh !== norm(input.groupHead);
    const uomChanged = !!base && norm(base.uom?.name) !== norm(input.uom);
    let textChanged = !!base && (oldName !== itemName || ghChanged);

    // the record being edited is always part of its own project's update
    const firmIds: Array<bigint | null> = [...new Set([...input.firmIds, ...(base ? [base.firm_id] : [])])];
    if (firmIds.length === 0) firmIds.push(null);

    const result = { created: 0, updated: 0, skipped: 0 };
    for (const firmId of firmIds) {
      const items = await db.item.findMany({ where: { firm_id: firmId }, include });
      // every copy of the name in this project, any group head (the master edits them as one item)
      const matches = base ? items.filter((i) => norm(i.item_name) === norm(oldName)) : [];
      const ghDiffers = matches.some((m) => norm(m.group_head?.name) !== norm(input.groupHead));
      const uomDiffers = matches.some((m) => norm(m.uom?.name) !== norm(input.uom));
      const target = items.filter((i) => norm(i.item_name) === norm(itemName) && norm(i.group_head?.name) === norm(input.groupHead));

      if (matches.length > 0) {
        if ((nameChanged || ghChanged) && target.some((t) => !matches.some((m) => m.id === t.id))) {
          throw new ApiError(409, `'${itemName}' already exists under this group head in the project. Renaming would merge their stock.`);
        }
        const data: Prisma.ItemUncheckedUpdateInput = {
          item_name: itemName,
          regular_pay_condition: input.regularPayCondition,
          third_party_pay_condition: input.thirdPartyPayCondition,
        };
        // untouched group head / UOM links stay exactly as they are
        if (ghChanged || ghDiffers) data.group_head_id = await lookupId(db, 'group_head', input.groupHead, firmId);
        if (uomChanged || uomDiffers) data.uom_id = await lookupId(db, 'uom', input.uom, firmId);
        const ids = matches.map((m) => m.id);
        await db.item.updateMany({ where: { id: { in: ids } }, data });
        result.updated += ids.length;
        if (ghDiffers) textChanged = true;
        if ((textChanged || ghDiffers) && firmId !== null) await renameRows(db, firmId, ids, oldName, itemName, input.groupHead.trim() || null);
      } else if (target.length > 0 || (base && items.some((i) => norm(i.item_name) === norm(oldName) || norm(i.item_name) === norm(itemName)))) {
        // already there (on edit: also under another group head, which may be a different item on purpose)
        result.skipped += 1;
      } else {
        await db.item.create({
          data: {
            item_name: itemName,
            firm_id: firmId,
            group_head_id: await lookupId(db, 'group_head', input.groupHead, firmId),
            uom_id: await lookupId(db, 'uom', input.uom, firmId),
            regular_pay_condition: input.regularPayCondition,
            third_party_pay_condition: input.thirdPartyPayCondition,
          },
        });
        result.created += 1;
      }
    }

    if (textChanged) {
      await StockService.syncInventory(db, oldName);
      if (nameChanged) await StockService.syncInventory(db, itemName);
    }
    return result;
  }
}
