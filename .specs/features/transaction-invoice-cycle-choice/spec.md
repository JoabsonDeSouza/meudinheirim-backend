# Transaction invoice cycle choice

## Problem Statement

The transaction form should choose a card billing cycle without first loading a list of invoices. The server already knows the card cycle rules and must resolve CURRENT or PREVIOUS from the real transaction date and time zone.

## Goals

- [x] Let a card transaction select CURRENT or PREVIOUS using server-derived cycle dates.
- [x] Preserve payment guards, atomic writes, retry safety, and existing clients.

## Out of Scope

| Feature | Reason |
| --- | --- |
| Removing invoice-list endpoints | The mobile selector stops depending on them; other consumers may still use them. |
| Changing PATCH or existing invoice lifecycle rules | Not required for create-time cycle choice. |
| Changing transaction date or card cycle calculation | The chosen invoice must not rewrite `occurredAt` or existing cycle dates. |

## Assumptions & Open Questions

| Assumption / decision | Chosen default | Rationale | Confirmed? |
| --- | --- | --- | --- |
| Server rollout compatibility | `invoiceCycle` is optional on the server; new mobile sends it. Omission keeps automatic CURRENT behavior. | Existing app versions may still post the legacy body. | yes |
| Existing selectors | `invoiceId` and `billingPeriodStart` remain supported alone; either conflicts with a non-null `invoiceCycle`. They remain mutually exclusive with each other. | Preserve clients already using the prior API. | yes |
| Installments | `invoiceCycle` applies to installment 1; later installments use each occurrence date. | Preserve monthly cycle progression. | yes |
| Recurrence | A recurring plan does not accept `invoiceCycle`; each occurrence uses its own date. | One fixed cycle cannot describe a recurring series. | yes |
| Newly created previous invoice | A missing selected cycle is created OPEN, matching current invoice creation behavior. | No new lifecycle state rule was requested. | yes |
| Closed invoice | A CLOSED unpaid invoice accepts the transaction and stays CLOSED with its `closedAt`. | Preserve current policy. | yes |

**Open questions:** none; product behavior is defined above.

## User Stories

### P1: Select a card cycle without listing invoices

**User Story**: As a user creating a card transaction, I want to choose CURRENT or PREVIOUS so the server assigns the right invoice without a client-side invoice list.

**Why P1**: The choice must work even when invoice-list loading fails.

**Acceptance Criteria**:

1. WHEN `POST /v1/transactions` receives `invoiceCycle: CURRENT` for a credit card THEN the server SHALL resolve the cycle with `occurredAt`, `timeZone`, `closingDay`, and `dueDay`.
2. WHEN `POST /v1/transactions` receives `invoiceCycle: PREVIOUS` for a credit card THEN the server SHALL resolve the immediately preceding cycle using the same card cycle boundaries.
3. IF `invoiceCycle` is omitted THEN the server SHALL preserve the existing automatic/legacy behavior.
4. IF a non-null `invoiceCycle` is combined with `invoiceId` or `billingPeriodStart` THEN the server SHALL return HTTP 400 with `BAD_REQUEST`.
5. IF the selected cycle already has a PAID invoice THEN the server SHALL return HTTP 400 with `INVOICE_PAID` and SHALL NOT create the transaction.
6. WHEN the selected invoice is OPEN THEN the server SHALL update its total and return its ID and `invoicePeriod` in the HTTP 201 transaction response.
7. WHEN the selected invoice is CLOSED and unpaid THEN the server SHALL update its total while preserving CLOSED status and `closedAt`.
8. IF the selected cycle has no invoice row THEN the server SHALL create an OPEN invoice and return its ID and `invoicePeriod`.
9. WHEN the same `clientMutationId` is retried with the same cycle choice THEN the server SHALL replay the original result; IF the choice changes THEN the server SHALL return `IDEMPOTENCY_CONFLICT`.
10. WHEN an INSTALLMENTS plan supplies `invoiceCycle` THEN the server SHALL apply it only to installment 1 and route later installments by their own occurrence dates.
11. IF a RECURRING_MONTHLY plan supplies `invoiceCycle` THEN the server SHALL reject the request; recurring occurrences SHALL use their own dates.

**Independent Test**: Create card transactions with CURRENT and PREVIOUS in a disposable database, then verify target invoice dates, status handling, and the returned `invoicePeriod`.

## Edge Cases

- Cycle boundaries at the card's closing day use the existing cutoff rule.
- Closing days 29–31 clamp to the last day of shorter months.
- The local civil date is derived from `occurredAt` and the supplied IANA `timeZone`.
- Old payloads without `invoiceCycle` remain valid.

## Requirement Traceability

| Requirement ID | Story | Phase | Status |
| --- | --- | --- | --- |
| INVCYCLE-01 | P1: Select a card cycle without listing invoices | Execute | Implemented; unit-verified |
| INVCYCLE-02 | P1: Select a card cycle without listing invoices | Execute | Implemented; unit-verified |
| INVCYCLE-03 | P1: Select a card cycle without listing invoices | Execute | Implemented; unit-verified |
| INVCYCLE-04 | P1: Select a card cycle without listing invoices | Execute | Implemented; unit-verified |
| INVCYCLE-05 | P1: Select a card cycle without listing invoices | Execute | Implemented; integration pending TEST_DATABASE_URL |
| INVCYCLE-06 | P1: Select a card cycle without listing invoices | Execute | Implemented; integration pending TEST_DATABASE_URL |
| INVCYCLE-07 | P1: Select a card cycle without listing invoices | Execute | Implemented; integration pending TEST_DATABASE_URL |
| INVCYCLE-08 | P1: Select a card cycle without listing invoices | Execute | Implemented; integration pending TEST_DATABASE_URL |
| INVCYCLE-09 | P1: Select a card cycle without listing invoices | Execute | Implemented; integration pending TEST_DATABASE_URL |
| INVCYCLE-10 | P1: Select a card cycle without listing invoices | Execute | Implemented; integration pending TEST_DATABASE_URL |
| INVCYCLE-11 | P1: Select a card cycle without listing invoices | Execute | Implemented; integration pending TEST_DATABASE_URL |

## Success Criteria

- [ ] Targeted unit and integration tests prove cycle calculation, status handling, legacy compatibility, idempotency, and plan behavior (integration requires disposable `TEST_DATABASE_URL`).
- [x] Lint and typecheck pass with no database migration or production access.
