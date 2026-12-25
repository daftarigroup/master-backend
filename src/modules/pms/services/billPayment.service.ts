import { prisma } from '../../../database/prisma';
import { ApiError } from '../../../utils/ApiError';
import { pmsRepository } from '../repositories/project.repository';

const r2 = (v: number) => Math.round(v * 100) / 100;
const inr = (v: number) => `Rs ${v.toLocaleString('en-IN')}`;
type BillType = 'SUBCON' | 'EQUIPMENT';

class BillPaymentService {
  private type(v: any): BillType {
    if (v !== 'SUBCON' && v !== 'EQUIPMENT') throw new ApiError(400, 'bill_type must be SUBCON or EQUIPMENT');
    return v;
  }

  /** The stored bill: its database id and the amount that has to be paid. A sub bill may be addressed by its browser id. */
  private async bill(type: BillType, ref: string) {
    if (type === 'EQUIPMENT') {
      const b = /^\d+$/.test(ref) ? await prisma.pMSEquipmentBill.findUnique({ where: { id: Number(ref) } }) : null;
      if (!b) throw new ApiError(404, 'Equipment bill not found');
      return { ref: String(b.id), total: Number(b.total_amount) };
    }
    const b = await pmsRepository.findRMBill(ref);
    if (!b) throw new ApiError(404, 'Sub contractor bill not found');
    if (b.bill_type !== 'Actual' || b.status !== 'billed') throw new ApiError(409, 'Calculate and certify this bill before paying it');
    return { ref: b.id.toString(), total: Number(b.total_amount ?? 0) };
  }

  async paid(type: BillType, ref: string, db: any = prisma): Promise<number> {
    const s = await db.pMSBillPayment.aggregate({ where: { bill_type: type, bill_ref: ref, cancelled_at: null }, _sum: { amount: true } });
    return r2(Number(s._sum.amount ?? 0));
  }

  private out(p: any) {
    return { ...p, percent: Number(p.percent), amount: Number(p.amount) };
  }

  /** Every payment of one bill type; sub bills also carry the browser id the screen knows them by. */
  async list(billType: any) {
    const type = this.type(billType);
    const rows = await prisma.pMSBillPayment.findMany({ where: { bill_type: type }, orderBy: { id: 'asc' } });
    const uids = new Map<string, string>();
    if (type === 'SUBCON' && rows.length) {
      const bills = await prisma.pMSRMBill.findMany({
        where: { id: { in: rows.map((r) => BigInt(r.bill_ref)) } },
        select: { id: true, calculations: true },
      });
      bills.forEach((b) => {
        const uid = (b.calculations as any)?.__bill?.id;
        if (uid) uids.set(b.id.toString(), String(uid));
      });
    }
    return rows.map((r) => ({ ...this.out(r), bill_uid: uids.get(r.bill_ref) ?? null }));
  }

  async summary(q: any) {
    const type = this.type(q?.bill_type);
    const { ref, total } = await this.bill(type, String(q?.bill_ref ?? ''));
    const payments = await prisma.pMSBillPayment.findMany({ where: { bill_type: type, bill_ref: ref }, orderBy: { id: 'asc' } });
    const paid = await this.paid(type, ref);
    return { total, paid, balance: r2(Math.max(0, total - paid)), payments: payments.map((p) => this.out(p)) };
  }

  async create(body: any, user: string | null) {
    const type = this.type(body?.bill_type);
    const { ref, total } = await this.bill(type, String(body?.bill_ref ?? ''));
    const paidOn = new Date(body?.paid_on);
    if (Number.isNaN(paidOn.getTime())) throw new ApiError(400, 'Payment date is required');
    const percent = Number(body?.percent);
    if (!body?.full && !(percent > 0 && percent <= 100)) throw new ApiError(400, 'Percentage must be between 0 and 100');

    return prisma.$transaction(async (tx) => {
      // one payment at a time per bill, so two people cannot pay the same balance twice
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`billpay:${type}:${ref}`}))`;
      const balance = r2(total - (await this.paid(type, ref, tx)));
      if (balance <= 0) throw new ApiError(409, 'This bill is already fully paid');
      let amount = body.full ? balance : r2((total * percent) / 100);
      if (Math.abs(balance - amount) < 1) amount = balance; // no paise left over from rounding
      if (amount <= 0) throw new ApiError(400, 'Payment amount must be greater than zero');
      if (amount > balance) throw new ApiError(400, `Only ${inr(balance)} is left to pay on this bill`);
      const row = await tx.pMSBillPayment.create({
        data: {
          bill_type: type,
          bill_ref: ref,
          percent: r2((amount * 100) / total),
          amount,
          paid_on: paidOn,
          mode: body.mode ? String(body.mode) : null,
          reference: body.reference ? String(body.reference) : null,
          remarks: body.remarks ? String(body.remarks) : null,
          created_by: user,
        },
      });
      return this.out(row);
    });
  }

  /** A wrong entry is cancelled, never deleted. */
  async cancel(idParam: any, user: string | null) {
    const id = Number(idParam);
    const row = Number.isInteger(id) && id > 0 ? await prisma.pMSBillPayment.findUnique({ where: { id } }) : null;
    if (!row) throw new ApiError(404, 'Payment not found');
    if (row.cancelled_at) throw new ApiError(409, 'This payment is already cancelled');
    return this.out(await prisma.pMSBillPayment.update({ where: { id }, data: { cancelled_at: new Date(), cancelled_by: user } }));
  }
}

export const billPaymentService = new BillPaymentService();
