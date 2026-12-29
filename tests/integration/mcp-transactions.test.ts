import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Response as LightMyRequestResponse } from 'light-my-request';
import { randomUUID } from 'node:crypto';
import { Prisma } from '../../src/generated/prisma/client.js';

import { disposeBootstrapTestDb, getBootstrapTestDb } from '../helpers/db-context.js';

let app: FastifyInstance;

interface Party {
  readonly firebaseToken: string;
  readonly userId: string;
  readonly householdId: string;
  readonly accountId: string;
}

async function createParty(firebaseToken: string): Promise<Party> {
  const { setTokenVerifier } = await import('../../src/shared/auth/token-verifier.js');
  const { bootstrapAuthenticatedUser } = await import('../../src/shared/auth/bootstrap.js');
  const { prisma } = await import('../../src/shared/db/prisma.js');
  setTokenVerifier({
    verify: async (incoming: string) => {
      if (incoming.startsWith('mdsc_')) throw new Error('not a Firebase ID token');
      return { uid: incoming, email: `${incoming}@example.com`, emailVerified: true };
    },
  });
  const user = await bootstrapAuthenticatedUser(firebaseToken, `${firebaseToken}@example.com`);
  const account = await prisma.account.create({
    data: { householdId: user.householdId, name: `${firebaseToken} BRL`, type: 'CHECKING', currency: 'BRL', availableBalance: new Prisma.Decimal('500.00') },
  });
  return { firebaseToken, userId: user.userId, householdId: user.householdId, accountId: account.id };
}

async function createToken(owner: Party): Promise<{ tokenId: string; token: string }> {
  const response = await app.inject({
    method: 'POST',
    url: '/v1/shortcut-tokens',
    headers: { authorization: `Bearer ${owner.firebaseToken}` },
    payload: { deviceName: 'MCP', scopes: ['transactions:create'], householdId: owner.householdId },
  });
  expect(response.statusCode).toBe(201);
  const data = response.json().data as { tokenId: string; token: string };
  return { tokenId: data.tokenId, token: data.token };
}

const MCP_HEADERS = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };

function mcpPost(token: string | null, body: unknown): Promise<LightMyRequestResponse> {
  return app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { ...MCP_HEADERS, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    payload: body as Record<string, unknown>,
  });
}

function createExpenseCall(accountId: string, id: number): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: {
      name: 'create_expense',
      arguments: {
        clientMutationId: randomUUID(),
        amount: { minorUnits: 1250, currency: 'BRL' },
        categoryCode: 'FOOD',
        accountId,
        occurredAt: new Date(Date.now() - 60_000).toISOString(),
        timeZone: 'America/Sao_Paulo',
        note: 'Café via MCP',
      },
    },
  };
}

beforeAll(async () => {
  await getBootstrapTestDb();
  await import('../../src/shared/db/prisma.js');
  await import('../../src/shared/auth/bootstrap.js');
  const { createTestApp } = await import('../helpers/app.js');
  app = await createTestApp();
});

afterAll(async () => {
  await app.close();
  await disposeBootstrapTestDb();
});

describe('MCP transactions endpoint', () => {
  it('lists exactly one tool, create_expense, with no delete, update or list tools', async () => {
    const owner = await createParty('mcp-list');
    const { token } = await createToken(owner);

    const response = await mcpPost(token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(response.statusCode).toBe(200);
    const tools = (response.json().result as { tools: Array<{ name: string }> }).tools;
    expect(tools.map((tool) => tool.name)).toEqual(['create_expense']);
  });

  it('creates an expense through the device token and records the use', async () => {
    const owner = await createParty('mcp-create');
    const { tokenId, token } = await createToken(owner);

    const response = await mcpPost(token, createExpenseCall(owner.accountId, 2));
    expect(response.statusCode).toBe(200);
    const result = response.json().result as { isError: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0].text)).toMatchObject({ kind: 'expense', amount: { minorUnits: 1250, currency: 'BRL' } });

    const { prisma } = await import('../../src/shared/db/prisma.js');
    const uses = await prisma.shortcutTokenEvent.count({ where: { tokenId, action: 'USED', outcome: '201' } });
    expect(uses).toBe(1);
  });

  it('rejects a missing, unknown or non-device token with 401', async () => {
    const none = await mcpPost(null, { jsonrpc: '2.0', id: 3, method: 'tools/list' });
    expect(none.statusCode).toBe(401);

    const unknown = await mcpPost('mdsc_not-a-real-token', { jsonrpc: '2.0', id: 4, method: 'tools/list' });
    expect(unknown.statusCode).toBe(401);
  });

  it('refuses GET because the server is stateless and has no SSE stream', async () => {
    const response = await app.inject({ method: 'GET', url: '/mcp', headers: { accept: 'text/event-stream' } });
    expect(response.statusCode).toBe(405);
  });

  it('allows the 20th creation in 24 hours and refuses the 21st, reading the count from the database', async () => {
    const owner = await createParty('mcp-limit');
    const { tokenId, token } = await createToken(owner);

    const { prisma } = await import('../../src/shared/db/prisma.js');
    // Seed 19 earlier creations, as if made in earlier requests or on another device of the same user.
    await prisma.shortcutTokenEvent.createMany({
      data: Array.from({ length: 19 }, () => ({ tokenId, action: 'USED', outcome: '201' })),
    });

    const twentieth = await mcpPost(token, createExpenseCall(owner.accountId, 5));
    const twentiethResult = twentieth.json().result as { isError: boolean };
    expect(twentiethResult.isError).toBe(false);

    const twentyFirst = await mcpPost(token, createExpenseCall(owner.accountId, 6));
    const twentyFirstResult = twentyFirst.json().result as { isError: boolean; content: Array<{ text: string }> };
    expect(twentyFirstResult.isError).toBe(true);
    expect(twentyFirstResult.content[0].text).toContain('Limite diário de 20');

    const total = await prisma.shortcutTokenEvent.count({ where: { tokenId, action: 'USED', outcome: '201' } });
    expect(total).toBe(20);
  });
});
