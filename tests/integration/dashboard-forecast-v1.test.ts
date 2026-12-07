import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { Prisma } from '../../src/generated/prisma/client.js';

import { disposeBootstrapTestDb, getBootstrapTestDb } from '../helpers/db-context.js';

let app: FastifyInstance;

interface Household {
  readonly token: string;
  readonly householdId: string;
  readonly bankAccountId: string;
  readonly cardAccountId: string;
}

// Each scenario gets its own household so the 3-month baseline and the
// spent-so-far window do not bleed between tests.
async function createHousehold(token: string): Promise<Household> {
  const { setTokenVerifier } = await import('../../src/shared/auth/token-verifier.js');
  const { bootstrapAuthenticatedUser } = await import('../../src/shared/auth/bootstrap.js');
  const { prisma } = await import('../../src/shared/db/prisma.js');
  setTokenVerifier({
    verify: async (incoming: string) => ({ uid: incoming, email: `${incoming}@example.com`, emailVerified: true }),
  });
  const user = await bootstrapAuthenticatedUser(token, `${token}@example.com`);
  const householdId = user.householdId;
  const bank = await prisma.account.create({
    data: { householdId, name: `${token} BRL`, type: 'CHECKING', currency: 'BRL', availableBalance: new Prisma.Decimal('1000.00') },
  });
  const card = await prisma.account.create({
    data: {
      householdId, name: `${token} Card`, type: 'CREDIT', currency: 'BRL',
      availableBalance: new Prisma.Decimal('500.00'), creditLimit: new Prisma.Decimal('5000.00'),
      totalLimit: new Prisma.Decimal('5000.00'), closingDay: 5, dueDay: 15,
    },
  });
  return { token, householdId, bankAccountId: bank.id, cardAccountId: card.id };
}

async function insertExpense(house: Household, accountId: string, amount: string, date: string): Promise<void> {
  const { prisma } = await import('../../src/shared/db/prisma.js');
  await prisma.transaction.create({
    data: {
      id: randomUUID(),
      householdId: house.householdId,
      accountId,
      type: 'EXPENSE',
      amount: new Prisma.Decimal(amount),
      categoryName: 'FOOD',
      date: new Date(`${date}T00:00:00.000Z`),
      occurredAt: new Date(`${date}T12:00:00.000Z`),
      timeZone: 'UTC',
      notes: null,
      paid: true,
      clientMutationId: randomUUID(),
    },
  });
}

interface RowInput {
  readonly type: 'INCOME' | 'EXPENSE' | 'TRANSFER';
  readonly amount: string;
  readonly date: string;
  readonly accountId?: string;
  readonly fromAccountId?: string;
  readonly toAccountId?: string;
  readonly invoiceId?: string;
  readonly paidAt?: string;
  readonly paid?: boolean;
  readonly categoryName?: string;
}

async function insertRow(house: Household, row: RowInput): Promise<void> {
  const { prisma } = await import('../../src/shared/db/prisma.js');
  await prisma.transaction.create({
    data: {
      id: randomUUID(),
      householdId: house.householdId,
      accountId: row.accountId ?? null,
      fromAccountId: row.fromAccountId ?? null,
      toAccountId: row.toAccountId ?? null,
      invoiceId: row.invoiceId ?? null,
      type: row.type,
      amount: new Prisma.Decimal(row.amount),
      categoryName: row.categoryName ?? (row.type === 'TRANSFER' ? 'TRANSFER' : 'FOOD'),
      date: new Date(`${row.date}T00:00:00.000Z`),
      occurredAt: new Date(`${row.date}T12:00:00.000Z`),
      timeZone: 'UTC',
      notes: null,
      paid: row.paid ?? true,
      paidAt: row.paidAt ? new Date(`${row.paidAt}T12:00:00.000Z`) : null,
      clientMutationId: randomUUID(),
    },
  });
}

async function insertInvoice(input: {
  readonly house: Household;
  readonly cardAccountId: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly dueDate: string;
  readonly status: 'OPEN' | 'CLOSED' | 'PAID';
  readonly total: string;
  readonly paidAt?: string;
}): Promise<string> {
  const { prisma } = await import('../../src/shared/db/prisma.js');
  const invoice = await prisma.creditCardInvoice.create({
    data: {
      householdId: input.house.householdId,
      cardAccountId: input.cardAccountId,
      currency: 'BRL',
      periodStart: new Date(`${input.periodStart}T00:00:00.000Z`),
      periodEnd: new Date(`${input.periodEnd}T00:00:00.000Z`),
      dueDate: new Date(`${input.dueDate}T00:00:00.000Z`),
      status: input.status,
      totalAmount: new Prisma.Decimal(input.total),
      paidAt: input.paidAt ? new Date(`${input.paidAt}T12:00:00.000Z`) : null,
    },
  });
  return invoice.id;
}

/** Monthly FIXED bill, anchored on day 10, starting in June 2026, so December has one unpaid occurrence. */
async function insertMonthlyBill(house: Household, description: string, amount: string): Promise<void> {
  const { prisma } = await import('../../src/shared/db/prisma.js');
  const start = new Date('2026-06-10T00:00:00.000Z');
  await prisma.recurringTransaction.create({
    data: {
      householdId: house.householdId,
      accountId: house.bankAccountId,
      categoryName: 'HOUSING',
      amount: new Prisma.Decimal(amount),
      description,
      frequency: 'MONTHLY',
      kind: 'FIXED',
      recurrenceMode: 'ALWAYS',
      anchorDay: 10,
      effectiveFromDate: start,
      startDate: start,
      nextRunAt: start,
      timeZone: 'UTC',
      isActive: true,
    },
  });
}

async function getJson(house: Household, path: string): Promise<Record<string, unknown>> {
  const response = await app.inject({ method: 'GET', url: path, headers: { authorization: `Bearer ${house.token}` } });
  expect(response.statusCode).toBe(200);
  return response.json() as Record<string, unknown>;
}

beforeAll(async () => {
  await getBootstrapTestDb();
  // Import the Prisma singleton before building the app: createTestApp() rewrites
  // DATABASE_URL to the base URL, and only a client created earlier keeps the isolated DB.
  await import('../../src/shared/db/prisma.js');
  await import('../../src/shared/auth/bootstrap.js');
  const { createTestApp } = await import('../helpers/app.js');
  app = await createTestApp();
});

afterAll(async () => {
  await app.close();
  await disposeBootstrapTestDb();
});

describe('V1 dashboard spending pace', () => {
  it('compares day 1..N against the same window of the previous month, per currency', async () => {
    const house = await createHousehold('pace-user');
    const { prisma } = await import('../../src/shared/db/prisma.js');
    const usd = await prisma.account.create({
      data: { householdId: house.householdId, name: 'pace USD', type: 'CHECKING', currency: 'USD' },
    });
    await insertExpense(house, house.bankAccountId, '100.00', '2026-10-05'); // in window
    await insertExpense(house, house.bankAccountId, '80.00', '2026-09-05'); // previous window
    await insertExpense(house, house.bankAccountId, '999.00', '2026-10-20'); // outside day 10
    await insertExpense(house, usd.id, '25.00', '2026-10-03'); // USD, no previous data

    const response = await app.inject({
      method: 'GET',
      url: `/v1/dashboard/spending-pace?householdId=${house.householdId}&month=2026-10&day=10`,
      headers: { authorization: `Bearer ${house.token}` },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { day: number; previousMonth: string; byCurrency: unknown[] };
    expect(body.day).toBe(10);
    expect(body.previousMonth).toBe('2026-09');
    expect(body.byCurrency).toEqual(expect.arrayContaining([
      {
        currency: 'BRL',
        currentToDate: { minorUnits: 10000, currency: 'BRL' },
        previousToDate: { minorUnits: 8000, currency: 'BRL' },
        changeRatio: 0.25,
      },
      {
        currency: 'USD',
        currentToDate: { minorUnits: 2500, currency: 'USD' },
        previousToDate: { minorUnits: 0, currency: 'USD' },
        changeRatio: null,
      },
    ]));
  });
});

describe('V1 dashboard month forecast', () => {
  it('uses the December fixture: saldo atual 1.523,00 and previsto -1.102,80, equal on the overview and the forecast', async () => {
    const house = await createHousehold('forecast-dec-user');
    const { prisma } = await import('../../src/shared/db/prisma.js');
    const cardB = await prisma.account.create({
      data: { householdId: house.householdId, name: 'forecast-dec Card B', type: 'CREDIT', currency: 'BRL', closingDay: 29, dueDay: 5 },
    });
    // Two November card invoices, both paid on 7 Dec (C6 3.933,49 and Itaú 1.136,78).
    const invoiceA = await insertInvoice({ house, cardAccountId: house.cardAccountId, periodStart: '2026-10-29', periodEnd: '2026-11-29', dueDate: '2026-12-10', status: 'PAID', total: '3933.49', paidAt: '2026-12-07' });
    const invoiceB = await insertInvoice({ house, cardAccountId: cardB.id, periodStart: '2026-10-29', periodEnd: '2026-11-29', dueDate: '2026-12-05', status: 'PAID', total: '1136.78', paidAt: '2026-12-07' });
    // Purchases of November on the cards: informational only, never outflows of November.
    await insertRow(house, { type: 'EXPENSE', amount: '3933.49', date: '2026-11-19', accountId: house.cardAccountId, invoiceId: invoiceA });
    await insertRow(house, { type: 'EXPENSE', amount: '1136.78', date: '2026-11-19', accountId: cardB.id, invoiceId: invoiceB });
    // Invoice payments: bank account -> card, dated by payment day.
    await insertRow(house, { type: 'TRANSFER', amount: '3933.49', date: '2026-12-07', fromAccountId: house.bankAccountId, toAccountId: house.cardAccountId, invoiceId: invoiceA });
    await insertRow(house, { type: 'TRANSFER', amount: '1136.78', date: '2026-12-07', fromAccountId: house.bankAccountId, toAccountId: cardB.id, invoiceId: invoiceB });
    // December income and bank expenses. The first bill is due 25 Nov but paid 9 Dec: it counts in December.
    await insertRow(house, { type: 'INCOME', amount: '9327.28', date: '2026-12-02', accountId: house.bankAccountId, categoryName: 'SALARY' });
    await insertRow(house, { type: 'EXPENSE', amount: '1253.53', date: '2026-11-25', paidAt: '2026-12-09', accountId: house.bankAccountId });
    await insertRow(house, { type: 'EXPENSE', amount: '1480.48', date: '2026-12-03', accountId: house.bankAccountId });
    // Unpaid recurring bills of December: 150.00 + 250.00 + 2225.80 = 2625.80.
    await insertMonthlyBill(house, 'Dízimo', '150.00');
    await insertMonthlyBill(house, 'Jiu jitsu', '250.00');
    await insertMonthlyBill(house, 'Aluguel', '2225.80');

    const overview = await getJson(house, `/v1/dashboard/overview?householdId=${house.householdId}&month=2026-12`);
    const forecast = await getJson(house, `/v1/dashboard/month-forecast?householdId=${house.householdId}&month=2026-12`);

    const overviewBrl = (overview.byCurrency as Array<Record<string, { minorUnits: number }>>)[0]!;
    expect(overviewBrl.cumulativeVariation!.minorUnits).toBe(152300);
    expect(overviewBrl.projectedBalance!.minorUnits).toBe(-110280);
    expect(overviewBrl.pendingRecurring!.minorUnits).toBe(262580);
    expect(overviewBrl.openInvoicesDue!.minorUnits).toBe(0);

    const forecastBrl = (forecast.byCurrency as Array<Record<string, { minorUnits: number }>>)[0]!;
    expect(forecastBrl.currentBalance!.minorUnits).toBe(152300);
    expect(forecastBrl.availableBalance!.minorUnits).toBe(152300);
    expect(forecastBrl.projectedBalance!.minorUnits).toBe(-110280);
    expect(forecastBrl.projectedLeftover!.minorUnits).toBe(-110280);
    expect(forecastBrl.pendingRecurring!.minorUnits).toBe(262580);
    expect(forecastBrl.openInvoices!.minorUnits).toBe(0);
    expect(forecastBrl.cardPurchases!.minorUnits).toBe(0);

    // November: card purchases are informational only, so no November outflow of 5.070,27.
    const november = await getJson(house, `/v1/dashboard/overview?householdId=${house.householdId}&month=2026-11`);
    const novemberBrl = (november.byCurrency as Array<Record<string, { minorUnits: number }>>)[0]!;
    expect(novemberBrl.expense!.minorUnits).toBe(0);
    expect(novemberBrl.cumulativeVariation!.minorUnits).toBe(0);
  });

  it('keeps an open card invoice due in the month as a projection deduction, and its purchases informational until paid', async () => {
    const house = await createHousehold('forecast-open-user');
    await insertRow(house, { type: 'INCOME', amount: '1000.00', date: '2026-11-02', accountId: house.bankAccountId, categoryName: 'SALARY' });
    const invoice = await insertInvoice({ house, cardAccountId: house.cardAccountId, periodStart: '2026-11-29', periodEnd: '2026-12-29', dueDate: '2026-12-15', status: 'OPEN', total: '400.00' });
    await insertRow(house, { type: 'EXPENSE', amount: '400.00', date: '2026-11-19', accountId: house.cardAccountId, invoiceId: invoice });

    const november = await getJson(house, `/v1/dashboard/overview?householdId=${house.householdId}&month=2026-11`);
    const novemberBrl = (november.byCurrency as Array<Record<string, { minorUnits: number }>>)[0]!;
    expect(novemberBrl.cardPurchases!.minorUnits).toBe(40000);
    expect(novemberBrl.expense!.minorUnits).toBe(0);
    expect(novemberBrl.cumulativeVariation!.minorUnits).toBe(100000);

    const overview = await getJson(house, `/v1/dashboard/overview?householdId=${house.householdId}&month=2026-12`);
    const forecast = await getJson(house, `/v1/dashboard/month-forecast?householdId=${house.householdId}&month=2026-12`);
    const overviewBrl = (overview.byCurrency as Array<Record<string, { minorUnits: number }>>)[0]!;
    const forecastBrl = (forecast.byCurrency as Array<Record<string, { minorUnits: number }>>)[0]!;
    expect(overviewBrl.openInvoicesDue!.minorUnits).toBe(40000);
    expect(overviewBrl.projectedBalance!.minorUnits).toBe(60000);
    expect(forecastBrl.openInvoices!.minorUnits).toBe(40000);
    expect(forecastBrl.projectedBalance!.minorUnits).toBe(60000);
    expect(forecastBrl.currentBalance!.minorUnits).toBe(overviewBrl.cumulativeVariation!.minorUnits);
  });

  it('rejects an invalid month and an invalid asOf', async () => {
    const house = await createHousehold('forecast-invalid-user');
    const badMonth = await app.inject({
      method: 'GET',
      url: `/v1/dashboard/month-forecast?householdId=${house.householdId}&month=2026-13`,
      headers: { authorization: `Bearer ${house.token}` },
    });
    expect(badMonth.statusCode).toBe(400);
    const badAsOf = await app.inject({
      method: 'GET',
      url: `/v1/dashboard/month-forecast?householdId=${house.householdId}&month=2026-10&asOf=15-10-2026`,
      headers: { authorization: `Bearer ${house.token}` },
    });
    expect(badAsOf.statusCode).toBe(400);
  });
});
