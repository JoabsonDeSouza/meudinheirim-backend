import { prisma } from '../../shared/db/prisma.js';
import { AppError, ItemInvalidError } from '../../shared/errors/index.js';
import { AccountType } from '../../shared/enums/index.js';
import { decimalToMinorUnits } from '../../shared/money/index.js';
import { findMutationReplay, payloadHash, saveMutationReceipt, type MutationIdentity } from '../../shared/sync/idempotency.js';
import { TransactionType } from '../../generated/prisma/enums.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { civilDateStringAtInstant } from '../credit-cards/domain/billing-cycle.js';
import { invoiceBasedAvailableLimit } from '../credit-cards/invoice-credit.v1.service.js';
import { createTransactionV1WithTx } from '../transactions/transactions.v1.service.js';
import { transactionV1DtoSchema, type TransactionV1Dto } from '../transactions/transactions.v1.schema.js';
import type { ConfirmItem } from './transaction-extraction.confirm.schema.js';
import type { ExistingTransactionRef } from './transaction-extraction.service.js';

/** How far back the household's existing transactions are read to flag likely duplicates. */
export const extractionExistingWindowDays = 120;

const dayInMs = 1000 * 60 * 60 * 24;

/**
 * Existing household transactions in BRL, used only to set duplicateHint on the proposals.
 * Nothing is stored; the list is read per request and discarded after the proposals are built.
 */
export async function loadExistingTransactionRefs(householdId: string, now: Date): Promise<ExistingTransactionRef[]> {
  const since = new Date(now.getTime() - (extractionExistingWindowDays * dayInMs));
  const rows = await prisma.transaction.findMany({
    where: {
      householdId,
      deletedAt: null,
      type: { in: [TransactionType.EXPENSE, TransactionType.INCOME] },
      occurredAt: { gte: since },
      account: { currency: 'BRL' },
    },
    select: { amount: true, occurredAt: true, timeZone: true, categoryName: true },
  });
  return rows.map((row) => ({
    minorUnits: decimalToMinorUnits(row.amount, 'BRL'),
    occurredOn: civilDateStringAtInstant(row.occurredAt.toISOString(), row.timeZone),
    categoryCode: row.categoryName,
  }));
}

/** The card chosen at capture must exist in the household, be active and be a credit card. */
export async function requireCardForExtraction(householdId: string, cardAccountId: string): Promise<void> {
  const account = await prisma.account.findFirst({
    where: { id: cardAccountId, householdId, isActive: true },
    select: { type: true },
  });
  if (!account) {
    throw new AppError('Card account not found', 422, 'ACCOUNT_NOT_FOUND');
  }
  if (account.type !== AccountType.CREDIT) {
    throw new AppError('Account is not a credit card', 422, 'ACCOUNT_NOT_CREDIT_CARD');
  }
}

/**
 * Saves the approved items as one batch. All or nothing: any invalid item rolls back the whole batch.
 * Each item keeps its own clientMutationId receipt, so a retry of the same batch returns the same ids.
 * A credit card touched by the batch gets its available limit recalculated from its invoices, in the same transaction.
 */
export async function confirmExtractionItems(
  userId: string,
  householdId: string,
  items: readonly ConfirmItem[],
): Promise<string[]> {
  return prisma.$transaction(async (tx) => {
    const transactionIds: string[] = [];
    const creditCardIds = new Set<string>();

    for (const [index, item] of items.entries()) {
      const identity: MutationIdentity = {
        userId,
        clientMutationId: item.clientMutationId,
        hash: payloadHash({ operation: 'transaction.extraction.confirm', householdId, input: item }),
      };
      const replay = await findReplay(tx, identity);
      if (replay !== null) {
        transactionIds.push(replay.id);
        continue;
      }

      const account = await tx.account.findFirst({
        where: { id: item.accountId, householdId, isActive: true },
        select: { type: true },
      });
      if (!account) {
        throw new AppError('Account not found', 422, 'ACCOUNT_NOT_FOUND');
      }

      const dto = await createItem(tx, item, index, householdId);
      await saveMutationReceipt(tx, identity, 'transaction', dto.id, dto);
      transactionIds.push(dto.id);
      if (account.type === AccountType.CREDIT) {
        creditCardIds.add(item.accountId);
      }
    }

    for (const cardAccountId of creditCardIds) {
      const availableLimit = await invoiceBasedAvailableLimit(tx, cardAccountId);
      await tx.account.update({ where: { id: cardAccountId }, data: { availableLimit } });
    }
    return transactionIds;
  });
}

async function findReplay(tx: Prisma.TransactionClient, identity: MutationIdentity): Promise<TransactionV1Dto | null> {
  try {
    return await findMutationReplay(tx, identity, transactionV1DtoSchema);
  } catch (error) {
    // IdempotencyConflictError keeps AppError's prototype (see AppError), so match on its code.
    if (error instanceof AppError && error.code === 'IDEMPOTENCY_CONFLICT') {
      throw new AppError('clientMutationId was already used with different content', 409, 'CLIENT_MUTATION_CONFLICT');
    }
    throw error;
  }
}

async function createItem(
  tx: Prisma.TransactionClient,
  item: ConfirmItem,
  index: number,
  householdId: string,
): Promise<TransactionV1Dto> {
  try {
    return await createTransactionV1WithTx(tx, item, householdId);
  } catch (error) {
    // Business rejections of one item (invoice paid, category mismatch, unknown category) name its index.
    if (error instanceof AppError && (error.statusCode === 400 || error.statusCode === 404)) {
      throw new ItemInvalidError(index, error.message);
    }
    throw error;
  }
}
