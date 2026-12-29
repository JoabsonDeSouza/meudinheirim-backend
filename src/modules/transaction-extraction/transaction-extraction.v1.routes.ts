import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { authMiddleware, getAuthUser } from '../../shared/middleware/auth.middleware.js';
import { ensurePersonalHousehold, getUserByFirebaseUid, requireEditor } from '../../shared/middleware/authorization.middleware.js';
import { AppError, BadRequestError, ItemInvalidError } from '../../shared/errors/index.js';
import { CategoryType, getCategoriesByType } from '../../shared/enums/index.js';
import { extractTransactions, type ExtractionOutcome } from './transaction-extraction.service.js';
import type { TransactionExtractionPort } from './transaction-extraction.port.js';
import { confirmBatchSchema, confirmItemSchema, type ConfirmItem } from './transaction-extraction.confirm.schema.js';
import {
  extractionImageContentTypes,
  extractionMaxImageBytes,
  isExtractionImageContentType,
  matchesImageSignature,
  mediaTypeOf,
} from './extraction-image.js';
import { extractionDefaultTimeZone, type ExtractionQuota } from './extraction-quota.js';
import { confirmExtractionItems, loadExistingTransactionRefs, requireCardForExtraction } from './transaction-extraction.v1.service.js';
import { civilDateStringAtInstant } from '../credit-cards/domain/billing-cycle.js';

export interface TransactionExtractionRoutesOptions {
  /** Feature flag (TRANSACTION_EXTRACTION_ENABLED). When false every route answers 404, like an unknown route. */
  readonly enabled: boolean;
  /** Provider adapter. Null when no provider key is configured: extraction then answers 503. */
  readonly port: TransactionExtractionPort | null;
  readonly quota: ExtractionQuota;
}

const cardQuerySchema = z.object({
  cardAccountId: z.string().uuid().optional(),
});

const categoryCodes: readonly string[] = [
  ...getCategoriesByType(CategoryType.EXPENSE),
  ...getCategoriesByType(CategoryType.INCOME),
];

/**
 * Transaction extraction from a photo (POST /v1/transaction-extractions and /confirm).
 * Nothing is saved by the extraction itself; only /confirm writes, after the user approves each item.
 */
export async function transactionExtractionRoutes(
  app: FastifyInstance,
  options: TransactionExtractionRoutesOptions,
): Promise<void> {
  app.addHook('onRequest', async (_request, reply) => {
    if (!options.enabled) {
      reply.callNotFound();
      return reply;
    }
    return undefined;
  });

  // Raw image bodies only. Fastify answers 415 for other types and 413 above 2 MB before the handler runs.
  for (const contentType of extractionImageContentTypes) {
    app.addContentTypeParser(
      contentType,
      { parseAs: 'buffer', bodyLimit: extractionMaxImageBytes },
      (_request, body, done) => {
        done(null, body);
      },
    );
  }

  app.post(
    '/',
    {
      schema: {
        description: 'Read a card or receipt photo (raw JPEG, PNG or WebP, max 2 MB) and return proposed transactions. Nothing is saved. Optional cardAccountId attaches a credit card to the proposals. 4 extractions per user per day.',
        tags: ['Transaction extraction'],
        security: [{ bearerAuth: [] }],
      },
      preHandler: authMiddleware(),
    },
    async (request, reply) => {
      const mimeType = mediaTypeOf(request.headers['content-type']);
      if (!isExtractionImageContentType(mimeType)) {
        throw new AppError('Image type is not supported', 415, 'UNSUPPORTED_MEDIA_TYPE');
      }
      const data: unknown = request.body;
      if (!Buffer.isBuffer(data) || data.length === 0) {
        throw new AppError('Image body is empty', 400, 'EMPTY_BODY');
      }
      if (!matchesImageSignature(data, mimeType)) {
        throw new AppError('Image is unreadable', 400, 'IMAGE_UNREADABLE');
      }
      const cardAccountId = parseCardQuery(request);

      const householdId = await ensurePersonalHousehold(request);
      await requireEditor(request, householdId);
      const authUser = getAuthUser(request);
      const user = await getUserByFirebaseUid(authUser.uid, authUser.email);

      if (cardAccountId !== null) {
        await requireCardForExtraction(householdId, cardAccountId);
      }
      if (options.port === null) {
        throw new AppError('Transaction extraction provider is not configured', 503, 'PROVIDER_UNAVAILABLE');
      }
      // Consumed before the provider call, so every call that reaches the provider counts, including failed ones.
      if (!options.quota.tryConsume(user.id)) {
        throw new AppError('Daily extraction limit reached', 429, 'EXTRACTION_QUOTA');
      }

      const now = new Date();
      const outcome: ExtractionOutcome = await extractTransactions(options.port, {
        image: { bytes: new Uint8Array(data), mimeType },
        today: civilDateStringAtInstant(now.toISOString(), extractionDefaultTimeZone),
        timeZone: extractionDefaultTimeZone,
        categoryCodes,
        cardAccountId,
        existing: await loadExistingTransactionRefs(householdId, now),
      });
      if (outcome.proposals.length === 0) {
        throw new AppError('No transactions found in the image', 400, 'NO_TRANSACTIONS');
      }

      return reply.status(200).send({
        success: true,
        data: { proposals: outcome.proposals, warnings: outcome.warnings },
      });
    },
  );

  app.post(
    '/confirm',
    {
      schema: {
        description: 'Save the items the user approved, 1 to 10 per batch, all or nothing. Each item has its own clientMutationId for idempotent retries. Credit card available limit is recalculated from its invoices in the same transaction.',
        tags: ['Transaction extraction'],
        security: [{ bearerAuth: [] }],
      },
      preHandler: authMiddleware(),
    },
    async (request, reply) => {
      const householdId = await ensurePersonalHousehold(request);
      await requireEditor(request, householdId);
      const authUser = getAuthUser(request);
      const user = await getUserByFirebaseUid(authUser.uid, authUser.email);

      const items = parseConfirmItems(request.body);
      const transactionIds = await confirmExtractionItems(user.id, householdId, items);

      return reply.status(201).send({
        success: true,
        data: { transactionIds },
      });
    },
  );
}

function parseCardQuery(request: FastifyRequest): string | null {
  const query = cardQuerySchema.safeParse(request.query);
  if (!query.success) {
    throw new BadRequestError('cardAccountId must be a UUID');
  }
  return query.data.cardAccountId ?? null;
}

function parseConfirmItems(body: unknown): ConfirmItem[] {
  const batch = confirmBatchSchema.safeParse(body);
  if (!batch.success) {
    throw new BadRequestError('Body must contain between 1 and 10 items');
  }
  return batch.data.items.map((raw, index) => {
    const item = confirmItemSchema.safeParse(raw);
    if (!item.success) {
      const issue = item.error.issues[0];
      const field = issue?.path.join('.') ?? '';
      throw new ItemInvalidError(index, field ? `${field}: ${issue?.message ?? 'invalid'}` : 'Item invalid');
    }
    return item.data;
  });
}
