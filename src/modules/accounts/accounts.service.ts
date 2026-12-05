import type { AccountType as Prisma_AccountType } from '../../generated/prisma/enums.js';
import type { AccountStatus as Prisma_AccountStatus } from '../../generated/prisma/enums.js';
import type { TransactionType as Prisma_TransactionType } from '../../generated/prisma/enums.js';

import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { AccountArchiveBlockedError, NotFoundError, BadRequestError } from '../../shared/errors/index.js';
import { CategoryName, AccountType } from '../../shared/enums/index.js';
import { applyTransfer } from '../../shared/services/balance.service.js';
import { buildCreditLimitSummary } from './credit-limit-summary.js';
import type {
  CreateAccountInput,
  UpdateAccountInput,
  ListAccountsQuery,
  TransferInput,
  AdjustBalanceInput,
} from './accounts.schema.js';

/**
 * Create a new account
 */
export async function createAccount(input: CreateAccountInput): Promise<{ balance: number; totalBalance: number; availableBalance: number; allocatedBalance: number; creditLimit: number | null; id: string; name: string; type: Prisma_AccountType; currency: string; isActive: boolean; status: Prisma_AccountStatus; color: string | null; icon: string | null; totalLimit: Prisma.Decimal | null; availableLimit: Prisma.Decimal | null; dueDay: number | null; closingDay: number | null; bestDayOffset: number | null; createdAt: Date; updatedAt: Date; householdId: string; linkedAccountId: string | null; }> {
  // householdId must be provided (resolved in routes via ensurePersonalHousehold)
  if (!input.householdId) {
    throw new BadRequestError('householdId is required');
  }
  const householdId = input.householdId;

  // Se for cartão de crédito com linkedAccountId, buscar a cor da conta vinculada
  let accountColor = input.color;
  if (input.type === 'CREDIT' && input.linkedAccountId && !input.color) {
    const linkedAccount = await prisma.account.findUnique({
      where: { id: input.linkedAccountId },
      select: { color: true },
    });
    if (linkedAccount?.color) {
      accountColor = linkedAccount.color;
    }
  }

  // Validar linkedAccountId se fornecido (deve ser uma conta bancária, não cartão)
  if (input.linkedAccountId) {
    const linkedAccount = await prisma.account.findFirst({
      where: { 
        id: input.linkedAccountId,
        householdId,
        type: { not: 'CREDIT' }, // Só pode vincular a contas bancárias
      },
    });
    if (!linkedAccount) {
      throw new BadRequestError('Linked account must be a bank account (not a credit card)');
    }
  }

  // Para contas bancárias, o saldo inicial deve ser definido em totalBalance e availableBalance
  // Para cartões de crédito, o saldo inicial (dívida) é negativo
  const initialBalance = new Prisma.Decimal(input.balance);
  const isCreditCard = input.type === 'CREDIT';
  
  // Para cartões de crédito, o balance inicial é a dívida (negativa)
  // Para contas bancárias, o balance inicial é o saldo disponível
  const totalBalance = isCreditCard ? initialBalance : initialBalance;
  const availableBalance = isCreditCard ? initialBalance : initialBalance;
  const allocatedBalance = new Prisma.Decimal(0); // Sempre começa sem alocação

  const account = await prisma.account.create({
    data: {
      householdId,
      name: input.name,
      type: input.type,
      balance: initialBalance, // Legacy field - mantido para compatibilidade
      totalBalance: totalBalance, // Saldo total (available + allocated)
      availableBalance: availableBalance, // Saldo disponível
      allocatedBalance: allocatedBalance, // Saldo alocado (sempre 0 na criação)
      currency: input.currency,
      ...(input.institution !== undefined && { institution: input.institution }),
      ...(input.brand !== undefined && { brand: input.brand }),
      ...(input.cardNetwork !== undefined && { cardNetwork: input.cardNetwork }),
      ...(input.last4 !== undefined && { last4: input.last4 }),
      ...(accountColor && { color: accountColor }),
      ...(input.icon && { icon: input.icon }),
      ...(input.creditLimit && { creditLimit: new Prisma.Decimal(input.creditLimit) }),
      ...(input.dueDay && { dueDay: input.dueDay }),
      ...(input.closingDay && { closingDay: input.closingDay }),
      // Default to 10 days when creating a credit card without an explicit offset
      ...(input.bestDayOffset !== undefined
        ? { bestDayOffset: input.bestDayOffset }
        : input.type === 'CREDIT'
          ? { bestDayOffset: 10 }
          : {}),
      ...(input.linkedAccountId && { linkedAccountId: input.linkedAccountId }),
    },
  });

  // Convert Prisma.Decimal to number for JSON serialization
  return {
    ...account,
    balance: account.balance.toNumber(),
    totalBalance: account.totalBalance.toNumber(),
    availableBalance: account.availableBalance.toNumber(),
    allocatedBalance: account.allocatedBalance.toNumber(),
    creditLimit: account.creditLimit ? account.creditLimit.toNumber() : null,
  };
}

/**
 * Get account by ID
 */
export async function getAccount(accountId: string): Promise<{ balance: number; creditLimit: number | null; _count: { transactions: number; }; id: string; name: string; type: Prisma_AccountType; currency: string; isActive: boolean; status: Prisma_AccountStatus; color: string | null; icon: string | null; totalBalance: Prisma.Decimal; availableBalance: Prisma.Decimal; allocatedBalance: Prisma.Decimal; totalLimit: Prisma.Decimal | null; availableLimit: Prisma.Decimal | null; dueDay: number | null; closingDay: number | null; bestDayOffset: number | null; createdAt: Date; updatedAt: Date; householdId: string; linkedAccountId: string | null; }> {
  const account = await prisma.account.findUnique({
    where: { id: accountId },
    include: {
      _count: {
        select: {
          transactions: true,
        },
      },
    },
  });

  if (!account) {
    throw new NotFoundError('Account');
  }

  // Convert Prisma.Decimal to number for JSON serialization
  return {
    ...account,
    balance: account.balance.toNumber(),
    creditLimit: account.creditLimit ? account.creditLimit.toNumber() : null,
  };
}

/**
 * Get account with household verification
 */
export async function getAccountWithHousehold(accountId: string, householdId: string): Promise<{ balance: number; creditLimit: number | null; id: string; name: string; type: Prisma_AccountType; currency: string; isActive: boolean; status: Prisma_AccountStatus; color: string | null; icon: string | null; totalBalance: Prisma.Decimal; availableBalance: Prisma.Decimal; allocatedBalance: Prisma.Decimal; totalLimit: Prisma.Decimal | null; availableLimit: Prisma.Decimal | null; dueDay: number | null; closingDay: number | null; bestDayOffset: number | null; createdAt: Date; updatedAt: Date; householdId: string; linkedAccountId: string | null; }> {
  const account = await prisma.account.findFirst({
    where: {
      id: accountId,
      householdId,
    },
  });

  if (!account) {
    throw new NotFoundError('Account');
  }

  // Convert Prisma.Decimal to number for JSON serialization
  return {
    ...account,
    balance: account.balance.toNumber(),
    creditLimit: account.creditLimit ? account.creditLimit.toNumber() : null,
  };
}

type AccountWithCount = Awaited<ReturnType<typeof prisma.account.findMany>>[number];
type MappedAccountWithOwner = Omit<AccountWithCount, 'balance' | 'creditLimit'> & {
  accountOwnerId: string;
  balance: number;
  creditLimit: number | null;
};

/**
 * List accounts for a household
 * Includes shared personal accounts when in a shared household
 */
export async function listAccounts(query: ListAccountsQuery, userId?: string): Promise<{ accounts: ({ balance: number; creditLimit: number | null; isPersonal: boolean; accountOwnerId: string | null; _count: { transactions: number; }; id: string; name: string; type: Prisma_AccountType; currency: string; isActive: boolean; status: Prisma_AccountStatus; color: string | null; icon: string | null; totalBalance: Prisma.Decimal; availableBalance: Prisma.Decimal; allocatedBalance: Prisma.Decimal; totalLimit: Prisma.Decimal | null; availableLimit: Prisma.Decimal | null; dueDay: number | null; closingDay: number | null; bestDayOffset: number | null; createdAt: Date; updatedAt: Date; householdId: string; linkedAccountId: string | null; } | { balance: number; creditLimit: number | null; isPersonal: boolean; accountOwnerId: string | null; id: string; name: string; type: Prisma_AccountType; currency: string; isActive: boolean; status: Prisma_AccountStatus; color: string | null; icon: string | null; totalBalance: Prisma.Decimal; availableBalance: Prisma.Decimal; allocatedBalance: Prisma.Decimal; totalLimit: Prisma.Decimal | null; availableLimit: Prisma.Decimal | null; dueDay: number | null; closingDay: number | null; bestDayOffset: number | null; createdAt: Date; updatedAt: Date; householdId: string; linkedAccountId: string | null; })[]; totals: { currency: string; amount: number; }[]; }> {
  const { householdId, includeInactive } = query;

  // Get household accounts
  const householdAccounts = await prisma.account.findMany({
    where: {
      householdId,
      ...(includeInactive ? {} : { isActive: true }),
    },
    include: {
      _count: {
        select: {
          transactions: true,
        },
      },
    },
    orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
  });

  // If userId is provided and this is a shared household, include shared personal accounts
  const sharedAccounts: Array<AccountWithCount & { accountOwnerId: string; isPersonal: boolean }> = [];
  if (userId) {
    // Get user's personal household (oldest household)
    const userMemberships = await prisma.householdMember.findMany({
      where: { userId },
      include: { household: true },
      orderBy: { createdAt: 'asc' },
      take: 1,
    });

    const personalHousehold = userMemberships[0]?.household;
    const isSharedHousehold = personalHousehold && personalHousehold.id !== householdId;

    if (isSharedHousehold && personalHousehold) {
      // Get all household members (including current user)
      const allHouseholdMembers = await prisma.householdMember.findMany({
        where: {
          householdId,
        },
        select: { 
          userId: true, 
          allowPersonalAccountAccess: true,
          sharedAccountIds: true,
        },
      });

      // Filter members who have explicitly shared accounts
      // Only include accounts that are explicitly shared via sharedAccountIds
      // allowPersonalAccountAccess is for backward compatibility but we prioritize sharedAccountIds
      const membersWithAccess = allHouseholdMembers.filter((member) => {
        const sharedIds = member.sharedAccountIds;
        const hasSpecificSharedAccounts = Array.isArray(sharedIds) && sharedIds.length > 0 && sharedIds.every((id: unknown) => typeof id === 'string');
        
        // Only include if has specific shared accounts
        // If sharedAccountIds is empty array or null, don't include even if allowPersonalAccountAccess is true
        // This ensures accounts only appear when explicitly shared
        return hasSpecificSharedAccounts;
      });

      // Get shared accounts from each member (including current user's own shared accounts)
      for (const member of membersWithAccess) {
        const sharedIds = member.sharedAccountIds;
        // Get member's personal household
        const memberPersonalHousehold = await prisma.householdMember.findFirst({
          where: { userId: member.userId },
          include: { household: true },
          orderBy: { createdAt: 'asc' },
        });

        if (!memberPersonalHousehold) continue;

        const memberPersonalHouseholdId = memberPersonalHousehold.household.id;

        // Fetch accounts from this member's personal household
        // Only fetch accounts that are explicitly in sharedAccountIds
        const whereClause: Prisma.AccountWhereInput = {
          householdId: memberPersonalHouseholdId,
          ...(includeInactive ? {} : { isActive: true }),
          // Only include accounts that are explicitly in sharedAccountIds
          id: { in: sharedIds as string[] },
        };

        const accounts = await prisma.account.findMany({
          where: whereClause,
          include: {
            _count: {
              select: {
                transactions: true,
              },
            },
          },
          orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
        });

        // Map accounts to their owner
        for (const acc of accounts) {
          sharedAccounts.push({
            ...acc,
            accountOwnerId: member.userId,
            isPersonal: true,
          } as AccountWithCount & { accountOwnerId: string; isPersonal: boolean });
        }
      }
    }
  }

  // Combine household and shared accounts
  const allAccounts = [
    ...householdAccounts.map(acc => ({
      ...acc,
      isPersonal: false,
      accountOwnerId: null as string | null,
    })),
    ...sharedAccounts,
  ];

  const creditCardIds = allAccounts
    .filter((account) => account.type === AccountType.CREDIT)
    .map((account) => account.id);
  const outstandingDebtByCard = new Map<string, Prisma.Decimal>();
  if (creditCardIds.length > 0) {
    const pendingInvoices = await prisma.creditCardInvoice.findMany({
      where: {
        cardAccountId: { in: creditCardIds },
        status: { in: ['OPEN', 'CLOSED'] },
      },
      select: {
        cardAccountId: true,
        totalAmount: true,
        payments: {
          where: { refundedAt: null },
          select: { amount: true },
        },
      },
    });
    const zero = new Prisma.Decimal(0);
    for (const invoice of pendingInvoices) {
      const paid = invoice.payments.reduce((sum, payment) => sum.add(payment.amount), zero);
      const outstanding = Prisma.Decimal.max(zero, invoice.totalAmount.sub(paid));
      const current = outstandingDebtByCard.get(invoice.cardAccountId) ?? zero;
      outstandingDebtByCard.set(invoice.cardAccountId, current.add(outstanding));
    }
  }

  // Totals by currency = bank balance ("Saldo nas contas bancárias").
  // Only active household accounts; shared accounts are excluded. CREDIT cards are excluded:
  // their balance is outstanding debt stored as a positive amount, and adding it would inflate the bank balance.
  // Each card still reports its own balance in `accounts`. Currencies are never mixed or converted.
  const totals = householdAccounts.reduce(
    (acc: Record<string, Prisma.Decimal>, account) => {
      if (!account.isActive) return acc;
      if (account.type === AccountType.CREDIT) return acc;
      const currency = account.currency;
      if (!acc[currency]) {
        acc[currency] = new Prisma.Decimal(0);
      }
      acc[currency] = acc[currency].add(account.balance);
      return acc;
    },
    {} as Record<string, Prisma.Decimal>
  );

  // Convert Prisma.Decimal to number for JSON serialization
  return {
    accounts: allAccounts.map(account => ({
      ...account,
      balance: account.balance.toNumber(),
      creditLimit: account.creditLimit ? account.creditLimit.toNumber() : null,
      creditLimitSummary: buildCreditLimitSummary(account, outstandingDebtByCard.get(account.id)),
      isPersonal: account.isPersonal || false,
      accountOwnerId: account.accountOwnerId || null,
    })),
    totals: Object.entries(totals).map(([currency, amount]: [string, Prisma.Decimal]) => ({
      currency,
      amount: amount.toNumber(),
    })),
  };
}

/**
 * List available accounts for a household transaction
 * Returns accounts from the household + personal accounts (if allowed)
 * @param householdId The household ID where the transaction will be created
 * @param userId The user ID requesting accounts
 * @param includeInactive Whether to include inactive accounts
 */
export async function listAvailableAccounts(householdId: string, userId: string, includeInactive = false): Promise<{ accounts: ({ isPersonal: boolean; accountOwnerId: string | undefined; balance: number; creditLimit: number | null; household: { id: string; name: string; }; _count: { transactions: number; }; id: string; name: string; type: Prisma_AccountType; currency: string; isActive: boolean; status: Prisma_AccountStatus; color: string | null; icon: string | null; totalBalance: Prisma.Decimal; availableBalance: Prisma.Decimal; allocatedBalance: Prisma.Decimal; totalLimit: Prisma.Decimal | null; availableLimit: Prisma.Decimal | null; dueDay: number | null; closingDay: number | null; bestDayOffset: number | null; createdAt: Date; updatedAt: Date; householdId: string; linkedAccountId: string | null; } | { isPersonal: boolean; accountOwnerId: string; id: string; name: string; type: Prisma_AccountType; currency: string; isActive: boolean; status: Prisma_AccountStatus; color: string | null; icon: string | null; totalBalance: Prisma.Decimal; availableBalance: Prisma.Decimal; allocatedBalance: Prisma.Decimal; totalLimit: Prisma.Decimal | null; availableLimit: Prisma.Decimal | null; dueDay: number | null; closingDay: number | null; bestDayOffset: number | null; createdAt: Date; updatedAt: Date; householdId: string; linkedAccountId: string | null; balance: number; creditLimit: number | null; })[]; hasPersonalAccounts: boolean; }> {
  // Get all accounts from the household
  const householdAccounts = await prisma.account.findMany({
    where: {
      householdId,
      ...(includeInactive ? {} : { isActive: true }),
    },
    include: {
      household: {
        select: { id: true, name: true },
      },
      _count: {
        select: {
          transactions: true,
        },
      },
    },
    orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
  });

  // Get user's personal household (oldest household)
  const userMemberships = await prisma.householdMember.findMany({
    where: { userId },
    include: { household: true },
    orderBy: { createdAt: 'asc' },
    take: 1,
  });

  const personalHousehold = userMemberships[0]?.household;
  const isSharedHousehold = personalHousehold && personalHousehold.id !== householdId;

  // If this is a shared household, include shared personal accounts (from all members including current user)
  // Only include accounts that are explicitly shared via sharedAccountIds
  const sharedPersonalAccounts: Array<MappedAccountWithOwner> = [];
  if (isSharedHousehold && personalHousehold) {
    // Get all household members (including current user) to check their shared accounts
    const allHouseholdMembers = await prisma.householdMember.findMany({
      where: {
        householdId,
      },
      select: { 
        userId: true, 
        allowPersonalAccountAccess: true,
        sharedAccountIds: true,
      },
    });

    // Filter members who have explicitly shared accounts
    // Only include accounts that are explicitly shared via sharedAccountIds
    const membersWithAccess = allHouseholdMembers.filter((member) => {
      // Check if member has specific account IDs shared
      const sharedIds = member.sharedAccountIds;
      const hasSpecificSharedAccounts = Array.isArray(sharedIds) && sharedIds.length > 0 && sharedIds.every((id: unknown) => typeof id === 'string');

      // Only include if has specific shared accounts
      return hasSpecificSharedAccounts;
    });

    // Process each member separately to respect their sharedAccountIds selection
    for (const member of membersWithAccess) {
      const sharedIds = member.sharedAccountIds;
      // Get personal household of this member
      const memberPersonalHousehold = await prisma.householdMember.findFirst({
        where: { userId: member.userId },
        include: { household: true },
        orderBy: { createdAt: 'asc' },
      });

      if (!memberPersonalHousehold) continue;

      const memberPersonalHouseholdId = memberPersonalHousehold.household.id;

      // Fetch accounts from this member's personal household
      // Only fetch accounts that are explicitly in sharedAccountIds
      const whereClause: Prisma.AccountWhereInput = {
        householdId: memberPersonalHouseholdId,
        ...(includeInactive ? {} : { isActive: true }),
        // Only include accounts that are explicitly in sharedAccountIds
        id: { in: sharedIds as string[] },
      };

      const accounts = await prisma.account.findMany({
        where: whereClause,
        include: {
          household: {
            select: { id: true, name: true },
          },
          _count: {
            select: {
              transactions: true,
            },
          },
        },
        orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
      });

      // Map accounts to their owner and convert Prisma.Decimal to number
      for (const acc of accounts) {
        const mappedAccount: MappedAccountWithOwner = {
          ...acc,
          accountOwnerId: member.userId,
          balance: acc.balance.toNumber(),
          creditLimit: acc.creditLimit ? acc.creditLimit.toNumber() : null,
        };
        sharedPersonalAccounts.push(mappedAccount);
      }
    }
  }

  // Combine and mark personal accounts
  const allAccounts = [
    ...householdAccounts.map(acc => ({
      ...acc,
      isPersonal: false,
      accountOwnerId: undefined as string | undefined,
      balance: acc.balance.toNumber(),
      creditLimit: acc.creditLimit ? acc.creditLimit.toNumber() : null,
    })),
    ...sharedPersonalAccounts.map(acc => {
      // Balance and creditLimit are already converted to number in the loop above
      // Just ensure isPersonal and accountOwnerId are set correctly
      return {
        ...acc,
        isPersonal: true,
        accountOwnerId: acc.accountOwnerId || '',
      };
    }),
  ];

  return {
    accounts: allAccounts,
    hasPersonalAccounts: sharedPersonalAccounts.length > 0,
  };
}

/**
 * Update account
 */
export async function updateAccount(accountId: string, householdId: string, input: UpdateAccountInput): Promise<{ balance: number; creditLimit: number | null; id: string; name: string; type: Prisma_AccountType; currency: string; isActive: boolean; status: Prisma_AccountStatus; color: string | null; icon: string | null; totalBalance: Prisma.Decimal; availableBalance: Prisma.Decimal; allocatedBalance: Prisma.Decimal; totalLimit: Prisma.Decimal | null; availableLimit: Prisma.Decimal | null; dueDay: number | null; closingDay: number | null; bestDayOffset: number | null; createdAt: Date; updatedAt: Date; householdId: string; linkedAccountId: string | null; }> {
  // Buscar conta atual para verificar tipo
  const currentAccount = await prisma.account.findFirst({
    where: { id: accountId, householdId },
  });

  if (!currentAccount) {
    throw new NotFoundError('Account');
  }
  if (input.type !== undefined && input.type !== currentAccount.type) {
    throw new BadRequestError('Account type cannot be changed after creation');
  }
  if (input.currency !== undefined && input.currency !== currentAccount.currency) {
    throw new BadRequestError('Account currency cannot be changed after creation');
  }
  if (currentAccount.type === AccountType.CREDIT && input.balance !== undefined) {
    throw new BadRequestError('Credit-card balances can only change through the invoice lifecycle');
  }
  if (input.isActive === false && currentAccount.isActive) {
    if (Object.keys(input).some((key) => key !== 'isActive')) {
      throw new BadRequestError('Archive the account separately from editing its details');
    }
    const archived = await archiveAccount(accountId, householdId);
    return { ...archived, balance: archived.balance.toNumber(), creditLimit: archived.creditLimit?.toNumber() ?? null };
  }

  // Se for cartão de crédito e linkedAccountId for atualizado, buscar cor da conta vinculada
  let accountColor = input.color;
  if (currentAccount.type === 'CREDIT' && input.linkedAccountId !== undefined && !input.color) {
    if (input.linkedAccountId) {
      const linkedAccount = await prisma.account.findFirst({
        where: { 
          id: input.linkedAccountId,
          householdId,
          type: { not: 'CREDIT' }, // Só pode vincular a contas bancárias
        },
        select: { color: true },
      });
      if (linkedAccount?.color) {
        accountColor = linkedAccount.color;
      }
    } else if (input.linkedAccountId === null) {
      // Se estiver removendo o vínculo, manter a cor atual ou usar padrão
      accountColor = currentAccount.color || input.color;
    }
  }

  // Validar linkedAccountId se fornecido
  if (input.linkedAccountId) {
    const linkedAccount = await prisma.account.findFirst({
      where: { 
        id: input.linkedAccountId,
        householdId,
        type: { not: 'CREDIT' },
      },
    });
    if (!linkedAccount) {
      throw new BadRequestError('Linked account must be a bank account (not a credit card)');
    }
  }

  const updateData: Prisma.AccountUpdateInput = {
    ...(input.name !== undefined && { name: input.name }),
    ...(input.type !== undefined && { type: input.type }),
    ...(input.currency !== undefined && { currency: input.currency }),
    ...(input.institution !== undefined && { institution: input.institution }),
    ...(input.brand !== undefined && { brand: input.brand }),
    ...(input.cardNetwork !== undefined && { cardNetwork: input.cardNetwork }),
    ...(input.last4 !== undefined && { last4: input.last4 }),
    // balance is handled through the adjustment mechanism below to keep the ledger intact
    ...(input.isActive !== undefined && { isActive: input.isActive }),
    ...(input.isActive === true && { status: 'ACTIVE' as const }),
    ...(accountColor !== undefined && { color: accountColor }),
    ...(input.icon !== undefined && { icon: input.icon }),
    ...(input.creditLimit !== undefined && {
      creditLimit: input.creditLimit ? new Prisma.Decimal(input.creditLimit) : null,
    }),
    ...(input.dueDay !== undefined && { dueDay: input.dueDay }),
    ...(input.closingDay !== undefined && { closingDay: input.closingDay }),
    ...(input.bestDayOffset !== undefined && { bestDayOffset: input.bestDayOffset }),
    ...(input.linkedAccountId !== undefined && {
      linkedAccount: input.linkedAccountId
        ? { connect: { id: input.linkedAccountId } }
        : { disconnect: true },
    }),
  };

  // If account type is not credit, remove credit-specific fields
  if (input.type && input.type !== 'CREDIT') {
    updateData.creditLimit = null;
    updateData.dueDay = null;
    updateData.closingDay = null;
    updateData.bestDayOffset = null;
    updateData.linkedAccount = { disconnect: true };
    updateData.totalLimit = null;
  }

  const hasBalanceUpdate = input.balance !== undefined;

  if (hasBalanceUpdate) {
    // Apply the balance change atomically with the other edits. This keeps the
    // ledger invariant (total = available + allocated) and creates a traceable
    // adjustment transaction for any non-zero difference.
    const updatedAccount = await prisma.$transaction(async (tx) => {
      const adjustmentResult = await applyBalanceAdjustment(
        tx,
        currentAccount,
        householdId,
        input.balance!,
        'Account balance update',
      );

      const accountAfterAdjustment = adjustmentResult.account;
      const accountAfterOtherUpdate =
        Object.keys(updateData).length > 0
          ? await tx.account.update({ where: { id: accountId }, data: updateData })
          : accountAfterAdjustment;

      return accountAfterOtherUpdate;
    });

    return {
      ...updatedAccount,
      balance: updatedAccount.balance.toNumber(),
      creditLimit: updatedAccount.creditLimit ? updatedAccount.creditLimit.toNumber() : null,
    };
  }

  const account = await prisma.account.update({
    where: { id: accountId },
    data: updateData,
  });

  // REGRA: totalLimit = creditLimit + currently allocated balance (only if credit card).
  // Recalculate after every edit so the value never drifts from the invariant.
  if (account.type === AccountType.CREDIT) {
    const allocatedFromBankAccounts = await prisma.account.aggregate({
      where: {
        householdId: account.householdId,
        type: { not: AccountType.CREDIT },
        isActive: true,
      },
      _sum: { allocatedBalance: true },
    });
    const allocatedTotal = allocatedFromBankAccounts._sum.allocatedBalance?.toNumber() ?? 0;
    const creditLimitValue = account.creditLimit?.toNumber() ?? 0;
    const correctTotalLimit = creditLimitValue + allocatedTotal;
    if (
      account.totalLimit === null ||
      Math.abs(account.totalLimit.toNumber() - correctTotalLimit) > 0.001
    ) {
      const updated = await prisma.account.update({
        where: { id: accountId },
        data: { totalLimit: new Prisma.Decimal(correctTotalLimit) },
      });
      return {
        ...updated,
        balance: updated.balance.toNumber(),
        creditLimit: updated.creditLimit ? updated.creditLimit.toNumber() : null,
      };
    }
  }

  // Convert Prisma.Decimal to number for JSON serialization
  return {
    ...account,
    balance: account.balance.toNumber(),
    creditLimit: account.creditLimit ? account.creditLimit.toNumber() : null,
  };
}

export async function setPrimaryCreditCard(accountId: string, householdId: string): Promise<Awaited<ReturnType<typeof prisma.account.findUniqueOrThrow>>> {
  const card = await prisma.account.findFirst({ where: { id: accountId, householdId } });
  if (!card) throw new NotFoundError('Account');
  if (card.type !== AccountType.CREDIT) throw new BadRequestError('Only credit cards can be marked as primary');
  if (!card.isActive) throw new BadRequestError('Archived credit cards cannot be marked as primary');

  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`primary-card:${householdId}:${card.currency}`}))`;
    await tx.$executeRaw`SELECT id FROM accounts WHERE id = ${accountId}::uuid AND household_id = ${householdId}::uuid FOR UPDATE`;
    const current = await tx.account.findFirst({
      where: { id: accountId, householdId, type: AccountType.CREDIT, currency: card.currency, isActive: true },
    });
    if (!current) throw new NotFoundError('Active credit card');
    await tx.account.updateMany({
      where: { householdId, currency: card.currency, type: AccountType.CREDIT, isPrimaryCard: true, id: { not: accountId } },
      data: { isPrimaryCard: false, version: { increment: 1 } },
    });
    return tx.account.update({
      where: { id: accountId },
      data: current.isPrimaryCard ? {} : { isPrimaryCard: true, version: { increment: 1 } },
    });
  });
}

export async function archiveAccount(accountId: string, householdId: string): Promise<Awaited<ReturnType<typeof prisma.account.findUniqueOrThrow>>> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT id FROM accounts WHERE id = ${accountId}::uuid AND household_id = ${householdId}::uuid FOR UPDATE`;
    const account = await tx.account.findFirst({ where: { id: accountId, householdId } });
    if (!account) throw new NotFoundError('Account');
    if (!account.isActive) return account;

    const [pendingTransactions, activeSchedules, activeInvoices] = await Promise.all([
      tx.transaction.count({
        where: {
          householdId,
          paid: false,
          deletedAt: null,
          OR: [{ accountId }, { fromAccountId: accountId }, { toAccountId: accountId }],
        },
      }),
      tx.recurringTransaction.count({ where: { householdId, accountId, isActive: true } }),
      account.type === AccountType.CREDIT
        ? tx.creditCardInvoice.count({ where: { householdId, cardAccountId: accountId, status: { in: ['OPEN', 'CLOSED'] } } })
        : Promise.resolve(0),
    ]);
    const blockers: string[] = [];
    if (pendingTransactions > 0) blockers.push('PENDING_TRANSACTIONS');
    if (activeSchedules > 0) blockers.push('ACTIVE_RECURRING_SCHEDULES');
    if (activeInvoices > 0) blockers.push('UNPAID_INVOICES');
    if (!account.balance.isZero() || !account.totalBalance.isZero() || !account.availableBalance.isZero()) blockers.push('NONZERO_BALANCE');
    if (!account.allocatedBalance.isZero()) blockers.push('ALLOCATED_BALANCE');
    if (blockers.length > 0) throw new AccountArchiveBlockedError(blockers);

    return tx.account.update({
      where: { id: accountId },
      data: { isActive: false, status: 'INACTIVE', isPrimaryCard: false, version: { increment: 1 } },
    });
  });
}

/**
 * Delete account permanently from database
 * This is a hard delete - the account record is removed from the database
 *
 * By default transactions are preserved (the schema sets their account FKs to NULL
 * via onDelete: SetNull), which leaves them showing up unlinked in the Transactions
 * list. When `deleteTransactions` is true we explicitly delete every transaction that
 * references this account (via accountId, fromAccountId or toAccountId) inside the same
 * DB transaction, so no orphaned records are left behind.
 */
export async function deleteAccount(accountId: string, deleteTransactions = false): Promise<{ id: string; householdId: string; deletedTransactions: number; }> {
  const account = await prisma.account.findUnique({
    where: { id: accountId },
  });

  if (!account) {
    throw new NotFoundError('Account');
  }

  // Store id and householdId before deletion for response
  const deletedAccountId = account.id;
  const householdId = account.householdId;

  let deletedTransactionsCount = 0;

  if (deleteTransactions) {
    // Delete linked transactions and the account atomically, so we never end up
    // with the account gone but its transactions half-deleted (or vice-versa).
    const [{ count }] = await prisma.$transaction([
      prisma.transaction.deleteMany({
        where: {
          householdId,
          OR: [
            { accountId },
            { fromAccountId: accountId },
            { toAccountId: accountId },
          ],
        },
      }),
      prisma.account.delete({
        where: { id: accountId },
      }),
    ]);
    deletedTransactionsCount = count;
  } else {
    // Hard delete the account only; linked transactions keep their rows with the
    // account FKs set to NULL (onDelete: SetNull in schema).
    await prisma.account.delete({
      where: { id: accountId },
    });
  }

  return {
    id: deletedAccountId,
    householdId: householdId,
    deletedTransactions: deletedTransactionsCount,
  };
}

/**
 * Transfer money between accounts
 */
export async function transferBetweenAccounts(
  householdId: string,
  input: TransferInput
): Promise<{ fromAccount: { id: string; name: string; type: Prisma_AccountType; balance: Prisma.Decimal; currency: string; isActive: boolean; status: Prisma_AccountStatus; color: string | null; icon: string | null; totalBalance: Prisma.Decimal; availableBalance: Prisma.Decimal; allocatedBalance: Prisma.Decimal; creditLimit: Prisma.Decimal | null; totalLimit: Prisma.Decimal | null; availableLimit: Prisma.Decimal | null; dueDay: number | null; closingDay: number | null; bestDayOffset: number | null; createdAt: Date; updatedAt: Date; householdId: string; linkedAccountId: string | null; }; toAccount: { id: string; name: string; type: Prisma_AccountType; balance: Prisma.Decimal; currency: string; isActive: boolean; status: Prisma_AccountStatus; color: string | null; icon: string | null; totalBalance: Prisma.Decimal; availableBalance: Prisma.Decimal; allocatedBalance: Prisma.Decimal; creditLimit: Prisma.Decimal | null; totalLimit: Prisma.Decimal | null; availableLimit: Prisma.Decimal | null; dueDay: number | null; closingDay: number | null; bestDayOffset: number | null; createdAt: Date; updatedAt: Date; householdId: string; linkedAccountId: string | null; }; transactions: { id: string; type: Prisma_TransactionType; createdAt: Date; updatedAt: Date; householdId: string; amount: Prisma.Decimal; fromAccountId: string | null; toAccountId: string | null; description: string | null; categoryName: string | null; date: Date; notes: string | null; paid: boolean; installmentId: string | null; installmentNumber: number | null; totalInstallments: number | null; attachmentUrl: string | null; isSplit: boolean; accountId: string | null; relatedEntityId: string | null; recurringTransactionId: string | null; }[]; }> {
  const { fromAccountId, toAccountId, amount, description } = input;

  if (fromAccountId === toAccountId) {
    throw new BadRequestError('Cannot transfer to the same account');
  }

  // Verify both accounts belong to the household
  const [fromAccount, toAccount] = await Promise.all([
    prisma.account.findFirst({
      where: { id: fromAccountId, householdId, isActive: true },
    }),
    prisma.account.findFirst({
      where: { id: toAccountId, householdId, isActive: true },
    }),
  ]);

  if (!fromAccount) {
    throw new NotFoundError('Source account');
  }
  if (!toAccount) {
    throw new NotFoundError('Destination account');
  }

  // Verify currencies match
  if (fromAccount.currency !== toAccount.currency) {
    throw new BadRequestError('Cannot transfer between accounts with different currencies');
  }

  // Verify sufficient available balance for non-credit accounts
  if (fromAccount.type !== 'CREDIT') {
    const currentAvailable = fromAccount.availableBalance?.toNumber() || fromAccount.balance.toNumber();
    if (currentAvailable < amount) {
      throw new BadRequestError('Insufficient available balance');
    }
  }

  // Use TRANSFER category for transfers (categories are now enums)
  const transferCategoryName = CategoryName.TRANSFER;

  // Execute transfer in a transaction using BalanceService
  const result = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    // Apply transfer using BalanceService (updates availableBalance only, not totalBalance)
    await applyTransfer(tx, fromAccountId, toAccountId, amount);

    // Get updated accounts
    const [updatedFrom, updatedTo] = await Promise.all([
      tx.account.findUnique({ where: { id: fromAccountId } }),
      tx.account.findUnique({ where: { id: toAccountId } }),
    ]);

    // Create transactions for both sides
    const transferDescription = description || `Transfer: ${fromAccount.name} → ${toAccount.name}`;
    const now = new Date();

    const [outTransaction, inTransaction] = await Promise.all([
      tx.transaction.create({
        data: {
          householdId,
          type: 'TRANSFER' as const,
          categoryName: transferCategoryName,
          fromAccountId,
          toAccountId,
          accountId: fromAccountId, // For filtering purposes
          amount: new Prisma.Decimal(-amount),
          description: transferDescription,
          date: now,
          notes: `Transfer out to ${toAccount.name}`,
          paid: true,
        },
      }),
      tx.transaction.create({
        data: {
          householdId,
          type: 'TRANSFER' as const,
          categoryName: transferCategoryName,
          fromAccountId,
          toAccountId,
          accountId: toAccountId, // For filtering purposes
          amount: new Prisma.Decimal(amount),
          description: transferDescription,
          date: now,
          notes: `Transfer in from ${fromAccount.name}`,
          paid: true,
        },
      }),
    ]);

    return {
      fromAccount: updatedFrom!,
      toAccount: updatedTo!,
      transactions: [outTransaction, inTransaction],
    };
  });

  return result;
}

type AccountRow = Awaited<ReturnType<typeof prisma.account.findFirst>>;

/**
 * Core balance adjustment logic. Applies the adjustment inside the supplied
 * transaction client so callers can compose it atomically with other writes.
 * Keeps the ledger intact: totalBalance = availableBalance + allocatedBalance,
 * allocatedBalance is never touched, and a traceable adjustment transaction is
 * created for non-zero differences.
 */
async function applyBalanceAdjustment(
  tx: Prisma.TransactionClient,
  account: NonNullable<AccountRow>,
  householdId: string,
  newBalance: number,
  reason?: string,
): Promise<{ account: NonNullable<AccountRow>; adjustment: Awaited<ReturnType<typeof tx.transaction.create>> | null }> {
  // Use totalBalance as the source of truth; fall back to legacy balance for robustness.
  const currentTotalBalance = account.totalBalance?.toNumber() || account.balance.toNumber();
  const difference = new Prisma.Decimal(newBalance).minus(new Prisma.Decimal(currentTotalBalance));

  if (difference.isZero()) {
    return { account, adjustment: null };
  }

  // Guard: an adjustment down must not make availableBalance negative.
  // availableBalance = totalBalance - allocatedBalance, so new total must cover allocations.
  const allocatedBalance = account.allocatedBalance.toNumber();
  if (newBalance < allocatedBalance) {
    throw new BadRequestError(
      `Adjustment would result in negative available balance; minimum allowed is ${allocatedBalance}`,
    );
  }

  const categoryName = difference.isPositive() ? CategoryName.OTHER_INCOME : CategoryName.OTHER_EXPENSES;
  const differenceAmount = difference.toNumber();
  const adjustmentType: Prisma_TransactionType = difference.isPositive() ? 'INCOME' : 'EXPENSE';

  const updatedAccount = await tx.account.update({
    where: { id: account.id },
    data: {
      balance: newBalance, // Legacy field
      totalBalance: newBalance,
      availableBalance: { increment: differenceAmount },
      // allocatedBalance remains unchanged
    },
  });

  const adjustmentTransaction = await tx.transaction.create({
    data: {
      householdId,
      accountId: account.id,
      type: adjustmentType,
      categoryName,
      amount: differenceAmount,
      description: reason || 'Balance adjustment',
      date: new Date(),
      notes: `Previous balance: ${account.balance}, New balance: ${newBalance}`,
      paid: true,
    },
  });

  return { account: updatedAccount, adjustment: adjustmentTransaction };
}

/**
 * Manually adjust account balance
 */
export async function adjustBalance(
  accountId: string,
  householdId: string,
  input: AdjustBalanceInput
): Promise<{ account: { id: string; name: string; type: Prisma_AccountType; balance: Prisma.Decimal; currency: string; isActive: boolean; status: Prisma_AccountStatus; color: string | null; icon: string | null; totalBalance: Prisma.Decimal; availableBalance: Prisma.Decimal; allocatedBalance: Prisma.Decimal; creditLimit: Prisma.Decimal | null; totalLimit: Prisma.Decimal | null; availableLimit: Prisma.Decimal | null; dueDay: number | null; closingDay: number | null; bestDayOffset: number | null; createdAt: Date; updatedAt: Date; householdId: string; linkedAccountId: string | null; }; adjustment: { id: string; type: Prisma_TransactionType; createdAt: Date; updatedAt: Date; householdId: string; amount: Prisma.Decimal; fromAccountId: string | null; toAccountId: string | null; description: string | null; categoryName: string | null; date: Date; notes: string | null; paid: boolean; installmentId: string | null; installmentNumber: number | null; totalInstallments: number | null; attachmentUrl: string | null; isSplit: boolean; accountId: string | null; relatedEntityId: string | null; recurringTransactionId: string | null; }; } | { account: { id: string; name: string; type: Prisma_AccountType; balance: Prisma.Decimal; currency: string; isActive: boolean; status: Prisma_AccountStatus; color: string | null; icon: string | null; totalBalance: Prisma.Decimal; availableBalance: Prisma.Decimal; allocatedBalance: Prisma.Decimal; creditLimit: Prisma.Decimal | null; totalLimit: Prisma.Decimal | null; availableLimit: Prisma.Decimal | null; dueDay: number | null; closingDay: number | null; bestDayOffset: number | null; createdAt: Date; updatedAt: Date; householdId: string; linkedAccountId: string | null; }; adjustment: null; }> {
  const account = await prisma.account.findFirst({
    where: { id: accountId, householdId },
  });

  if (!account) {
    throw new NotFoundError('Account');
  }

  const result = await prisma.$transaction(async (tx) =>
    applyBalanceAdjustment(tx, account, householdId, input.newBalance, input.reason),
  );

  return result;
}

/**
 * Get account summary for a household
 */
export async function getAccountsSummary(householdId: string): Promise<{ totalAccounts: number; byType: Record<string, { count: number; total: number; }>; byCurrency: Record<string, number>; }> {
  const accounts = await prisma.account.findMany({
    where: { householdId, isActive: true },
  });

  const summary = {
    totalAccounts: accounts.length,
    byType: {} as Record<string, { count: number; total: number }>,
    byCurrency: {} as Record<string, number>,
  };

  for (const account of accounts) {
    // By type
    if (!summary.byType[account.type]) {
      summary.byType[account.type] = { count: 0, total: 0 };
    }
    summary.byType[account.type].count++;
    summary.byType[account.type].total += account.balance.toNumber();

    // By currency
    if (!summary.byCurrency[account.currency]) {
      summary.byCurrency[account.currency] = 0;
    }
    summary.byCurrency[account.currency] += account.balance.toNumber();
  }

  return summary;
}
