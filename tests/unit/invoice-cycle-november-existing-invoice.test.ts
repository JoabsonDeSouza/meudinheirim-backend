import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '../../src/generated/prisma/client.js';
import { resolveInvoiceForCharge } from '../../src/modules/credit-cards/domain/invoice-cycle.js';

describe('credit card cycle selection at a November close boundary', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-26T15:00:00.000Z'));
  });
  afterEach(() => vi.useRealTimers());

  it.each([
    {
      choice: 'CURRENT' as const,
      invoiceId: 'november-invoice',
      periodStart: '2026-10-29',
      initialTotal: '80.00',
    },
    {
      choice: 'PREVIOUS' as const,
      invoiceId: 'october-invoice',
      periodStart: '2026-09-29',
      initialTotal: '60.00',
    },
  ])('$choice reuses its existing period for a purchase on 26 November', async ({ choice, invoiceId, periodStart, initialTotal }) => {
    const invoices = new Map([
      ['2026-10-29', { id: 'november-invoice', status: 'OPEN', currency: 'BRL', totalAmount: new Prisma.Decimal('80.00'), periodEnd: '2026-11-29', dueDate: '2026-12-05' }],
      ['2026-09-29', { id: 'october-invoice', status: 'CLOSED', currency: 'BRL', totalAmount: new Prisma.Decimal('60.00'), periodEnd: '2026-10-29', dueDate: '2026-11-05' }],
    ]);
    const tx = {
      creditCardInvoice: {
        findUnique: vi.fn(async ({ where }: { where: { cardAccountId_periodStart: { periodStart: Date } } }) => {
          const key = where.cardAccountId_periodStart.periodStart.toISOString().slice(0, 10);
          const invoice = invoices.get(key);
          return invoice ? {
            ...invoice, periodStart: new Date(`${key}T00:00:00.000Z`), periodEnd: new Date(`${invoice.periodEnd}T00:00:00.000Z`),
            dueDate: new Date(`${invoice.dueDate}T00:00:00.000Z`), payments: [],
          } : null;
        }),
        updateMany: vi.fn(async () => ({ count: 0 })),
        findMany: vi.fn(async ({ where }: { where: { status: string; periodStart: { lt: Date } } }) =>
          [...invoices.entries()]
            .map(([key, row]) => ({ ...row, periodStart: new Date(`${key}T00:00:00.000Z`), payments: [] }))
            .filter((row) => row.status === where.status && row.periodStart < where.periodStart.lt)
            .sort((a, b) => b.periodStart.getTime() - a.periodStart.getTime())),
        update: vi.fn(async ({ where, data }: { where: { id: string }; data: { totalAmount: { increment: Prisma.Decimal } } }) => {
          const invoice = [...invoices.values()].find((row) => row.id === where.id)!;
          invoice.totalAmount = invoice.totalAmount.add(data.totalAmount.increment);
          return invoice;
        }),
        upsert: vi.fn(async ({ where, create, update }: {
          where: { cardAccountId_periodStart: { periodStart: Date } };
          create: { totalAmount: Prisma.Decimal; currency: string; status: string; periodEnd: Date; dueDate: Date };
          update: { totalAmount: { increment: Prisma.Decimal } };
        }) => {
          const key = where.cardAccountId_periodStart.periodStart.toISOString().slice(0, 10);
          const existing = invoices.get(key);
          if (existing) {
            existing.totalAmount = existing.totalAmount.add(update.totalAmount.increment);
            return { id: existing.id };
          }
          const created = {
            id: 'unexpected-new-invoice', ...create,
            periodEnd: create.periodEnd.toISOString().slice(0, 10),
            dueDate: create.dueDate.toISOString().slice(0, 10),
          };
          invoices.set(key, created);
          return { id: created.id };
        }),
        create: vi.fn(),
      },
    };

    const resolvedInvoiceId = await resolveInvoiceForCharge(tx as never, {
      householdId: 'synthetic-household',
      cardAccountId: 'synthetic-card',
      currency: 'BRL',
      closingDay: 29,
      dueDay: 5,
      occurredAt: new Date('2026-11-26T15:00:00.000Z'),
      timeZone: 'America/Sao_Paulo',
      amount: new Prisma.Decimal('12.50'),
      transactionType: 'EXPENSE',
    }, { invoiceCycle: choice });

    expect(resolvedInvoiceId).toBe(invoiceId);
    expect(invoices.get(periodStart)?.id).toBe(resolvedInvoiceId);
    expect(invoices.get(periodStart)?.totalAmount.toFixed(2)).toBe(new Prisma.Decimal(initialTotal).add('12.50').toFixed(2));
    expect(invoices.size).toBe(2);
    expect(tx.creditCardInvoice.create).not.toHaveBeenCalled();
  });
});
