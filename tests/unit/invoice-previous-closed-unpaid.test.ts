import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { Prisma } from '../../src/generated/prisma/client.js';
import { InvoiceStatus } from '../../src/generated/prisma/enums.js';
import { lockInvoiceForSelection, resolveInvoiceForCharge } from '../../src/modules/credit-cards/domain/invoice-cycle.js';

const TZ = 'America/Sao_Paulo';
interface Row {
  id: string;
  periodStart: string;
  periodEnd: string;
  dueDate: string;
  status: InvoiceStatus;
  closedAt: string | null;
  currency: string;
  totalAmount: Prisma.Decimal;
  payments: Array<{ amount: Prisma.Decimal }>;
}

function invoice(id: string, periodStart: string, periodEnd: string, dueDate: string, status: InvoiceStatus, total: string, paid?: string, currency = 'BRL'): Row {
  return {
    id, periodStart, periodEnd, dueDate, status, closedAt: null, currency,
    totalAmount: new Prisma.Decimal(total),
    payments: paid === undefined ? [] : [{ amount: new Prisma.Decimal(paid) }],
  };
}

type ResolveInput = Parameters<typeof resolveInvoiceForCharge>[1];
type FakeTx = {
  $executeRaw: Mock;
  creditCardInvoice: Record<'findUnique' | 'findMany' | 'updateMany' | 'update' | 'upsert' | 'create', Mock>;
};

/** Purchase of R$ 4,00 on 19 Nov 2026 with closing day 29 and due day 5, as on 3 Dec 2026. */
function purchaseInput(): ResolveInput {
  return {
    householdId: 'household',
    cardAccountId: 'card',
    currency: 'BRL' as const,
    closingDay: 29,
    dueDay: 5,
    occurredAt: new Date('2026-11-19T15:00:00.000Z'),
    timeZone: TZ,
    amount: new Prisma.Decimal('4.00'),
    transactionType: 'EXPENSE' as const,
  };
}

function fakeTx(rows: Row[]): FakeTx {
  const dayOf = (value: Date): string => value.toISOString().slice(0, 10);
  const byPeriod = (periodStart: Date): Row | null => rows.find((row) => row.periodStart === dayOf(periodStart)) ?? null;
  const insert = (data: { periodStart: Date; periodEnd: Date; dueDate: Date; status: InvoiceStatus; closedAt?: Date | null; currency: string; totalAmount: Prisma.Decimal }): { id: string } => {
    const row: Row = {
      id: `created-${rows.length + 1}`, periodStart: dayOf(data.periodStart), periodEnd: dayOf(data.periodEnd),
      dueDate: dayOf(data.dueDate), status: data.status, closedAt: data.closedAt?.toISOString() ?? null,
      currency: data.currency, totalAmount: data.totalAmount, payments: [],
    };
    rows.push(row);
    return { id: row.id };
  };
  return {
    $executeRaw: vi.fn(async () => 1),
    creditCardInvoice: {
      findUnique: vi.fn(async ({ where }: { where: { cardAccountId_periodStart: { periodStart: Date } } }) => {
        const row = byPeriod(where.cardAccountId_periodStart.periodStart);
        return row ? {
          ...row,
          periodStart: new Date(`${row.periodStart}T00:00:00.000Z`),
          periodEnd: new Date(`${row.periodEnd}T00:00:00.000Z`),
          dueDate: new Date(`${row.dueDate}T00:00:00.000Z`),
        } : null;
      }),
      findMany: vi.fn(async ({ where }: { where: { status: InvoiceStatus; periodStart: { lt: Date } } }) =>
        rows
          .filter((row) => row.status === where.status && row.periodStart < dayOf(where.periodStart.lt))
          .sort((a, b) => (a.periodStart < b.periodStart ? 1 : -1))
          .map((row) => ({ ...row }))),
      updateMany: vi.fn(async () => ({ count: 0 })),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: { totalAmount: { increment: Prisma.Decimal } } }) => {
        const row = rows.find((item) => item.id === where.id)!;
        row.totalAmount = row.totalAmount.add(data.totalAmount.increment);
        return { ...row };
      }),
      upsert: vi.fn(async ({ where, create, update }: {
        where: { cardAccountId_periodStart: { periodStart: Date } };
        create: { periodStart: Date; periodEnd: Date; dueDate: Date; status: InvoiceStatus; currency: string; totalAmount: Prisma.Decimal };
        update: { totalAmount: { increment: Prisma.Decimal } };
      }) => {
        const existing = byPeriod(where.cardAccountId_periodStart.periodStart);
        if (existing) {
          existing.totalAmount = existing.totalAmount.add(update.totalAmount.increment);
          return { id: existing.id };
        }
        return insert(create);
      }),
      create: vi.fn(async ({ data }: { data: Parameters<typeof insert>[0] }) => insert(data)),
    },
  };
}

function baseRows(): Row[] {
  return [
    invoice('inv-sep', '2026-09-29', '2026-10-29', '2026-11-05', InvoiceStatus.PAID, '60.00', '60.00'),
    invoice('inv-oct', '2026-10-29', '2026-11-29', '2026-12-05', InvoiceStatus.CLOSED, '987.19'),
  ];
}

describe('CURRENT and PREVIOUS on 3 Dec for a 19 Nov purchase (closing 29, due 5)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T15:00:00.000Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('PREVIOUS picks the closed unpaid invoice that closed on 29 Nov and does not create or touch others', async () => {
    const rows = baseRows();
    const tx = fakeTx(rows);

    const id = await resolveInvoiceForCharge(tx as never, purchaseInput(), { invoiceCycle: 'PREVIOUS' });

    expect(id).toBe('inv-oct');
    expect(rows.find((row) => row.id === 'inv-oct')!.totalAmount.toFixed(2)).toBe('991.19');
    expect(rows.find((row) => row.id === 'inv-sep')!.totalAmount.toFixed(2)).toBe('60.00');
    expect(rows).toHaveLength(2);
    expect(tx.creditCardInvoice.create).not.toHaveBeenCalled();
    expect(tx.creditCardInvoice.upsert).not.toHaveBeenCalled();
  });

  it('PREVIOUS creates a missing ended cycle as CLOSED with closedAt now', async () => {
    const rows = [
      invoice('inv-sep', '2026-09-29', '2026-10-29', '2026-11-05', InvoiceStatus.PAID, '60.00', '60.00'),
    ];
    const tx = fakeTx(rows);

    const id = await resolveInvoiceForCharge(tx as never, purchaseInput(), { invoiceCycle: 'PREVIOUS' });

    expect(id).toBe('created-2');
    expect(rows.find((row) => row.id === id)).toMatchObject({
      periodStart: '2026-10-29', periodEnd: '2026-11-29', dueDate: '2026-12-05',
      status: InvoiceStatus.CLOSED, closedAt: '2026-12-03T15:00:00.000Z', currency: 'BRL',
    });
    expect(rows.find((row) => row.id === id)!.totalAmount.toFixed(2)).toBe('4.00');
    expect(rows).toHaveLength(2);
    expect(tx.creditCardInvoice.create).toHaveBeenCalledTimes(1);
  });

  it('PREVIOUS compares period end against local date in request timeZone', async () => {
    vi.setSystemTime(new Date('2026-12-02T14:00:00.000Z'));
    const input = { ...purchaseInput(), closingDay: 3, timeZone: 'Pacific/Kiritimati' };
    const rows: Row[] = [];
    const tx = fakeTx(rows);

    const id = await resolveInvoiceForCharge(tx as never, input, { invoiceCycle: 'PREVIOUS' });

    expect(rows.find((row) => row.id === id)).toMatchObject({
      periodStart: '2026-11-03', periodEnd: '2026-12-03',
      status: InvoiceStatus.CLOSED, closedAt: '2026-12-02T14:00:00.000Z',
    });
  });

  it('PREVIOUS reuses its newly created invoice and increments total on the next charge', async () => {
    const rows: Row[] = [];
    const tx = fakeTx(rows);

    const firstId = await resolveInvoiceForCharge(tx as never, purchaseInput(), { invoiceCycle: 'PREVIOUS' });
    const secondId = await resolveInvoiceForCharge(tx as never, purchaseInput(), { invoiceCycle: 'PREVIOUS' });

    expect(secondId).toBe(firstId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.totalAmount.toFixed(2)).toBe('8.00');
    expect(tx.creditCardInvoice.create).toHaveBeenCalledTimes(1);
  });

  it('PREVIOUS never falls back to an older invoice when the selected cycle is PAID', async () => {
    const rows = [
      invoice('inv-aug', '2026-08-29', '2026-09-29', '2026-10-05', InvoiceStatus.CLOSED, '50.00'),
      invoice('inv-oct', '2026-10-29', '2026-11-29', '2026-12-05', InvoiceStatus.PAID, '987.19', '987.19'),
    ];

    await expect(resolveInvoiceForCharge(fakeTx(rows) as never, purchaseInput(), { invoiceCycle: 'PREVIOUS' }))
      .rejects.toMatchObject({ code: 'INVOICE_PAID', message: expect.stringContaining('2026-10-29') });
  });

  it.each([InvoiceStatus.OPEN, InvoiceStatus.CLOSED])('PREVIOUS accepts a zero-total unpaid %s invoice', async (status) => {
    const rows = [invoice('inv-oct', '2026-10-29', '2026-11-29', '2026-12-05', status, '0.00')];
    const tx = fakeTx(rows);

    const id = await resolveInvoiceForCharge(tx as never, purchaseInput(), { invoiceCycle: 'PREVIOUS' });

    expect(id).toBe('inv-oct');
    expect(rows[0]!.totalAmount.toFixed(2)).toBe('4.00');
    expect(tx.creditCardInvoice.create).not.toHaveBeenCalled();
  });

  it('PREVIOUS rejects a currency mismatch without changing the invoice', async () => {
    const rows = [invoice('inv-oct', '2026-10-29', '2026-11-29', '2026-12-05', InvoiceStatus.CLOSED, '0.00', undefined, 'USD')];
    const tx = fakeTx(rows);

    await expect(resolveInvoiceForCharge(tx as never, purchaseInput(), { invoiceCycle: 'PREVIOUS' }))
      .rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'Transaction currency must match the invoice currency' });
    expect(rows[0]!.totalAmount.toFixed(2)).toBe('0.00');
    expect(tx.creditCardInvoice.update).not.toHaveBeenCalled();
  });

  it('PREVIOUS never lands on a paid invoice: with only paid ones it returns a clear error and changes nothing', async () => {
    const rows = [invoice('inv-oct', '2026-10-29', '2026-11-29', '2026-12-05', InvoiceStatus.PAID, '60.00', '60.00')];
    const tx = fakeTx(rows);

    await expect(resolveInvoiceForCharge(tx as never, purchaseInput(), { invoiceCycle: 'PREVIOUS' }))
      .rejects.toMatchObject({ code: 'INVOICE_PAID', message: expect.stringContaining('2026-10-29') });
    expect(tx.creditCardInvoice.update).not.toHaveBeenCalled();
    expect(tx.creditCardInvoice.create).not.toHaveBeenCalled();
  });

  it('CURRENT on a paid calendar cycle returns INVOICE_PAID naming the chosen invoice period', async () => {
    const rows = [invoice('inv-current', '2026-11-29', '2026-12-29', '2027-01-05', InvoiceStatus.PAID, '987.19', '987.19')];
    const tx = fakeTx(rows);

    await expect(resolveInvoiceForCharge(tx as never, purchaseInput(), { invoiceCycle: 'CURRENT' }))
      .rejects.toMatchObject({ code: 'INVOICE_PAID', message: expect.stringContaining('2026-11-29') });
    expect(tx.creditCardInvoice.update).not.toHaveBeenCalled();
  });

  it('CURRENT targets the cycle containing today, independent of the historical purchase date', async () => {
    const rows = [invoice('inv-current', '2026-11-29', '2026-12-29', '2027-01-05', InvoiceStatus.OPEN, '100.00')];

    const id = await resolveInvoiceForCharge(fakeTx(rows) as never, purchaseInput(), { invoiceCycle: 'CURRENT' });

    expect(id).toBe('inv-current');
    expect(rows[0]!.totalAmount.toFixed(2)).toBe('104.00');
  });

  it('CURRENT creates only the current calendar cycle when it does not exist', async () => {
    const rows = baseRows();
    const tx = fakeTx(rows);

    const id = await resolveInvoiceForCharge(tx as never, purchaseInput(), { invoiceCycle: 'CURRENT' });

    expect(id).toBe('created-3');
    expect(rows.find((row) => row.id === id)).toMatchObject({
      periodStart: '2026-11-29', periodEnd: '2026-12-29', dueDate: '2027-01-05',
      status: InvoiceStatus.OPEN, closedAt: null,
    });
    expect(rows).toHaveLength(3);
  });

  it('locks the invoice PREVIOUS resolves to, by id', async () => {
    const tx = fakeTx(baseRows());

    const id = await lockInvoiceForSelection(tx as never, {
      householdId: 'household',
      cardAccountId: 'card',
      closingDay: 29,
      dueDay: 5,
      occurredAt: new Date('2026-11-19T15:00:00.000Z'),
      timeZone: TZ,
      selection: { invoiceCycle: 'PREVIOUS' },
    });

    expect(id).toBe('inv-oct');
    expect(tx.$executeRaw.mock.calls.flatMap((call) => call.slice(1))).toContain('invoice-lifecycle:inv-oct');
  });
});
