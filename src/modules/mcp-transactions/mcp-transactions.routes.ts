import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { prisma } from '../../shared/db/prisma.js';
import { hashShortcutToken } from '../shortcut-tokens/shortcut-token.crypto.js';
import {
  SHORTCUT_RATE_LIMIT_PER_MINUTE,
  shortcutTransactionSchema,
} from '../shortcut-tokens/shortcut-tokens.schema.js';
import {
  MCP_DAILY_TRANSACTION_LIMIT,
  MCP_DAILY_WINDOW_MS,
  countUserCreatesSince,
} from './mcp-transactions.limits.js';

/** Tool input mirrors POST /v1/shortcut/transactions, minus fields the tool fixes (expense, paid). */
const createExpenseInputShape = shortcutTransactionSchema.omit({ kind: true, paid: true }).shape;

function bearerToken(request: FastifyRequest): string | null {
  const [scheme, token] = (request.headers.authorization ?? '').split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token) return null;
  return token;
}

function textResult(text: string, isError = false): { content: Array<{ type: 'text'; text: string }>; isError: boolean } {
  return { content: [{ type: 'text' as const, text }], isError };
}

/**
 * Stateless MCP endpoint (Streamable HTTP, JSON responses). Exposes exactly one tool, create_expense.
 * Authentication is the device token (scope transactions:create). The write itself goes through
 * POST /v1/shortcut/transactions via app.inject, so scope, household, amount, idempotency and audit
 * checks are the existing ones. The daily limit is checked here against the database.
 */
export async function mcpTransactionRoutes(app: FastifyInstance): Promise<void> {
  app.post('/', {
    config: {
      rateLimit: {
        max: SHORTCUT_RATE_LIMIT_PER_MINUTE,
        timeWindow: '1 minute',
        keyGenerator: (request: FastifyRequest) => `mcp:${createHash('sha256')
          .update(request.headers.authorization ?? request.ip)
          .digest('hex')}`,
      },
    },
    schema: {
      description: 'MCP server (Streamable HTTP) with one tool, create_expense. Authenticate with a device token (scope transactions:create).',
      tags: ['MCP'],
      security: [{ bearerAuth: [] }],
    },
  }, async (request, reply) => {
    const rawToken = bearerToken(request);
    const row = rawToken
      ? await prisma.shortcutToken.findUnique({
        where: { tokenHash: hashShortcutToken(rawToken) },
        select: { userId: true, revokedAt: true },
      })
      : null;
    if (!rawToken || !row || row.revokedAt) {
      return reply.code(401)
        .header('WWW-Authenticate', 'Bearer')
        .send({ success: false, error: { code: 'UNAUTHORIZED', message: 'Invalid or revoked token' } });
    }

    const { userId } = row;
    const server = new McpServer({ name: 'meudinheirim-transactions', version: '1.0.0' });
    server.registerTool('create_expense', {
      title: 'Criar despesa',
      description: `Cria uma despesa paga. Limite de ${MCP_DAILY_TRANSACTION_LIMIT} lançamentos por usuário em 24 horas. Não apaga, edita nem lista dados.`,
      inputSchema: createExpenseInputShape,
    }, async (args) => {
      const used = await countUserCreatesSince(userId, new Date(Date.now() - MCP_DAILY_WINDOW_MS));
      if (used >= MCP_DAILY_TRANSACTION_LIMIT) {
        return textResult(`Limite diário de ${MCP_DAILY_TRANSACTION_LIMIT} lançamentos atingido. Tente de novo mais tarde.`, true);
      }

      const response = await app.inject({
        method: 'POST',
        url: '/v1/shortcut/transactions',
        headers: { authorization: `Bearer ${rawToken}` },
        payload: { ...args, kind: 'expense', paid: true },
      });
      const body = response.json() as { success?: boolean; data?: unknown; error?: { code?: string; message?: string } };
      if (response.statusCode === 201 || response.statusCode === 200) {
        return textResult(JSON.stringify(body.data));
      }
      // Only the public code and message leave the server; no stack, SQL or request body.
      return textResult(`Falha ao criar despesa: ${body.error?.code ?? response.statusCode} ${body.error?.message ?? ''}`.trim(), true);
    });

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.raw.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    reply.hijack();
    await transport.handleRequest(request.raw, reply.raw, request.body);
  });

  // Stateless server: no SSE stream and no sessions to end.
  app.get('/', async (_request, reply) => reply.code(405).send({ success: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST' } }));
  app.delete('/', async (_request, reply) => reply.code(405).send({ success: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST' } }));
}
