import { Prisma } from '../../generated/prisma/client.js';
import type { Currency } from '../../shared/money/index.js';

const ZERO = new Prisma.Decimal(0);
const DAY_MS = 86400000;

export interface MonthDayBounds {
  /** First civil day of the month, YYYY-MM-DD. */
  readonly start: string;
  /** First civil day after the month (exclusive), YYYY-MM-DD. */
  readonly endExclusive: string;
  /** Last civil day of the month, YYYY-MM-DD. */
  readonly lastDay: string;
}

/**
 * A ledger movement that the dashboard can place in a month.
 * - `realized`: paid bank-account movement. `direction` is `in` (income, card refund) or `out`
 *   (bank expense, card invoice payment). Dated by payment day.
 * - `card_purchase`: a purchase on a credit card whose invoice is not yet paid. Informational only;
 *   it becomes an outflow when the invoice is paid.
 */
export type LedgerEntry =
  | { readonly kind: 'realized'; readonly currency: Currency; readonly direction: 'in' | 'out'; readonly amount: Prisma.Decimal; readonly day: string }
  | { readonly kind: 'card_purchase'; readonly currency: Currency; readonly amount: Prisma.Decimal; readonly day: string };

export interface CurrencyMonthTotals {
  readonly currency: Currency;
  /** Realized inflows dated in the month. */
  readonly income: Prisma.Decimal;
  /** Realized outflows dated in the month. */
  readonly expense: Prisma.Decimal;
  /** Realized balance from the start of the ledger through the end of the month. */
  readonly currentBalance: Prisma.Decimal;
  /** Unpaid recurring bills of the month. Not carried into the next month. */
  readonly pendingRecurring: Prisma.Decimal;
  /** Unpaid card invoices whose due date falls in the month. */
  readonly openInvoicesDue: Prisma.Decimal;
  /** currentBalance − pendingRecurring − openInvoicesDue. */
  readonly projectedBalance: Prisma.Decimal;
  /** Card purchases of the month whose invoice is not paid yet (informational). */
  readonly cardPurchases: Prisma.Decimal;
}

export function civilDayUtc(value: Date): string {
  return value.toISOString().slice(0, 10);
}

export function civilDayInZone(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant);
  const read = (type: Intl.DateTimeFormatPartTypes): string => {
    const value = parts.find((part) => part.type === type)?.value;
    if (value === undefined) throw new Error('Could not resolve local dashboard date');
    return value;
  };
  return `${read('year')}-${read('month')}-${read('day')}`;
}

export function monthDayBounds(month: string): MonthDayBounds {
  const [year, monthNumber] = month.split('-').map(Number);
  const start = new Date(Date.UTC(year!, monthNumber! - 1, 1));
  const endExclusive = new Date(Date.UTC(year!, monthNumber!, 1));
  return {
    start: civilDayUtc(start),
    endExclusive: civilDayUtc(endExclusive),
    lastDay: civilDayUtc(new Date(endExclusive.getTime() - DAY_MS)),
  };
}

/**
 * Pure monthly summary. Day strings compare lexicographically because they are YYYY-MM-DD.
 * Balance = realized movements from the ledger start through the month end.
 * Projection = balance − unpaid recurring bills of the month − unpaid card invoices due in the month.
 */
export function summarizeDashboardMonth(input: {
  readonly bounds: MonthDayBounds;
  readonly currencies: readonly Currency[];
  readonly entries: readonly LedgerEntry[];
  readonly pendingRecurring: ReadonlyMap<Currency, Prisma.Decimal>;
  readonly openInvoicesDue: ReadonlyMap<Currency, Prisma.Decimal>;
}): CurrencyMonthTotals[] {
  const { bounds } = input;
  return input.currencies.map((currency) => {
    let income = ZERO;
    let expense = ZERO;
    let currentBalance = ZERO;
    let cardPurchases = ZERO;
    for (const entry of input.entries) {
      if (entry.currency !== currency) continue;
      const inMonth = entry.day >= bounds.start && entry.day < bounds.endExclusive;
      if (entry.kind === 'card_purchase') {
        if (inMonth) cardPurchases = cardPurchases.add(entry.amount);
        continue;
      }
      if (entry.day < bounds.endExclusive) {
        currentBalance = entry.direction === 'in' ? currentBalance.add(entry.amount) : currentBalance.sub(entry.amount);
      }
      if (inMonth) {
        if (entry.direction === 'in') income = income.add(entry.amount);
        else expense = expense.add(entry.amount);
      }
    }
    const pendingRecurring = input.pendingRecurring.get(currency) ?? ZERO;
    const openInvoicesDue = input.openInvoicesDue.get(currency) ?? ZERO;
    return {
      currency,
      income,
      expense,
      currentBalance,
      pendingRecurring,
      openInvoicesDue,
      projectedBalance: currentBalance.sub(pendingRecurring).sub(openInvoicesDue),
      cardPurchases,
    };
  });
}
