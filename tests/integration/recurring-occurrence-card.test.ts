import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Prisma, type PrismaClient } from '../../src/generated/prisma/client.js';

import { disposeBootstrapTestDb, getBootstrapTestDb } from '../helpers/db-context.js';

let app: FastifyInstance;
let prisma: PrismaClient;
let householdId: string;
let checkingId: string;
let cardId: string;

beforeAll(async () => {
  await getBootstrapTestDb();
  const { bootstrapAuthenticatedUser } = await import('../../src/shared/auth/bootstrap.js');
  const db = await import('../../src/shared/db/prisma.js');
  const { setTokenVerifier } = await import('../../src/shared/auth/token-verifier.js');
  const { createTestApp } = await import('../helpers/app.js');
  prisma = db.prisma;
  setTokenVerifier({
    verify: async (token: string) => ({ uid: token, email: 'recurring-card@example.com', emailVerified: true }),
  });
  const user = await bootstrapAuthenticatedUser('recurring-card-user', 'recurring-card@example.com');
  householdId = user.householdId;
  const checking = await prisma.account.create({
    data: {
      householdId,
      name: 'Checking for card test',
      type: 'CHECKING',
      currency: 'BRL',
      balance: new Prisma.Decimal('100.00'),
      availableBalance: new Prisma.Decimal('100.00'),
      totalBalance: new Prisma.Decimal('100.00'),
      allocatedBalance: new Prisma.Decimal('0.00'),
    },
  });
  checkingId = checking.id;
  const card = await prisma.account.create({
    data: {
      householdId,
      name: 'Card for recurring test',
      type: 'CREDIT',
      currency: 'BRL',
      balance: new Prisma.Decimal('0.00'),
      availableBalance: new Prisma.Decimal('1000.00'),
      totalBalance: new Prisma.Decimal('0.00'),
      allocatedBalance: new Prisma.Decimal('0.00'),
      creditLimit: new Prisma.Decimal('1000.00'),
      closingDay: 3,
      dueDay: 10,
    },
  });
  cardId = card.id;
  app = await createTestApp();
});

afterAll(async () => {
  await app.close();
  await disposeBootstrapTestDb();
});

describe('recurring occurrence paid with a credit card', () => {
  it('charges the card, links the expense to an invoice and keeps the scheduled account for the schedule', async () => {
    const today = new Date();
    const date = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate())).toISOString().slice(0, 10);
    const recurring = await prisma.recurringTransaction.create({
      data: {
        householdId,
        accountId: checkingId,
        categoryName: 'FOOD',
        amount: new Prisma.Decimal('25.00'),
        frequency: 'MONTHLY',
        startDate: new Date(`${date}T00:00:00.000Z`),
        nextRunAt: new Date(`${date}T00:00:00.000Z`),
      },
    });
    const response = await app.inject({
      method: 'POST',
      url: `/v1/recurring-transactions/${recurring.id}/occurrences/${date}/pay`,
      headers: { authorization: 'Bearer recurring-card-user' },
      payload: {
        householdId,
        accountId: cardId,
        amount: { minorUnits: 2500, currency: 'BRL' },
        clientMutationId: '3f1c2a7e-8b4d-4e6a-9c1f-5d2b7a9e0c11',
      },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { transactionId: string; accountId: string; status: string };
    expect(body).toMatchObject({ accountId: cardId, status: 'PAID' });

    const transaction = await prisma.transaction.findUniqueOrThrow({ where: { id: body.transactionId } });
    expect(transaction.accountId).toBe(cardId);
    expect(transaction.paid).toBe(true);
    expect(transaction.invoiceId).not.toBeNull();

    const invoice = await prisma.creditCardInvoice.findUniqueOrThrow({ where: { id: transaction.invoiceId! } });
    expect(invoice.cardAccountId).toBe(cardId);

    const checking = await prisma.account.findUniqueOrThrow({ where: { id: checkingId } });
    expect(checking.availableBalance.toString()).toBe('100');
  });

  it('refuses to move an already paid occurrence to another account', async () => {
    const today = new Date();
    const date = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate())).toISOString().slice(0, 10);
    const recurring = await prisma.recurringTransaction.create({
      data: {
        householdId,
        accountId: checkingId,
        categoryName: 'FOOD',
        amount: new Prisma.Decimal('12.00'),
        frequency: 'MONTHLY',
        startDate: new Date(`${date}T00:00:00.000Z`),
        nextRunAt: new Date(`${date}T00:00:00.000Z`),
      },
    });
    const first = await app.inject({
      method: 'POST',
      url: `/v1/recurring-transactions/${recurring.id}/occurrences/${date}/pay`,
      headers: { authorization: 'Bearer recurring-card-user' },
      payload: { householdId, accountId: cardId, amount: { minorUnits: 1200, currency: 'BRL' }, clientMutationId: '5a9e0d11-2c3b-4f7e-8a6d-1b2c3d4e5f60' },
    });
    expect(first.statusCode).toBe(200);
    const second = await app.inject({
      method: 'POST',
      url: `/v1/recurring-transactions/${recurring.id}/occurrences/${date}/pay`,
      headers: { authorization: 'Bearer recurring-card-user' },
      payload: { householdId, accountId: checkingId, amount: { minorUnits: 1200, currency: 'BRL' }, clientMutationId: '6b0f1e22-3d4c-4a8f-9b7e-2c3d4e5f6071' },
    });
    expect(second.statusCode).toBe(409);
  });
});
