import { describe, expect, it } from 'vitest';

import type { ProviderProposal } from '../../src/modules/transaction-extraction/transaction-extraction.port.js';
import {
  extractTransactions,
  type ExtractTransactionsParams,
} from '../../src/modules/transaction-extraction/transaction-extraction.service.js';
import { FakeTransactionExtractionPort } from '../fakes/fake-transaction-extraction.port.js';

const CARD_ID = '6f1c9a52-3b7e-4d1a-9f0e-2a8b7c6d5e4f';
const TODAY = '2026-12-27';

const image = { bytes: new Uint8Array([0xff, 0xd8, 0xff]), mimeType: 'image/jpeg' as const };

function proposal(overrides: Partial<ProviderProposal> = {}): ProviderProposal {
  return {
    kind: 'expense',
    amount: { minorUnits: 4290, currency: 'BRL' },
    occurredOn: '2026-12-26',
    timeZone: 'America/Sao_Paulo',
    categoryCode: 'FOOD',
    note: 'Mercado',
    cardHint: 'Nubank final 1234',
    confidence: 0.92,
    ...overrides,
  };
}

function params(overrides: Partial<ExtractTransactionsParams> = {}): ExtractTransactionsParams {
  return {
    image,
    today: TODAY,
    timeZone: 'America/Sao_Paulo',
    categoryCodes: ['FOOD', 'TRANSPORT'],
    cardAccountId: null,
    existing: [],
    ...overrides,
  };
}

describe('transaction extraction rules', () => {
  it('returns valid proposals unchanged and attaches no card when none was chosen', async () => {
    const port = new FakeTransactionExtractionPort({ proposals: [proposal()], warnings: [] });

    const outcome = await extractTransactions(port, params());

    expect(outcome.warnings).toEqual([]);
    expect(outcome.proposals).toHaveLength(1);
    expect(outcome.proposals[0]).toMatchObject({
      kind: 'expense',
      accountId: null,
      amount: { minorUnits: 4290, currency: 'BRL' },
      occurredOn: '2026-12-26',
      categoryCode: 'FOOD',
      note: 'Mercado',
      cardHint: 'Nubank final 1234',
      duplicateHint: false,
    });
  });

  it('attaches the card chosen at capture to every proposal without sending it to the provider', async () => {
    const port = new FakeTransactionExtractionPort({
      proposals: [proposal(), proposal({ amount: { minorUnits: 1000, currency: 'BRL' } })],
      warnings: [],
    });

    const outcome = await extractTransactions(port, params({ cardAccountId: CARD_ID }));

    expect(outcome.proposals.map((item) => item.accountId)).toEqual([CARD_ID, CARD_ID]);
    expect(port.calls).toHaveLength(1);
    expect(JSON.stringify(port.calls[0])).not.toContain(CARD_ID);
  });

  it('sends only the allowed context to the provider', async () => {
    const port = new FakeTransactionExtractionPort({ proposals: [], warnings: [] });

    await extractTransactions(port, params({ cardAccountId: CARD_ID }));

    expect(port.calls[0]?.context).toEqual({
      today: TODAY,
      timeZone: 'America/Sao_Paulo',
      categoryCodes: ['FOOD', 'TRANSPORT'],
      maxItems: 10,
    });
  });

  it('drops a proposal with a non-positive or non-integer amount and warns', async () => {
    const port = new FakeTransactionExtractionPort({
      proposals: [
        proposal({ amount: { minorUnits: 0, currency: 'BRL' } }),
        proposal({ amount: { minorUnits: -100, currency: 'BRL' } }),
        proposal({ amount: { minorUnits: 12.5, currency: 'BRL' } }),
        proposal(),
      ],
      warnings: [],
    });

    const outcome = await extractTransactions(port, params());

    expect(outcome.proposals).toHaveLength(1);
    expect(outcome.warnings).toHaveLength(3);
  });

  it('rejects a currency other than BRL', async () => {
    const usdProposal = Object.assign(proposal(), { amount: { minorUnits: 500, currency: 'USD' } });
    const port = new FakeTransactionExtractionPort({ proposals: [usdProposal], warnings: [] });

    const outcome = await extractTransactions(port, params());

    expect(outcome.proposals).toEqual([]);
    expect(outcome.warnings).toHaveLength(1);
  });

  it('turns an unknown category into null instead of inventing one', async () => {
    const port = new FakeTransactionExtractionPort({
      proposals: [proposal({ categoryCode: 'CRYPTO' })],
      warnings: [],
    });

    const outcome = await extractTransactions(port, params());

    expect(outcome.proposals[0]?.categoryCode).toBeNull();
  });

  it('drops a date that does not exist and a date more than one day in the future', async () => {
    const port = new FakeTransactionExtractionPort({
      proposals: [
        proposal({ occurredOn: '2026-02-30' }),
        proposal({ occurredOn: '2026-12-29' }),
        proposal({ occurredOn: '2026-12-28' }),
      ],
      warnings: [],
    });

    const outcome = await extractTransactions(port, params());

    expect(outcome.proposals.map((item) => item.occurredOn)).toEqual(['2026-12-28']);
    expect(outcome.warnings).toHaveLength(2);
  });

  it('drops a proposal with an invalid time zone', async () => {
    const port = new FakeTransactionExtractionPort({
      proposals: [proposal({ timeZone: 'Mars/Olympus' })],
      warnings: [],
    });

    const outcome = await extractTransactions(port, params());

    expect(outcome.proposals).toEqual([]);
    expect(outcome.warnings).toHaveLength(1);
  });

  it('keeps at most 10 proposals and warns about the rest', async () => {
    const port = new FakeTransactionExtractionPort({
      proposals: Array.from({ length: 12 }, () => proposal()),
      warnings: [],
    });

    const outcome = await extractTransactions(port, params());

    expect(outcome.proposals).toHaveLength(10);
    expect(outcome.warnings).toContain('Só as primeiras 10 propostas foram mantidas.');
  });

  it('cuts note and card hint to their maximum lengths', async () => {
    const port = new FakeTransactionExtractionPort({
      proposals: [proposal({ note: 'x'.repeat(1200), cardHint: 'y'.repeat(150) })],
      warnings: [],
    });

    const outcome = await extractTransactions(port, params());

    expect(outcome.proposals[0]?.note).toHaveLength(1000);
    expect(outcome.proposals[0]?.cardHint).toHaveLength(100);
  });

  it('flags a duplicate when amount, date and category match a saved transaction, without blocking', async () => {
    const port = new FakeTransactionExtractionPort({
      proposals: [proposal(), proposal({ categoryCode: 'TRANSPORT' })],
      warnings: [],
    });

    const outcome = await extractTransactions(
      port,
      params({ existing: [{ minorUnits: 4290, occurredOn: '2026-12-26', categoryCode: 'FOOD' }] }),
    );

    expect(outcome.proposals.map((item) => item.duplicateHint)).toEqual([true, false]);
  });

  it('keeps provider warnings and lets a provider failure reach the caller', async () => {
    const port = new FakeTransactionExtractionPort({ proposals: [], warnings: ['Imagem com baixa resolução.'] });
    const outcome = await extractTransactions(port, params());
    expect(outcome.warnings).toEqual(['Imagem com baixa resolução.']);

    const failing = new FakeTransactionExtractionPort(new Error('provider down'));
    await expect(extractTransactions(failing, params())).rejects.toThrow('provider down');
  });
});
