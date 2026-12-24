import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { authMiddleware, getAuthUser } from '../../shared/middleware/auth.middleware.js';
import { ensurePersonalHousehold, getUserByFirebaseUid, requireEditor, requireHouseholdMember } from '../../shared/middleware/authorization.middleware.js';
import { closeInvoiceSchema, invoiceIdParamsSchema, payInvoiceV1Schema, refundInvoiceV1Schema } from './invoice-lifecycle.schema.js';
import { closeInvoiceV1, payInvoiceV1, refundInvoiceV1 } from './application/invoice-lifecycle.service.js';
import { listCreditCardInvoicesV1 } from './invoices.v1.service.js';
import { listEligibleInvoicesV1 } from './eligible-invoices.v1.service.js';
import { createInvoiceCreditV1, deleteInvoiceCreditV1 } from './invoice-credit.v1.service.js';
import { createInvoiceCreditV1Schema, deleteInvoiceCreditV1Schema, invoiceCreditDeleteParamsSchema, invoiceCreditParamsSchema } from './invoice-credit.v1.schema.js';
import { timeZoneSchema } from '../transactions/transactions.v1.schema.js';

const invoiceListQuerySchema = z.object({
  householdId: z.string().uuid().optional(),
  cardAccountId: z.string().uuid().optional(),
}).strict();

const eligibleInvoicesQuerySchema = z.object({
  householdId: z.string().uuid().optional(),
  cardAccountId: z.string().uuid(),
  timeZone: timeZoneSchema,
  occurredAt: z.string().datetime().optional(),
}).strict();

export async function creditCardInvoiceV1Routes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware());
  const lifecycleHouseholdQuerySchema = z.object({ householdId: z.string().uuid().optional() }).strict();
  app.post<{ Params: { invoiceId: string } }>('/invoices/:invoiceId/close', {
    schema: {
      description: 'Close an open persisted credit-card invoice with optimistic versioning',
      tags: ['Credit Cards'], security: [{ bearerAuth: [] }],
      params: { type: 'object', required: ['invoiceId'], properties: { invoiceId: { type: 'string', format: 'uuid' } }, additionalProperties: false },
      querystring: { type: 'object', properties: { householdId: { type: 'string', format: 'uuid' } }, additionalProperties: false },
      body: { type: 'object', required: ['clientMutationId', 'expectedVersion'], properties: { clientMutationId: { type: 'string', format: 'uuid' }, expectedVersion: { type: 'integer', minimum: 1 } }, additionalProperties: false },
      response: { 200: { type: 'object', additionalProperties: true } },
    },
  }, async (request, reply) => {
    const { invoiceId } = invoiceIdParamsSchema.parse(request.params);
    const { householdId: requestedHouseholdId } = lifecycleHouseholdQuerySchema.parse(request.query);
    const input = closeInvoiceSchema.parse(request.body);
    const householdId = requestedHouseholdId ?? await ensurePersonalHousehold(request);
    await requireEditor(request, householdId);
    const authUser = getAuthUser(request);
    const user = await getUserByFirebaseUid(authUser.uid, authUser.email);
    return reply.send(await closeInvoiceV1(invoiceId, householdId, user.id, input));
  });

  app.post<{ Params: { invoiceId: string } }>('/invoices/:invoiceId/pay', {
    schema: {
      description: 'Pay all or part of a closed invoice atomically from a same-currency bank account. For an invoice with no outstanding balance, sourceAccountId and expectedSourceVersion may be omitted; no money movement is created.',
      tags: ['Credit Cards'], security: [{ bearerAuth: [] }],
      params: { type: 'object', required: ['invoiceId'], properties: { invoiceId: { type: 'string', format: 'uuid' } }, additionalProperties: false },
      querystring: { type: 'object', properties: { householdId: { type: 'string', format: 'uuid' } }, additionalProperties: false },
      body: {
        type: 'object', required: ['clientMutationId', 'expectedVersion', 'expectedCardVersion', 'timeZone'],
        properties: {
          clientMutationId: { type: 'string', format: 'uuid' }, expectedVersion: { type: 'integer', minimum: 1 },
          sourceAccountId: { type: 'string', format: 'uuid', description: 'Required with expectedSourceVersion when invoice has an outstanding balance; optional as a pair for zero-balance settlement.' },
          expectedSourceVersion: { type: 'integer', minimum: 1, description: 'Required with sourceAccountId when invoice has an outstanding balance; optional as a pair for zero-balance settlement.' },
          expectedCardVersion: { type: 'integer', minimum: 1 },
          amount: {
            type: 'object', required: ['minorUnits', 'currency'],
            properties: {
              minorUnits: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
              currency: { type: 'string', enum: ['BRL', 'USD'] },
            }, additionalProperties: false,
          },
          timeZone: { type: 'string', minLength: 1, maxLength: 64 },
        }, additionalProperties: false,
      },
      response: {
        200: {
          type: 'object',
          description: 'When the invoice has no outstanding balance, status is PAID and paymentId/transactionId are null because no cash movement is created.',
          required: ['invoiceId', 'status', 'version', 'paymentId', 'transactionId', 'paidAmount', 'outstandingAmount'],
          properties: {
            invoiceId: { type: 'string', format: 'uuid' },
            status: { type: 'string', enum: ['CLOSED', 'PAID'] },
            version: { type: 'integer', minimum: 1 },
            paymentId: { type: ['string', 'null'], format: 'uuid' },
            transactionId: { type: ['string', 'null'], format: 'uuid' },
            paidAmount: {
              type: 'object', required: ['minorUnits', 'currency'],
              properties: { minorUnits: { type: 'integer' }, currency: { type: 'string', enum: ['BRL', 'USD'] } },
              additionalProperties: false,
            },
            outstandingAmount: {
              type: 'object', required: ['minorUnits', 'currency'],
              properties: { minorUnits: { type: 'integer' }, currency: { type: 'string', enum: ['BRL', 'USD'] } },
              additionalProperties: false,
            },
          },
          additionalProperties: false,
        },
      },
    },
  }, async (request, reply) => {
    const { invoiceId } = invoiceIdParamsSchema.parse(request.params);
    const { householdId: requestedHouseholdId } = lifecycleHouseholdQuerySchema.parse(request.query);
    const input = payInvoiceV1Schema.parse(request.body);
    const householdId = requestedHouseholdId ?? await ensurePersonalHousehold(request);
    await requireEditor(request, householdId);
    const authUser = getAuthUser(request);
    const user = await getUserByFirebaseUid(authUser.uid, authUser.email);
    return reply.send(await payInvoiceV1(invoiceId, householdId, user.id, input));
  });

  const invoiceCreditResponseSchema = {
    type: 'object',
    required: ['credit', 'invoice', 'card'],
    properties: {
      credit: {
        type: 'object', required: ['transactionId', 'amount', 'occurredAt', 'note'],
        properties: {
          transactionId: { type: 'string', format: 'uuid' },
          amount: { type: 'object', required: ['minorUnits', 'currency'], properties: { minorUnits: { type: 'integer' }, currency: { type: 'string', enum: ['BRL', 'USD'] } }, additionalProperties: false },
          occurredAt: { type: 'string', format: 'date-time' },
          note: { type: ['string', 'null'] },
        },
        additionalProperties: false,
      },
      invoice: {
        type: 'object', required: ['id', 'status', 'version', 'totalAmount', 'paidAmount', 'outstandingAmount'],
        properties: {
          id: { type: 'string', format: 'uuid' },
          status: { type: 'string', enum: ['OPEN', 'CLOSED', 'PAID'] },
          version: { type: 'integer', minimum: 1 },
          totalAmount: { type: 'object', required: ['minorUnits', 'currency'], properties: { minorUnits: { type: 'integer' }, currency: { type: 'string', enum: ['BRL', 'USD'] } }, additionalProperties: false },
          paidAmount: { type: 'object', required: ['minorUnits', 'currency'], properties: { minorUnits: { type: 'integer' }, currency: { type: 'string', enum: ['BRL', 'USD'] } }, additionalProperties: false },
          outstandingAmount: { type: 'object', required: ['minorUnits', 'currency'], properties: { minorUnits: { type: 'integer' }, currency: { type: 'string', enum: ['BRL', 'USD'] } }, additionalProperties: false },
        },
        additionalProperties: false,
      },
      card: {
        type: 'object', required: ['availableLimit'],
        properties: { availableLimit: { type: 'object', required: ['minorUnits', 'currency'], properties: { minorUnits: { type: 'integer' }, currency: { type: 'string', enum: ['BRL', 'USD'] } }, additionalProperties: false } },
        additionalProperties: false,
      },
    },
    additionalProperties: false,
  };

  app.post<{ Params: { invoiceId: string } }>('/invoices/:invoiceId/credits', {
    schema: {
      description: 'Record a credit (value in the household favour) on an OPEN invoice of a credit card. Lowers the invoice total and the card balance, and raises the available limit. Refused when the invoice is not OPEN or the credit exceeds the outstanding balance.',
      tags: ['Credit Cards'], security: [{ bearerAuth: [] }],
      params: { type: 'object', required: ['invoiceId'], properties: { invoiceId: { type: 'string', format: 'uuid' } }, additionalProperties: false },
      querystring: { type: 'object', properties: { householdId: { type: 'string', format: 'uuid' } }, additionalProperties: false },
      body: {
        type: 'object', required: ['clientMutationId', 'expectedVersion', 'amount', 'timeZone'],
        properties: {
          clientMutationId: { type: 'string', format: 'uuid' },
          expectedVersion: { type: 'integer', minimum: 1, description: 'Current invoice version' },
          amount: { type: 'object', required: ['minorUnits', 'currency'], properties: { minorUnits: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, currency: { type: 'string', enum: ['BRL', 'USD'] } }, additionalProperties: false },
          timeZone: { type: 'string', minLength: 1, maxLength: 64 },
          occurredAt: { type: 'string', format: 'date-time' },
          note: { type: 'string', maxLength: 1000 },
        },
        additionalProperties: false,
      },
      response: { 201: invoiceCreditResponseSchema },
    },
  }, async (request, reply) => {
    const { invoiceId } = invoiceCreditParamsSchema.parse(request.params);
    const { householdId: requestedHouseholdId } = lifecycleHouseholdQuerySchema.parse(request.query);
    const input = createInvoiceCreditV1Schema.parse(request.body);
    const householdId = requestedHouseholdId ?? await ensurePersonalHousehold(request);
    await requireEditor(request, householdId);
    const authUser = getAuthUser(request);
    const user = await getUserByFirebaseUid(authUser.uid, authUser.email);
    return reply.status(201).send(await createInvoiceCreditV1(invoiceId, householdId, user.id, input));
  });

  app.delete<{ Params: { invoiceId: string; transactionId: string } }>('/invoices/:invoiceId/credits/:transactionId', {
    schema: {
      description: 'Reverse an invoice credit while its invoice is OPEN. Raises the invoice total and the card balance back, and recomputes the available limit.',
      tags: ['Credit Cards'], security: [{ bearerAuth: [] }],
      params: { type: 'object', required: ['invoiceId', 'transactionId'], properties: { invoiceId: { type: 'string', format: 'uuid' }, transactionId: { type: 'string', format: 'uuid' } }, additionalProperties: false },
      querystring: { type: 'object', properties: { householdId: { type: 'string', format: 'uuid' } }, additionalProperties: false },
      body: {
        type: 'object', required: ['clientMutationId', 'expectedVersion'],
        properties: {
          clientMutationId: { type: 'string', format: 'uuid' },
          expectedVersion: { type: 'integer', minimum: 1, description: 'Current invoice version' },
        },
        additionalProperties: false,
      },
      response: { 200: invoiceCreditResponseSchema },
    },
  }, async (request, reply) => {
    const { invoiceId, transactionId } = invoiceCreditDeleteParamsSchema.parse(request.params);
    const { householdId: requestedHouseholdId } = lifecycleHouseholdQuerySchema.parse(request.query);
    const input = deleteInvoiceCreditV1Schema.parse(request.body);
    const householdId = requestedHouseholdId ?? await ensurePersonalHousehold(request);
    await requireEditor(request, householdId);
    const authUser = getAuthUser(request);
    const user = await getUserByFirebaseUid(authUser.uid, authUser.email);
    return reply.send(await deleteInvoiceCreditV1(invoiceId, transactionId, householdId, user.id, input));
  });

  app.post<{ Params: { invoiceId: string } }>('/invoices/:invoiceId/refund', {
    schema: {
      description: 'Refund a persisted invoice payment atomically with account reconciliation',
      tags: ['Credit Cards'], security: [{ bearerAuth: [] }],
      params: { type: 'object', required: ['invoiceId'], properties: { invoiceId: { type: 'string', format: 'uuid' } }, additionalProperties: false },
      querystring: { type: 'object', properties: { householdId: { type: 'string', format: 'uuid' } }, additionalProperties: false },
      body: {
        type: 'object', required: ['clientMutationId', 'expectedVersion', 'paymentId', 'expectedSourceVersion', 'expectedCardVersion', 'timeZone'],
        properties: {
          clientMutationId: { type: 'string', format: 'uuid' }, expectedVersion: { type: 'integer', minimum: 1 }, paymentId: { type: 'string', format: 'uuid' },
          expectedSourceVersion: { type: 'integer', minimum: 1 }, expectedCardVersion: { type: 'integer', minimum: 1 }, timeZone: { type: 'string', minLength: 1, maxLength: 64 },
        }, additionalProperties: false,
      },
      response: { 200: { type: 'object', additionalProperties: true } },
    },
  }, async (request, reply) => {
    const { invoiceId } = invoiceIdParamsSchema.parse(request.params);
    const { householdId: requestedHouseholdId } = lifecycleHouseholdQuerySchema.parse(request.query);
    const input = refundInvoiceV1Schema.parse(request.body);
    const householdId = requestedHouseholdId ?? await ensurePersonalHousehold(request);
    await requireEditor(request, householdId);
    const authUser = getAuthUser(request);
    const user = await getUserByFirebaseUid(authUser.uid, authUser.email);
    return reply.send(await refundInvoiceV1(invoiceId, householdId, user.id, input));
  });

  app.get('/invoices', {
    schema: {
      description: 'List persisted credit-card billing cycles and invoices',
      tags: ['Credit Cards'],
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        properties: {
          householdId: { type: 'string', format: 'uuid' },
          cardAccountId: { type: 'string', format: 'uuid' },
        },
        additionalProperties: false,
      },
      response: {
        200: {
          type: 'object',
          required: ['items'],
          properties: { items: { type: 'array', items: { type: 'object', additionalProperties: true } } },
        },
      },
    },
  }, async (request, reply) => {
    const query = invoiceListQuerySchema.parse(request.query);
    const householdId = query.householdId ?? await ensurePersonalHousehold(request);
    await requireHouseholdMember(request, householdId);
    return reply.send({ items: await listCreditCardInvoicesV1(householdId, query.cardAccountId) });
  });
  app.get('/eligible-invoices', {
    schema: {
      description: 'Invoices a card charge may use: OPEN and CLOSED unpaid (latest 12), plus the current and next 3 cycles (NOT_CREATED when no row yet). occurredAt adds the automatic invoice for that date, PAID included.',
      tags: ['Credit Cards'],
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        required: ['cardAccountId', 'timeZone'],
        properties: {
          householdId: { type: 'string', format: 'uuid' },
          cardAccountId: { type: 'string', format: 'uuid' },
          timeZone: { type: 'string', minLength: 1, maxLength: 64 },
          occurredAt: { type: 'string', format: 'date-time' },
        },
        additionalProperties: false,
      },
      response: { 200: { type: 'object', additionalProperties: true } },
    },
  }, async (request, reply) => {
    const query = eligibleInvoicesQuerySchema.parse(request.query);
    const householdId = query.householdId ?? await ensurePersonalHousehold(request);
    await requireHouseholdMember(request, householdId);
    return reply.send(await listEligibleInvoicesV1({
      householdId,
      cardAccountId: query.cardAccountId,
      timeZone: query.timeZone,
      ...(query.occurredAt === undefined ? {} : { occurredAt: query.occurredAt }),
    }));
  });
}
