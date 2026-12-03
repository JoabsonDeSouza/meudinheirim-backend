import { z } from 'zod';
import { moneyDtoSchema } from '../../shared/money/index.js';
import { paginationSchema } from '../../shared/utils/pagination.js';
import { categoryNameSchema } from '../categories/categories.schema.js';

export const timeZoneSchema = z.string().min(1).max(64).refine((value) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}, 'timeZone must be a valid IANA time zone');

export const transactionKindV1Schema = z.enum(['expense', 'income', 'transfer']);

export const transactionAmountV1Schema = moneyDtoSchema.refine(
  (money) => money.minorUnits > 0,
  'Transaction amount must be positive',
);

export const billingPeriodStartSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'billingPeriodStart must be YYYY-MM-DD');
export const invoiceCycleV1Schema = z.enum(['CURRENT', 'PREVIOUS']);
export type InvoiceCycleV1 = z.infer<typeof invoiceCycleV1Schema>;

export const createTransactionV1Schema = z.object({
  householdId: z.string().uuid().optional(),
  clientMutationId: z.string().uuid(),
  kind: transactionKindV1Schema,
  amount: transactionAmountV1Schema,
  categoryCode: categoryNameSchema,
  accountId: z.string().uuid(),
  occurredAt: z.string().datetime(),
  timeZone: timeZoneSchema,
  note: z.string().max(1000).optional(),
  paid: z.boolean().default(true),
  invoiceCycle: invoiceCycleV1Schema.optional(),
  invoiceId: z.string().uuid().nullable().optional(),
  billingPeriodStart: billingPeriodStartSchema.optional(),
}).strict().superRefine((value, ctx) => {
  if (value.invoiceId && value.billingPeriodStart) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['billingPeriodStart'], message: 'Send either invoiceId or billingPeriodStart, not both' });
  }
  if (value.invoiceCycle !== undefined && ((value.invoiceId !== undefined && value.invoiceId !== null) || value.billingPeriodStart !== undefined)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['invoiceCycle'], message: 'invoiceCycle cannot be combined with invoiceId or billingPeriodStart' });
  }
});

export type CreateTransactionV1Input = z.infer<typeof createTransactionV1Schema>;

export const updateTransactionV1Schema = z.object({
  clientMutationId: z.string().uuid(),
  expectedVersion: z.number().int().positive(),
  accountId: z.string().uuid().optional(),
  amount: transactionAmountV1Schema.optional(),
  categoryCode: categoryNameSchema.optional(),
  occurredAt: z.string().datetime().optional(),
  timeZone: timeZoneSchema.optional(),
  note: z.string().max(1000).nullable().optional(),
  paid: z.boolean().optional(),
}).strict().refine((value) => Object.keys(value).some((key) => !['clientMutationId', 'expectedVersion'].includes(key)), {
  message: 'At least one transaction field must be provided',
});

export type UpdateTransactionV1Input = z.infer<typeof updateTransactionV1Schema>;

export const listTransactionsV1QuerySchema = paginationSchema.extend({
  householdId: z.string().uuid().optional(),
  accountId: z.string().uuid().optional(),
  kind: transactionKindV1Schema.optional(),
  categoryCode: categoryNameSchema.optional(),
  occurredAfter: z.string().datetime().optional(),
  occurredBefore: z.string().datetime().optional(),
  installmentId: z.string().uuid().optional(),
  includeTransfers: z.boolean().optional(),
}).strict();

export type ListTransactionsV1Query = z.infer<typeof listTransactionsV1QuerySchema>;

export const transactionV1ParamsSchema = z.object({
  transactionId: z.string().uuid(),
}).strict();

export const transactionV1HouseholdQuerySchema = z.object({
  householdId: z.string().uuid().optional(),
  clientMutationId: z.string().uuid().optional(),
  expectedVersion: z.coerce.number().int().positive().optional(),
  deleteScope: z.enum(['individual', 'group']).default('individual').optional(),
  expectedGroupCount: z.coerce.number().int().positive().optional(),
  expectedGroupToken: z.string().regex(/^[0-9a-f]{64}$/).optional(),
}).strict();

export const transactionV1DtoSchema = z.object({
  id: z.string().uuid(),
  kind: transactionKindV1Schema,
  amount: moneyDtoSchema,
  categoryCode: categoryNameSchema.nullable().optional(),
  accountId: z.string().uuid().nullable().optional(),
  fromAccountId: z.string().uuid().nullable().optional(),
  toAccountId: z.string().uuid().nullable().optional(),
  invoiceId: z.string().uuid().nullable(),
  paymentId: z.string().uuid().nullable().optional(),
  occurredAt: z.string().datetime(),
  timeZone: timeZoneSchema,
  note: z.string().nullable(),
  paid: z.boolean(),
  paidAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  invoicePeriod: z.object({
    periodStart: z.string(),
    periodEnd: z.string(),
    dueDate: z.string(),
    status: z.enum(['OPEN', 'CLOSED', 'PAID']),
  }).nullable().optional(),
  deletedAt: z.string().datetime().nullable(),
  version: z.number().int().positive(),
  clientMutationId: z.string().uuid(),
  installmentId: z.string().uuid().nullable(),
  installmentNumber: z.number().int().positive().nullable(),
  totalInstallments: z.number().int().positive().nullable(),
  installmentTotalAmount: moneyDtoSchema.nullable(),
}).strict();

export type TransactionV1Dto = z.infer<typeof transactionV1DtoSchema>;

/** Snapshot of the active (non-deleted) items of one installment purchase. */
export const installmentGroupSummaryV1Schema = z.object({
  transactionId: z.string().uuid(),
  installmentId: z.string().uuid().nullable(),
  isInstallmentGroup: z.boolean(),
  installmentNumber: z.number().int().positive().nullable(),
  totalInstallments: z.number().int().positive().nullable(),
  /** Active (not deleted) transactions of the purchase; 0 only when every item is already deleted. */
  activeCount: z.number().int().nonnegative(),
  /** Of the active ones, how many are paid (balance reversals are needed). */
  paidCount: z.number().int().nonnegative(),
  /** Of the active ones, how many transaction items are attached to OPEN invoices. */
  openInvoiceCount: z.number().int().nonnegative(),
  /** Deterministic SHA-256 snapshot of active item identities/versions/values; changes on ANY group modification. */
  groupToken: z.string().length(64),
  /** Sum of active amounts per currency (installments never mix currencies, but stay exact anyway). */
  amounts: z.array(z.object({ currency: z.string(), minorUnits: z.number().int() }).strict()),
}).strict();

export type InstallmentGroupSummaryV1 = z.infer<typeof installmentGroupSummaryV1Schema>;

export const installmentGroupDeleteV1ResponseSchema = z.object({
  type: z.literal('INSTALLMENT_GROUP_DELETE'),
  scope: z.literal('group'),
  installmentId: z.string().uuid(),
  deletedCount: z.number().int().positive(),
  deletedPaidCount: z.number().int().nonnegative(),
  /** Group token that matched; equals the preview groupToken after no concurrent change. */
  matchedGroupToken: z.string().length(64),
  items: z.array(transactionV1DtoSchema).min(1),
}).strict();

export type InstallmentGroupDeleteV1Response = z.infer<typeof installmentGroupDeleteV1ResponseSchema>;
