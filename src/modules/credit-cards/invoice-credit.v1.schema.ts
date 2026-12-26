import { z } from 'zod';
import { timeZoneSchema } from '../transactions/transactions.v1.schema.js';

const uuid = z.string().uuid();
const moneySchema = z.object({
  minorUnits: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  currency: z.enum(['BRL', 'USD']),
}).strict();

export const invoiceCreditParamsSchema = z.object({ invoiceId: uuid }).strict();
export const invoiceCreditDeleteParamsSchema = z.object({ invoiceId: uuid, transactionId: uuid }).strict();

export const createInvoiceCreditV1Schema = z.object({
  clientMutationId: uuid,
  expectedVersion: z.number().int().positive(),
  amount: moneySchema.refine((value) => value.minorUnits > 0, { message: 'Credit amount must be positive' }),
  timeZone: timeZoneSchema,
  occurredAt: z.string().datetime().optional(),
  note: z.string().max(1000).optional(),
}).strict();

export const deleteInvoiceCreditV1Schema = z.object({
  clientMutationId: uuid,
  expectedVersion: z.number().int().positive(),
}).strict();

export const invoiceCreditResultSchema = z.object({
  credit: z.object({
    transactionId: uuid,
    amount: moneySchema,
    occurredAt: z.string().datetime(),
    note: z.string().nullable(),
  }).strict(),
  invoice: z.object({
    id: uuid,
    status: z.enum(['OPEN', 'CLOSED', 'PAID']),
    version: z.number().int().positive(),
    totalAmount: moneySchema,
    paidAmount: moneySchema,
    outstandingAmount: moneySchema,
  }).strict(),
  card: z.object({
    availableLimit: moneySchema,
  }).strict(),
}).strict();

export type CreateInvoiceCreditV1Input = z.infer<typeof createInvoiceCreditV1Schema>;
export type DeleteInvoiceCreditV1Input = z.infer<typeof deleteInvoiceCreditV1Schema>;
export type InvoiceCreditResult = z.infer<typeof invoiceCreditResultSchema>;
