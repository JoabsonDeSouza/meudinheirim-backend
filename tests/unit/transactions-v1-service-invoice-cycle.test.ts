import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { Prisma } from '../../src/generated/prisma/client.js';
import { InvoiceStatus } from '../../src/generated/prisma/enums.js';

vi.mock('../../src/shared/sync/idempotency.js', () => ({
  appendSyncChange: vi.fn(async () => undefined),
  findMutationReplay: vi.fn(),
  payloadHash: vi.fn(),
  saveMutationReceipt: vi.fn(),
}));

vi.mock('../../src/shared/db/prisma.js', () => ({ prisma: {} }));

import { createTransactionV1WithTx } from '../../src/modules/transactions/transactions.v1.service.js';
import { createTransactionV1Schema, type CreateTransactionV1Input } from '../../src/modules/transactions/transactions.v1.schema.js';

const householdId = 'a45d2a22-57ef-4558-927a-28c96dcb0362';
const accountId = '5a7cde52-ae08-4ce0-92a4-c6a87127e130';
const currentInvoiceId = 'ba3b35f0-51e1-4dc4-a94d-bc2c6d4f7fc2';
const previousInvoiceId = 'fb2f0215-dd8b-47c9-9c39-77b58d5615f6';
const now = new Date('2026-12-01T12:00:00.000Z');

type CycleChoice = 'CURRENT' | 'PREVIOUS';
type TestInvoice = {
  id: string;
  cardAccountId: string;
  periodStart: Date;
  periodEnd: Date;
  dueDate: Date;
  status: InvoiceStatus;
  currency: string;
  totalAmount: Prisma.Decimal;
  paidAt: Date | null;
  payments: Array<{ amount: Prisma.Decimal }>;
};
type TestTransactionClient = {
  $executeRaw: Mock;
  account: { findFirst: Mock; update: Mock };
  creditCardInvoice: { findUnique: Mock; findMany: Mock; updateMany: Mock; update: Mock; upsert: Mock; create: Mock };
  transaction: { create: Mock };
};

function input(invoiceCycle: CycleChoice): CreateTransactionV1Input {
  return createTransactionV1Schema.parse({
    householdId,
    clientMutationId: invoiceCycle === 'CURRENT'
      ? 'c1111111-1111-4111-8111-111111111111'
      : 'c2222222-2222-4222-8222-222222222222',
    kind: 'expense',
    amount: { minorUnits: 1234, currency: 'BRL' },
    categoryCode: 'FOOD',
    accountId,
    occurredAt: '2026-10-20T15:00:00.000Z',
    timeZone: 'America/Sao_Paulo',
    paid: false,
    invoiceCycle,
  });
}

function transactionClient(previousStatus: InvoiceStatus = InvoiceStatus.CLOSED): TestTransactionClient {
  const card = { id: accountId, type: 'CREDIT', currency: 'BRL', closingDay: 15, dueDay: 20 };
  const invoices = new Map<string, TestInvoice>([
    [currentInvoiceId, {
      id: currentInvoiceId, cardAccountId: accountId, periodStart: new Date('2026-11-15T00:00:00.000Z'),
      periodEnd: new Date('2026-12-15T00:00:00.000Z'), dueDate: new Date('2026-12-20T00:00:00.000Z'),
      status: InvoiceStatus.OPEN, currency: 'BRL', totalAmount: new Prisma.Decimal('0.00'), paidAt: null, payments: [],
    }],
    [previousInvoiceId, {
      id: previousInvoiceId, cardAccountId: accountId, periodStart: new Date('2026-10-15T00:00:00.000Z'),
      periodEnd: new Date('2026-11-15T00:00:00.000Z'), dueDate: new Date('2026-11-20T00:00:00.000Z'),
      status: previousStatus, currency: 'BRL', totalAmount: new Prisma.Decimal('50.00'), paidAt: null,
      payments: previousStatus === InvoiceStatus.PAID ? [{ amount: new Prisma.Decimal('50.00') }] : [],
    }],
  ]);
  const invoiceByPeriod = (periodStart: Date): TestInvoice | null => [...invoices.values()].find((invoice) => invoice.periodStart.getTime() === periodStart.getTime()) ?? null;
  const tx: TestTransactionClient = {
    $executeRaw: vi.fn(async () => 1),
    account: { findFirst: vi.fn(async () => card), update: vi.fn() },
    creditCardInvoice: {
      findUnique: vi.fn(async ({ where }: { where: { id?: string; cardAccountId_periodStart?: { periodStart: Date } } }) => {
        if (where.id !== undefined) return invoices.get(where.id) ?? null;
        if (where.cardAccountId_periodStart !== undefined) return invoiceByPeriod(where.cardAccountId_periodStart.periodStart);
        return null;
      }),
      updateMany: vi.fn(async () => ({ count: 0 })),
      findMany: vi.fn(async ({ where }: { where: { status: InvoiceStatus; periodStart: { lt: Date } } }) =>
        [...invoices.values()]
          .filter((invoice) => invoice.status === where.status && invoice.periodStart < where.periodStart.lt)
          .sort((a, b) => b.periodStart.getTime() - a.periodStart.getTime())
          .map((invoice) => ({ ...invoice }))),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: { totalAmount: { increment: Prisma.Decimal } } }) => {
        const invoice = invoices.get(where.id)!;
        invoice.totalAmount = invoice.totalAmount.add(data.totalAmount.increment);
        return invoice;
      }),
      upsert: vi.fn(async ({ where, create, update }: {
        where: { cardAccountId_periodStart: { periodStart: Date } };
        create: { id?: string; periodStart: Date; periodEnd: Date; dueDate: Date; status: InvoiceStatus; currency: string; totalAmount: Prisma.Decimal };
        update: { totalAmount: { increment: Prisma.Decimal } };
      }) => {
        const existing = invoiceByPeriod(where.cardAccountId_periodStart.periodStart);
        if (existing) {
          existing.totalAmount = existing.totalAmount.add(update.totalAmount.increment);
          return { id: existing.id };
        }
        const invoice = { ...create, id: currentInvoiceId, cardAccountId: accountId, paidAt: null, payments: [] };
        invoices.set(invoice.id, invoice);
        return { id: invoice.id };
      }),
      create: vi.fn(async ({ data }: { data: { periodStart: Date; periodEnd: Date; dueDate: Date; status: InvoiceStatus; currency: string; totalAmount: Prisma.Decimal } }) => {
        const invoice = { ...data, id: previousInvoiceId, cardAccountId: accountId, paidAt: null, payments: [] };
        invoices.set(invoice.id, invoice);
        return { id: invoice.id };
      }),
    },
    transaction: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        ...data,
        id: 'e8e1a92a-13f0-4e7f-a632-c633be61d2e4',
        fromAccountId: null,
        toAccountId: null,
        paymentId: null,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        version: 1,
        installmentId: null,
        installmentNumber: null,
        totalInstallments: null,
        installmentTotalAmount: null,
      })),
    },
  };
  return tx;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('transaction service invoice cycle routing', () => {
  it.each(['CURRENT', 'PREVIOUS'] as const)('routes %s to its server-derived invoice', async (invoiceCycle) => {
    const tx = transactionClient();

    const result = await createTransactionV1WithTx(tx as never, input(invoiceCycle), householdId);

    expect(result.invoiceId).toBe(invoiceCycle === 'CURRENT' ? currentInvoiceId : previousInvoiceId);
    expect(result.invoicePeriod?.status).toBe(invoiceCycle === 'CURRENT' ? InvoiceStatus.OPEN : InvoiceStatus.CLOSED);
    expect(tx.creditCardInvoice.updateMany).not.toHaveBeenCalled();
  });

  it('returns INVOICE_PAID with the selected period and creates no transaction when PREVIOUS is paid', async () => {
    const tx = transactionClient(InvoiceStatus.PAID);

    await expect(createTransactionV1WithTx(tx as never, input('PREVIOUS'), householdId))
      .rejects.toMatchObject({ statusCode: 400, code: 'INVOICE_PAID', message: expect.stringContaining('2026-10-15') });
    expect(tx.transaction.create).not.toHaveBeenCalled();
  });
});
