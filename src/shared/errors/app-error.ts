/**
 * Base application error with HTTP status codes
 * All custom errors should extend this class
 */
export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly isOperational: boolean;

  constructor(
    message: string,
    statusCode: number = 500,
    code: string = 'INTERNAL_ERROR',
    isOperational: boolean = true
  ) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.isOperational = isOperational;

    // Capture stack trace
    Error.captureStackTrace(this, this.constructor);

    // Set the prototype explicitly for proper instanceof checks
    Object.setPrototypeOf(this, AppError.prototype);
  }
}

// ============================================================================
// AUTHENTICATION ERRORS (401)
// ============================================================================

export class UnauthorizedError extends AppError {
  constructor(message: string = 'Authentication required') {
    super(message, 401, 'UNAUTHORIZED');
  }
}

export class InvalidTokenError extends AppError {
  constructor(message: string = 'Invalid or expired token') {
    super(message, 401, 'INVALID_TOKEN');
  }
}

export class EmailNotVerifiedError extends AppError {
  constructor(message: string = 'Email verification required') {
    super(message, 401, 'EMAIL_NOT_VERIFIED');
  }
}

// ============================================================================
// AUTHORIZATION ERRORS (403)
// ============================================================================

export class ForbiddenError extends AppError {
  constructor(message: string = 'Access denied') {
    super(message, 403, 'FORBIDDEN');
  }
}

export class InsufficientRoleError extends AppError {
  constructor(message: string = 'Insufficient permissions for this action') {
    super(message, 403, 'INSUFFICIENT_ROLE');
  }
}

// ============================================================================
// NOT FOUND ERRORS (404)
// ============================================================================

export class NotFoundError extends AppError {
  constructor(resource: string = 'Resource') {
    super(`${resource} not found`, 404, 'NOT_FOUND');
  }
}

// ============================================================================
// VALIDATION ERRORS (400)
// ============================================================================

export class ValidationError extends AppError {
  public readonly details: Record<string, string[]>;

  constructor(message: string = 'Validation failed', details: Record<string, string[]> = {}) {
    super(message, 400, 'VALIDATION_ERROR');
    this.details = details;
  }
}

/** 400 ITEM_INVALID: one item of a batch is invalid. `index` is its position in the list, starting at 0. */
export class ItemInvalidError extends AppError {
  public readonly index: number;

  constructor(index: number, message: string = 'Item inválido') {
    super(message, 400, 'ITEM_INVALID');
    // AppError pins the prototype to AppError, so restore the subclass for instanceof checks.
    Object.setPrototypeOf(this, ItemInvalidError.prototype);
    this.index = index;
  }
}

export class BadRequestError extends AppError {
  constructor(message: string = 'Bad request') {
    super(message, 400, 'BAD_REQUEST');
  }
}

export class InvalidCursorError extends AppError {
  constructor() {
    super('Invalid pagination cursor', 400, 'INVALID_CURSOR');
  }
}

/** 400: category is referenced by transactions, budgets or recurring (use code CATEGORY_IN_USE for i18n) */
export class CategoryInUseError extends AppError {
  constructor(message: string = 'Category is in use') {
    super(message, 400, 'CATEGORY_IN_USE');
  }
}

// ============================================================================
// CONFLICT ERRORS (409)
// ============================================================================

export class ConflictError extends AppError {
  constructor(message: string = 'Resource already exists') {
    super(message, 409, 'CONFLICT');
  }
}

export class VersionConflictError extends AppError {
  constructor() {
    super('Entity version is stale', 409, 'VERSION_CONFLICT');
  }
}

export class AccountArchiveBlockedError extends AppError {
  constructor(reasons: readonly string[]) {
    super(`Account cannot be archived: ${reasons.join(', ')}`, 409, 'ACCOUNT_ARCHIVE_BLOCKED');
  }
}

export class OccurrenceAccountConflictError extends AppError {
  constructor(message: string = 'A materialized card occurrence cannot be reassigned; use the credit-card invoice lifecycle') {
    super(message, 409, 'RECURRING_OCCURRENCE_ACCOUNT_CONFLICT');
  }
}

export class RecurringOccurrencePaidError extends AppError {
  constructor() {
    super('A paid occurrence cannot be excluded with this scope; exclude only the current occurrence (CURRENT_ONLY) to reverse it', 409, 'RECURRING_OCCURRENCE_PAID');
  }
}

export class RecurringOccurrenceExcludedError extends AppError {
  constructor() {
    super('Recurring occurrence was excluded', 409, 'RECURRING_OCCURRENCE_EXCLUDED');
  }
}

export class IdempotencyConflictError extends AppError {
  constructor() {
    super('clientMutationId was reused with a different payload', 409, 'IDEMPOTENCY_CONFLICT');
  }
}

/** 409: the installment group is stale (count or version changed) since it was confirmed; re-read the summary */
export class InstallmentGroupConflictError extends AppError {
  constructor(message: string = 'Installment group changed concurrently; re-fetch the installment summary and confirm again') {
    super(message, 409, 'INSTALLMENT_GROUP_CONFLICT');
  }
}

export class InvoiceLifecycleRequiredError extends AppError {
  constructor() {
    super('Invoice actions require the persisted invoice lifecycle API', 410, 'INVOICE_LIFECYCLE_REQUIRED');
  }
}

export class InvalidInvoiceTransitionError extends AppError {
  constructor(from: string, action: string) {
    super(`Cannot ${action} invoice in ${from} state`, 409, 'INVALID_INVOICE_TRANSITION');
  }
}

/** 400: the invoice is paid and cannot accept new transactions, edits or deletions */
export class InvoicePaidError extends AppError {
  constructor(message = 'A paid invoice cannot accept new transactions') {
    super(message, 400, 'INVOICE_PAID');
  }
}

// ============================================================================
// RATE LIMIT ERRORS (429)
// ============================================================================

export class RateLimitError extends AppError {
  constructor(message: string = 'Too many requests') {
    super(message, 429, 'RATE_LIMIT_EXCEEDED');
  }
}
