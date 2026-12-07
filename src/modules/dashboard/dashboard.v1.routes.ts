import type { FastifyInstance } from 'fastify';
import { authMiddleware } from '../../shared/middleware/auth.middleware.js';
import { ensurePersonalHousehold, requireHouseholdMember } from '../../shared/middleware/authorization.middleware.js';
import { dashboardOverviewV1QuerySchema, dashboardRecentV1QuerySchema } from './dashboard.v1.schema.js';
import { getDashboardOverviewV1, getDashboardRecentTransactionsV1 } from './dashboard.v1.service.js';

const moneySchema = {
  type: 'object',
  required: ['minorUnits', 'currency'],
  properties: {
    minorUnits: { type: 'integer', minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER },
    currency: { type: 'string', enum: ['BRL', 'USD'] },
  },
  additionalProperties: false,
};

export async function dashboardV1Routes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware());

  app.get('/overview', {
    schema: {
      description: 'Get the monthly overview grouped by account currency. Only paid, non-deleted bank-account INCOME/EXPENSE movements and card invoice payments are realized. A card invoice payment (TRANSFER from a bank account to a credit card) is the bank outflow; a refund is an inflow. Movements are dated by payment day (paidAt, else date). Card purchases are informational (cardPurchases) until their invoice is paid and are never outflows. cumulativeVariation is the realized balance (saldo atual) from the ledger start through the end of the selected month. projectedBalance = cumulativeVariation − pendingRecurring (unpaid recurring bills of the month) − openInvoicesDue (unpaid card invoices due in the month). Negative amounts count as outflows. Transfers between bank accounts and entries without an account are excluded. Pass timeZone for local payment-day boundaries; defaults to UTC.',
      tags: ['Dashboard'],
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        required: ['month'],
        properties: {
          householdId: { type: 'string', format: 'uuid' },
          month: { type: 'string', pattern: '^\\d{4}-(0[1-9]|1[0-2])$' },
          timeZone: { type: 'string', minLength: 1, maxLength: 64, description: 'IANA time zone used to date paid movements by payment day; defaults to UTC.' },
        },
        additionalProperties: false,
      },
      response: {
        200: {
          type: 'object', required: ['month', 'byCurrency'],
          properties: {
            month: { type: 'string' },
            byCurrency: {
              type: 'array',
              items: {
                type: 'object', required: ['currency', 'income', 'expense', 'balance', 'cumulativeVariation', 'projectedBalance', 'pendingRecurring', 'openInvoicesDue', 'cardPurchases'],
                properties: {
                  currency: { type: 'string', enum: ['BRL', 'USD'] },
                  income: { ...moneySchema, description: 'Realized inflows dated in the month (paid, by payment day).' },
                  expense: { ...moneySchema, description: 'Realized outflows dated in the month: paid bank expenses and card invoice payments.' },
                  balance: { ...moneySchema, description: 'income minus expense for the month (realized).' },
                  cumulativeVariation: { ...moneySchema, description: 'Saldo atual: realized balance from the ledger start through the end of the selected month, per account currency. The name is kept for compatibility.' },
                  projectedBalance: { ...moneySchema, description: 'Previsto: cumulativeVariation minus pendingRecurring minus openInvoicesDue.' },
                  pendingRecurring: { ...moneySchema, description: 'Unpaid recurring bills of the month (due through the month end). Not carried into the next month.' },
                  openInvoicesDue: { ...moneySchema, description: 'Unpaid card invoices (outstanding amount) whose due date falls in the month.' },
                  cardPurchases: { ...moneySchema, description: 'Informational: card purchases of the month whose invoice is not paid yet. Not an outflow; counted when the invoice is paid.' },
                }, additionalProperties: false,
              },
            },
          }, additionalProperties: false,
        },
      },
    },
  }, async (request, reply) => {
    const query = dashboardOverviewV1QuerySchema.parse(request.query);
    const householdId = query.householdId ?? await ensurePersonalHousehold(request);
    await requireHouseholdMember(request, householdId);
    return reply.send(await getDashboardOverviewV1(query, householdId));
  });

  app.get('/recent-transactions', {
    schema: {
      description: 'Get up to ten latest non-deleted ledger transactions; INCOME/EXPENSE rows without an account are omitted because their currency cannot be resolved',
      tags: ['Dashboard'],
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        properties: { householdId: { type: 'string', format: 'uuid' } },
        additionalProperties: false,
      },
      response: {
        200: {
          type: 'object', required: ['items'],
          properties: {
            items: {
              type: 'array', maxItems: 10,
              items: {
                type: 'object',
                required: ['id', 'kind', 'amount', 'categoryCode', 'accountId', 'fromAccountId', 'toAccountId', 'invoiceId', 'installmentId', 'installmentNumber', 'totalInstallments', 'installmentTotalAmount', 'occurredAt', 'timeZone', 'note', 'paid', 'version', 'clientMutationId'],
                properties: {
                  id: { type: 'string', format: 'uuid' },
                  kind: { type: 'string', enum: ['income', 'expense', 'transfer'] },
                  amount: moneySchema,
                  categoryCode: { type: ['string', 'null'] },
                  accountId: { type: ['string', 'null'], format: 'uuid' },
                  fromAccountId: { type: ['string', 'null'], format: 'uuid' },
                  toAccountId: { type: ['string', 'null'], format: 'uuid' },
                  invoiceId: { type: ['string', 'null'], format: 'uuid' },
                  installmentId: { type: ['string', 'null'], format: 'uuid' },
                  installmentNumber: { type: ['integer', 'null'], minimum: 1, maximum: 24 },
                  totalInstallments: { type: ['integer', 'null'], minimum: 2, maximum: 24 },
                  installmentTotalAmount: { anyOf: [moneySchema, { type: 'null' }] },
                  occurredAt: { type: 'string', format: 'date-time' },
                  timeZone: { type: 'string' },
                  note: { type: ['string', 'null'] },
                  paid: { type: 'boolean' },
                  version: { type: 'integer', minimum: 1 },
                  clientMutationId: { type: 'string', format: 'uuid' },
                }, additionalProperties: false,
              },
            },
          }, additionalProperties: false,
        },
      },
    },
  }, async (request, reply) => {
    const query = dashboardRecentV1QuerySchema.parse(request.query);
    const householdId = query.householdId ?? await ensurePersonalHousehold(request);
    await requireHouseholdMember(request, householdId);
    return reply.send(await getDashboardRecentTransactionsV1(query, householdId));
  });
}
