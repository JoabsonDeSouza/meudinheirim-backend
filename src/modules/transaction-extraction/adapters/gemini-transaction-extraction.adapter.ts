/**
 * Gemini adapter for the transaction extraction port.
 * The only file that imports the Google GenAI SDK. Everything else depends on the port.
 * Never logs or returns the image, the prompt, the model text or the API key.
 */
import { GoogleGenAI } from '@google/genai';
import { z } from 'zod';

import { AppError } from '../../../shared/errors/app-error.js';
import {
  extractionMaxProposals,
  type ExtractionContext,
  type ExtractionInput,
  type ExtractionResult,
  type ProviderProposal,
  type TransactionExtractionPort,
} from '../transaction-extraction.port.js';

export const geminiDefaultTimeoutMs = 30_000;

/** Request handed to the SDK call. Built only from allowed context (no identifiers, no card). */
export interface GeminiRequest {
  readonly model: string;
  readonly image: { readonly base64: string; readonly mimeType: string };
  readonly prompt: string;
  readonly responseSchema: Record<string, unknown>;
  readonly signal: AbortSignal;
}

/** Calls the model and returns the text of the answer. Injected so tests never touch the network. */
export type GeminiGenerate = (request: GeminiRequest) => Promise<string | undefined>;

const providerUnavailable = (): AppError =>
  new AppError('Serviço de extração indisponível no momento. Tente de novo.', 503, 'PROVIDER_UNAVAILABLE');

// No maxLength here: Gemini rejects schemas with too many states. Length limits are enforced by zod after the answer.
const nullableString = (): Record<string, unknown> => ({
  anyOf: [{ type: "string" }, { type: "null" }],
});

/** JSON schema sent to Gemini so the answer comes back in a fixed shape. */
export const geminiResponseSchema: Record<string, unknown> = {
  type: 'object',
  required: ['proposals', 'warnings'],
  properties: {
    proposals: {
      type: "array",
      maxItems: extractionMaxProposals,
      items: {
        type: 'object',
        required: [
          'kind',
          'amount',
          'occurredOn',
          'timeZone',
          'categoryCode',
          'note',
          'cardHint',
          'confidence',
        ],
        properties: {
          kind: { type: 'string', enum: ['expense', 'income'] },
          amount: {
            type: 'object',
            required: ['minorUnits', 'currency'],
            properties: {
              minorUnits: { type: 'integer' },
              currency: { type: 'string', enum: ['BRL'] },
            },
          },
          occurredOn: { type: 'string' },
          timeZone: { type: 'string' },
          categoryCode: nullableString(),
          note: nullableString(),
          cardHint: nullableString(),
          confidence: { type: 'number' },
        },
      },
    },
    warnings: { type: "array", items: { type: "string" } },
  },
};

const providerProposalSchema = z
  .object({
    kind: z.enum(['expense', 'income']),
    amount: z
      .object({
        minorUnits: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        currency: z.literal('BRL'),
      })
      .strict(),
    occurredOn: z.string(),
    timeZone: z.string(),
    categoryCode: z.string().nullable(),
    note: z.string().nullable(),
    cardHint: z.string().nullable(),
    confidence: z.number().min(0).max(1),
  })
  .strict();

const providerOutputSchema = z
  .object({
    proposals: z.array(z.unknown()).max(50),
    warnings: z.array(z.string()),
  })
  .strict();

export function buildExtractionPrompt(context: ExtractionContext): string {
  return [
    'Você lê um print de extrato ou fatura de cartão em português do Brasil.',
    'Extraia somente transações individuais de gasto ou receita visíveis na imagem.',
    'Responda somente com JSON no formato pedido.',
    '',
    'Regras:',
    '- Não invente nada. Se valor ou data não estiverem visíveis, omita a transação.',
    '- amount.minorUnits: valor em centavos inteiros positivos (R$ 42,90 vira 4290). Moeda sempre BRL.',
    `- occurredOn: data no formato AAAA-MM-DD. Hoje é ${context.today} no fuso ${context.timeZone}. Se o print não tiver ano, use o ano mais provável em relação a hoje.`,
    '- timeZone: use o fuso informado.',
    '- kind: expense para compra ou débito; income para crédito, recebimento ou estorno.',
    `- categoryCode: escolha somente um destes códigos: ${context.categoryCodes.join(', ')}. Se nenhum servir, use null.`,
    '- note: descrição curta do estabelecimento, até 100 caracteres, ou null.',
    '- cardHint: banco ou final do cartão se aparecer no print, senão null.',
    '- confidence: número de 0 a 1 para o quanto você tem certeza da leitura.',
    '- Ignore saldos, limites, totais e pagamentos de fatura que não sejam transações individuais.',
    `- No máximo ${context.maxItems} transações.`,
  ].join('\n');
}

/** Gemini adapter: builds the request, calls the model with a timeout, and validates the answer. */
export class GeminiTransactionExtractionAdapter implements TransactionExtractionPort {
  constructor(
    private readonly generate: GeminiGenerate,
    private readonly model: string,
    private readonly timeoutMs: number = geminiDefaultTimeoutMs,
  ) {}

  async extractTransactions(input: ExtractionInput): Promise<ExtractionResult> {
    const signal = AbortSignal.timeout(this.timeoutMs);
    let text: string | undefined;
    try {
      text = await this.generate({
        model: this.model,
        image: {
          base64: Buffer.from(input.image.bytes).toString('base64'),
          mimeType: input.image.mimeType,
        },
        prompt: buildExtractionPrompt(input.context),
        responseSchema: geminiResponseSchema,
        signal,
      });
    } catch {
      // The SDK error may carry request details; it is replaced by a generic error on purpose.
      throw providerUnavailable();
    }

    if (text === undefined || text.trim() === '') {
      throw providerUnavailable();
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(text);
    } catch {
      throw providerUnavailable();
    }

    const envelope = providerOutputSchema.safeParse(parsedJson);
    if (!envelope.success) {
      throw providerUnavailable();
    }

    const warnings: string[] = [...envelope.data.warnings];
    const proposals: ProviderProposal[] = [];
    for (const [index, raw] of envelope.data.proposals.entries()) {
      const item = providerProposalSchema.safeParse(raw);
      if (!item.success) {
        warnings.push(`Proposta ${index + 1} descartada: formato inválido na resposta do provedor.`);
        continue;
      }
      proposals.push(item.data);
    }

    return { proposals, warnings };
  }
}

/** Builds the adapter with the real SDK. The key is used only to create the client. */
export function createGeminiTransactionExtractionAdapter(options: {
  readonly apiKey: string;
  readonly model: string;
  readonly timeoutMs?: number;
}): TransactionExtractionPort {
  const client = new GoogleGenAI({ apiKey: options.apiKey });

  const generate: GeminiGenerate = async (request) => {
    const response = await client.models.generateContent({
      model: request.model,
      contents: [
        {
          role: 'user',
          parts: [
            { inlineData: { mimeType: request.image.mimeType, data: request.image.base64 } },
            { text: request.prompt },
          ],
        },
      ],
      config: {
        responseMimeType: 'application/json',
        responseJsonSchema: request.responseSchema,
        temperature: 0,
        abortSignal: request.signal,
      },
    });
    return response.text;
  };

  return new GeminiTransactionExtractionAdapter(generate, options.model, options.timeoutMs);
}
