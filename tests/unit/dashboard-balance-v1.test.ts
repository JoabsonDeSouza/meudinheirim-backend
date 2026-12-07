import { describe, expect, it } from 'vitest';
import { Prisma } from '../../src/generated/prisma/client.js';
import {
  monthDayBounds,
  summarizeDashboardMonth,
  type LedgerEntry,
} from '../../src/modules/dashboard/dashboard.balance.v1.js';

const d = (value: string): Prisma.Decimal => new Prisma.Decimal(value);

function realizedIn(amount: string, day: string, currency: 'BRL' | 'USD' = 'BRL'): LedgerEntry {
  return { kind: 'realized', currency, direction: 'in', amount: d(amount), day };
}

function realizedOut(amount: string, day: string, currency: 'BRL' | 'USD' = 'BRL'): LedgerEntry {
  return { kind: 'realized', currency, direction: 'out', amount: d(amount), day };
}

/** Production data as read on 7 Dec 2026 (BRL). */
function productionEntries(): LedgerEntry[] {
  return [
    // Paid income of December.
    realizedIn('9327.28', '2026-12-02'),
    // Paid bank expenses of December (includes paid bills dated by payment day).
    realizedOut('2734.01', '2026-12-03'),
    // Card invoice payments of November, paid on 7 Dec (bank → card TRANSFER).
    realizedOut('3933.49', '2026-12-07'),
    realizedOut('1136.78', '2026-12-07'),
    // November card purchases now that their invoices are paid: informational only, not outflows.
    { kind: 'card_purchase', currency: 'BRL', amount: d('3933.49'), day: '2026-11-19' },
    { kind: 'card_purchase', currency: 'BRL', amount: d('1136.78'), day: '2026-11-19' },
  ];
}

const pendingDecember = new Map([['BRL' as const, d('2625.80')]]);
const noOpenInvoices = new Map<'BRL' | 'USD', Prisma.Decimal>();

describe('dashboard realized balance and projection', () => {
  it('computes December saldo atual 1.523,00 and previsto -1.102,80 from production data', () => {
    const [brl] = summarizeDashboardMonth({
      bounds: monthDayBounds('2026-12'),
      currencies: ['BRL'],
      entries: productionEntries(),
      pendingRecurring: pendingDecember,
      openInvoicesDue: noOpenInvoices,
    });

    expect(brl!.income.toFixed(2)).toBe('9327.28');
    expect(brl!.expense.toFixed(2)).toBe('7804.28');
    expect(brl!.currentBalance.toFixed(2)).toBe('1523.00');
    expect(brl!.pendingRecurring.toFixed(2)).toBe('2625.80');
    expect(brl!.projectedBalance.toFixed(2)).toBe('-1102.80');
    expect(brl!.cardPurchases.toFixed(2)).toBe('0.00');
  });

  it('does not show November invoice payments as an outflow of November; card purchases stay informational', () => {
    const [brl] = summarizeDashboardMonth({
      bounds: monthDayBounds('2026-11'),
      currencies: ['BRL'],
      entries: [
        realizedIn('1000.00', '2026-11-10'),
        realizedOut('200.00', '2026-11-15'),
        { kind: 'card_purchase', currency: 'BRL', amount: d('5070.27'), day: '2026-11-19' },
        // December movements must not leak into November.
        realizedOut('3933.49', '2026-12-07'),
      ],
      pendingRecurring: new Map(),
      openInvoicesDue: noOpenInvoices,
    });

    expect(brl!.expense.toFixed(2)).toBe('200.00');
    expect(brl!.currentBalance.toFixed(2)).toBe('800.00');
    expect(brl!.cardPurchases.toFixed(2)).toBe('5070.27');
    expect(brl!.projectedBalance.toFixed(2)).toBe('800.00');
  });

  it('subtracts unpaid card invoices due in the month from the projection, not from the realized balance', () => {
    const [brl] = summarizeDashboardMonth({
      bounds: monthDayBounds('2026-12'),
      currencies: ['BRL'],
      entries: [realizedIn('1000.00', '2026-12-01')],
      pendingRecurring: new Map([['BRL' as const, d('100.00')]]),
      openInvoicesDue: new Map([['BRL' as const, d('500.00')]]),
    });

    expect(brl!.currentBalance.toFixed(2)).toBe('1000.00');
    expect(brl!.openInvoicesDue.toFixed(2)).toBe('500.00');
    expect(brl!.projectedBalance.toFixed(2)).toBe('400.00');
  });

  it('keeps pending recurring bills out of the next month: a bill pending in November is not subtracted in December', () => {
    const [dec] = summarizeDashboardMonth({
      bounds: monthDayBounds('2026-12'),
      currencies: ['BRL'],
      entries: [realizedIn('1000.00', '2026-11-01')],
      pendingRecurring: new Map(),
      openInvoicesDue: noOpenInvoices,
    });

    expect(dec!.currentBalance.toFixed(2)).toBe('1000.00');
    expect(dec!.projectedBalance.toFixed(2)).toBe('1000.00');
  });

  it('counts a card refund as an inflow to the bank account', () => {
    const [brl] = summarizeDashboardMonth({
      bounds: monthDayBounds('2026-12'),
      currencies: ['BRL'],
      entries: [realizedIn('500.00', '2026-12-01'), realizedIn('120.00', '2026-12-04')],
      pendingRecurring: new Map(),
      openInvoicesDue: noOpenInvoices,
    });

    expect(brl!.income.toFixed(2)).toBe('620.00');
    expect(brl!.currentBalance.toFixed(2)).toBe('620.00');
  });

  it('keeps currencies separate and includes the last day of the month', () => {
    const [brl, usd] = summarizeDashboardMonth({
      bounds: monthDayBounds('2026-12'),
      currencies: ['BRL', 'USD'],
      entries: [
        realizedIn('10.00', '2026-12-31'),
        realizedOut('25.00', '2026-12-31', 'USD'),
        realizedIn('99.00', '2027-01-01'),
      ],
      pendingRecurring: new Map(),
      openInvoicesDue: new Map(),
    });

    expect(brl!.currentBalance.toFixed(2)).toBe('10.00');
    expect(usd!.currentBalance.toFixed(2)).toBe('-25.00');
    expect(usd!.projectedBalance.toFixed(2)).toBe('-25.00');
  });

  it('returns zeros for a currency with no activity', () => {
    const [brl] = summarizeDashboardMonth({
      bounds: monthDayBounds('2026-09'),
      currencies: ['BRL'],
      entries: [],
      pendingRecurring: new Map(),
      openInvoicesDue: new Map(),
    });

    expect(brl!.income.toFixed(2)).toBe('0.00');
    expect(brl!.expense.toFixed(2)).toBe('0.00');
    expect(brl!.currentBalance.toFixed(2)).toBe('0.00');
    expect(brl!.projectedBalance.toFixed(2)).toBe('0.00');
    expect(brl!.cardPurchases.toFixed(2)).toBe('0.00');
  });
});
