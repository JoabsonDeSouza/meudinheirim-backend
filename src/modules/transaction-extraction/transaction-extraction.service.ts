import { z } from 'zod';

import type {
  ExtractionImage,
  ProviderProposal,
  TransactionExtractionPort,
} from './transaction-extraction.port.js';
import { extractionMaxProposals } from './transaction-extraction.port.js';

/** Transaction already saved for the user, used only to warn about duplicates. */
export interface ExistingTransactionRef {
  readonly minorUnits: number;
  /** YYYY-MM-DD */
  readonly occurredOn: string;
  readonly categoryCode: string | null;
}

export interface ExtractTransactionsParams {
  readonly image: ExtractionImage;
  readonly today: string;
  readonly timeZone: string;
  readonly categoryCodes: readonly string[];
  /** Card chosen at capture. Never sent to the provider; only attached to the proposals. */
  readonly cardAccountId: string | null;
  readonly existing: readonly ExistingTransactionRef[];
}

/** Proposal shape returned to the app (matches ProposedTransaction in openapi-contrato.yaml). */
export interface AcceptedProposal {
  readonly kind: 'expense' | 'income';
  readonly accountId: string | null;
  readonly amount: { readonly minorUnits: number; readonly currency: 'BRL' };
  readonly occurredOn: string;
  readonly timeZone: string;
  readonly categoryCode: string | null;
  readonly note: string | null;
  readonly cardHint: string | null;
  readonly confidence: number;
  readonly duplicateHint: boolean;
}

export interface ExtractionOutcome {
  readonly proposals: readonly AcceptedProposal[];
  readonly warnings: readonly string[];
}

const NOTE_MAX_LENGTH = 1000;
const CARD_HINT_MAX_LENGTH = 100;
const TIME_ZONE_MAX_LENGTH = 64;

const isoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const providerProposalSchema = z
  .object({
    kind: z.enum(['expense', 'income']),
    amount: z
      .object({
        minorUnits: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        currency: z.literal('BRL'),
      })
      .strict(),
    occurredOn: isoDateSchema,
    timeZone: z.string().min(1).max(TIME_ZONE_MAX_LENGTH),
    categoryCode: z.string().max(50).nullable(),
    note: z.string().nullable(),
    cardHint: z.string().nullable(),
    confidence: z.number().min(0).max(1),
  })
  .strict();

export function isRealIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function isValidIanaTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export function addDays(isoDate: string, days: number): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function isDuplicate(proposal: ProviderProposal, categoryCode: string | null, existing: readonly ExistingTransactionRef[]): boolean {
  return existing.some(
    (saved) =>
      saved.minorUnits === proposal.amount.minorUnits &&
      saved.occurredOn === proposal.occurredOn &&
      saved.categoryCode === categoryCode,
  );
}

/**
 * Rules applied to whatever the provider returned: validate each proposal, drop the invalid ones with a warning,
 * keep only known category codes, cap the list, attach the card chosen at capture and flag likely duplicates.
 * Pure: no I/O, no provider knowledge.
 */
export async function extractTransactions(
  port: TransactionExtractionPort,
  params: ExtractTransactionsParams,
): Promise<ExtractionOutcome> {
  const maxItems = extractionMaxProposals;
  const result = await port.extractTransactions({
    image: params.image,
    context: {
      today: params.today,
      timeZone: params.timeZone,
      categoryCodes: params.categoryCodes,
      maxItems,
    },
  });

  const warnings: string[] = [...result.warnings];
  const latestAllowedDate = addDays(params.today, 1);
  const accepted: AcceptedProposal[] = [];

  for (const [index, raw] of result.proposals.entries()) {
    const parsed = providerProposalSchema.safeParse(raw);
    if (!parsed.success) {
      warnings.push(`Proposta ${index + 1} descartada: formato inválido.`);
      continue;
    }
    const proposal = parsed.data;

    if (!isRealIsoDate(proposal.occurredOn)) {
      warnings.push(`Proposta ${index + 1} descartada: data inexistente.`);
      continue;
    }
    if (proposal.occurredOn > latestAllowedDate) {
      warnings.push(`Proposta ${index + 1} descartada: data no futuro.`);
      continue;
    }
    if (!isValidIanaTimeZone(proposal.timeZone)) {
      warnings.push(`Proposta ${index + 1} descartada: fuso horário inválido.`);
      continue;
    }

    if (accepted.length >= maxItems) {
      warnings.push(`Só as primeiras ${maxItems} propostas foram mantidas.`);
      break;
    }

    const categoryCode =
      proposal.categoryCode !== null && params.categoryCodes.includes(proposal.categoryCode)
        ? proposal.categoryCode
        : null;

    accepted.push({
      kind: proposal.kind,
      accountId: params.cardAccountId,
      amount: { minorUnits: proposal.amount.minorUnits, currency: 'BRL' },
      occurredOn: proposal.occurredOn,
      timeZone: proposal.timeZone,
      categoryCode,
      note: proposal.note === null ? null : proposal.note.slice(0, NOTE_MAX_LENGTH),
      cardHint: proposal.cardHint === null ? null : proposal.cardHint.slice(0, CARD_HINT_MAX_LENGTH),
      confidence: proposal.confidence,
      duplicateHint: isDuplicate(proposal, categoryCode, params.existing),
    });
  }

  return { proposals: accepted, warnings };
}
