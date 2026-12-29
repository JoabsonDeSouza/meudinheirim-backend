import { createGeminiTransactionExtractionAdapter } from '../../modules/transaction-extraction/adapters/gemini-transaction-extraction.adapter.js';
import type { TransactionExtractionPort } from '../../modules/transaction-extraction/transaction-extraction.port.js';

export const defaultTransactionExtractionModel = 'gemini-3.5-flash-lite';

export interface TransactionExtractionProviderConfig {
  readonly geminiApiKey?: string | undefined;
  readonly geminiModel?: string | undefined;
}

/**
 * The only place that chooses the AI provider. Returns null when no key is configured (empty counts as missing),
 * so the caller can answer as unavailable instead of failing at boot.
 */
export function createTransactionExtractionPort(
  config: TransactionExtractionProviderConfig,
): TransactionExtractionPort | null {
  const apiKey = config.geminiApiKey?.trim() ?? '';
  if (apiKey === '') {
    return null;
  }
  const model = config.geminiModel?.trim() || defaultTransactionExtractionModel;
  return createGeminiTransactionExtractionAdapter({ apiKey, model });
}
