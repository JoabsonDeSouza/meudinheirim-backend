import { Prisma } from '../../generated/prisma/client.js';
import { TransactionType } from '../../generated/prisma/enums.js';
import { BadRequestError } from '../../shared/errors/index.js';
import { decimalToMinorUnits, type Currency } from '../../shared/money/index.js';
import { prisma } from '../../shared/db/prisma.js';
import { loadRealizedMonthTotalsV1 } from './dashboard.v1.service.js';
import type {
  DashboardMonthForecastV1Query,
  DashboardSpendingPaceV1Query,
} from './dashboard.forecast.v1.schema.js';

const ZERO = new Prisma.Decimal(0);
const DAY_MS = 86400000;

function supportedCurrency(value: string): Currency {
  if (value !== 'BRL' && value !== 'USD') throw new BadRequestError('Dashboard currency is not supported');
  return value;
}

interface MonthBounds {
  readonly start: Date;
  readonly endExclusive: Date;
  readonly lastDay: Date;
}

export interface MonthForecastV1Response {
  readonly month: string;
  readonly asOf: string;
  readonly byCurrency: ReadonlyArray<{
    readonly currency: Currency;
    /** Same value as currentBalance (saldo atual, realized). Kept for compatibility. */
    readonly availableBalance: MoneyV1;
    readonly currentBalance: MoneyV1;
    readonly pendingRecurring: MoneyV1;
    readonly openInvoices: MoneyV1;
    readonly cardPurchases: MoneyV1;
    /** Informational only: not subtracted from projectedBalance. */
    readonly variableRemaining: MoneyV1;
    readonly projectedBalance: MoneyV1;
    /** Same value as projectedBalance (previsto). Kept for compatibility. */
    readonly projectedLeftover: MoneyV1;
  }>;
}

export interface SpendingPaceV1Response {
  readonly month: string;
  readonly day: number;
  readonly previousMonth: string;
  readonly byCurrency: ReadonlyArray<{
    readonly currency: Currency;
    readonly currentToDate: MoneyV1;
    readonly previousToDate: MoneyV1;
    readonly changeRatio: number | null;
  }>;
}

export interface MoneyV1 {
  readonly minorUnits: number;
  readonly currency: Currency;
}

function parseMonth(month: string): MonthBounds {
  const start = new Date(`${month}-01T00:00:00.000Z`);
  const endExclusive = new Date(start.getTime());
  endExclusive.setUTCMonth(endExclusive.getUTCMonth() + 1);
  return { start, endExclusive, lastDay: new Date(endExclusive.getTime() - DAY_MS) };
}

function shiftMonth(month: string, delta: number): string {
  const date = new Date(`${month}-01T00:00:00.000Z`);
  date.setUTCMonth(date.getUTCMonth() + delta);
  return date.toISOString().slice(0, 7);
}

function civil(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function addToMap(map: Map<Currency, Prisma.Decimal>, currency: Currency, amount: Prisma.Decimal): void {
  map.set(currency, (map.get(currency) ?? ZERO).add(amount));
}

function money(amount: Prisma.Decimal, currency: Currency): MoneyV1 {
  return { minorUnits: decimalToMinorUnits(amount, currency), currency };
}

function sortedCurrencies(...maps: Array<Map<Currency, unknown>>): Currency[] {
  const set = new Set<Currency>();
  for (const map of maps) for (const currency of map.keys()) set.add(currency);
  return [...set].sort((left, right) => left.localeCompare(right));
}

/**
 * Month forecast per currency. Same rule and same numbers as GET /v1/dashboard/overview:
 *
 * currentBalance   = realized balance through month end (paid bank movements; card invoice payments are outflows)
 * projectedBalance = currentBalance − pendingRecurring (unpaid recurring bills of the month)
 *                                  − openInvoices     (unpaid card invoices due in the month)
 *
 * Card purchases are informational until their invoice is paid. Pending items are not carried to the next month.
 * variableRemaining is informational (max(0, avg of last 3 full months of bank expenses − spent up to asOf)); it is not subtracted.
 */
export async function getMonthForecastV1(
  query: DashboardMonthForecastV1Query,
  householdId: string,
): Promise<MonthForecastV1Response> {
  const timeZone = query.timeZone ?? 'UTC';
  const { start, endExclusive, lastDay } = parseMonth(query.month);
  const requestedAsOf = new Date(`${query.asOf ?? new Date().toISOString().slice(0, 10)}T00:00:00.000Z`);
  const asOfDate = requestedAsOf < start ? start : requestedAsOf > lastDay ? lastDay : requestedAsOf;
  const asOfEndExclusive = new Date(asOfDate.getTime() + DAY_MS);
  const windowStart = parseMonth(shiftMonth(query.month, -3)).start;

  const [totals, bankExpenses] = await Promise.all([
    loadRealizedMonthTotalsV1(householdId, query.month, timeZone),
    prisma.transaction.findMany({
      where: {
        householdId,
        deletedAt: null,
        type: TransactionType.EXPENSE,
        invoiceId: null,
        recurringTransactionId: null,
        date: { gte: windowStart, lt: endExclusive },
      },
      select: { amount: true, date: true, account: { select: { currency: true } } },
    }),
  ]);

  const threeMonthsTotal = new Map<Currency, Prisma.Decimal>();
  const spentSoFar = new Map<Currency, Prisma.Decimal>();
  for (const expense of bankExpenses) {
    if (!expense.account) continue;
    const currency = supportedCurrency(expense.account.currency);
    const amount = expense.amount.abs();
    if (expense.date < start) addToMap(threeMonthsTotal, currency, amount);
    if (expense.date >= start && expense.date < asOfEndExclusive) addToMap(spentSoFar, currency, amount);
  }

  const byCurrency = totals.map((total) => {
    const currency = total.currency;
    const avg = (threeMonthsTotal.get(currency) ?? ZERO).div(3);
    const remainingVariable = Prisma.Decimal.max(ZERO, avg.sub(spentSoFar.get(currency) ?? ZERO));
    return {
      currency,
      availableBalance: money(total.currentBalance, currency),
      currentBalance: money(total.currentBalance, currency),
      pendingRecurring: money(total.pendingRecurring, currency),
      openInvoices: money(total.openInvoicesDue, currency),
      cardPurchases: money(total.cardPurchases, currency),
      variableRemaining: money(remainingVariable, currency),
      projectedBalance: money(total.projectedBalance, currency),
      projectedLeftover: money(total.projectedBalance, currency),
    };
  });

  return { month: query.month, asOf: civil(asOfDate), byCurrency };
}

/**
 * Spending pace: expense total from day 1 to `day` of the month vs the same window of the previous month.
 * Uses the same `date` field and EXPENSE-only filter as the dashboard overview.
 */
export async function getSpendingPaceV1(
  query: DashboardSpendingPaceV1Query,
  householdId: string,
): Promise<SpendingPaceV1Response> {
  const { start, lastDay } = parseMonth(query.month);
  const monthDays = lastDay.getUTCDate();
  const todayUtc = new Date().toISOString().slice(0, 10);
  const defaultDay = todayUtc.slice(0, 7) === query.month ? Number(todayUtc.slice(8, 10)) : monthDays;
  const day = Math.min(query.day ?? defaultDay, monthDays);

  const prevMonth = shiftMonth(query.month, -1);
  const prev = parseMonth(prevMonth);
  const prevDay = Math.min(day, prev.lastDay.getUTCDate());
  const currentEnd = new Date(start.getTime() + (day * DAY_MS));
  const previousEnd = new Date(prev.start.getTime() + (prevDay * DAY_MS));

  const rows = await prisma.transaction.findMany({
    where: {
      householdId,
      deletedAt: null,
      type: TransactionType.EXPENSE,
      date: { gte: prev.start, lt: new Date(Math.max(currentEnd.getTime(), previousEnd.getTime())) },
    },
    select: { amount: true, date: true, account: { select: { currency: true } } },
  });

  const current = new Map<Currency, Prisma.Decimal>();
  const previous = new Map<Currency, Prisma.Decimal>();
  for (const row of rows) {
    if (!row.account) continue;
    const currency = supportedCurrency(row.account.currency);
    const amount = row.amount.abs();
    if (row.date >= start && row.date < currentEnd) addToMap(current, currency, amount);
    if (row.date >= prev.start && row.date < previousEnd) addToMap(previous, currency, amount);
  }

  const byCurrency = sortedCurrencies(current, previous).map((currency) => {
    const cur = current.get(currency) ?? ZERO;
    const prevTotal = previous.get(currency) ?? ZERO;
    const changeRatio = prevTotal.greaterThan(ZERO)
      ? Number(cur.sub(prevTotal).div(prevTotal).toDecimalPlaces(4).toString())
      : null;
    return {
      currency,
      currentToDate: money(cur, currency),
      previousToDate: money(prevTotal, currency),
      changeRatio,
    };
  });

  return { month: query.month, day, previousMonth: prevMonth, byCurrency };
}
