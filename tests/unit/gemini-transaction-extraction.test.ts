import { describe, expect, it } from 'vitest';

import {
  GeminiTransactionExtractionAdapter,
  buildExtractionPrompt,
  type GeminiRequest,
} from '../../src/modules/transaction-extraction/adapters/gemini-transaction-extraction.adapter.js';
import type { ExtractionInput } from '../../src/modules/transaction-extraction/transaction-extraction.port.js';
import { AppError } from '../../src/shared/errors/app-error.js';

const input: ExtractionInput = {
  image: { bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), mimeType: 'image/jpeg' },
  context: {
    today: '2026-12-29',
    timeZone: 'America/Sao_Paulo',
    categoryCodes: ['FOOD', 'TRANSPORT'],
    maxItems: 10,
  },
};

const validItem = {
  kind: 'expense',
  amount: { minorUnits: 4290, currency: 'BRL' },
  occurredOn: '2026-12-28',
  timeZone: 'America/Sao_Paulo',
  categoryCode: 'FOOD',
  note: 'Mercado',
  cardHint: 'Nubank final 1234',
  confidence: 0.9,
};

function answer(body: unknown): () => Promise<string> {
  return () => Promise.resolve(JSON.stringify(body));
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

describe('Gemini transaction extraction adapter', () => {
  it('sends the image and a prompt built only from allowed context', async () => {
    const seen: GeminiRequest[] = [];
    const adapter = new GeminiTransactionExtractionAdapter(
      (request) => {
        seen.push(request);
        return Promise.resolve(JSON.stringify({ proposals: [], warnings: [] }));
      },
      'gemini-test-model',
    );

    await adapter.extractTransactions(input);

    expect(seen).toHaveLength(1);
    const request = seen[0];
    expect(request?.model).toBe('gemini-test-model');
    expect(request?.image).toEqual({ base64: '/9j/4A==', mimeType: 'image/jpeg' });
    expect(request?.prompt).toContain('2026-12-29');
    expect(request?.prompt).toContain('FOOD, TRANSPORT');
    expect(request?.prompt).not.toMatch(/householdId|accountId|userId|e-mail|nome do usuário/i);
  });

  it('returns valid proposals from a well-formed answer', async () => {
    const adapter = new GeminiTransactionExtractionAdapter(answer({ proposals: [validItem], warnings: ['ok'] }), 'm');

    const result = await adapter.extractTransactions(input);

    expect(result.proposals).toEqual([validItem]);
    expect(result.warnings).toEqual(['ok']);
  });

  it('drops only the invalid items and says so in a warning', async () => {
    const adapter = new GeminiTransactionExtractionAdapter(
      answer({
        proposals: [validItem, { ...validItem, amount: { minorUnits: 500, currency: 'USD' } }, validItem],
        warnings: [],
      }),
      'm',
    );

    const result = await adapter.extractTransactions(input);

    expect(result.proposals).toHaveLength(2);
    expect(result.warnings).toEqual(['Proposta 2 descartada: formato inválido na resposta do provedor.']);
  });

  it('answers unavailable when the model text is not JSON', async () => {
    const adapter = new GeminiTransactionExtractionAdapter(() => Promise.resolve('isto não é json'), 'm');

    const error = await captureError(adapter.extractTransactions(input));

    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ statusCode: 503, code: 'PROVIDER_UNAVAILABLE' });
  });

  it('answers unavailable when the answer has the wrong top-level shape', async () => {
    const adapter = new GeminiTransactionExtractionAdapter(answer({ items: [] }), 'm');

    const error = await captureError(adapter.extractTransactions(input));

    expect(error).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  it('answers unavailable for an empty answer', async () => {
    const adapter = new GeminiTransactionExtractionAdapter(() => Promise.resolve(undefined), 'm');

    const error = await captureError(adapter.extractTransactions(input));

    expect(error).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  it('replaces an SDK failure with a generic error that does not repeat its message', async () => {
    const adapter = new GeminiTransactionExtractionAdapter(
      () => Promise.reject(new Error('request failed for key SECRET-MARKER-123')),
      'm',
    );

    const error = await captureError(adapter.extractTransactions(input));

    expect(error).toMatchObject({ statusCode: 503, code: 'PROVIDER_UNAVAILABLE' });
    expect(String((error as Error).message)).not.toContain('SECRET-MARKER');
  });

  it('gives up after the timeout and answers unavailable', async () => {
    const adapter = new GeminiTransactionExtractionAdapter(
      (request) =>
        new Promise<string>((_resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
      'm',
      20,
    );

    const error = await captureError(adapter.extractTransactions(input));

    expect(error).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });
});

describe('buildExtractionPrompt', () => {
  it('lists the category codes and the reference date', () => {
    const prompt = buildExtractionPrompt(input.context);

    expect(prompt).toContain('FOOD, TRANSPORT');
    expect(prompt).toContain('Hoje é 2026-12-29 no fuso America/Sao_Paulo');
    expect(prompt).toContain('No máximo 10 transações');
  });
});
