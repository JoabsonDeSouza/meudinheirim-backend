import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { createTestApp } from '../helpers/app.js';
import { updateUserPreferencesSchema } from '../../src/modules/users/users.schema.js';

interface OpenApiPath {
  readonly get?: unknown;
  readonly post?: unknown;
  readonly put?: unknown;
  readonly patch?: unknown;
  readonly delete?: unknown;
}

interface OpenApiOperation {
  readonly description?: string;
  readonly requestBody?: {
    readonly content?: Readonly<Record<string, { readonly schema?: OpenApiSchema }>>;
  };
  readonly responses?: Readonly<Record<string, {
    readonly content?: Readonly<Record<string, { readonly schema?: OpenApiSchema }>>;
  }>>;
}

interface OpenApiSchema {
  readonly type?: string | readonly string[];
  readonly description?: string;
  readonly enum?: readonly unknown[];
  readonly const?: unknown;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly required?: readonly string[];
  readonly properties?: Readonly<Record<string, OpenApiSchema>>;
  readonly items?: OpenApiSchema;
  readonly oneOf?: readonly OpenApiSchema[];
}

interface OpenApiDocument {
  readonly openapi: string;
  readonly paths: Readonly<Record<string, OpenApiPath>>;
  readonly components?: {
    readonly schemas?: Readonly<Record<string, unknown>>;
  };
}

let app: FastifyInstance;

beforeAll(async () => {
  app = await createTestApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

describe('versioned OpenAPI contract', () => {
  it('documents versioned accounts and transaction paths', () => {
    const document = app.swagger() as OpenApiDocument;
    expect(document.openapi).toBe('3.0.0');
    expect(document.paths['/v1/accounts/']?.get).toBeDefined();
    expect(document.paths['/v1/accounts/']?.post).toBeDefined();
    expect(document.paths['/v1/transactions/']?.get).toBeDefined();
    expect(document.paths['/v1/transactions/']?.post).toBeDefined();
    expect(document.paths['/v1/transactions/plans']?.post).toBeDefined();
    expect(document.paths['/v1/transactions/transfers']?.post).toBeDefined();
    expect(document.paths['/v1/sync/changes']?.get).toBeDefined();
    expect(document.paths['/v1/credit-cards/invoices']?.get).toBeDefined();
    expect(document.paths['/v1/credit-cards/invoices/{invoiceId}/close']?.post).toBeDefined();
    expect(document.paths['/v1/credit-cards/invoices/{invoiceId}/pay']?.post).toBeDefined();
    expect(document.paths['/v1/credit-cards/invoices/{invoiceId}/refund']?.post).toBeDefined();
    expect(document.paths['/v1/dashboard/overview']?.get).toBeDefined();
    expect(document.paths['/v1/dashboard/recent-transactions']?.get).toBeDefined();
    expect(document.paths['/v1/insights/monthly-series']?.get).toBeDefined();
    expect(document.paths['/v1/insights/category-movement']?.get).toBeDefined();
    expect(document.paths['/v1/insights/spending-patterns']?.get).toBeDefined();
    expect(document.paths['/v1/recurring-transactions/']?.get).toBeDefined();
    expect(document.paths['/v1/recurring-transactions/']?.post).toBeDefined();
    expect(document.paths['/v1/recurring-transactions/managed']?.get).toBeDefined();
    expect(document.paths['/v1/recurring-transactions/managed']?.post).toBeDefined();
    expect(document.paths['/v1/recurring-transactions/occurrences']?.get).toBeDefined();
    expect(document.paths['/v1/recurring-transactions/{recurringId}']?.patch).toBeDefined();
    expect(document.paths['/v1/recurring-transactions/{recurringId}']?.delete).toBeDefined();
    expect(document.paths['/v1/recurring-transactions/{recurringId}/occurrences/{occurrenceDate}/pay']?.post).toBeDefined();
    expect(document.paths['/v1/recurring-transactions/{recurringId}/occurrences/{occurrenceDate}/exclude']?.post).toBeDefined();
  });

  it('documents income as a supported transaction-plan kind', () => {
    const document = app.swagger() as OpenApiDocument;
    const operation = document.paths['/v1/transactions/plans']?.post as OpenApiOperation | undefined;
    const kind = operation?.requestBody?.content?.['application/json']?.schema?.properties?.kind;
    expect(kind?.enum).toEqual(['expense', 'income']);
  });

  it('documents the 2–24 installment request and response bounds', () => {
    const document = app.swagger() as OpenApiDocument;
    const operation = document.paths['/v1/transactions/plans']?.post as OpenApiOperation | undefined;
    const requestSchema = operation?.requestBody?.content?.['application/json']?.schema;
    expect(requestSchema?.properties?.plan?.properties?.count?.maximum).toBe(24);

    const responseSchema = operation?.responses?.['201']?.content?.['application/json']?.schema;
    const installmentsSchema = responseSchema?.oneOf?.find((variant) => variant.properties?.type?.enum?.includes('INSTALLMENTS'));
    expect(installmentsSchema?.properties?.installmentCount?.maximum).toBe(24);
    expect(installmentsSchema?.properties?.items?.maxItems).toBe(24);
    expect(installmentsSchema?.properties?.items?.items?.properties?.installmentNumber?.maximum).toBe(24);
    expect(installmentsSchema?.properties?.items?.items?.properties?.totalInstallments?.maximum).toBe(24);
  });

  it('documents CURRENT/PREVIOUS invoice cycle choices for card transactions and installment plans', () => {
    const document = app.swagger() as OpenApiDocument;
    const transaction = document.paths['/v1/transactions/']?.post as OpenApiOperation | undefined;
    const transactionSchema = transaction?.requestBody?.content?.['application/json']?.schema;
    expect(transactionSchema?.properties?.invoiceCycle?.enum).toEqual(['CURRENT', 'PREVIOUS']);
    expect(transactionSchema?.properties?.invoiceCycle?.description).toMatch(/cycle containing today.*independent of occurredAt/i);
    expect(transactionSchema?.properties?.invoiceCycle?.description).toMatch(/immediately preceding calendar cycle/i);
    expect(transaction?.description).toMatch(/CLOSED unpaid invoices accept retroactive purchases/i);
    expect(transaction?.description).toMatch(/PAID invoices are never chosen/i);
    expect(transaction?.responses?.['400']).toBeDefined();

    const plan = document.paths['/v1/transactions/plans']?.post as OpenApiOperation | undefined;
    const planSchema = plan?.requestBody?.content?.['application/json']?.schema;
    expect(planSchema?.properties?.invoiceCycle?.enum).toEqual(['CURRENT', 'PREVIOUS']);
    expect(plan?.responses?.['400']).toBeDefined();
  });

  it('documents zero-balance invoice settlement without a payment transaction', () => {
    const document = app.swagger() as OpenApiDocument;
    const pay = document.paths['/v1/credit-cards/invoices/{invoiceId}/pay']?.post as OpenApiOperation | undefined;
    const request = pay?.requestBody?.content?.['application/json']?.schema;
    const amountMinorUnits = request?.properties?.amount?.properties?.minorUnits;
    const response = pay?.responses?.['200']?.content?.['application/json']?.schema;

    expect(request?.required).toContain('expectedCardVersion');
    expect(request?.required).not.toContain('sourceAccountId');
    expect(request?.required).not.toContain('expectedSourceVersion');
    expect(request?.properties?.sourceAccountId?.description).toMatch(/optional as a pair for zero-balance settlement/i);
    expect(pay?.description).toMatch(/may be omitted/i);
    expect(amountMinorUnits?.minimum).toBe(0);
    expect(response?.properties?.paymentId?.type).toEqual(expect.arrayContaining(['string', 'null']));
    expect(response?.properties?.paymentId?.type).toHaveLength(2);
    expect(response?.properties?.transactionId?.type).toEqual(expect.arrayContaining(['string', 'null']));
    expect(response?.properties?.transactionId?.type).toHaveLength(2);
    expect(response?.description).toMatch(/no outstanding balance/i);
    expect(response?.description).toMatch(/paymentId\/transactionId are null/i);
  });

  it('documents public auth configuration and health/readiness routes', () => {
    const document = app.swagger() as OpenApiDocument;
    expect(document.paths['/v1/auth/config']?.get).toBeDefined();
    expect(document.paths['/health']?.get).toBeDefined();
    expect(document.paths['/ready']?.get).toBeDefined();
    expect(document.paths['/v1/sync/changes']?.get).toBeDefined();
  });

  it('documents required auth sync locale, currency, and timezone fields', () => {
    const document = app.swagger() as OpenApiDocument;
    const operation = document.paths['/v1/auth/sync']?.post as OpenApiOperation | undefined;
    const bodySchema = operation?.requestBody?.content?.['application/json']?.schema;
    expect(bodySchema?.required).toEqual(expect.arrayContaining(['locale', 'baseCurrency', 'timeZone']));
  });

  it('documents user preference fields accepted by the update schema', () => {
    const document = app.swagger() as OpenApiDocument;
    const operation = document.paths['/v1/users/me/preferences']?.put as OpenApiOperation | undefined;
    const properties = operation?.requestBody?.content?.['application/json']?.schema?.properties;
    expect(Object.keys(properties ?? {}).sort()).toEqual(Object.keys(updateUserPreferencesSchema.shape).sort());
  });

  it('publishes the shared typed error envelope schema', () => {
    const document = app.swagger() as OpenApiDocument;
    expect(document.components?.schemas?.ApiErrorDto).toBeDefined();
    expect(document.components?.schemas?.MoneyDto).toBeDefined();
    expect(document.components?.schemas?.TransactionV1Dto).toBeDefined();
    expect(document.components?.schemas?.TransferV1Dto).toBeDefined();
    expect(document.components?.schemas?.SyncChangeDto).toBeDefined();
    expect(document.components?.schemas?.CreditCardInvoiceV1Dto).toBeDefined();
  });

  it('documents the system category-code catalogue endpoint', () => {
    const document = app.swagger() as OpenApiDocument;
    expect(document.paths['/v1/categories/system']?.get).toBeDefined();
  });

  it('documents custom category archival', () => {
    const document = app.swagger() as OpenApiDocument;
    expect(document.paths['/v1/categories/{categoryId}/archive']?.post).toBeDefined();
  });

  it('documents shortcut device-token management and the shortcut transaction endpoint', () => {
    const document = app.swagger() as OpenApiDocument;
    expect(document.paths['/v1/shortcut-tokens/']?.post ?? document.paths['/v1/shortcut-tokens']?.post).toBeDefined();
    expect(document.paths['/v1/shortcut-tokens/']?.get ?? document.paths['/v1/shortcut-tokens']?.get).toBeDefined();
    expect(document.paths['/v1/shortcut-tokens/{tokenId}']?.delete).toBeDefined();
    expect(document.paths['/v1/shortcut/transactions']?.post).toBeDefined();
  });
});
