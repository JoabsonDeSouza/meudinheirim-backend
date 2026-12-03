import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '../../src/generated/prisma/client.js';

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  findMutationReplay: vi.fn(),
  payloadHash: vi.fn(),
  saveMutationReceipt: vi.fn(),
  appendSyncChange: vi.fn(),
}));

vi.mock('../../src/shared/db/prisma.js', () => ({ prisma: { $transaction: mocks.transaction } }));
vi.mock('../../src/shared/sync/idempotency.js', () => ({
  appendSyncChange: mocks.appendSyncChange,
  findMutationReplay: mocks.findMutationReplay,
  payloadHash: mocks.payloadHash,
  saveMutationReceipt: mocks.saveMutationReceipt,
}));

import { payInvoiceV1 } from '../../src/modules/credit-cards/application/invoice-lifecycle.service.js';
import { payInvoiceV1Schema } from '../../src/modules/credit-cards/invoice-lifecycle.schema.js';

const invoiceId = 'a1111111-1111-4111-8111-111111111111';
const householdId = 'a2222222-2222-4222-8222-222222222222';
const sourceAccountId = 'a3333333-3333-4333-8333-333333333333';
const cardAccountId = 'a4444444-4444-4444-8444-444444444444';
const userId = 'a5555555-5555-4555-8555-555555555555';

describe('zero-balance invoice settlement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findMutationReplay.mockResolvedValue(null);
    mocks.payloadHash.mockReturnValue('test-hash');
    mocks.saveMutationReceipt.mockResolvedValue(undefined);
    mocks.appendSyncChange.mockResolvedValue(undefined);
  });

  it('allows source fields to be omitted together and rejects a partial pair', () => {
    const withoutSource = {
      clientMutationId: 'a6666666-6666-4666-8666-666666666666',
      expectedVersion: 3,
      expectedCardVersion: 7,
      amount: { minorUnits: 0, currency: 'BRL' },
      timeZone: 'America/Sao_Paulo',
    };
    expect(payInvoiceV1Schema.safeParse(withoutSource).success).toBe(true);
    expect(payInvoiceV1Schema.safeParse({ ...withoutSource, sourceAccountId }).success).toBe(false);
    expect(payInvoiceV1Schema.safeParse({ ...withoutSource, expectedSourceVersion: 4 }).success).toBe(false);
    expect(payInvoiceV1Schema.safeParse({ ...withoutSource, sourceAccountId, expectedSourceVersion: 4 }).success).toBe(true);
  });

  it('marks a CLOSED zero-balance invoice PAID without creating a cash movement', async () => {
    const invoice = {
      id: invoiceId,
      householdId,
      cardAccountId,
      status: 'CLOSED',
      currency: 'BRL',
      version: 3,
      totalAmount: new Prisma.Decimal('0.00'),
    };
    const sourceAccount = {
      id: sourceAccountId,
      householdId,
      type: 'CHECKING',
      currency: 'BRL',
      version: 4,
      balance: new Prisma.Decimal('100.00'),
      availableBalance: new Prisma.Decimal('100.00'),
      totalBalance: new Prisma.Decimal('100.00'),
    };
    const cardAccount = {
      id: cardAccountId,
      householdId,
      type: 'CREDIT',
      currency: 'BRL',
      version: 7,
      balance: new Prisma.Decimal('0.00'),
      availableBalance: new Prisma.Decimal('1000.00'),
      totalBalance: new Prisma.Decimal('0.00'),
    };
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      creditCardInvoice: {
        findFirst: vi.fn(async () => invoice),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      account: {
        findFirst: vi.fn(async ({ where }: { where: { id: string } }) => where.id === sourceAccountId ? sourceAccount : cardAccount),
        updateMany: vi.fn(),
        findUnique: vi.fn(),
      },
      invoicePayment: { aggregate: vi.fn(async () => ({ _sum: { amount: null } })), create: vi.fn() },
      transaction: { create: vi.fn() },
    };
    mocks.transaction.mockImplementation(async (callback: (value: typeof tx) => unknown) => callback(tx));

    const result = await payInvoiceV1(invoiceId, householdId, userId, {
      clientMutationId: 'a7777777-7777-4777-8777-777777777777',
      expectedVersion: 3,
      expectedCardVersion: 7,
      timeZone: 'America/Sao_Paulo',
    });

    expect(result).toMatchObject({
      invoiceId,
      status: 'PAID',
      version: 4,
      paymentId: null,
      transactionId: null,
      paidAmount: { minorUnits: 0, currency: 'BRL' },
      outstandingAmount: { minorUnits: 0, currency: 'BRL' },
    });
    expect(tx.creditCardInvoice.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'PAID', version: { increment: 1 }, paidAt: expect.any(Date) }),
    }));
    expect(tx.account.findFirst).not.toHaveBeenCalled();
    expect(tx.transaction.create).not.toHaveBeenCalled();
    expect(tx.invoicePayment.create).not.toHaveBeenCalled();
    expect(tx.account.updateMany).not.toHaveBeenCalled();
    expect(mocks.saveMutationReceipt).toHaveBeenCalledWith(tx, expect.any(Object), 'invoice_payment', invoiceId, result);
    expect(mocks.appendSyncChange).toHaveBeenCalledTimes(1);
  });
});
