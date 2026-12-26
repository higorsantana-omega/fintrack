import { Transaction } from '@prisma/client';
import {
  describeAccountRemoval,
  describeChange,
  getChangedBalances,
} from './linked-transaction';

jest.mock('src/config/env', () => ({ env: { jwtSecret: 'test-secret' } }));

const day = (value: string) => new Date(`${value}T00:00:00.000Z`);
const today = day('2026-03-18');

const accounts = [
  { id: 'inter', name: 'Inter', currentBalance: 100 },
  { id: 'nubank', name: 'Nubank', currentBalance: 1000.1 },
];

const makeTransaction = (overrides: Partial<Transaction>) =>
  ({
    id: 'tx',
    type: 'EXPENSE',
    value: 200,
    date: new Date('2026-03-10T12:00:00.000Z'),
    bankAccountId: 'nubank',
    creditCardId: null,
    cardInvoiceMonth: null,
    ...overrides,
  } as Transaction);

// The invoice of March closed on February 28 and is due on March 5.
const makeCard = (id: string, payments: Transaction[]) =>
  ({
    id,
    name: id,
    limit: 5000,
    archivedAt: null,
    cycles: [{ closingDay: 28, dueDay: 5, effectiveFrom: day('2026-01-01') }],
    purchases: [
      {
        kind: 'PURCHASE',
        installments: [{ invoiceMonth: day('2026-03-01'), value: 200 }],
      },
    ],
    recurringCharges: [],
    payments,
  } as any);

const makeDebt = (transactions: Transaction[]) =>
  ({
    id: 'carro',
    name: 'Carro',
    dueDay: 10,
    transactions,
    installments: [1, 2, 3].map((number) => ({
      number,
      dueMonth: day(`2026-0${number + 1}-01`),
      expectedValue: 200,
      paidBeforeApp: false,
      paymentTransactionId: transactions[number - 1]?.id ?? null,
    })),
  } as any);

const makeGoal = (id: string, transactions: Transaction[]) =>
  ({
    id,
    name: id,
    targetAmount: 1000,
    monthlyContribution: 100,
    initialSaved: 0,
    contributionDay: 5,
    startDate: day('2026-01-01'),
    endDate: day('2026-12-31'),
    archivedAt: day('2026-03-15'),
    createdAt: day('2026-01-01'),
    skippedMonths: [],
    transactions: transactions.map((row) => ({ ...row, goalId: id })),
  } as any);

const makeBorrower = (id: string, transactions: Transaction[]) =>
  ({ id, name: id, openingBalance: 0, transactions } as any);

describe('describeChange', () => {
  it('shows only the invoice that a smaller payment leaves open', () => {
    const payment = makeTransaction({
      creditCardId: 'roxinho',
      cardInvoiceMonth: day('2026-03-01'),
    });

    expect(
      describeChange(
        { card: makeCard('roxinho', [payment]) },
        payment,
        { ...payment, value: 150.5 },
        accounts,
        today,
      ),
    ).toEqual({
      linked_record: {
        ref: 'card:roxinho',
        name: 'roxinho',
        changed_invoices: [
          {
            month: '2026-03',
            before: { status: 'PAID', amount_still_owed: 0 },
            after: { status: 'OVERDUE', amount_still_owed: 49.5 },
          },
        ],
      },
      effects: [],
    });
  });

  it('keeps an installment paid when only the value of its payment changes', () => {
    const payment = makeTransaction({ id: 'first' });

    const { linked_record, effects } = describeChange(
      { debt: makeDebt([payment]) },
      payment,
      { ...payment, value: 1 },
      accounts,
      today,
    );
    expect(linked_record).toMatchObject({
      before: { open_installments: 2, remaining_value: 400 },
      after: { open_installments: 2, remaining_value: 400 },
      reopened_installments: [],
    });
    expect(effects).toEqual([
      'As parcelas que este pagamento quita continuam quitadas, qualquer que seja o valor: 1.',
    ]);
  });

  it('says that only the account changes, and nothing in the linked record', () => {
    const loan = makeTransaction({});

    const { linked_record, effects } = describeChange(
      { borrower: makeBorrower('João', [loan]) },
      loan,
      { ...loan, bankAccountId: 'inter' },
      accounts,
      today,
    );
    expect(linked_record).toMatchObject({
      before: { owes: 200 },
      after: { owes: 200 },
    });
    expect(effects).toEqual([
      'O registro ligado continua como está: só muda a conta.',
    ]);
  });

  it('splits by account the money an archived goal returned', () => {
    const contribution = makeTransaction({ id: 'in' });
    const goal = makeGoal('viagem', [
      contribution,
      makeTransaction({ id: 'in2', value: 0.3, bankAccountId: 'inter' }),
      makeTransaction({ id: 'out', type: 'INCOME' }),
      makeTransaction({
        id: 'out2',
        type: 'INCOME',
        value: 0.1,
        bankAccountId: 'inter',
      }),
      makeTransaction({
        id: 'out3',
        type: 'INCOME',
        value: 0.2,
        bankAccountId: 'inter',
      }),
    ]);

    const { linked_record } = describeChange(
      { goal },
      contribution,
      undefined,
      accounts,
      today,
    );
    const returned_to_accounts = [
      { account: 'Inter', value: 0.3 },
      { account: 'Nubank', value: 200 },
    ];
    expect(linked_record).toMatchObject({
      before: { total_saved: 200.3, returned_to_accounts },
      after: { total_saved: 0.3, returned_to_accounts },
    });
  });

  it('warns about the money an archived goal returned only when a balance changes', () => {
    const contribution = makeTransaction({ id: 'in' });
    const goal = makeGoal('viagem', [
      contribution,
      makeTransaction({ id: 'out', type: 'INCOME' }),
    ]);
    const getEffects = (values: Partial<Transaction>) =>
      describeChange(
        { goal },
        contribution,
        { ...contribution, ...values },
        accounts,
        today,
      ).effects;
    const warning = expect.stringContaining('Essa receita não muda');

    expect(getEffects({ date: today })).toEqual([]);
    expect(getEffects({ date: today, value: 150 })).toEqual([warning]);
    expect(getEffects({ date: today, bankAccountId: 'inter' })).toEqual([
      warning,
    ]);
  });
});

describe('getChangedBalances', () => {
  const current = makeTransaction({});

  it('gives the money back to one account and takes it from the other', () => {
    expect(
      getChangedBalances(accounts, current, {
        ...current,
        value: 50.2,
        bankAccountId: 'inter',
      }),
    ).toEqual([
      { account: 'Inter', before: 100, after: 49.8 },
      { account: 'Nubank', before: 1000.1, after: 1200.1 },
    ]);
  });

  it('counts the value twice when an expense becomes an income', () => {
    expect(
      getChangedBalances(accounts, current, { ...current, type: 'INCOME' }),
    ).toEqual([{ account: 'Nubank', before: 1000.1, after: 1400.1 }]);
  });

  it('leaves out accounts that end with the same balance', () => {
    expect(
      getChangedBalances(accounts, current, { ...current, date: today }),
    ).toEqual([]);
  });
});

describe('describeAccountRemoval', () => {
  const payment = makeTransaction({
    creditCardId: 'roxinho',
    cardInvoiceMonth: day('2026-03-01'),
  });
  const elsewhere = { ...payment, bankAccountId: 'inter' };
  const records = {
    cards: [
      makeCard('b', [payment]),
      makeCard('outro', [elsewhere]),
      makeCard('a', [payment]),
    ],
    debts: [makeDebt([makeTransaction({})])],
    goals: [
      makeGoal('viagem', [makeTransaction({})]),
      makeGoal('outra', [elsewhere]),
    ],
    borrowers: [
      makeBorrower('João', [makeTransaction({})]),
      makeBorrower('Bia', [elsewhere]),
    ],
  };
  const describeNubank = (version: typeof records) =>
    describeAccountRemoval(version, 'nubank', accounts, today);

  it('names only the records with money in the account', () => {
    const removal = describeNubank(records);

    expect(removal).toMatchObject({
      cards: [{ name: 'a' }, { name: 'b' }],
      debts: [{ name: 'Carro', reopened_installments: [1] }],
      goals: [{ name: 'viagem', after: { total_saved: 0 } }],
      borrowers: [{ name: 'João', after: { owes: 0 } }],
    });
  });

  // The confirmation code signs the text of the preview.
  it('is the same text whatever the order the database gives', () => {
    const reversed = Object.fromEntries(
      Object.entries(records).map(([kind, rows]) => [
        kind,
        [...rows].reverse(),
      ]),
    ) as typeof records;

    expect(JSON.stringify(describeNubank(reversed))).toBe(
      JSON.stringify(describeNubank(records)),
    );
  });
});
