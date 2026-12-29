import { describe, expect, it } from 'vitest';

import { createTransactionExtractionPort, defaultTransactionExtractionModel } from '../../src/shared/ai/create-transaction-extraction-port.js';

describe('createTransactionExtractionPort', () => {
  it('returns null when no key is configured', () => {
    expect(createTransactionExtractionPort({ geminiApiKey: undefined })).toBeNull();
  });

  it('treats an empty or blank key as missing', () => {
    expect(createTransactionExtractionPort({ geminiApiKey: '' })).toBeNull();
    expect(createTransactionExtractionPort({ geminiApiKey: '   ' })).toBeNull();
  });

  it('returns a port with the default model when only the key is set', () => {
    const port = createTransactionExtractionPort({ geminiApiKey: 'test-key-not-real' });

    expect(port).not.toBeNull();
    expect(typeof port?.extractTransactions).toBe('function');
    expect(defaultTransactionExtractionModel).toBe('gemini-3.5-flash-lite');
  });
});
