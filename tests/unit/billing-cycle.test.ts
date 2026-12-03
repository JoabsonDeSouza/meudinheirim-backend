import { describe, expect, it } from 'vitest';

import { calculateBillingCycle, previousBillingCycle } from '../../src/modules/credit-cards/domain/billing-cycle.js';

describe('billing cycle boundaries', () => {
  it('uses the prior closing date as inclusive start and current close as exclusive end', () => {
    const cycle = calculateBillingCycle('2026-10-07T23:00:00.000Z', 8, 15, 'America/Sao_Paulo');
    expect(cycle).toEqual({
      periodStart: '2026-09-08',
      periodEnd: '2026-10-08',
      dueDate: '2026-10-15',
    });
  });

  it('assigns a purchase on closing day to the next cycle', () => {
    const cycle = calculateBillingCycle('2026-10-08T15:00:00.000Z', 8, 15, 'America/Sao_Paulo');
    expect(cycle.periodStart).toBe('2026-10-08');
    expect(cycle.periodEnd).toBe('2026-11-08');
    expect(cycle.dueDate).toBe('2026-11-15');
  });

  it('uses the cardholder local date at DST boundaries', () => {
    const cycle = calculateBillingCycle('2024-03-10T04:30:00.000Z', 9, 20, 'America/New_York');
    expect(cycle.periodStart).toBe('2024-03-09');
    expect(cycle.periodEnd).toBe('2024-04-09');
  });

  it('clamps month-end cycle days and uses calendar-month cycles when closingDay is absent', () => {
    const closingAtMonthEnd = calculateBillingCycle('2025-01-30T12:00:00.000Z', 31, 5, 'UTC');
    expect(closingAtMonthEnd.periodEnd).toBe('2025-01-31');
    expect(closingAtMonthEnd.dueDate).toBe('2025-02-05');

    const calendarMonth = calculateBillingCycle('2025-10-15T12:00:00.000Z', null, 5, 'UTC');
    expect(calendarMonth.periodStart).toBe('2025-10-01');
    expect(calendarMonth.periodEnd).toBe('2025-11-01');
    expect(calendarMonth.dueDate).toBe('2025-11-05');
  });

  it('returns the immediately previous cycle using the same clamped close boundary', () => {
    expect(previousBillingCycle('2026-11-29T15:00:00.000Z', 29, 5, 'America/Sao_Paulo')).toEqual({
      periodStart: '2026-10-29', periodEnd: '2026-11-29', dueDate: '2026-12-05',
    });
    expect(previousBillingCycle('2027-02-28T12:00:00.000Z', 31, 5, 'UTC')).toEqual({
      periodStart: '2027-01-31', periodEnd: '2027-02-28', dueDate: '2027-03-05',
    });
  });

  it('returns the previous calendar month when the card has no closing day', () => {
    expect(previousBillingCycle('2025-03-01T00:30:00.000Z', null, 5, 'America/Sao_Paulo')).toEqual({
      periodStart: '2025-01-01', periodEnd: '2025-02-01', dueDate: '2025-02-05',
    });
  });

  it('rejects invalid IANA time zones', () => {
    expect(() => calculateBillingCycle('2026-10-07T23:00:00.000Z', 8, 15, 'Mars/Olympus')).toThrow(/time zone/i);
  });
});
