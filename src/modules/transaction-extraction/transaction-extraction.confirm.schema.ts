import { z } from 'zod';

import { categoryNameSchema } from '../categories/categories.schema.js';
import { invoiceCycleV1Schema, timeZoneSchema } from '../transactions/transactions.v1.schema.js';

/**
 * One proposal approved and edited by the user (openapi-contrato.yaml, ConfirmItem).
 * Same fields as the manual create (POST /v1/transactions), with BRL only and a clientMutationId per item.
 */
export const confirmItemSchema = z.object({
  clientMutationId: z.string().uuid(),
  kind: z.enum(['expense', 'income']),
  amount: z.object({
    minorUnits: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    currency: z.literal('BRL'),
  }).strict(),
  categoryCode: categoryNameSchema,
  accountId: z.string().uuid(),
  occurredAt: z.string().datetime(),
  timeZone: timeZoneSchema,
  note: z.string().max(1000).optional(),
  paid: z.boolean().default(true),
  invoiceCycle: invoiceCycleV1Schema.optional(),
}).strict();

export type ConfirmItem = z.infer<typeof confirmItemSchema>;

/** Batch container. Each item is parsed on its own so a failure can name its index. */
export const confirmBatchSchema = z.object({
  items: z.array(z.unknown()).min(1).max(10),
});
