/**
 * Port (interface) between the extraction rules and any AI provider.
 * Nothing here names a provider or imports an SDK. The card chosen by the user is NOT part of this input:
 * it stays in the backend and is attached to the proposals after the provider answers.
 */

export const extractionImageMimeTypes = ['image/jpeg', 'image/png', 'image/webp'] as const;
export type ExtractionImageMimeType = (typeof extractionImageMimeTypes)[number];

export const extractionMaxProposals = 10;

export interface ExtractionImage {
  readonly bytes: Uint8Array;
  readonly mimeType: ExtractionImageMimeType;
}

export interface ExtractionContext {
  /** Today in the user's time zone, YYYY-MM-DD. */
  readonly today: string;
  /** IANA time zone, e.g. America/Sao_Paulo. */
  readonly timeZone: string;
  /** Stable category codes of the user. Names and ids are not sent. */
  readonly categoryCodes: readonly string[];
  readonly maxItems: number;
}

export interface ExtractionInput {
  readonly image: ExtractionImage;
  readonly context: ExtractionContext;
}

export interface ProviderProposal {
  readonly kind: 'expense' | 'income';
  readonly amount: { readonly minorUnits: number; readonly currency: 'BRL' };
  /** YYYY-MM-DD */
  readonly occurredOn: string;
  readonly timeZone: string;
  /** Must be one of context.categoryCodes; otherwise null. */
  readonly categoryCode: string | null;
  readonly note: string | null;
  /** Extra information read from the print (e.g. bank or card last digits). Does not link an account. */
  readonly cardHint: string | null;
  readonly confidence: number;
}

export interface ExtractionResult {
  readonly proposals: readonly ProviderProposal[];
  readonly warnings: readonly string[];
}

export interface TransactionExtractionPort {
  extractTransactions(input: ExtractionInput): Promise<ExtractionResult>;
}
