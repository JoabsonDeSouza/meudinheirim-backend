import { Prisma } from '../../generated/prisma/client.js';
import { InvoiceStatus, TransactionType } from '../../generated/prisma/enums.js';
import { BadRequestError } from '../../shared/errors/index.js';
import { decimalToMinorUnits, type Currency } from '../../shared/money/index.js';
import { prisma } from '../../shared/db/prisma.js';
import { listRecurringOccurrencesV1 } from '../recurring-transactions/recurring.v1.service.js';
import {
  civilDayInZone,
  civilDayUtc,
  monthDayBounds,
  summarizeDashboardMonth,
  type CurrencyMonthTotals,
  type LedgerEntry,
} from './dashboard.balance.v1.js';
import type {
  DashboardOverviewV1Query,
  DashboardOverviewV1Response,
  DashboardRecentV1Query,
  DashboardRecentV1Response,
} from './dashboard.v1.schema.js';

function supportedCurrency(value: string): Currency {
  if (value !== 'BRL' && value !== 'USD') throw new BadRequestError('Dashboard currency is not supported');
  return value;
}

function addTo(map: Map<Currency, Prisma.Decimal>, currency: Currency, amount: Prisma.Decimal): void {
  map.set(currency, (map.get(currency) ?? new Prisma.Decimal(0)).add(amount));
}

function money(amount: Prisma.Decimal, currency: Currency): { minorUnits: number; currency: Currency } {
  return { minorUnits: decimalToMinorUnits(amount, currency), currency };
}

/** Paid movements are dated by payment day (paidAt, in the request time zone); the due date is only a fallback. */
function realizedDay(row: { paidAt: Date | null; date: Date }, timeZone: string): string {
  return row.paidAt ? civilDayInZone(row.paidAt, timeZone) : civilDayUtc(row.date);
}

/**
 * Shared monthly totals per account currency, used by the overview and the month forecast.
 * - Saldo atual (`currentBalance`): realized balance from the ledger start through the end of the month.
 *   Only paid bank-account movements count; an invoice payment (bank → card TRANSFER) is the outflow.
 * - Previsto (`projectedBalance`): saldo atual − unpaid recurring bills of the month − unpaid card invoices due in the month.
 * - Card purchases are informational until their invoice is paid; they are never counted as outflows.
 */
export async function loadRealizedMonthTotalsV1(
  householdId: string,
  month: string,
  timeZone: string,
): Promise<CurrencyMonthTotals[]> {
  const bounds = monthDayBounds(month);
  const [accounts, rows, invoices, recurring] = await Promise.all([
    prisma.account.findMany({ where: { householdId }, select: { currency: true } }),
    prisma.transaction.findMany({
      where: {
        householdId,
        deletedAt: null,
        OR: [
          { type: { in: [TransactionType.INCOME, TransactionType.EXPENSE] }, accountId: { not: null } },
          { type: TransactionType.TRANSFER, invoiceId: { not: null } },
        ],
      },
      select: {
        type: true,
        amount: true,
        paid: true,
        paidAt: true,
        date: true,
        invoiceId: true,
        account: { select: { currency: true, type: true } },
        fromAccount: { select: { currency: true, type: true } },
        toAccount: { select: { currency: true, type: true } },
        invoice: { select: { status: true } },
      },
    }),
    prisma.creditCardInvoice.findMany({
      where: {
        householdId,
        dueDate: { gte: new Date(`${bounds.start}T00:00:00.000Z`), lt: new Date(`${bounds.endExclusive}T00:00:00.000Z`) },
      },
      select: {
        currency: true,
        status: true,
        totalAmount: true,
        payments: { where: { refundedAt: null }, select: { amount: true } },
      },
    }),
    listRecurringOccurrencesV1(householdId, bounds.start, bounds.lastDay),
  ]);

  const entries: LedgerEntry[] = [];
  for (const row of rows) {
    if (row.type === TransactionType.TRANSFER) {
      // Card invoice payment (bank → card) is the bank outflow; a refund (card → bank) is an inflow.
      if (!row.paid || !row.fromAccount || !row.toAccount) continue;
      const fromCard = row.fromAccount.type === 'CREDIT';
      const toCard = row.toAccount.type === 'CREDIT';
      if (fromCard === toCard) continue;
      if (!fromCard) {
        entries.push({
          kind: 'realized',
          currency: supportedCurrency(row.fromAccount.currency),
          direction: 'out',
          amount: row.amount.abs(),
          day: realizedDay(row, timeZone),
        });
      } else {
        entries.push({
          kind: 'realized',
          currency: supportedCurrency(row.toAccount.currency),
          direction: 'in',
          amount: row.amount.abs(),
          day: realizedDay(row, timeZone),
        });
      }
      continue;
    }
    if (!row.account) continue;
    const currency = supportedCurrency(row.account.currency);
    if (row.account.type === 'CREDIT') {
      // Card purchase: informational until its invoice is paid.
      if (row.type === TransactionType.EXPENSE && row.invoiceId !== null && row.invoice?.status !== InvoiceStatus.PAID) {
        entries.push({ kind: 'card_purchase', currency, amount: row.amount.abs(), day: civilDayUtc(row.date) });
      }
      continue;
    }
    if (!row.paid) continue;
    // Negative amounts count as outflows whatever their type (legacy negative adjustments).
    const outflow = row.type === TransactionType.EXPENSE || row.amount.isNegative();
    entries.push({
      kind: 'realized',
      currency,
      direction: outflow ? 'out' : 'in',
      amount: row.amount.abs(),
      day: realizedDay(row, timeZone),
    });
  }

  const openInvoicesDue = new Map<Currency, Prisma.Decimal>();
  for (const invoice of invoices) {
    if (invoice.status === InvoiceStatus.PAID) continue;
    const paid = invoice.payments.reduce((sum, payment) => sum.add(payment.amount), new Prisma.Decimal(0));
    const outstanding = invoice.totalAmount.sub(paid);
    if (outstanding.greaterThan(0)) addTo(openInvoicesDue, supportedCurrency(invoice.currency), outstanding);
  }

  const pendingRecurring = new Map<Currency, Prisma.Decimal>();
  for (const entry of recurring.totalsByCurrency) {
    const currency = supportedCurrency(String(entry.currency));
    // remainingMinorUnits is in minor units; convert to a decimal amount.
    addTo(pendingRecurring, currency, new Prisma.Decimal(Number(entry.remainingMinorUnits)).div(100));
  }

  const currencies = [...new Set<Currency>([
    ...accounts.map((account) => supportedCurrency(account.currency)),
    ...entries.map((entry) => entry.currency),
    ...pendingRecurring.keys(),
    ...openInvoicesDue.keys(),
  ])].sort((left, right) => left.localeCompare(right));

  return summarizeDashboardMonth({ bounds, currencies, entries, pendingRecurring, openInvoicesDue });
}

export async function getDashboardOverviewV1(
  query: DashboardOverviewV1Query,
  householdId: string,
): Promise<DashboardOverviewV1Response> {
  const totals = await loadRealizedMonthTotalsV1(householdId, query.month, query.timeZone ?? 'UTC');
  return {
    month: query.month,
    byCurrency: totals.map((total) => ({
      currency: total.currency,
      income: money(total.income, total.currency),
      expense: money(total.expense, total.currency),
      balance: money(total.income.sub(total.expense), total.currency),
      cumulativeVariation: money(total.currentBalance, total.currency),
      projectedBalance: money(total.projectedBalance, total.currency),
      pendingRecurring: money(total.pendingRecurring, total.currency),
      openInvoicesDue: money(total.openInvoicesDue, total.currency),
      cardPurchases: money(total.cardPurchases, total.currency),
    })),
  };
}

export async function getDashboardRecentTransactionsV1(
  _query: DashboardRecentV1Query,
  householdId: string,
): Promise<DashboardRecentV1Response> {
  const transactions = await prisma.transaction.findMany({
    where: {
      householdId,
      deletedAt: null,
      type: { in: [TransactionType.INCOME, TransactionType.EXPENSE, TransactionType.TRANSFER] },
      // INCOME/EXPENSE rows without an account cannot be projected with a currency.
      // Keep transfers eligible because their currency comes from fromAccount/toAccount.
      OR: [
        { type: TransactionType.TRANSFER },
        { accountId: { not: null } },
      ],
    },
    include: {
      account: { select: { currency: true } },
      fromAccount: { select: { currency: true } },
      toAccount: { select: { currency: true } },
    },
    orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
    take: 10,
  });

  const items = transactions.map((transaction) => {
    const currencyValue = transaction.account?.currency
      ?? transaction.fromAccount?.currency
      ?? transaction.toAccount?.currency;
    if (!currencyValue) throw new BadRequestError('Dashboard transaction is missing account currency');
    const currency = supportedCurrency(currencyValue);
    if (transaction.type === TransactionType.TRANSFER
      && transaction.fromAccount
      && transaction.toAccount
      && supportedCurrency(transaction.fromAccount.currency) !== supportedCurrency(transaction.toAccount.currency)) {
      throw new BadRequestError('Transfer account currencies do not match');
    }
    const kind: 'income' | 'expense' | 'transfer' = transaction.type === TransactionType.INCOME
      ? 'income'
      : transaction.type === TransactionType.EXPENSE ? 'expense' : 'transfer';
    return {
      id: transaction.id,
      kind,
      amount: { minorUnits: decimalToMinorUnits(transaction.amount.abs(), currency), currency },
      categoryCode: transaction.categoryName,
      accountId: transaction.accountId,
      fromAccountId: transaction.fromAccountId,
      toAccountId: transaction.toAccountId,
      invoiceId: transaction.invoiceId,
      installmentId: transaction.installmentId,
      installmentNumber: transaction.installmentNumber,
      totalInstallments: transaction.totalInstallments,
      installmentTotalAmount: transaction.installmentTotalAmount === null
        ? null
        : { minorUnits: decimalToMinorUnits(transaction.installmentTotalAmount, currency), currency },
      occurredAt: transaction.occurredAt.toISOString(),
      timeZone: transaction.timeZone,
      note: transaction.notes,
      paid: transaction.paid,
      version: transaction.version,
      clientMutationId: transaction.clientMutationId,
    };
  });
  return { items };
}
