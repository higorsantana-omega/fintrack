import { Injectable } from '@nestjs/common';
import { Transaction } from '@prisma/client';
import {
  BorrowerWithRelations,
  BorrowersRepository,
} from 'src/database/repositories/borrowers.repositories';
import { CardWithRelations } from 'src/database/repositories/credit-cards.repositories';
import {
  DebtWithRelations,
  DebtsRepository,
} from 'src/database/repositories/debts.repositories';
import {
  GoalWithRelations,
  GoalsRepository,
} from 'src/database/repositories/goals.repositories';
import {
  formatMonthKey,
  fromCents,
  getMonthKey,
  getToday,
  toCents,
} from 'src/shared/calendar';
import { BankAccountsService } from '../bank-accounts/bank-accounts.service';
import { getInvoices, hasBalanceToPay } from '../cards/card-calculations';
import { CardsService } from '../cards/cards.service';
import { getBorrowerBalance, getDebtState } from '../debts/debt-calculations';
import {
  getGoalStatus,
  getPendingMonths,
  getTotalSaved,
} from '../goals/goal-calculations';
import { toAccountRecords, toReference } from './names';
import { toChangedInvoiceReplies } from './tools/cards.tools';

/** What the linked records read of a transaction. */
type Row = Pick<
  Transaction,
  'id' | 'type' | 'value' | 'date' | 'bankAccountId'
>;

type NewValues = Omit<Row, 'id'>;

/** What happens to a transaction: its new values, or null when it is deleted. */
type Change = (row: Row) => Partial<NewValues> | null;

type Account = { id: string; name: string; currentBalance: number };

/** The record a transaction is linked to: only one of them. */
type Linked = {
  card?: CardWithRelations;
  debt?: DebtWithRelations;
  goal?: GoalWithRelations;
  borrower?: BorrowerWithRelations;
};

// What a new type does to the linked record, which none of them expects.
const TYPE_EFFECTS = {
  card: {
    INCOME:
      'O pagamento vira dinheiro que entrou na conta e deixa de abater a fatura, mas continua ligado ao cartão.',
    EXPENSE: 'Volta a ser um pagamento e abate a fatura.',
  },
  installments: {
    INCOME:
      'O dinheiro passa a entrar na conta, e as parcelas que este pagamento quita continuam quitadas sem que dinheiro nenhum tenha saído.',
    EXPENSE: 'Volta a ser o dinheiro que saiu da conta para pagar as parcelas.',
  },
  entry: {
    INCOME: 'Volta a ser o dinheiro do empréstimo que entrou na conta.',
    EXPENSE:
      'O dinheiro do empréstimo passa a sair da conta, como se nunca tivesse entrado, e a dívida continua a mesma.',
  },
  goal: {
    INCOME:
      'O aporte vira uma retirada: deixa de contar como dinheiro guardado e passa a entrar na conta.',
    EXPENSE:
      'Vira um aporte: passa a contar como dinheiro guardado na meta e a sair da conta.',
  },
  borrower: {
    INCOME:
      'O empréstimo vira uma devolução: o dinheiro passa a entrar na conta e abate o que a pessoa deve.',
    EXPENSE:
      'A devolução vira um empréstimo: o dinheiro passa a sair da conta e soma ao que a pessoa deve.',
  },
};

@Injectable()
export class LinkedTransactionService {
  constructor(
    private readonly bankAccountsService: BankAccountsService,
    private readonly cardsService: CardsService,
    private readonly debtsRepository: DebtsRepository,
    private readonly goalsRepository: GoalsRepository,
    private readonly borrowersRepository: BorrowersRepository,
  ) {}

  /** What new values for a linked transaction change, or its deletion when there are none. */
  async previewChange(userId: string, current: Transaction, after?: NewValues) {
    const { creditCardId, debtId, goalId, borrowerId } = current;
    const [accounts, cards, debt, goal, borrower] = await Promise.all([
      this.findAccounts(userId),
      creditCardId ? this.cardsService.loadCards(userId, getToday()) : [],
      debtId && this.debtsRepository.findFirst(userId, debtId),
      goalId && this.goalsRepository.findFirst(userId, goalId),
      borrowerId && this.borrowersRepository.findFirst(userId, borrowerId),
    ]);
    const card = cards.find(({ id }) => id === creditCardId);

    return {
      ...describeChange(
        { card, debt, goal, borrower },
        current,
        after,
        accounts,
        getToday(),
      ),
      account_balances: getChangedBalances(accounts, current, after),
    };
  }

  /** What the transactions of an account take with them when it is deleted. */
  async previewAccountRemoval(userId: string, bankAccountId: string) {
    const [accounts, cards, debts, goals, borrowers] = await Promise.all([
      this.findAccounts(userId),
      this.cardsService.loadCards(userId, getToday()),
      this.debtsRepository.findManyByUserId(userId),
      this.goalsRepository.findManyByUserId(userId),
      this.borrowersRepository.findManyByUserId(userId),
    ]);

    return describeAccountRemoval(
      { cards, debts, goals, borrowers },
      bankAccountId,
      accounts,
      getToday(),
    );
  }

  private async findAccounts(userId: string) {
    const accounts = await this.bankAccountsService.findAllByUserId(userId);

    // A preview is compared with the next one, and two accounts can have one name.
    return toAccountRecords(accounts).sort(byId);
  }
}

/** The linked record before and after, and what the person needs to know of it. */
export function describeChange(
  { card, debt, goal, borrower }: Linked,
  current: Transaction,
  after: NewValues | undefined,
  accounts: Account[],
  today: Date,
) {
  const change: Change = ({ id }) => (id === current.id ? after ?? null : {});
  const newType = after && after.type !== current.type && after.type;
  // The tool that records it again after a deletion, or why none does.
  const recordAgain = (tool: string, obstacle?: string | false) =>
    !after &&
    (obstacle
      ? `Não dá para lançar de novo: ${obstacle}.`
      : `Dá para lançar de novo com ${tool}.`);
  const describe = <T>(
    linked_record: T,
    effects: (string | false | undefined)[],
  ) => ({
    linked_record,
    effects: [
      ...effects,
      after &&
        !newType &&
        after.value === current.value &&
        after.date.getTime() === current.date.getTime() &&
        'O registro ligado continua como está: só muda a conta.',
    ].filter(Boolean) as string[],
  });

  if (card) {
    const month = getMonthKey(current.cardInvoiceMonth);
    const [invoice] = getInvoices(
      { ...card, payments: applyTo(card.payments, change) },
      today,
      { fromMonth: month, toMonth: month },
    );

    return describe(compareCard(card, change, today), [
      newType && TYPE_EFFECTS.card[newType],
      recordAgain(
        'pay_card_invoice',
        !hasBalanceToPay(invoice) && 'a fatura fica sem saldo a pagar',
      ),
    ]);
  }

  if (debt) {
    const paid = debt.installments
      .filter(({ paymentTransactionId }) => paymentTransactionId === current.id)
      .map(({ number }) => number);
    const isEntry = paid.length === 0;

    return describe(compareDebt(debt, change, today), [
      newType && TYPE_EFFECTS[isEntry ? 'entry' : 'installments'][newType],
      after &&
        !isEntry &&
        after.value !== current.value &&
        `As parcelas que este pagamento quita continuam quitadas, qualquer que seja o valor: ${paid.join(
          ', ',
        )}.`,
      recordAgain(
        'pay_debt',
        isEntry &&
          'o dinheiro do empréstimo só é gravado ao cadastrar a dívida',
      ),
    ]);
  }

  if (goal) {
    const isContribution = current.type === 'EXPENSE';
    const { status } = getGoalStatus(
      { ...goal, transactions: applyTo(goal.transactions, change) },
      today,
    );

    return describe(compareGoal(goal, change, accounts, today), [
      newType && TYPE_EFFECTS.goal[newType],
      isContribution &&
        getReturned(goal, accounts).length > 0 &&
        getChangedBalances(accounts, current, after).length > 0 &&
        'A meta foi arquivada e já devolveu às contas o que está em returned_to_accounts. Essa receita não muda, então o saldo da conta deixa de bater com o dinheiro que existe.',
      recordAgain(
        'add_goal_contribution',
        !isContribution
          ? 'a retirada só é gravada ao arquivar a meta'
          : status !== 'IN_PROGRESS' && 'a meta não aceita aportes agora',
      ),
    ]);
  }

  const { maxReturn } = getBorrowerBalance({
    ...borrower,
    transactions: applyTo(borrower.transactions, change),
  });

  return describe(compareBorrower(borrower, change), [
    newType && TYPE_EFFECTS.borrower[newType],
    recordAgain(
      'add_borrower_movement',
      current.type === 'INCOME' &&
        toCents(current.value) > toCents(maxReturn) &&
        'a devolução passaria do que a pessoa deve',
    ),
  ]);
}

/** Only the records that end up different, each one before and after. */
export function describeAccountRemoval(
  {
    cards,
    debts,
    goals,
    borrowers,
  }: {
    cards: CardWithRelations[];
    debts: DebtWithRelations[];
    goals: GoalWithRelations[];
    borrowers: BorrowerWithRelations[];
  },
  bankAccountId: string,
  accounts: Account[],
  today: Date,
) {
  const change: Change = (row) =>
    row.bankAccountId === bankAccountId ? null : {};
  const isDifferent = ({ before, after }: { before: object; after: object }) =>
    JSON.stringify(before) !== JSON.stringify(after);

  return {
    cards: [...cards]
      .sort(byId)
      .map((card) => compareCard(card, change, today))
      .filter(({ changed_invoices }) => changed_invoices.length > 0),
    debts: [...debts]
      .sort(byId)
      .map((debt) => compareDebt(debt, change, today))
      .filter(isDifferent),
    goals: [...goals]
      .sort(byId)
      .map((goal) => compareGoal(goal, change, accounts, today))
      .filter(isDifferent),
    borrowers: [...borrowers]
      .sort(byId)
      .map((borrower) => compareBorrower(borrower, change))
      .filter(isDifferent),
  };
}

/** The accounts that end with another balance. */
export function getChangedBalances(
  accounts: Account[],
  current: NewValues,
  after?: NewValues,
) {
  const getCents = (accountId: string, row?: NewValues) => {
    if (row?.bankAccountId !== accountId) return 0;

    return row.type === 'INCOME' ? toCents(row.value) : -toCents(row.value);
  };

  return accounts
    .map(({ id, name, currentBalance }) => ({
      account: name,
      before: currentBalance,
      after: fromCents(
        toCents(currentBalance) - getCents(id, current) + getCents(id, after),
      ),
    }))
    .filter(({ before, after }) => before !== after);
}

// The linked records, before and after. Undefined keys stay out of the JSON. ---

function compareCard(card: CardWithRelations, change: Change, today: Date) {
  return {
    ref: toReference('card', card.id),
    name: card.name,
    changed_invoices: toChangedInvoiceReplies(
      card,
      { ...card, payments: applyTo(card.payments, change) },
      today,
    ),
  };
}

function compareDebt(debt: DebtWithRelations, change: Change, today: Date) {
  const transactions = applyTo(debt.transactions, change);
  const kept = new Set(transactions.map(({ id }) => id));
  // As the database does: an installment without its payment is open again.
  const isReopened = ({ paymentTransactionId }: Installment) =>
    paymentTransactionId !== null && !kept.has(paymentTransactionId);
  const installments = debt.installments.map((installment) => ({
    ...installment,
    paymentTransactionId: isReopened(installment)
      ? null
      : installment.paymentTransactionId,
  }));

  return {
    ref: toReference('debt', debt.id),
    name: debt.name,
    before: toDebtState(debt, today),
    after: toDebtState({ ...debt, transactions, installments }, today),
    reopened_installments: debt.installments
      .filter(isReopened)
      .map(({ number }) => number)
      .sort((a, b) => a - b),
  };
}

type Installment = DebtWithRelations['installments'][number];

function toDebtState(
  debt: Pick<DebtWithRelations, 'dueDay' | 'installments' | 'transactions'>,
  today: Date,
) {
  const state = getDebtState(debt, today);
  const paymentIds = new Set(
    debt.installments.map(({ paymentTransactionId }) => paymentTransactionId),
  );

  return {
    status: state.status,
    open_installments: state.openNumbers.length,
    remaining_value: state.remaining,
    ends_in: state.endsIn,
    // The money that came in with the debt is the one that pays nothing.
    entry_value: debt.transactions.find(({ id }) => !paymentIds.has(id))?.value,
  };
}

function compareGoal(
  goal: GoalWithRelations,
  change: Change,
  accounts: Account[],
  today: Date,
) {
  const toState = (version: GoalWithRelations) => {
    const returned = getReturned(version, accounts);
    const totalSaved = getTotalSaved(version);

    return {
      status: getGoalStatus(version, today).status,
      total_saved: totalSaved,
      missing_amount: fromCents(
        Math.max(0, toCents(version.targetAmount) - toCents(totalSaved)),
      ),
      pending_months: getPendingMonths(version, today).map(formatMonthKey),
      returned_to_accounts: returned.length > 0 ? returned : undefined,
    };
  };

  return {
    ref: toReference('goal', goal.id),
    name: goal.name,
    before: toState(goal),
    after: toState({
      ...goal,
      transactions: applyTo(goal.transactions, change),
    }),
  };
}

/** What an archived goal gave back, by account. */
function getReturned(goal: GoalWithRelations, accounts: Account[]) {
  if (!goal.archivedAt) return [];

  return accounts
    .map(({ id, name }) => ({
      account: name,
      value: fromCents(
        goal.transactions
          .filter(
            ({ type, bankAccountId }) =>
              type === 'INCOME' && bankAccountId === id,
          )
          .reduce((cents, { value }) => cents + toCents(value), 0),
      ),
    }))
    .filter(({ value }) => value > 0);
}

function compareBorrower(borrower: BorrowerWithRelations, change: Change) {
  const toState = (version: BorrowerWithRelations) => {
    const { maxReturn, overpaid } = getBorrowerBalance(version);

    return { owes: maxReturn, overpaid: overpaid || undefined };
  };

  return {
    ref: toReference('borrower', borrower.id),
    name: borrower.name,
    before: toState(borrower),
    after: toState({
      ...borrower,
      transactions: applyTo(borrower.transactions, change),
    }),
  };
}

const applyTo = <T extends Row>(rows: T[], change: Change): T[] =>
  rows.flatMap((row) => {
    const values = change(row);

    return values ? [{ ...row, ...values }] : [];
  });

const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
