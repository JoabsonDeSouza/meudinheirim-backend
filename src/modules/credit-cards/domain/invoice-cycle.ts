import { Prisma } from '../../../generated/prisma/client.js';
import { InvoiceStatus } from '../../../generated/prisma/enums.js';
import { BadRequestError, InvoicePaidError, NotFoundError } from '../../../shared/errors/index.js';
import { billingCycleWindow, calculateBillingCycle, civilDateStringAtInstant, previousBillingCycle } from './billing-cycle.js';

export interface InvoiceCycleTransaction {
  readonly householdId: string;
  readonly cardAccountId: string;
  readonly currency: 'BRL' | 'USD';
  readonly closingDay: number | null;
  readonly dueDay: number | null;
  readonly occurredAt: Date;
  readonly timeZone: string;
  readonly amount: Prisma.Decimal;
  readonly transactionType: 'INCOME' | 'EXPENSE';
}

export function signedInvoiceAmount(
  amount: Prisma.Decimal,
  transactionType: 'INCOME' | 'EXPENSE',
): Prisma.Decimal {
  return transactionType === 'EXPENSE' ? amount : amount.negated();
}

export async function adjustInvoiceTotal(
  tx: Prisma.TransactionClient,
  invoiceId: string,
  delta: Prisma.Decimal,
): Promise<void> {
  await tx.creditCardInvoice.update({
    where: { id: invoiceId },
    data: { totalAmount: { increment: delta } },
  });
}

const NO_PREVIOUS_INVOICE_MESSAGE = 'Não há fatura anterior em aberto para pagamento/lançamento';

function paidInvoiceMessage(period: { readonly periodStart: string; readonly periodEnd: string; readonly dueDate: string }): string {
  return `Fatura ${period.periodStart} a ${period.periodEnd} (vence ${period.dueDate}) já está paga e não aceita lançamentos`;
}

function isoDay(value: Date): string {
  return value.toISOString().slice(0, 10);
}

export async function getOrCreateInvoiceForTransaction(
  tx: Prisma.TransactionClient,
  input: InvoiceCycleTransaction,
): Promise<string> {
  const cycle = calculateBillingCycle(
    input.occurredAt.toISOString(),
    input.closingDay,
    input.dueDay,
    input.timeZone,
  );
  const periodStart = new Date(`${cycle.periodStart}T00:00:00.000Z`);
  const periodEnd = new Date(`${cycle.periodEnd}T00:00:00.000Z`);
  const dueDate = new Date(`${cycle.dueDate}T00:00:00.000Z`);
  const localToday = civilDateStringAtInstant(new Date().toISOString(), input.timeZone);
  const amountChange = signedInvoiceAmount(input.amount, input.transactionType);

  const existing = await tx.creditCardInvoice.findUnique({
    where: { cardAccountId_periodStart: { cardAccountId: input.cardAccountId, periodStart } },
    select: { id: true, status: true, paidAt: true },
  });
  if (existing && existing.status === InvoiceStatus.PAID) {
    throw new InvoicePaidError(paidInvoiceMessage(cycle));
  }

  // Fecha faturas abertas de períodos anteriores já vencidos, exceto a do
  // período desta transação (que ainda está sendo usada).
  await tx.creditCardInvoice.updateMany({
    where: {
      householdId: input.householdId,
      cardAccountId: input.cardAccountId,
      status: InvoiceStatus.OPEN,
      periodEnd: { lte: new Date(`${localToday}T00:00:00.000Z`) },
      periodStart: { not: periodStart },
    },
    data: { status: InvoiceStatus.CLOSED, closedAt: new Date(), version: { increment: 1 } },
  });

  const invoice = await tx.creditCardInvoice.upsert({
    where: {
      cardAccountId_periodStart: {
        cardAccountId: input.cardAccountId,
        periodStart,
      },
    },
    create: {
      householdId: input.householdId,
      cardAccountId: input.cardAccountId,
      periodStart,
      periodEnd,
      dueDate,
      status: InvoiceStatus.OPEN,
      currency: input.currency,
      totalAmount: amountChange,
    },
    // Existing invoices keep the period and due date they were created with; only the total moves.
    update: {
      totalAmount: { increment: amountChange },
    },
    select: { id: true },
  });
  return invoice.id;
}

/** Future cycles (after the current one) that a manual selection may create. */
export const SELECTABLE_FOLLOWING_CYCLES = 3;

/** Invoice target: a legacy explicit selector, or a server-chosen cycle (CURRENT or PREVIOUS). */
export type InvoiceSelection = { readonly invoiceId: string } | { readonly billingPeriodStart: string } | { readonly invoiceCycle: 'CURRENT' | 'PREVIOUS' };

function selectedInvoiceCycle(
  input: { readonly closingDay: number | null; readonly dueDay: number | null; readonly timeZone: string },
  selection: 'CURRENT' | 'PREVIOUS',
): ReturnType<typeof calculateBillingCycle> {
  const now = new Date().toISOString();
  return selection === 'CURRENT'
    ? calculateBillingCycle(now, input.closingDay, input.dueDay, input.timeZone)
    : previousBillingCycle(now, input.closingDay, input.dueDay, input.timeZone);
}

/** Serializes the invoice the charge will use before the card account row is locked (invoice → account order). */
export async function lockInvoiceForSelection(
  tx: Prisma.TransactionClient,
  input: {
    readonly householdId: string;
    readonly cardAccountId: string;
    readonly closingDay: number | null;
    readonly dueDay: number | null;
    readonly occurredAt: Date;
    readonly timeZone: string;
    readonly selection: InvoiceSelection | null;
  },
): Promise<string | null> {
  if (input.selection !== null && 'invoiceId' in input.selection) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`invoice-lifecycle:${input.selection.invoiceId}`}))`;
    return input.selection.invoiceId;
  }
  if (input.selection !== null && 'invoiceCycle' in input.selection) {
    const cycle = selectedInvoiceCycle(input, input.selection.invoiceCycle);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`invoice-period:${input.cardAccountId}:${cycle.periodStart}`}))`;
    const invoiceId = await findInvoiceIdForPeriod(tx, input.cardAccountId, cycle.periodStart);
    if (invoiceId !== null) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`invoice-lifecycle:${invoiceId}`}))`;
    return invoiceId;
  }
  const periodStart = input.selection !== null && 'billingPeriodStart' in input.selection
    ? input.selection.billingPeriodStart
    : calculateBillingCycle(input.occurredAt.toISOString(), input.closingDay, input.dueDay, input.timeZone).periodStart;
  if (input.selection !== null && ('billingPeriodStart' in input.selection || 'invoiceCycle' in input.selection)) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`invoice-period:${input.cardAccountId}:${periodStart}`}))`;
  }
  const invoiceId = await findInvoiceIdForPeriod(tx, input.cardAccountId, periodStart);
  if (invoiceId === null) return null;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`invoice-lifecycle:${invoiceId}`}))`;
  return invoiceId;
}

async function findInvoiceIdForPeriod(tx: Prisma.TransactionClient, cardAccountId: string, periodStart: string): Promise<string | null> {
  const invoice = await tx.creditCardInvoice.findUnique({
    where: { cardAccountId_periodStart: { cardAccountId, periodStart: new Date(`${periodStart}T00:00:00.000Z`) } },
    select: { id: true },
  });
  return invoice?.id ?? null;
}

/**
 * Resolves the invoice for a card charge. `selection` null keeps the automatic cycle rule.
 * CURRENT and PREVIOUS are calendar cycles relative to today in the card time zone, independent of occurredAt.
 * CURRENT creates its cycle if missing. PREVIOUS uses only the immediately preceding existing cycle. PAID blocks.
 * An explicit invoiceId prevails over the date; OPEN and CLOSED unpaid accept.
 * A billingPeriodStart creates that not-yet-created cycle, limited to the current cycle and the next three.
 */
export async function resolveInvoiceForCharge(
  tx: Prisma.TransactionClient,
  input: InvoiceCycleTransaction & { readonly householdId: string },
  selection: InvoiceSelection | null,
): Promise<string> {
  if (selection === null) {
    return getOrCreateInvoiceForTransaction(tx, input);
  }
  const amountChange = signedInvoiceAmount(input.amount, input.transactionType);

  if ('invoiceCycle' in selection) {
    const cycle = selectedInvoiceCycle(input, selection.invoiceCycle);
    const periodStart = new Date(`${cycle.periodStart}T00:00:00.000Z`);
    const existing = await tx.creditCardInvoice.findUnique({
      where: { cardAccountId_periodStart: { cardAccountId: input.cardAccountId, periodStart } },
      select: { id: true, status: true, currency: true, totalAmount: true, periodStart: true, periodEnd: true, dueDate: true,
        payments: { where: { refundedAt: null }, select: { amount: true } } },
    });
    if (existing?.status === InvoiceStatus.PAID) {
      throw new InvoicePaidError(paidInvoiceMessage({ periodStart: isoDay(existing.periodStart), periodEnd: isoDay(existing.periodEnd), dueDate: isoDay(existing.dueDate) }));
    }
    if (selection.invoiceCycle === 'PREVIOUS') {
      if (!existing) throw new BadRequestError(NO_PREVIOUS_INVOICE_MESSAGE);
      const paid = existing.payments.reduce((sum, payment) => sum.add(payment.amount), new Prisma.Decimal(0));
      if (!existing.totalAmount.sub(paid).greaterThan(0)) throw new BadRequestError(NO_PREVIOUS_INVOICE_MESSAGE);
    }
    if (existing) {
      if (existing.currency !== input.currency) throw new BadRequestError('Transaction currency must match the invoice currency');
      await adjustInvoiceTotal(tx, existing.id, amountChange);
      return existing.id;
    }
    const created = await tx.creditCardInvoice.create({
      data: {
        householdId: input.householdId, cardAccountId: input.cardAccountId, periodStart,
        periodEnd: new Date(`${cycle.periodEnd}T00:00:00.000Z`), dueDate: new Date(`${cycle.dueDate}T00:00:00.000Z`),
        status: InvoiceStatus.OPEN, currency: input.currency, totalAmount: amountChange,
      },
      select: { id: true },
    });
    return created.id;
  }

  if ('invoiceId' in selection) {
    const invoice = await tx.creditCardInvoice.findFirst({
      where: { id: selection.invoiceId, householdId: input.householdId, cardAccountId: input.cardAccountId },
      select: { id: true, status: true, currency: true, periodStart: true, periodEnd: true, dueDate: true },
    });
    if (!invoice) throw new NotFoundError('Invoice');
    if (invoice.status === InvoiceStatus.PAID) {
      throw new InvoicePaidError(paidInvoiceMessage({
        periodStart: isoDay(invoice.periodStart),
        periodEnd: isoDay(invoice.periodEnd),
        dueDate: isoDay(invoice.dueDate),
      }));
    }
    if (invoice.currency !== input.currency) throw new BadRequestError('Transaction currency must match the invoice currency');
    await adjustInvoiceTotal(tx, invoice.id, amountChange);
    return invoice.id;
  }

  const window = billingCycleWindow(new Date().toISOString(), input.closingDay, input.dueDay, input.timeZone, SELECTABLE_FOLLOWING_CYCLES);
  const cycle = window.find((item) => item.periodStart === selection.billingPeriodStart);
  if (!cycle) {
    throw new BadRequestError('billingPeriodStart must be the start of the current or one of the next 3 billing cycles');
  }
  const periodStart = new Date(`${cycle.periodStart}T00:00:00.000Z`);
  const existing = await tx.creditCardInvoice.findUnique({
    where: { cardAccountId_periodStart: { cardAccountId: input.cardAccountId, periodStart } },
    select: { id: true, status: true },
  });
  if (existing?.status === InvoiceStatus.PAID) throw new InvoicePaidError(paidInvoiceMessage(cycle));
  if (existing) throw new BadRequestError('An invoice already exists for this billing period; select it by invoiceId');
  const created = await tx.creditCardInvoice.create({
    data: {
      householdId: input.householdId,
      cardAccountId: input.cardAccountId,
      periodStart,
      periodEnd: new Date(`${cycle.periodEnd}T00:00:00.000Z`),
      dueDate: new Date(`${cycle.dueDate}T00:00:00.000Z`),
      status: InvoiceStatus.OPEN,
      currency: input.currency,
      totalAmount: amountChange,
    },
    select: { id: true },
  });
  return created.id;
}
