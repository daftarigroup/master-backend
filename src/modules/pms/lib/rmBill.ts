// RM / RA bills: the browser keeps its own string id and many fields that have no column of their own.
// The full browser bill is kept inside the existing `calculations` JSON column under __bill, so it
// round-trips without loss and can be found again by the browser id. No schema change needed.
export const BILL_KEY = '__bill';

export function wrapBill(data: any, previousCalculations?: any): any {
  const base = previousCalculations && typeof previousCalculations === 'object' ? previousCalculations[BILL_KEY] || {} : {};
  return { [BILL_KEY]: { ...base, ...data } };
}

export function unwrapBill(row: any): any | null {
  const b = row?.calculations && typeof row.calculations === 'object' ? row.calculations[BILL_KEY] : null;
  return b ? { ...b, serverId: String(row.id) } : null;
}

/** Decimal column only takes numbers: '' / junk becomes null. */
export function toAmount(v: any): number | null {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
