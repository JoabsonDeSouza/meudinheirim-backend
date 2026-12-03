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
});
