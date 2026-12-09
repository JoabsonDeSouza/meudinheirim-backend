#!/usr/bin/env tsx
/**
 * Corrects bank-account fixed-bill payments that were dated by their due date (before PR #20).
 *
 * Each target gets occurredAt = its paid instant and date = its payment day in the schedule's time zone.
 * The change goes through updateTransactionV1, so the sync feed (sync_changes) and the mutation receipt
 * are written and phones receive the new date without a reinstall. Amounts, accounts and paid_at do not change,
 * so the account balance stays the same.
 *
 * Default is a dry run: it only prints what would change. Writing requires both --apply and --user-id.
 *
 * Usage:
 *   npx tsx src/scripts/fix-recurring-payment-day.ts                       # dry run, default 8 ids
 *   npx tsx src/scripts/fix-recurring-payment-day.ts --apply --user-id <uuid>   # NOT run yet
 *   Optional: --ids <prefix1,prefix2,...> (8-character id prefixes)
 */

import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { prisma, disconnectDatabase } from '../shared/db/prisma.js';
import { updateTransactionV1 } from '../modules/transactions/transactions.v1.service.js';
import { updateTransactionV1Schema } from '../modules/transactions/transactions.v1.schema.js';
import { civilDayInZone } from '../modules/dashboard/dashboard.balance.v1.js';

const DEFAULT_PREFIXES = [
  'feb50542', '121fe976', 'f2b35508', '7c0b33e7',
  '866555a9', '18266fa9', '6349207c', '6727d964',
];

type CandidateRow = {
  id: string;
  household_id: string;
  paid_at: Date;
  date: Date;
  version: number;
  rule_time_zone: string;
  occurrence_date: Date;
  account_name: string;
};

function argValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

function dayOf(value: Date): string {
  return value.toISOString().slice(0, 10);
}

async function loadCandidates(): Promise<CandidateRow[]> {
  // Bank accounts only: card charges keep their due date on purpose (see PR #20).
  return prisma.$queryRaw<CandidateRow[]>`
    SELECT t.id, t.household_id, t.paid_at, t.date, t.version,
           r.time_zone AS rule_time_zone, o.occurrence_date, a.name AS account_name
    FROM transactions t
    JOIN recurring_occurrences o ON o.transaction_id = t.id
    JOIN recurring_transactions r ON r.id = o.recurring_transaction_id
    JOIN accounts a ON a.id = t.account_id
    WHERE t.paid = true
      AND t.deleted_at IS NULL
      AND t.paid_at IS NOT NULL
      AND a.type <> 'CREDIT'
  `;
}

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const userId = argValue('--user-id');
  const prefixes = (argValue('--ids') ?? DEFAULT_PREFIXES.join(',')).split(',').map((item) => item.trim()).filter(Boolean);

  if (apply && !userId) throw new Error('--apply requires --user-id');

  const candidates = (await loadCandidates()).filter((row) => dayOf(row.date) !== civilDayInZone(row.paid_at, row.rule_time_zone));

  const plan: Array<{ row: CandidateRow; newDate: string }> = [];
  for (const prefix of prefixes) {
    const matches = candidates.filter((row) => row.id.startsWith(prefix));
    if (matches.length !== 1) {
      throw new Error(`Prefix ${prefix}: expected exactly one candidate, found ${matches.length}. Nothing written.`);
    }
    plan.push({ row: matches[0]!, newDate: civilDayInZone(matches[0]!.paid_at, matches[0]!.rule_time_zone) });
  }

  console.log(`Mode: ${apply ? 'APPLY' : 'DRY RUN (nothing is written)'}`);
  console.log(`Candidates found in bank accounts: ${candidates.length}; targets matched: ${plan.length}`);
  for (const { row, newDate } of plan) {
    console.log([
      row.id,
      `conta=${row.account_name}`,
      `vencimento=${dayOf(row.occurrence_date)}`,
      `date ${dayOf(row.date)} -> ${newDate}`,
      `occurredAt -> ${row.paid_at.toISOString()}`,
      `tz=${row.rule_time_zone}`,
      `version=${row.version}`,
    ].join(' | '));
  }

  if (!apply) return;

  for (const { row } of plan) {
    const input = updateTransactionV1Schema.parse({
      clientMutationId: randomUUID(),
      expectedVersion: row.version,
      occurredAt: row.paid_at.toISOString(),
      timeZone: row.rule_time_zone,
    });
    await updateTransactionV1(row.id, row.household_id, userId!, input);
    console.log(`updated ${row.id}`);
  }
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await disconnectDatabase();
  });
