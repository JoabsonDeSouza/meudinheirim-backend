import { Prisma } from '../../generated/prisma/client.js';
import { InvoiceStatus, TransactionType } from '../../generated/prisma/enums.js';
import { AppError, BadRequestError, NotFoundError, VersionConflictError } from '../../shared/errors/index.js';
import { AccountType, CategoryName } from '../../shared/enums/index.js';
import { decimalToMinorUnits, minorUnitsToDecimal, type Currency, type MoneyDto } from '../../shared/money/index.js';
import { appendSyncChange, findMutationReplay, payloadHash, saveMutationReceipt } from '../../shared/sync/idempotency.js';
import { prisma } from '../../shared/db/prisma.js';
import { civilDateStringAtInstant } from './domain/billing-cycle.js';
import { invoiceCreditResultSchema, type CreateInvoiceCreditV1Input, type DeleteInvoiceCreditV1Input, type InvoiceCreditResult } from './invoice-credit.v1.schema.js';

/** Credit exceeds what the invoice still owes (checked under the invoice lock). */
export class CreditExceedsOutstandingError extends AppError {
  constructor() {
    super('Credit exceeds the invoice outstanding balance', 400, 'CREDIT_EXCEEDS_OUTSTANDING');
  }
}

/** Credits are only recorded and reversed while the invoice is OPEN. */
export class InvoiceNotOpenError extends AppError {
  constructor(status: string) {
    super(`Invoice credits require an OPEN invoice (current status: ${status})`, 409, 'INVOICE_NOT_OPEN');
  }
}

/** Generic transaction edit/delete must not touch invoice credit rows; they go through the credit endpoints. */
export class InvoiceCreditImmutableError extends AppError {
  constructor() {
    super('Invoice credits cannot be edited or deleted here; use the invoice credit endpoints', 409, 'INVOICE_CREDIT_IMMUTABLE');
  }
}

const zero = new Prisma.Decimal(0);

function moneyDto(amount: Prisma.Decimal, currency: Currency): MoneyDto {
  return { minorUnits: decimalToMinorUnits(amount, currency), currency };
}

function supportedCurrency(value: string): Currency {
  if (value !== 'BRL' && value !== 'USD') throw new BadRequestError('Currency is not supported');
  return value;
}

async function lockInvoice(tx: Prisma.TransactionClient, invoiceId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`invoice-lifecycle:${invoiceId}`}))`;
}

async function lockAccount(tx: Prisma.TransactionClient, accountId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`account-version:${accountId}`}))`;
}

async function loadInvoice(
  tx: Prisma.TransactionClient,
  invoiceId: string,
  householdId: string,
): Promise<Prisma.CreditCardInvoiceGetPayload<{ include: { card: true; payments: { select: { amount: true } } } }>> {
  const invoice = await tx.creditCardInvoice.findFirst({
    where: { id: invoiceId, householdId },
    include: { card: true, payments: { where: { refundedAt: null }, select: { amount: true } } },
  });
  if (!invoice) throw new NotFoundError('Invoice');
  return invoice;
}

/**
 * Available limit by the same rule as the accounts list summary
 * (accounts.service.ts: per-invoice outstanding, clamped at zero, over OPEN and CLOSED invoices).
 */
export async function invoiceBasedAvailableLimit(tx: Prisma.TransactionClient, cardAccountId: string): Promise<Prisma.Decimal> {
  const card = await tx.account.findUniqueOrThrow({
    where: { id: cardAccountId },
    select: { totalLimit: true, creditLimit: true },
  });
  const pending = await tx.creditCardInvoice.findMany({
    where: { cardAccountId, status: { in: [InvoiceStatus.OPEN, InvoiceStatus.CLOSED] } },
    select: { totalAmount: true, payments: { where: { refundedAt: null }, select: { amount: true } } },
  });
  let debt = zero;
  for (const invoice of pending) {
    const paid = invoice.payments.reduce((sum, payment) => sum.add(payment.amount), zero);
    debt = debt.add(Prisma.Decimal.max(zero, invoice.totalAmount.sub(paid)));
  }
  const total = card.totalLimit ?? card.creditLimit ?? zero;
  return Prisma.Decimal.max(zero, total.sub(debt));
}

function resultFor(input: {
  transactionId: string;
  amount: Prisma.Decimal;
  occurredAt: Date;
  note: string | null;
  invoiceId: string;
  invoiceStatus: InvoiceStatus;
  invoiceVersion: number;
  invoiceTotal: Prisma.Decimal;
  invoicePaid: Prisma.Decimal;
  availableLimit: Prisma.Decimal;
  currency: Currency;
}): InvoiceCreditResult {
  const outstanding = input.invoiceTotal.sub(input.invoicePaid);
  return invoiceCreditResultSchema.parse({
    credit: {
      transactionId: input.transactionId,
      amount: moneyDto(input.amount, input.currency),
      occurredAt: input.occurredAt.toISOString(),
      note: input.note,
    },
    invoice: {
      id: input.invoiceId,
      status: input.invoiceStatus,
      version: input.invoiceVersion,
      totalAmount: moneyDto(input.invoiceTotal, input.currency),
      paidAmount: moneyDto(input.invoicePaid, input.currency),
      outstandingAmount: moneyDto(outstanding, input.currency),
    },
    card: { availableLimit: moneyDto(input.availableLimit, input.currency) },
  });
}

/**
 * Records a credit (value in the household's favour) on an OPEN invoice.
 * Modelled as an INCOME on the card, paid, linked by invoiceId: the invoice total and the card balance go down,
 * and the card's available limit is recomputed from the invoices.
 */
export async function createInvoiceCreditV1(
  invoiceId: string,
  householdId: string,
  userId: string,
  input: CreateInvoiceCreditV1Input,
): Promise<InvoiceCreditResult> {
  const identity = {
    userId,
    clientMutationId: input.clientMutationId,
    hash: payloadHash({ operation: 'invoice.credit.create', invoiceId, householdId, input }),
  };
  return prisma.$transaction(async (tx) => {
    const replay = await findMutationReplay(tx, identity, invoiceCreditResultSchema);
    if (replay !== null) return replay;
    await lockInvoice(tx, invoiceId);
    const lockedReplay = await findMutationReplay(tx, identity, invoiceCreditResultSchema);
    if (lockedReplay !== null) return lockedReplay;

    const invoice = await loadInvoice(tx, invoiceId, householdId);
    if (invoice.version !== input.expectedVersion) throw new VersionConflictError();
    if (invoice.card.type !== AccountType.CREDIT) throw new BadRequestError('Invoice is not on a credit card');
    if (invoice.status !== InvoiceStatus.OPEN) throw new InvoiceNotOpenError(invoice.status);
    const currency = supportedCurrency(invoice.currency);
    if (input.amount.currency !== currency) throw new BadRequestError('Credit currency must match invoice currency');

    const amount = minorUnitsToDecimal(input.amount);
    const paid = invoice.payments.reduce((sum, payment) => sum.add(payment.amount), zero);
    const outstanding = invoice.totalAmount.sub(paid);
    if (amount.greaterThan(outstanding)) throw new CreditExceedsOutstandingError();

    const occurredAt = input.occurredAt ? new Date(input.occurredAt) : new Date();
    const now = new Date();
    const transaction = await tx.transaction.create({
      data: {
        householdId,
        type: TransactionType.INCOME,
        accountId: invoice.cardAccountId,
        categoryName: CategoryName.INVOICE_CREDIT,
        amount,
        date: new Date(`${civilDateStringAtInstant(occurredAt.toISOString(), input.timeZone)}T00:00:00.000Z`),
        occurredAt,
        timeZone: input.timeZone,
        notes: input.note,
        paid: true,
        paidAt: now,
        invoiceId: invoice.id,
        clientMutationId: input.clientMutationId,
      },
    });

    const nextInvoiceVersion = invoice.version + 1;
    const invoiceUpdate = await tx.creditCardInvoice.updateMany({
      where: { id: invoice.id, householdId, version: input.expectedVersion, status: InvoiceStatus.OPEN },
      data: { totalAmount: { decrement: amount }, version: { increment: 1 } },
    });
    if (invoiceUpdate.count !== 1) throw new VersionConflictError();

    await lockAccount(tx, invoice.cardAccountId);
    const availableLimit = await invoiceBasedAvailableLimit(tx, invoice.cardAccountId);
    await tx.account.update({
      where: { id: invoice.cardAccountId },
      data: {
        balance: { decrement: amount },
        totalBalance: { decrement: amount },
        availableBalance: { decrement: amount },
        availableLimit,
        version: { increment: 1 },
      },
    });

    const result = resultFor({
      transactionId: transaction.id,
      amount,
      occurredAt,
      note: input.note ?? null,
      invoiceId: invoice.id,
      invoiceStatus: invoice.status,
      invoiceVersion: nextInvoiceVersion,
      invoiceTotal: invoice.totalAmount.sub(amount),
      invoicePaid: paid,
      availableLimit,
      currency,
    });
    await saveMutationReceipt(tx, identity, 'invoice_credit', transaction.id, result);
    await appendSyncChange(tx, { householdId, entityType: 'transaction', entityId: transaction.id, version: transaction.version, payload: result.credit });
    await appendSyncChange(tx, { householdId, entityType: 'invoice', entityId: invoice.id, version: nextInvoiceVersion, payload: result.invoice });
    return result;
  });
}

/**
 * Reverses a credit while its invoice is still OPEN: the invoice total and card balance go back up,
 * and the available limit is recomputed. Credits are not edited; to correct one, delete it and record again.
 */
export async function deleteInvoiceCreditV1(
  invoiceId: string,
  transactionId: string,
  householdId: string,
  userId: string,
  input: DeleteInvoiceCreditV1Input,
): Promise<InvoiceCreditResult> {
  const identity = {
    userId,
    clientMutationId: input.clientMutationId,
    hash: payloadHash({ operation: 'invoice.credit.delete', invoiceId, transactionId, householdId, input }),
  };
  return prisma.$transaction(async (tx) => {
    const replay = await findMutationReplay(tx, identity, invoiceCreditResultSchema);
    if (replay !== null) return replay;
    await lockInvoice(tx, invoiceId);
    const lockedReplay = await findMutationReplay(tx, identity, invoiceCreditResultSchema);
    if (lockedReplay !== null) return lockedReplay;

    const invoice = await loadInvoice(tx, invoiceId, householdId);
    if (invoice.version !== input.expectedVersion) throw new VersionConflictError();
    if (invoice.status !== InvoiceStatus.OPEN) throw new InvoiceNotOpenError(invoice.status);
    const currency = supportedCurrency(invoice.currency);

    const credit = await tx.transaction.findFirst({
      where: { id: transactionId, householdId, invoiceId: invoice.id, categoryName: CategoryName.INVOICE_CREDIT, deletedAt: null },
    });
    if (!credit) throw new NotFoundError('Invoice credit');
    const amount = credit.amount;

    const deletedAt = new Date();
    await tx.transaction.update({
      where: { id: credit.id },
      data: { deletedAt, version: { increment: 1 } },
    });
    const nextInvoiceVersion = invoice.version + 1;
    const invoiceUpdate = await tx.creditCardInvoice.updateMany({
      where: { id: invoice.id, householdId, version: input.expectedVersion, status: InvoiceStatus.OPEN },
      data: { totalAmount: { increment: amount }, version: { increment: 1 } },
    });
    if (invoiceUpdate.count !== 1) throw new VersionConflictError();

    await lockAccount(tx, invoice.cardAccountId);
    const availableLimit = await invoiceBasedAvailableLimit(tx, invoice.cardAccountId);
    await tx.account.update({
      where: { id: invoice.cardAccountId },
      data: {
        balance: { increment: amount },
        totalBalance: { increment: amount },
        availableBalance: { increment: amount },
        availableLimit,
        version: { increment: 1 },
      },
    });

    const paid = invoice.payments.reduce((sum, payment) => sum.add(payment.amount), zero);
    const result = resultFor({
      transactionId: credit.id,
      amount,
      occurredAt: credit.occurredAt,
      note: credit.notes,
      invoiceId: invoice.id,
      invoiceStatus: invoice.status,
      invoiceVersion: nextInvoiceVersion,
      invoiceTotal: invoice.totalAmount.add(amount),
      invoicePaid: paid,
      availableLimit,
      currency,
    });
    await saveMutationReceipt(tx, identity, 'invoice_credit', credit.id, result);
    await appendSyncChange(tx, { householdId, entityType: 'transaction', entityId: credit.id, version: credit.version + 1, payload: result.credit });
    await appendSyncChange(tx, { householdId, entityType: 'invoice', entityId: invoice.id, version: nextInvoiceVersion, payload: result.invoice });
    return result;
  });
}
