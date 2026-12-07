import type { Prisma } from '../../generated/prisma/client.js';

/**
 * True when the occurrence with this due date was already recorded (paid, pending or reversed-then-marked).
 *
 * Identity is the recurring_occurrences marker, never the transaction date: a bill paid on another day
 * is dated by its payment day, so matching by date could confuse it with a different occurrence.
 * Rows without a marker (legacy transactions linked to a schedule) still match by their date, as before.
 */
export async function hasRecordedOccurrence(
  db: Prisma.TransactionClient,
  input: { recurringTransactionId: string; householdId: string; occurrenceDate: Date },
): Promise<boolean> {
  const marker = await db.recurringOccurrence.findUnique({
    where: {
      recurringTransactionId_occurrenceDate: {
        recurringTransactionId: input.recurringTransactionId,
        occurrenceDate: input.occurrenceDate,
      },
    },
    select: { id: true },
  });
  if (marker) return true;
  const legacy = await db.transaction.findFirst({
    where: {
      householdId: input.householdId,
      recurringTransactionId: input.recurringTransactionId,
      date: input.occurrenceDate,
      recurringOccurrence: { is: null },
    },
    select: { id: true },
  });
  return legacy !== null;
}
