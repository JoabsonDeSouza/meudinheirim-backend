import { describe, expect, it } from 'vitest';

import { createTransactionPlanV1Schema } from '../../src/modules/transactions/transaction-plans.v1.schema.js';

const validPlan = {
  clientMutationId: 'd456789a-bcd0-4ef1-8234-56789abcdef0',
  kind: 'expense',
  totalAmount: { minorUnits: 2000, currency: 'BRL' },
  categoryCode: 'FOOD',
  accountId: '5a7cde52-ae08-4ce0-92a4-c6a87127e130',
  occurredAt: '2026-01-31T15:00:00.000Z',
  timeZone: 'America/Sao_Paulo',
  paid: false,
  plan: { type: 'INSTALLMENTS', count: 2 },
};

describe('V1 transaction plan DTO validation', () => {
  it('accepts CURRENT or PREVIOUS on installments', () => {
    expect(createTransactionPlanV1Schema.safeParse({ ...validPlan, invoiceCycle: 'CURRENT' }).success).toBe(true);
    expect(createTransactionPlanV1Schema.safeParse({ ...validPlan, invoiceCycle: 'PREVIOUS' }).success).toBe(true);
  });

  it('rejects other enum values and cycle selection for recurring plans', () => {
    expect(createTransactionPlanV1Schema.safeParse({ ...validPlan, invoiceCycle: 'NEXT' }).success).toBe(false);
    expect(createTransactionPlanV1Schema.safeParse({
      ...validPlan,
      invoiceCycle: 'PREVIOUS',
      plan: { type: 'RECURRING_MONTHLY' },
    }).success).toBe(false);
  });

  it('defaults amountMode to TOTAL when absent and accepts both modes', () => {
    const absent = createTransactionPlanV1Schema.parse(validPlan);
    expect(absent.plan).toEqual({ type: 'INSTALLMENTS', count: 2, amountMode: 'TOTAL' });
    expect(createTransactionPlanV1Schema.parse({ ...validPlan, plan: { type: 'INSTALLMENTS', count: 2, amountMode: 'TOTAL' } }).plan)
      .toEqual(absent.plan);
    expect(createTransactionPlanV1Schema.safeParse({ ...validPlan, plan: { type: 'INSTALLMENTS', count: 2, amountMode: 'PER_INSTALLMENT' } }).success).toBe(true);
  });

  it('rejects unknown amountMode values and amountMode on recurring plans', () => {
    expect(createTransactionPlanV1Schema.safeParse({ ...validPlan, plan: { type: 'INSTALLMENTS', count: 2, amountMode: 'MONTHLY' } }).success).toBe(false);
    expect(createTransactionPlanV1Schema.safeParse({ ...validPlan, plan: { type: 'RECURRING_MONTHLY', amountMode: 'PER_INSTALLMENT' } }).success).toBe(false);
  });

  it('rejects zero or negative values in both modes', () => {
    for (const amountMode of ['TOTAL', 'PER_INSTALLMENT'] as const) {
      for (const minorUnits of [0, -1]) {
        expect(createTransactionPlanV1Schema.safeParse({
          ...validPlan,
          totalAmount: { minorUnits, currency: 'BRL' },
          plan: { type: 'INSTALLMENTS', count: 2, amountMode },
        }).success).toBe(false);
      }
    }
  });

  it('rejects a per-installment value whose total is not a safe integer, and keeps the TOTAL minimum check', () => {
    expect(createTransactionPlanV1Schema.safeParse({
      ...validPlan,
      totalAmount: { minorUnits: Math.floor(Number.MAX_SAFE_INTEGER / 3) + 1, currency: 'BRL' },
      plan: { type: 'INSTALLMENTS', count: 3, amountMode: 'PER_INSTALLMENT' },
    }).success).toBe(false);
    expect(createTransactionPlanV1Schema.safeParse({
      ...validPlan,
      totalAmount: { minorUnits: 1, currency: 'BRL' },
      plan: { type: 'INSTALLMENTS', count: 2, amountMode: 'TOTAL' },
    }).success).toBe(false);
    expect(createTransactionPlanV1Schema.safeParse({
      ...validPlan,
      totalAmount: { minorUnits: 1, currency: 'BRL' },
      plan: { type: 'INSTALLMENTS', count: 2, amountMode: 'PER_INSTALLMENT' },
    }).success).toBe(true);
  });
});
