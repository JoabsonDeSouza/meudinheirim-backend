import { z } from 'zod';
import { moneyDtoSchema } from '../../shared/money/index.js';
import { invoiceCycleV1Schema, transactionV1DtoSchema } from './transactions.v1.schema.js';
import { recurringManagedV1DtoSchema } from '../recurring-transactions/recurring.v1.schema.js';
import { categoryNameSchema } from '../categories/categories.schema.js';

const timeZoneSchema = z.string().min(1).max(64).refine((value) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}, 'timeZone must be a valid IANA time zone');

export const transactionPlanV1InputSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('INSTALLMENTS'),
    count: z.number().int().min(2).max(24),
    /** TOTAL: totalAmount is the whole purchase (default). PER_INSTALLMENT: totalAmount is the value of one installment. */
    amountMode: z.enum(['TOTAL', 'PER_INSTALLMENT']).default('TOTAL'),
  }).strict(),
  z.object({ type: z.literal('RECURRING_MONTHLY') }).strict(),
]);

export const createTransactionPlanV1Schema = z.object({
  householdId: z.string().uuid().optional(),
  clientMutationId: z.string().uuid(),
  kind: z.enum(['expense', 'income']),
  totalAmount: moneyDtoSchema.refine((money) => money.minorUnits > 0, 'Transaction amount must be positive'),
  categoryCode: categoryNameSchema,
  accountId: z.string().uuid(),
  occurredAt: z.string().datetime({ offset: true }),
  timeZone: timeZoneSchema,
  invoiceCycle: invoiceCycleV1Schema.optional(),
  note: z.string().max(255).optional(),
  paid: z.boolean().default(true),
  plan: transactionPlanV1InputSchema,
}).strict().superRefine((input, ctx) => {
  if (input.plan.type === 'RECURRING_MONTHLY' && input.invoiceCycle !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['invoiceCycle'],
      message: 'Recurring transactions always use the invoice cycle for each occurrence date',
    });
  }
  if (input.plan.type === 'INSTALLMENTS' && input.kind !== 'expense') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['kind'],
      message: 'Credit-card installments support expenses only',
    });
  }
  if (input.plan.type === 'INSTALLMENTS' && input.plan.amountMode === 'TOTAL' && input.totalAmount.minorUnits < input.plan.count) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['totalAmount', 'minorUnits'],
      message: 'Total amount must cover at least one minor unit per installment',
    });
  }
  if (input.plan.type === 'INSTALLMENTS' && input.plan.amountMode === 'PER_INSTALLMENT' && !Number.isSafeInteger(input.totalAmount.minorUnits * input.plan.count)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['totalAmount', 'minorUnits'],
      message: 'Installment amount multiplied by the installment count must be a safe integer in minor units',
    });
  }
});

export type CreateTransactionPlanV1Input = z.infer<typeof createTransactionPlanV1Schema>;

const plannedTransactionDtoSchema = transactionV1DtoSchema.extend({
  installmentId: z.string().uuid(),
  installmentNumber: z.number().int().min(1).max(24),
  totalInstallments: z.number().int().min(2).max(24),
}).strict();

export const transactionPlanV1ResponseSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('INSTALLMENTS'),
    installmentId: z.string().uuid(),
    totalAmount: moneyDtoSchema,
    installmentCount: z.number().int().min(2).max(24),
    items: z.array(plannedTransactionDtoSchema).min(2).max(24),
  }).strict(),
  z.object({
    type: z.literal('RECURRING_MONTHLY'),
    recurringTransaction: recurringManagedV1DtoSchema,
    firstOccurrence: transactionV1DtoSchema,
  }).strict(),
]);

export type TransactionPlanV1Response = z.infer<typeof transactionPlanV1ResponseSchema>;
