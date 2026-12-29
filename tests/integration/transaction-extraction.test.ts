import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import type { prisma as PrismaInstance } from '../../src/shared/db/prisma.js';
import type { ExtractionResult, ProviderProposal, TransactionExtractionPort } from '../../src/modules/transaction-extraction/transaction-extraction.port.js';
import { FakeTransactionExtractionPort } from '../fakes/fake-transaction-extraction.port.js';
import { disposeBootstrapTestDb, getBootstrapTestDb } from '../helpers/db-context.js';

const AUTH = { authorization: 'Bearer tx-extraction-user' };
const EXTRACT = '/v1/transaction-extractions';
const CONFIRM = '/v1/transaction-extractions/confirm';

type PrismaClient = typeof PrismaInstance;
type InjectResponse = Awaited<ReturnType<FastifyInstance['inject']>>;

interface ErrorBody {
  success: false;
  error: { code: string; details?: { index: number } };
}

let setupApp: FastifyInstance;
const openApps: FastifyInstance[] = [];
let householdId: string;
let mutationCounter = 0;
let cardCounter = 0;

function nextMutationId(): string {
  mutationCounter += 1;
  return `e0de0000-0000-4000-8000-${mutationCounter.toString().padStart(12, '0')}`;
}

async function db(): Promise<PrismaClient> {
  const { prisma } = await import('../../src/shared/db/prisma.js');
  return prisma;
}

/** Date `days` ago in UTC, as YYYY-MM-DD. Keeps the fixtures inside the extraction window whatever the clock says. */
function dayAgo(days: number): string {
  return new Date(Date.now() - (days * 1000 * 60 * 60 * 24)).toISOString().slice(0, 10);
}

function jpeg(): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(256, 1)]);
}

function proposal(overrides: Partial<ProviderProposal> = {}): ProviderProposal {
  return {
    kind: 'expense',
    amount: { minorUnits: 2500, currency: 'BRL' },
    occurredOn: dayAgo(2),
    timeZone: 'America/Sao_Paulo',
    categoryCode: 'FOOD',
    note: 'Padaria',
    cardHint: null,
    confidence: 0.9,
    ...overrides,
  };
}

/** Extraction routes on their own Fastify instance, with the flag on and a canned provider. */
async function extractionAppWith(port: TransactionExtractionPort | null): Promise<FastifyInstance> {
  const Fastify = (await import('fastify')).default;
  const { errorHandler } = await import('../../src/shared/errors/error-handler.js');
  const { transactionExtractionRoutes } = await import('../../src/modules/transaction-extraction/transaction-extraction.v1.routes.js');
  const { ExtractionQuota } = await import('../../src/modules/transaction-extraction/extraction-quota.js');
  const app = Fastify();
  app.setErrorHandler(errorHandler);
  await app.register(transactionExtractionRoutes, {
    prefix: '/v1/transaction-extractions',
    enabled: true,
    port,
    quota: new ExtractionQuota(),
  });
  await app.ready();
  openApps.push(app);
  return app;
}

async function providerReturning(result: ExtractionResult): Promise<FakeTransactionExtractionPort> {
  return new FakeTransactionExtractionPort(result);
}

async function postImage(app: FastifyInstance, url: string, payload: Buffer | string, contentType = 'image/jpeg'): Promise<InjectResponse> {
  return app.inject({ method: 'POST', url, headers: { ...AUTH, 'content-type': contentType }, payload });
}

async function createAccount(name: string, type: 'CREDIT' | 'CHECKING'): Promise<string> {
  cardCounter += 1;
  const body = type === 'CREDIT'
    ? { householdId, name: `${name} ${cardCounter}`, type, currency: 'BRL', creditLimit: 5000, closingDay: 8, dueDay: 15 }
    : { householdId, name: `${name} ${cardCounter}`, type, currency: 'BRL', balance: 5000 };
  const response = await setupApp.inject({ method: 'POST', url: '/v1/accounts', headers: AUTH, payload: body });
  return (response.json() as { data: { id: string } }).data.id;
}

function confirmItem(accountId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    clientMutationId: nextMutationId(),
    kind: 'expense',
    amount: { minorUnits: 1000, currency: 'BRL' },
    categoryCode: 'FOOD',
    accountId,
    occurredAt: `${dayAgo(2)}T15:00:00.000Z`,
    timeZone: 'America/Sao_Paulo',
    paid: true,
    ...overrides,
  };
}

beforeAll(async () => {
  await getBootstrapTestDb();
  const { setTokenVerifier } = await import('../../src/shared/auth/token-verifier.js');
  const { bootstrapAuthenticatedUser } = await import('../../src/shared/auth/bootstrap.js');
  const { createTestApp } = await import('../helpers/app.js');
  setTokenVerifier({
    verify: async (token: string) => ({ uid: token, email: `${token}@example.com`, emailVerified: true }),
  });
  const user = await bootstrapAuthenticatedUser('tx-extraction-user', 'tx-extraction-user@example.com');
  householdId = user.householdId;
  setupApp = await createTestApp();
  openApps.push(setupApp);
});

afterAll(async () => {
  for (const app of openApps) {
    await app.close();
  }
  await disposeBootstrapTestDb();
});

describe('transaction extraction feature flag', () => {
  it('answers 404 on both routes when TRANSACTION_EXTRACTION_ENABLED is off (default)', async () => {
    const extract = await postImage(setupApp, EXTRACT, jpeg());
    expect(extract.statusCode).toBe(404);

    const confirm = await setupApp.inject({ method: 'POST', url: CONFIRM, headers: AUTH, payload: { items: [] } });
    expect(confirm.statusCode).toBe(404);
  });
});

describe('POST /v1/transaction-extractions', () => {
  it('returns proposals, attaches the card and flags a likely duplicate', async () => {
    const card = await createAccount('Visa', 'CREDIT');
    const bank = await createAccount('Conta', 'CHECKING');
    const existing = await setupApp.inject({
      method: 'POST',
      url: '/v1/transactions',
      headers: AUTH,
      payload: {
        householdId,
        clientMutationId: nextMutationId(),
        kind: 'expense',
        amount: { minorUnits: 2500, currency: 'BRL' },
        categoryCode: 'FOOD',
        accountId: bank,
        occurredAt: `${dayAgo(2)}T15:00:00.000Z`,
        timeZone: 'America/Sao_Paulo',
        paid: true,
      },
    });
    expect(existing.statusCode).toBe(201);

    const port = await providerReturning({
      proposals: [proposal(), proposal({ amount: { minorUnits: 9999, currency: 'BRL' } })],
      warnings: ['Uma linha ilegível foi ignorada'],
    });
    const app = await extractionAppWith(port);

    const response = await postImage(app, `${EXTRACT}?cardAccountId=${card}`, jpeg());
    expect(response.statusCode).toBe(200);
    const body = response.json() as { success: true; data: { proposals: Array<Record<string, unknown>>; warnings: string[] } };
    expect(body.data.proposals).toHaveLength(2);
    expect(body.data.proposals[0]).toMatchObject({ accountId: card, duplicateHint: true, categoryCode: 'FOOD' });
    expect(body.data.proposals[1]).toMatchObject({ accountId: card, duplicateHint: false });
    expect(body.data.warnings).toEqual(['Uma linha ilegível foi ignorada']);
    expect(port.calls[0]?.image.mimeType).toBe('image/jpeg');
  });

  it('answers 401 without a token', async () => {
    const app = await extractionAppWith(await providerReturning({ proposals: [proposal()], warnings: [] }));
    const response = await app.inject({ method: 'POST', url: EXTRACT, headers: { 'content-type': 'image/jpeg' }, payload: jpeg() });
    expect(response.statusCode).toBe(401);
  });

  it('answers 415 for a type that is not JPEG, PNG or WebP', async () => {
    const app = await extractionAppWith(await providerReturning({ proposals: [proposal()], warnings: [] }));
    const response = await postImage(app, EXTRACT, 'not an image', 'text/plain');
    expect(response.statusCode).toBe(415);
    const json = await postImage(app, EXTRACT, '{"a":1}', 'application/json');
    expect(json.statusCode).toBe(415);
  });

  it('answers 413 above 2 MB', async () => {
    const app = await extractionAppWith(await providerReturning({ proposals: [proposal()], warnings: [] }));
    const oversized = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(2 * 1024 * 1024, 1)]);
    const response = await postImage(app, EXTRACT, oversized);
    expect(response.statusCode).toBe(413);
  });

  it('answers 400 EMPTY_BODY for an empty image', async () => {
    const app = await extractionAppWith(await providerReturning({ proposals: [proposal()], warnings: [] }));
    const response = await postImage(app, EXTRACT, Buffer.alloc(0));
    expect(response.statusCode).toBe(400);
    expect((response.json() as ErrorBody).error.code).toBe('EMPTY_BODY');
  });

  it('answers 400 IMAGE_UNREADABLE when the bytes do not match the declared type', async () => {
    const app = await extractionAppWith(await providerReturning({ proposals: [proposal()], warnings: [] }));
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const response = await postImage(app, EXTRACT, pngBytes, 'image/jpeg');
    expect(response.statusCode).toBe(400);
    expect((response.json() as ErrorBody).error.code).toBe('IMAGE_UNREADABLE');
  });

  it('answers 422 ACCOUNT_NOT_FOUND for an unknown card and ACCOUNT_NOT_CREDIT_CARD for a bank account', async () => {
    const app = await extractionAppWith(await providerReturning({ proposals: [proposal()], warnings: [] }));
    const bank = await createAccount('Poupança', 'CHECKING');

    const unknown = await postImage(app, `${EXTRACT}?cardAccountId=00000000-0000-4000-8000-000000000001`, jpeg());
    expect(unknown.statusCode).toBe(422);
    expect((unknown.json() as ErrorBody).error.code).toBe('ACCOUNT_NOT_FOUND');

    const notCard = await postImage(app, `${EXTRACT}?cardAccountId=${bank}`, jpeg());
    expect(notCard.statusCode).toBe(422);
    expect((notCard.json() as ErrorBody).error.code).toBe('ACCOUNT_NOT_CREDIT_CARD');
  });

  it('answers 400 NO_TRANSACTIONS when the provider finds nothing', async () => {
    const app = await extractionAppWith(await providerReturning({ proposals: [], warnings: ['Nada legível'] }));
    const response = await postImage(app, EXTRACT, jpeg());
    expect(response.statusCode).toBe(400);
    expect((response.json() as ErrorBody).error.code).toBe('NO_TRANSACTIONS');
  });

  it('answers 503 PROVIDER_UNAVAILABLE without a provider key, and does not use up the quota', async () => {
    const unconfigured = await extractionAppWith(null);
    const response = await postImage(unconfigured, EXTRACT, jpeg());
    expect(response.statusCode).toBe(503);
    expect((response.json() as ErrorBody).error.code).toBe('PROVIDER_UNAVAILABLE');
  });

  it('answers 429 EXTRACTION_QUOTA on the 5th extraction of the day', async () => {
    const port = await providerReturning({ proposals: [proposal()], warnings: [] });
    const app = await extractionAppWith(port);
    const statuses: number[] = [];
    for (let index = 0; index < 5; index += 1) {
      const response = await postImage(app, EXTRACT, jpeg());
      statuses.push(response.statusCode);
    }
    expect(statuses).toEqual([200, 200, 200, 200, 429]);
    expect(port.calls).toHaveLength(4);
    const last = await postImage(app, EXTRACT, jpeg());
    expect((last.json() as ErrorBody).error.code).toBe('EXTRACTION_QUOTA');
  });
});

describe('POST /v1/transaction-extractions/confirm', () => {
  it('saves the batch, and recalculates the card available limit from its invoice in the same transaction', async () => {
    const app = await extractionAppWith(null);
    const card = await createAccount('Mastercard', 'CREDIT');
    const bank = await createAccount('Corrente', 'CHECKING');
    const cardItem = confirmItem(card, { amount: { minorUnits: 100000, currency: 'BRL' } });
    const bankItem = confirmItem(bank, { amount: { minorUnits: 50000, currency: 'BRL' } });

    const response = await app.inject({ method: 'POST', url: CONFIRM, headers: AUTH, payload: { items: [cardItem, bankItem] } });
    expect(response.statusCode).toBe(201);
    const body = response.json() as { success: true; data: { transactionIds: string[] } };
    expect(body.data.transactionIds).toHaveLength(2);

    const prisma = await db();
    const saved = await prisma.transaction.findMany({
      where: { clientMutationId: { in: [cardItem.clientMutationId as string, bankItem.clientMutationId as string] } },
    });
    expect(saved).toHaveLength(2);

    const cardAccount = await prisma.account.findUniqueOrThrow({ where: { id: card } });
    expect(Number(cardAccount.availableLimit)).toBe(5000 - 1000);
  });

  it('replays the same batch with the same ids and does not charge the card twice', async () => {
    const app = await extractionAppWith(null);
    const card = await createAccount('Elo', 'CREDIT');
    const item = confirmItem(card, { amount: { minorUnits: 30000, currency: 'BRL' } });

    const first = await app.inject({ method: 'POST', url: CONFIRM, headers: AUTH, payload: { items: [item] } });
    const second = await app.inject({ method: 'POST', url: CONFIRM, headers: AUTH, payload: { items: [item] } });
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    expect((second.json() as { data: { transactionIds: string[] } }).data.transactionIds)
      .toEqual((first.json() as { data: { transactionIds: string[] } }).data.transactionIds);

    const prisma = await db();
    const cardAccount = await prisma.account.findUniqueOrThrow({ where: { id: card } });
    expect(Number(cardAccount.availableLimit)).toBe(5000 - 300);
  });

  it('answers 409 CLIENT_MUTATION_CONFLICT when a clientMutationId comes back with different content', async () => {
    const app = await extractionAppWith(null);
    const bank = await createAccount('Dinheiro', 'CHECKING');
    const item = confirmItem(bank);
    const created = await app.inject({ method: 'POST', url: CONFIRM, headers: AUTH, payload: { items: [item] } });
    expect(created.statusCode).toBe(201);

    const changed = await app.inject({
      method: 'POST',
      url: CONFIRM,
      headers: AUTH,
      payload: { items: [{ ...item, amount: { minorUnits: 7777, currency: 'BRL' } }] },
    });
    expect(changed.statusCode).toBe(409);
    expect((changed.json() as ErrorBody).error.code).toBe('CLIENT_MUTATION_CONFLICT');
  });

  it('answers 422 ACCOUNT_NOT_FOUND for an account outside the household', async () => {
    const app = await extractionAppWith(null);
    const response = await app.inject({
      method: 'POST',
      url: CONFIRM,
      headers: AUTH,
      payload: { items: [confirmItem('00000000-0000-4000-8000-000000000002')] },
    });
    expect(response.statusCode).toBe(422);
    expect((response.json() as ErrorBody).error.code).toBe('ACCOUNT_NOT_FOUND');
  });

  it('answers 400 ITEM_INVALID with the index of the bad item, and saves nothing from the batch', async () => {
    const app = await extractionAppWith(null);
    const bank = await createAccount('Carteira', 'CHECKING');
    const good = confirmItem(bank, { amount: { minorUnits: 4321, currency: 'BRL' } });
    const bad = confirmItem(bank, { amount: { minorUnits: 0, currency: 'BRL' } });

    const response = await app.inject({ method: 'POST', url: CONFIRM, headers: AUTH, payload: { items: [good, bad] } });
    expect(response.statusCode).toBe(400);
    const body = response.json() as ErrorBody;
    expect(body.error.code).toBe('ITEM_INVALID');
    expect(body.error.details).toEqual({ index: 1 });

    const prisma = await db();
    const saved = await prisma.transaction.count({ where: { clientMutationId: good.clientMutationId as string } });
    expect(saved).toBe(0);
  });

  it('answers 400 when the batch has no items or more than 10', async () => {
    const app = await extractionAppWith(null);
    const bank = await createAccount('Vazio', 'CHECKING');
    const empty = await app.inject({ method: 'POST', url: CONFIRM, headers: AUTH, payload: { items: [] } });
    expect(empty.statusCode).toBe(400);
    const tooMany = await app.inject({
      method: 'POST',
      url: CONFIRM,
      headers: AUTH,
      payload: { items: Array.from({ length: 11 }, () => confirmItem(bank)) },
    });
    expect(tooMany.statusCode).toBe(400);
  });
});
