import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Prisma, type PrismaClient, type RecurringTransaction, type Transaction } from '../../src/generated/prisma/client.js';
import type { CurrencyMonthTotals } from '../../src/modules/dashboard/dashboard.balance.v1.js';

import { disposeBootstrapTestDb, getBootstrapTestDb } from '../helpers/db-context.js';

const TZ = 'America/Sao_Paulo';
const AUTH = { authorization: 'Bearer payday-user' };

let app: FastifyInstance;
let prisma: PrismaClient;
let householdId: string;
let accountId: string;

beforeAll(async () => {
  await getBootstrapTestDb();
  const { bootstrapAuthenticatedUser } = await import('../../src/shared/auth/bootstrap.js');
  const db = await import('../../src/shared/db/prisma.js');
  const { setTokenVerifier } = await import('../../src/shared/auth/token-verifier.js');
  const { createTestApp } = await import('../helpers/app.js');
  prisma = db.prisma;
  setTokenVerifier({
    verify: async (token: string) => ({ uid: token, email: 'payday@example.com', emailVerified: true }),
  });
  const user = await bootstrapAuthenticatedUser('payday-user', 'payday@example.com');
  householdId = user.householdId;
  const account = await prisma.account.create({
    data: {
      householdId,
      name: 'Payday bank',
      type: 'CHECKING',
      currency: 'BRL',
      balance: new Prisma.Decimal('1000.00'),
      availableBalance: new Prisma.Decimal('1000.00'),
      totalBalance: new Prisma.Decimal('1000.00'),
      allocatedBalance: new Prisma.Decimal('0.00'),
    },
  });
  accountId = account.id;
  app = await createTestApp();
});

afterAll(async () => {
  await app.close();
  await disposeBootstrapTestDb();
});

beforeEach(() => {
  // Only Date is faked: the payment instant and "today" follow the clock; the database keeps real time.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-03T15:00:00.000Z') });
});

afterEach(() => {
  vi.useRealTimers();
});

function day(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

function uuid(index: number): string {
  return `ca5e0000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

async function createMonthlyBill(due: string): Promise<RecurringTransaction> {
  return prisma.recurringTransaction.create({
    data: {
      householdId,
      accountId,
      categoryName: 'FOOD',
      amount: new Prisma.Decimal('10.00'),
      frequency: 'MONTHLY',
      recurrenceMode: 'ONCE',
      occurrencesLimit: 1,
      anchorDay: Number(due.slice(8, 10)),
      effectiveFromDate: day(due),
      startDate: day(due),
      nextRunAt: day(due),
      timeZone: TZ,
    },
  });
}

async function pay(recurringId: string, due: string, clientMutationId: string): Promise<{ statusCode: number; json: () => unknown }> {
  return app.inject({
    method: 'POST',
    url: `/v1/recurring-transactions/${recurringId}/occurrences/${due}/pay`,
    headers: AUTH,
    payload: { householdId, amount: { minorUnits: 1000, currency: 'BRL' }, clientMutationId },
  });
}

async function transactionFor(id: string): Promise<Transaction> {
  return prisma.transaction.findUniqueOrThrow({ where: { id } });
}

async function decemberOccurrences(): Promise<Array<Record<string, unknown>>> {
  const { listRecurringOccurrencesV1 } = await import('../../src/modules/recurring-transactions/recurring.v1.service.js');
  return (await listRecurringOccurrencesV1(householdId, '2026-12-01', '2026-12-31')).items;
}

async function runScheduler(now: string): Promise<void> {
  const { processDueRecurringTransactions } = await import('../../src/jobs/processRecurrences.js');
  await processDueRecurringTransactions(new Date(now));
}

async function brlTotals(month: string): Promise<CurrencyMonthTotals> {
  const { loadRealizedMonthTotalsV1 } = await import('../../src/modules/dashboard/dashboard.v1.service.js');
  const totals = await loadRealizedMonthTotalsV1(householdId, month, TZ);
  return totals.find((item) => item.currency === 'BRL')!;
}

describe('recurring payment is dated by the payment day', () => {
  it('dates an early payment by the day it was paid and keeps the due date as the occurrence link', async () => {
    // 2026-12-03 12:00 in São Paulo; the bill is due on 2026-12-09.
    const bill = await createMonthlyBill('2026-12-09');
    const response = await pay(bill.id, '2026-12-09', uuid(1));

    expect(response.statusCode).toBe(200);
    const body = response.json() as { date: string; paidAt: string; transactionId: string; replayed: boolean };
    expect(body).toMatchObject({ date: '2026-12-09', paidAt: '2026-12-03T15:00:00.000Z', replayed: false });

    const transaction = await transactionFor(body.transactionId);
    expect(transaction.date.toISOString().slice(0, 10)).toBe('2026-12-03');
    expect(transaction.occurredAt.toISOString()).toBe('2026-12-03T15:00:00.000Z');
    expect(transaction.timeZone).toBe(TZ);
    expect(transaction.paid).toBe(true);

    const marker = await prisma.recurringOccurrence.findUniqueOrThrow({
      where: { recurringTransactionId_occurrenceDate: { recurringTransactionId: bill.id, occurrenceDate: day('2026-12-09') } },
    });
    expect(marker.transactionId).toBe(body.transactionId);
  });

  it('dates a late payment of a past due bill by the day it was paid, and lists it as PAID not OVERDUE', async () => {
    vi.setSystemTime(new Date('2026-12-07T15:00:00.000Z'));
    const bill = await createMonthlyBill('2026-12-05');

    const before = await decemberOccurrences();
    expect(before.find((item) => item.date === '2026-12-05')).toMatchObject({ status: 'OVERDUE' });

    const response = await pay(bill.id, '2026-12-05', uuid(2));
    expect(response.statusCode).toBe(200);
    const body = response.json() as { date: string; transactionId: string; paidAt: string };
    expect(body.date).toBe('2026-12-05');
    expect(body.paidAt).toBe('2026-12-07T15:00:00.000Z');
    const transaction = await transactionFor(body.transactionId);
    expect(transaction.date.toISOString().slice(0, 10)).toBe('2026-12-07');

    const after = await decemberOccurrences();
    expect(after.find((item) => item.date === '2026-12-05')).toMatchObject({ status: 'PAID', transactionId: body.transactionId });
  });

  it('replays the same payment without moving its date or creating a second transaction', async () => {
    const bill = await createMonthlyBill('2026-12-09');
    const first = await pay(bill.id, '2026-12-09', uuid(3));
    const firstBody = first.json() as { transactionId: string; paidAt: string };

    vi.setSystemTime(new Date('2026-12-04T15:00:00.000Z'));
    const replay = await pay(bill.id, '2026-12-09', uuid(3));
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({ transactionId: firstBody.transactionId, paidAt: firstBody.paidAt, replayed: true });

    const otherMutation = await pay(bill.id, '2026-12-09', uuid(4));
    expect(otherMutation.json()).toMatchObject({ transactionId: firstBody.transactionId, replayed: true });

    expect((await transactionFor(firstBody.transactionId)).date.toISOString().slice(0, 10)).toBe('2026-12-03');
    expect(await prisma.transaction.count({ where: { recurringTransactionId: bill.id, paid: true, deletedAt: null } })).toBe(1);
  });

  it('moves a pending occurrence to the payment day when it is paid, keeping the due-date link', async () => {
    vi.setSystemTime(new Date('2026-12-06T15:00:00.000Z'));
    const bill = await createMonthlyBill('2026-12-05');
    // The scheduler creates the occurrence as pending on its due date.
    const { executeRecurringTransaction } = await import('../../src/modules/recurring-transactions/recurring-transactions.service.js');
    const pending = await executeRecurringTransaction(bill.id, householdId, { date: day('2026-12-05'), paid: false });
    expect(pending.transaction.date.toISOString().slice(0, 10)).toBe('2026-12-05');
    expect(pending.transaction.paid).toBe(false);

    vi.setSystemTime(new Date('2026-12-07T15:00:00.000Z'));
    const response = await pay(bill.id, '2026-12-05', uuid(5));
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ transactionId: pending.transaction.id, replayed: false });

    const paid = await transactionFor(pending.transaction.id);
    expect(paid.paid).toBe(true);
    expect(paid.date.toISOString().slice(0, 10)).toBe('2026-12-07');
    expect(paid.occurredAt.toISOString()).toBe('2026-12-07T15:00:00.000Z');
    const marker = await prisma.recurringOccurrence.findUniqueOrThrow({
      where: { recurringTransactionId_occurrenceDate: { recurringTransactionId: bill.id, occurrenceDate: day('2026-12-05') } },
    });
    expect(marker.transactionId).toBe(pending.transaction.id);
  });

  it('scheduler does not duplicate a paid occurrence and does not skip a different due day', async () => {
    // Daily schedule: the 5 Dec occurrence is paid on 9 Dec, so its transaction is dated 9 Dec.
    const daily = await prisma.recurringTransaction.create({
      data: {
        householdId,
        accountId,
        categoryName: 'FOOD',
        amount: new Prisma.Decimal('10.00'),
        frequency: 'DAILY',
        recurrenceMode: 'ALWAYS',
        anchorDay: 5,
        effectiveFromDate: day('2026-12-05'),
        startDate: day('2026-12-05'),
        nextRunAt: day('2026-12-09'),
        timeZone: TZ,
      },
    });
    vi.setSystemTime(new Date('2026-12-09T10:00:00.000Z'));
    const response = await pay(daily.id, '2026-12-05', uuid(6));
    expect(response.statusCode).toBe(200);
    expect((await transactionFor((response.json() as { transactionId: string }).transactionId)).date.toISOString().slice(0, 10)).toBe('2026-12-09');

    await runScheduler('2026-12-09T12:00:00.000Z');

    // The 9 Dec occurrence is still created by the scheduler, even though a paid transaction is dated 9 Dec.
    const markers = await prisma.recurringOccurrence.findMany({ where: { recurringTransactionId: daily.id }, orderBy: { occurrenceDate: 'asc' } });
    expect(markers.map((item) => item.occurrenceDate.toISOString().slice(0, 10))).toEqual(['2026-12-05', '2026-12-09']);
    expect(await prisma.transaction.count({ where: { recurringTransactionId: daily.id, deletedAt: null } })).toBe(2);
  });

  it('scheduler does not duplicate a bill paid before its due day', async () => {
    const bill = await createMonthlyBill('2026-12-09');
    const response = await pay(bill.id, '2026-12-09', uuid(7));
    const transactionId = (response.json() as { transactionId: string }).transactionId;

    await runScheduler('2026-12-09T12:00:00.000Z');

    expect(await prisma.transaction.count({ where: { recurringTransactionId: bill.id, deletedAt: null } })).toBe(1);
    expect(await prisma.recurringOccurrence.count({ where: { recurringTransactionId: bill.id } })).toBe(1);
    expect((await prisma.recurringOccurrence.findFirstOrThrow({ where: { recurringTransactionId: bill.id } })).transactionId).toBe(transactionId);
  });

  it('keeps the payment in the month it was paid; the due month pending amount drops by the paid amount only', async () => {
    // Household-wide totals include bills from the other tests, so assert deltas around this payment.
    vi.setSystemTime(new Date('2027-01-02T15:00:00.000Z'));
    const bill = await createMonthlyBill('2026-12-31');

    const decemberBefore = await brlTotals('2026-12');
    const januaryBefore = await brlTotals('2027-01');

    const response = await pay(bill.id, '2026-12-31', uuid(8));
    expect(response.statusCode).toBe(200);
    expect((await transactionFor((response.json() as { transactionId: string }).transactionId)).date.toISOString().slice(0, 10)).toBe('2027-01-02');

    const decemberAfter = await brlTotals('2026-12');
    const januaryAfter = await brlTotals('2027-01');
    expect(decemberBefore.pendingRecurring.minus(decemberAfter.pendingRecurring).toFixed(2)).toBe('10.00');
    expect(decemberAfter.expense.toFixed(2)).toBe(decemberBefore.expense.toFixed(2));
    expect(januaryAfter.expense.minus(januaryBefore.expense).toFixed(2)).toBe('10.00');
  });

  it('keeps the due date as the date of a card occurrence, while a bank occurrence follows the payment day', async () => {
    vi.setSystemTime(new Date('2026-12-03T15:00:00.000Z'));
    const card = await prisma.account.create({
      data: {
        householdId, name: 'Payday card', type: 'CREDIT', currency: 'BRL',
        balance: new Prisma.Decimal('0.00'), totalBalance: new Prisma.Decimal('0.00'), availableBalance: new Prisma.Decimal('0.00'),
        creditLimit: new Prisma.Decimal('500.00'), totalLimit: new Prisma.Decimal('500.00'), availableLimit: new Prisma.Decimal('500.00'),
        dueDay: 15, closingDay: 5,
      },
    });
    const cardBill = await prisma.recurringTransaction.create({
      data: {
        householdId, accountId: card.id, categoryName: 'FOOD', amount: new Prisma.Decimal('10.00'),
        frequency: 'MONTHLY', recurrenceMode: 'ONCE', occurrencesLimit: 1, anchorDay: 9,
        effectiveFromDate: day('2026-12-09'), startDate: day('2026-12-09'), nextRunAt: day('2026-12-09'), timeZone: TZ,
      },
    });
    const cardResponse = await pay(cardBill.id, '2026-12-09', uuid(9));
    expect(cardResponse.statusCode).toBe(200);
    const cardTransaction = await transactionFor((cardResponse.json() as { transactionId: string }).transactionId);
    expect(cardTransaction.date.toISOString().slice(0, 10)).toBe('2026-12-09');
    expect(cardTransaction.occurredAt.toISOString()).toBe('2026-12-09T12:00:00.000Z');

    const bankBill = await createMonthlyBill('2026-12-09');
    const bankResponse = await pay(bankBill.id, '2026-12-09', uuid(10));
    expect(bankResponse.statusCode).toBe(200);
    const bankTransaction = await transactionFor((bankResponse.json() as { transactionId: string }).transactionId);
    expect(bankTransaction.date.toISOString().slice(0, 10)).toBe('2026-12-03');
  });
});
