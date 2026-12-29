import { civilDateStringAtInstant } from '../credit-cards/domain/billing-cycle.js';

/** Owner decision: 4 extractions per user per day. */
export const extractionDailyLimit = 4;

/** Time zone that decides when "today" starts. The request carries no time zone, so the app's default is used. */
export const extractionDefaultTimeZone = 'America/Sao_Paulo';

/**
 * Daily extraction counter per user, kept in memory (owner decision: no new table).
 * It resets on every deploy and is not shared between instances, so it is a cost guard, not an exact ledger.
 */
export class ExtractionQuota {
  private readonly usage = new Map<string, { day: string; used: number }>();
  private readonly limit: number;
  private readonly now: () => Date;
  private readonly timeZone: string;

  constructor(options: { limit?: number; now?: () => Date; timeZone?: string } = {}) {
    this.limit = options.limit ?? extractionDailyLimit;
    this.now = options.now ?? (() => new Date());
    this.timeZone = options.timeZone ?? extractionDefaultTimeZone;
  }

  /** Takes one extraction from today's quota. Returns false when the user has used all of today's extractions. */
  tryConsume(userId: string): boolean {
    const day = civilDateStringAtInstant(this.now().toISOString(), this.timeZone);
    const current = this.usage.get(userId);
    const used = current?.day === day ? current.used : 0;
    if (used >= this.limit) {
      return false;
    }
    this.usage.set(userId, { day, used: used + 1 });
    this.dropPastDays(day);
    return true;
  }

  private dropPastDays(day: string): void {
    for (const [userId, entry] of this.usage) {
      if (entry.day !== day) {
        this.usage.delete(userId);
      }
    }
  }
}
