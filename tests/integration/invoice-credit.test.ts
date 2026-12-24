import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import type { Transaction } from '../../src/generated/prisma/client.js';
import type { prisma as PrismaInstance } from '../../src/shared/db/prisma.js';
import { disposeBootstrapTestDb, getBootstrapTestDb } from '../helpers/db-context.js';

const AUTH = { authorization: 'Bearer invoice-credit-user' };

let app: FastifyInstance;
let householdId: string;
let mutationCounter = 0;
let fixtureCounter = 0;

type InjectResponse = Awaited<ReturnType<FastifyInstance['inject']>>;
interface MoneyDto {
  minorUnits: number;
  currency: string;
}
interface Fixture {
  readonly invoiceId: string;
  readonly cardAccountId: string;
  readonly bankAccountId: string;
}

function nextMutationId(): string {
  mutationCounter += 1;
  return `c0de0000-0000-4000-8000-${mutationCounter.toString().padStart(12, '0')}`;
}

type PrismaClient = typeof PrismaInstance;

async function db(): Promise<PrismaClient> {
  const { prisma } = await import('../../src/shared/db/prisma.js');
  return prisma;
}

beforeAll(async () => {
  await getBootstrapTestDb();
  const { setTokenVerifier } = await import('../../src/shared/auth/token-verifier.js');
  const { bootstrapAuthenticatedUser } = await import('../../src/shared/auth/bootstrap.js');
  const { createTestApp } = await import('../helpers/app.js');
  setTokenVerifier({
    verify: async (token: string) => ({ uid: token, email: `${token}@example.com`, emailVerified: true }),
  });
  const user = await bootstrapAuthenticatedUser('invoice-credit-user', 'invoice-credit-user@example.com');
  householdId = user.householdId;
  app = await createTestApp();
});

afterAll(async () => {
  await app.close();
  await disposeBootstrapTestDb();
});

async function createFixture(): Promise<Fixture> {
  fixtureCounter += 1;
  const card = await app.inject({
    method: 'POST',
    url: '/v1/accounts',
    headers: AUTH,
    payload: {
      householdId,
      name: `Credit card ${fixtureCounter}`,
      type: 'CREDIT',
      currency: 'BRL',
      creditLimit: 5000,
      closingDay: 8,
      dueDay: 15,
    },
  });
  const cardAccountId = (card.json() as { data: { id: string } }).data.id;
  const bank = await app.inject({
    method: 'POST',
    url: '/v1/accounts',
    headers: AUTH,
    payload: {
      householdId,
      name: `Bank ${fixtureCounter}`,
      type: 'CHECKING',
      currency: 'BRL',
      balance: 5000,
    },
  });
  const bankAccountId = (bank.json() as { data: { id: string } }).data.id;
  const purchase = await app.inject({
    method: 'POST',
    url: '/v1/transactions',
    headers: AUTH,
    payload: {
      householdId,
      clientMutationId: nextMutationId(),
      kind: 'expense',
      amount: { minorUnits: 2500, currency: 'BRL' },
      categoryCode: 'FOOD',
      accountId: cardAccountId,
      occurredAt: '2026-11-09T12:00:00.000Z',
      timeZone: 'America/Sao_Paulo',
      paid: true,
    },
  });
  const invoiceId = (purchase.json() as { invoiceId: string }).invoiceId;
  return { invoiceId, cardAccountId, bankAccountId };
}

function postCredit(fixture: Fixture, expectedVersion: number, minorUnits: number, clientMutationId = nextMutationId(), currency = 'BRL'): Promise<InjectResponse> {
  return app.inject({
    method: 'POST',
    url: `/v1/credit-cards/invoices/${fixture.invoiceId}/credits`,
    headers: AUTH,
    payload: {
      clientMutationId,
      expectedVersion,
      amount: { minorUnits, currency },
      timeZone: 'America/Sao_Paulo',
    },
  });
}

function closeInvoice(fixture: Fixture, expectedVersion: number): Promise<InjectResponse> {
  return app.inject({
    method: 'POST',
    url: `/v1/credit-cards/invoices/${fixture.invoiceId}/close`,
    headers: AUTH,
    payload: { clientMutationId: nextMutationId(), expectedVersion },
  });
}

async function cardAvailableFromSummary(cardAccountId: string): Promise<MoneyDto> {
  const res = await app.inject({ method: 'GET', url: `/v1/accounts?householdId=${householdId}`, headers: AUTH });
  const accounts = (res.json() as {
    data: { accounts: Array<{ id: string; creditLimitSummary: { available: MoneyDto } | null }> };
  }).data.accounts;
  const card = accounts.find((account) => account.id === cardAccountId);
  if (!card?.creditLimitSummary) throw new Error('credit limit summary missing');
  return card.creditLimitSummary.available;
}

async function invoiceRow(invoiceId: string): Promise<{ version: number; status: string; totalAmount: { toFixed(digits: number): string } }> {
  return (await db()).creditCardInvoice.findUniqueOrThrow({ where: { id: invoiceId } });
}

async function accountVersion(accountId: string): Promise<number> {
  return (await (await db()).account.findUniqueOrThrow({ where: { id: accountId } })).version;
}

async function creditTransactionOf(invoiceId: string): Promise<Transaction> {
  return (await db()).transaction.findFirstOrThrow({
    where: { invoiceId, categoryName: 'INVOICE_CREDIT', deletedAt: null },
  });
}

describe('invoice credit (crédito de fatura)', () => {
  it('lança crédito em fatura aberta, reduz o total e bate o limite com o resumo', async () => {
    const fixture = await createFixture();
    const before = await cardAvailableFromSummary(fixture.cardAccountId);
    expect(before).toEqual({ minorUnits: 497500, currency: 'BRL' });

    const credit = await postCredit(fixture, 1, 1000);
    expect(credit.statusCode).toBe(201);
    expect(credit.json()).toMatchObject({
      credit: { amount: { minorUnits: 1000, currency: 'BRL' }, note: null },
      invoice: {
        id: fixture.invoiceId,
        status: 'OPEN',
        version: 2,
        totalAmount: { minorUnits: 1500, currency: 'BRL' },
        paidAmount: { minorUnits: 0, currency: 'BRL' },
        outstandingAmount: { minorUnits: 1500, currency: 'BRL' },
      },
      card: { availableLimit: { minorUnits: 498500, currency: 'BRL' } },
    });

    const summary = await cardAvailableFromSummary(fixture.cardAccountId);
    expect(summary).toEqual({ minorUnits: 498500, currency: 'BRL' });
    expect((credit.json() as { card: { availableLimit: MoneyDto } }).card.availableLimit).toEqual(summary);

    const tx = await creditTransactionOf(fixture.invoiceId);
    expect(tx.type).toBe('INCOME');
    expect(tx.paid).toBe(true);
    expect(tx.accountId).toBe(fixture.cardAccountId);
  });

  it('recusa crédito acima do saldo em aberto e não altera nada', async () => {
    const fixture = await createFixture();
    const before = await cardAvailableFromSummary(fixture.cardAccountId);

    const refused = await postCredit(fixture, 1, 2501);
    expect(refused.statusCode).toBe(400);
    expect((refused.json() as { error: { code: string } }).error.code).toBe('CREDIT_EXCEEDS_OUTSTANDING');

    const row = await invoiceRow(fixture.invoiceId);
    expect(row.version).toBe(1);
    expect(row.totalAmount.toFixed(2)).toBe('25.00');
    expect(await cardAvailableFromSummary(fixture.cardAccountId)).toEqual(before);
  });

  it('recusa crédito com versão desatualizada', async () => {
    const fixture = await createFixture();
    const first = await postCredit(fixture, 1, 500);
    expect(first.statusCode).toBe(201);

    const stale = await postCredit(fixture, 1, 500);
    expect(stale.statusCode).toBe(409);
    expect((stale.json() as { error: { code: string } }).error.code).toBe('VERSION_CONFLICT');
  });

  it('recusa crédito em fatura fechada', async () => {
    const fixture = await createFixture();
    const closed = await closeInvoice(fixture, 1);
    expect(closed.statusCode).toBe(200);

    const refused = await postCredit(fixture, 2, 1000);
    expect(refused.statusCode).toBe(409);
    expect((refused.json() as { error: { code: string } }).error.code).toBe('INVOICE_NOT_OPEN');
  });

  it('recusa crédito em moeda diferente da fatura', async () => {
    const fixture = await createFixture();
    const refused = await postCredit(fixture, 1, 1000, nextMutationId(), 'USD');
    expect(refused.statusCode).toBe(400);
  });

  it('apaga o crédito enquanto a fatura está aberta e restaura total e limite', async () => {
    const fixture = await createFixture();
    const before = await cardAvailableFromSummary(fixture.cardAccountId);
    const credit = await postCredit(fixture, 1, 1000);
    expect(credit.statusCode).toBe(201);
    const transactionId = (credit.json() as { credit: { transactionId: string } }).credit.transactionId;

    const removed = await app.inject({
      method: 'DELETE',
      url: `/v1/credit-cards/invoices/${fixture.invoiceId}/credits/${transactionId}`,
      headers: AUTH,
      payload: { clientMutationId: nextMutationId(), expectedVersion: 2 },
    });
    expect(removed.statusCode).toBe(200);
    expect(removed.json()).toMatchObject({
      invoice: { status: 'OPEN', totalAmount: { minorUnits: 2500, currency: 'BRL' } },
    });

    const row = await invoiceRow(fixture.invoiceId);
    expect(row.totalAmount.toFixed(2)).toBe('25.00');
    expect(await cardAvailableFromSummary(fixture.cardAccountId)).toEqual(before);
  });

  it('bloqueia edição e exclusão genérica do crédito', async () => {
    const fixture = await createFixture();
    const credit = await postCredit(fixture, 1, 1000);
    expect(credit.statusCode).toBe(201);
    const tx = await creditTransactionOf(fixture.invoiceId);

    const patched = await app.inject({
      method: 'PATCH',
      url: `/v1/transactions/${tx.id}`,
      headers: AUTH,
      payload: { clientMutationId: nextMutationId(), expectedVersion: tx.version, note: 'trocar' },
    });
    expect(patched.statusCode).toBe(409);
    expect((patched.json() as { error: { code: string } }).error.code).toBe('INVOICE_CREDIT_IMMUTABLE');

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/v1/transactions/${tx.id}?clientMutationId=${nextMutationId()}&expectedVersion=${tx.version}`,
      headers: AUTH,
    });
    expect(deleted.statusCode).toBe(409);
    expect((deleted.json() as { error: { code: string } }).error.code).toBe('INVOICE_CREDIT_IMMUTABLE');
  });

  it('bloqueia edição e exclusão do crédito também pelas rotas legadas de transações', async () => {
    const fixture = await createFixture();
    const credit = await postCredit(fixture, 1, 1000);
    expect(credit.statusCode).toBe(201);
    const tx = await creditTransactionOf(fixture.invoiceId);

    const patched = await app.inject({
      method: 'PATCH',
      url: `/transactions/${tx.id}`,
      headers: AUTH,
      payload: { description: 'trocar' },
    });
    expect(patched.statusCode).toBe(409);
    expect((patched.json() as { error: { code: string } }).error.code).toBe('INVOICE_CREDIT_IMMUTABLE');

    const deleted = await app.inject({ method: 'DELETE', url: `/transactions/${tx.id}`, headers: AUTH });
    expect(deleted.statusCode).toBe(409);
    expect((deleted.json() as { error: { code: string } }).error.code).toBe('INVOICE_CREDIT_IMMUTABLE');

    const batch = await app.inject({
      method: 'DELETE',
      url: '/transactions/batch',
      headers: AUTH,
      payload: { householdId, transactionIds: [tx.id] },
    });
    expect(batch.statusCode).toBe(409);
    expect((batch.json() as { error: { code: string } }).error.code).toBe('INVOICE_CREDIT_IMMUTABLE');

    expect((await invoiceRow(fixture.invoiceId)).version).toBe(2);
  });

  it('repete o mesmo crédito com o mesmo clientMutationId sem duplicar', async () => {
    const fixture = await createFixture();
    const clientMutationId = nextMutationId();
    const first = await postCredit(fixture, 1, 1000, clientMutationId);
    const replay = await postCredit(fixture, 1, 1000, clientMutationId);
    expect(first.statusCode).toBe(201);
    expect(replay.statusCode).toBeLessThan(300);
    expect((replay.json() as { credit: { transactionId: string } }).credit.transactionId)
      .toBe((first.json() as { credit: { transactionId: string } }).credit.transactionId);

    const count = await (await db()).transaction.count({
      where: { invoiceId: fixture.invoiceId, categoryName: 'INVOICE_CREDIT' },
    });
    expect(count).toBe(1);
    expect((await invoiceRow(fixture.invoiceId)).version).toBe(2);
  });

  it('paga o restante da fatura depois do crédito', async () => {
    const fixture = await createFixture();
    const credit = await postCredit(fixture, 1, 1000);
    expect(credit.statusCode).toBe(201);
    const closed = await closeInvoice(fixture, 2);
    expect(closed.statusCode).toBe(200);

    const prisma = await db();
    const paid = await app.inject({
      method: 'POST',
      url: `/v1/credit-cards/invoices/${fixture.invoiceId}/pay`,
      headers: AUTH,
      payload: {
        clientMutationId: nextMutationId(),
        expectedVersion: 3,
        expectedCardVersion: await accountVersion(fixture.cardAccountId),
        sourceAccountId: fixture.bankAccountId,
        expectedSourceVersion: await accountVersion(fixture.bankAccountId),
        amount: { minorUnits: 1500, currency: 'BRL' },
        timeZone: 'America/Sao_Paulo',
      },
    });
    expect(paid.statusCode).toBe(200);
    expect(paid.json()).toMatchObject({
      invoiceId: fixture.invoiceId,
      status: 'PAID',
      paidAmount: { minorUnits: 1500, currency: 'BRL' },
      outstandingAmount: { minorUnits: 0, currency: 'BRL' },
    });
    const row = await prisma.creditCardInvoice.findUniqueOrThrow({ where: { id: fixture.invoiceId } });
    expect(row.status).toBe('PAID');
  });

  it('liquida fatura zerada pelo crédito total sem transação de pagamento', async () => {
    const fixture = await createFixture();
    const credit = await postCredit(fixture, 1, 2500);
    expect(credit.statusCode).toBe(201);
    expect((credit.json() as { invoice: { outstandingAmount: MoneyDto } }).invoice.outstandingAmount)
      .toEqual({ minorUnits: 0, currency: 'BRL' });
    const closed = await closeInvoice(fixture, 2);
    expect(closed.statusCode).toBe(200);

    const paid = await app.inject({
      method: 'POST',
      url: `/v1/credit-cards/invoices/${fixture.invoiceId}/pay`,
      headers: AUTH,
      payload: {
        clientMutationId: nextMutationId(),
        expectedVersion: 3,
        expectedCardVersion: await accountVersion(fixture.cardAccountId),
        amount: { minorUnits: 0, currency: 'BRL' },
        timeZone: 'America/Sao_Paulo',
      },
    });
    expect(paid.statusCode).toBe(200);
    expect(paid.json()).toMatchObject({ status: 'PAID', paymentId: null, transactionId: null });
  });
});
