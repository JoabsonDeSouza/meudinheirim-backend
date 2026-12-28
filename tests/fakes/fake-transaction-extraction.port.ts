import type {
  ExtractionInput,
  ExtractionResult,
  TransactionExtractionPort,
} from '../../src/modules/transaction-extraction/transaction-extraction.port.js';

/** Test double for the extraction port: returns a canned result and records every input it received. */
export class FakeTransactionExtractionPort implements TransactionExtractionPort {
  readonly calls: ExtractionInput[] = [];

  constructor(private readonly response: ExtractionResult | Error) {}

  async extractTransactions(input: ExtractionInput): Promise<ExtractionResult> {
    this.calls.push(input);
    if (this.response instanceof Error) {
      throw this.response;
    }
    return this.response;
  }
}
