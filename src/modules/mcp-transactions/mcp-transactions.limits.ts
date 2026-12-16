import { prisma } from '../../shared/db/prisma.js';

/** Maximum expense creations per user in a rolling 24-hour window, across all of the user's device tokens. */
export const MCP_DAILY_TRANSACTION_LIMIT = 20;

export const MCP_DAILY_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Counts expense creations (USED with HTTP 201) of every device token that belongs to the user since `since`.
 * The count is read from the database, so it survives restarts and is shared by all of the user's tokens.
 * Wallet shortcut creations count too, because they use the same tokens.
 */
export async function countUserCreatesSince(userId: string, since: Date): Promise<number> {
  return prisma.shortcutTokenEvent.count({
    where: {
      action: 'USED',
      outcome: '201',
      createdAt: { gte: since },
      token: { userId },
    },
  });
}
