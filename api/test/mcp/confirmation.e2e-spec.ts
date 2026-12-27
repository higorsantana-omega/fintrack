import { INestApplication } from '@nestjs/common';
import { PrismaService } from 'src/database/prisma.service';
import {
  callSite,
  callTool,
  createUser,
  setNow,
  startApp,
  stopApp,
} from './harness';

type User = Awaited<ReturnType<typeof createUser>>;

describe('MCP deletions and changes to linked transactions', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let ana: User;
  let nubank: string;

  const call = (name: string, input?: object, user = ana) =>
    callTool(app, user.key, name, input);
  const site = (
    method: 'get' | 'post' | 'put' | 'delete',
    path: string,
    body?: object,
  ) => callSite(app, ana, method, path, body);
  const idOf = (ref: string) => ref.split(':')[1];
  const noon = (day: string) => `${day}T12:00:00.000Z`;

  // Records --------------------------------------------------------------------

  const createAccount = async (name: string, user = ana) => {
    const { account } = await call(
      'save_bank_account',
      { action: 'create', name, type: 'CHECKING', initial_balance: 5000 },
      user,
    );
    return account.ref as string;
  };
  const spend = async (input: object = {}) => {
    const { transaction } = await call('save_transaction', {
      action: 'create',
      type: 'EXPENSE',
      name: 'Mercado',
      value: 45,
      account: nubank,
      category: 'Supermercado',
      ...input,
    });
    return transaction.ref as string;
  };
  // Closes on the 28th and is due on the 5th: on March 18, the invoice of April
  // is open, and the one of March closed on February 28.
  const createCard = async (name = 'Roxinho') => {
    const { card } = await call('save_card', {
      action: 'create',
      name,
      limit: 9000,
      closing_day: 28,
      due_day: 5,
    });
    return card.ref as string;
  };
  const buy = async (input: object = {}) => {
    const { purchase } = await call('save_card_purchase', {
      action: 'create',
      kind: 'PURCHASE',
      card: 'Roxinho',
      description: 'Tênis',
      category: 'Roupas',
      total_value: 200,
      date: '2026-02-10',
      ...input,
    });
    return purchase.ref as string;
  };
  const payInvoice = async (input: object = {}) => {
    const { payment } = await call('pay_card_invoice', {
      card: 'Roxinho',
      account: nubank,
      month: '2026-03',
      ...input,
    });
    return payment.ref as string;
  };
  // Due on the 10th: on March 18, the installment of March is overdue.
  const createDebt = async (input: object = {}) => {
    const { debt } = await call('save_debt', {
      action: 'create',
      name: 'Carro',
      installment_value: 1200,
      installments_count: 3,
      due_day: 10,
      next_installment_month: '2026-03',
      ...input,
    });
    return debt;
  };
  const payDebt = async (input: object = {}) => {
    const { payment } = await call('pay_debt', {
      debt: 'Carro',
      account: nubank,
      ...input,
    });
    return payment.ref as string;
  };
  const createGoal = async (input: object = {}) => {
    const { goal } = await call('save_goal', {
      action: 'create',
      name: 'Viagem',
      target_amount: 10000,
      monthly_contribution: 500,
      contribution_day: 5,
      start_date: '2026-01-01',
      end_date: '2026-12-31',
      account: nubank,
      ...input,
    });
    // The database fills this column with the real clock, not with the false one.
    await prisma.goal.update({
      where: { id: idOf(goal.ref) },
      data: { createdAt: new Date('2026-03-01T15:00:00.000Z') },
    });
    return goal.ref as string;
  };
  const contribute = async (value = 500) => {
    const { contribution } = await call('add_goal_contribution', {
      goal: 'Viagem',
      value,
    });
    return contribution.ref as string;
  };
  const archiveGoal = (goal: string, returnMoney = true) =>
    site('post', `/goals/${idOf(goal)}/archive`, { returnMoney });
  const createBorrower = async (openingBalance = 0) => {
    const { borrower } = await call('save_borrower', {
      action: 'create',
      name: 'João',
      opening_balance: openingBalance,
    });
    return borrower.ref as string;
  };
  const lend = async (input: object = {}) => {
    const { movement } = await call('add_borrower_movement', {
      kind: 'LEND',
      borrower: 'João',
      value: 100,
      account: nubank,
      ...input,
    });
    return movement.ref as string;
  };
  const createCategory = async (input: object = {}) => {
    const { category } = await call('save_category', {
      action: 'create',
      name: 'Pets',
      ...input,
    });
    return category.ref as string;
  };
  const setLimit = (input: object) => call('set_category_budget', input);
  const createList = async (name = 'Casa nova') => {
    const { wishlist } = await call('save_wishlist', {
      action: 'create',
      name,
    });
    return wishlist.ref as string;
  };
  const createItem = async (input: object = {}) => {
    const { item } = await call('save_wishlist_item', {
      action: 'create',
      name: 'Fone',
      ...input,
    });
    return item.ref as string;
  };
  const createLink = async (input: object = {}) => {
    const { link } = await call('save_wishlist_link', {
      action: 'create',
      item: 'Fone',
      url: 'https://www.amazon.com.br/fone',
      store_name: 'Amazon',
      ...input,
    });
    return link;
  };

  // Checks ---------------------------------------------------------------------

  /** Everything a person has, to prove that a call changed nothing. */
  const readAll = async (user = ana) => {
    const where = { user: { email: user.email } };
    const orderBy = { id: 'asc' as const };

    return {
      accounts: await prisma.bankAccount.findMany({ where, orderBy }),
      transactions: await prisma.transaction.findMany({ where, orderBy }),
      categories: await prisma.category.findMany({
        where,
        orderBy,
        include: { budget: { include: { months: { orderBy } } } },
      }),
      cards: await prisma.creditCard.findMany({
        where,
        orderBy,
        include: {
          purchases: { orderBy, include: { installments: { orderBy } } },
          recurringCharges: { orderBy },
        },
      }),
      goals: await prisma.goal.findMany({
        where,
        orderBy,
        include: { skippedMonths: { orderBy } },
      }),
      debts: await prisma.debt.findMany({
        where,
        orderBy,
        include: { installments: { orderBy: { number: 'asc' } } },
      }),
      borrowers: await prisma.borrower.findMany({ where, orderBy }),
      wishlists: await prisma.wishlist.findMany({ where, orderBy }),
      items: await prisma.wishlistItem.findMany({
        where,
        orderBy,
        include: {
          links: { orderBy, include: { prices: { orderBy } } },
        },
      }),
    };
  };
  const expectUnchanged = async <Reply>(run: () => Promise<Reply>) => {
    const before = await readAll();
    const reply = await run();
    expect(await readAll()).toEqual(before);
    return reply;
  };
  const remove = (record_type: string, record: string, input: object = {}) =>
    call('delete_record', { record_type, record, ...input });
  const edit = (record_to_edit: string, input: object) =>
    call('save_transaction', { action: 'edit', record_to_edit, ...input });

  /** The first call answers a preview and changes nothing, and so does an invented code. */
  const expectPreview = async (run: (input: object) => Promise<any>) => {
    for (const code of [{}, { confirmation_code: 'sim' }]) {
      await expect(expectUnchanged(() => run(code))).resolves.toMatchObject({
        status: 'needs_confirmation',
      });
    }
    const { preview, confirmation_code } = await run({});

    return { preview, confirm: () => run({ confirmation_code }) };
  };
  const expectRefused = async (run: () => Promise<any>, reason: string) => {
    const reply = await expectUnchanged(run);
    expect(reply.status).toBe('refused');
    expect(reply.message).toContain(reason);
    expect(reply).not.toHaveProperty('confirmation_code');
    return reply;
  };
  const getBalance = async (name = 'Nubank') => {
    const { accounts } = await call('list_bank_accounts');
    return accounts.find((account) => account.name === name).current_balance;
  };
  const getInvoice = async (month: string) => {
    const { invoices } = await call('get_cards', { card: 'Roxinho', month });
    return invoices[0];
  };

  beforeAll(async () => {
    app = await startApp();
    prisma = app.get(PrismaService);
  });

  beforeEach(async () => {
    setNow('2026-03-18T15:00:00.000Z');
    ana = await createUser(app, 'Ana');
    nubank = await createAccount('Nubank');
  });

  afterEach(() => jest.useRealTimers());
  afterAll(() => stopApp(app));

  describe('deleting an account', () => {
    const fill = async (count: number) => {
      const { id: userId } = await prisma.user.findUnique({
        where: { email: ana.email },
      });
      await prisma.transaction.createMany({
        data: Array.from({ length: count }, (_, index) => ({
          userId,
          bankAccountId: idOf(nubank),
          name: `Gasto ${index}`,
          value: 1,
          type: 'EXPENSE' as const,
          date: new Date(noon('2026-03-01')),
        })),
      });
    };

    it('shows the 400 transactions even with an invented code, and deletes only with the right one', async () => {
      await fill(400);
      await createAccount('Inter');

      const { preview, confirm } = await expectPreview((code) =>
        remove('account', 'Nubank', code),
      );
      expect(preview).toEqual({
        record: {
          ref: nubank,
          name: 'Nubank',
          type: 'CHECKING',
          color: '#868E96',
          initial_balance: 5000,
          current_balance: 4600,
        },
        deleted_transactions: 400,
        cards: [],
        debts: [],
        goals: [],
        borrowers: [],
      });

      await expect(confirm()).resolves.toMatchObject({
        status: 'done',
        deleted: { ref: nubank, name: 'Nubank' },
        deleted_transactions: 400,
      });
      const { accounts, transactions } = await readAll();
      expect(accounts).toMatchObject([{ name: 'Inter' }]);
      expect(transactions).toEqual([]);

      // The code served once: now there is nothing to delete.
      await expect(expectUnchanged(confirm)).resolves.toMatchObject({
        status: 'needs_choice',
      });
    });

    it('answers a new preview when a transaction came in after the first one', async () => {
      await fill(400);
      const { confirm } = await expectPreview((code) =>
        remove('account', nubank, code),
      );
      await fill(1);

      await expect(expectUnchanged(confirm)).resolves.toMatchObject({
        status: 'needs_confirmation',
        preview: { deleted_transactions: 401 },
      });
    });

    it('shows all that goes with it, and the records end up exactly so', async () => {
      const inter = await createAccount('Inter');
      const card = await createCard();
      await buy();
      // Part of the invoice: it already owed, so the site would not warn.
      await payInvoice({ value: 60 });
      await payInvoice({ value: 40, account: inter });
      const debt = await createDebt({
        entry_account: nubank,
        entry_value: 3000,
      });
      await payDebt();
      await payDebt({ account: inter });
      const joao = await createBorrower(20);
      await lend();
      await lend({ kind: 'RETURN', value: 30, account: inter });
      const goal = await createGoal();
      await contribute(500);
      await archiveGoal(goal);
      // Nothing of these is in the account.
      await createCard('Vazio');
      await createDebt({ name: 'Moto' });

      const { preview, confirm } = await expectPreview((code) =>
        remove('account', nubank, code),
      );
      expect(preview).toMatchObject({
        // The invoice, the loan, the installment, the person, the contribution and its return.
        deleted_transactions: 6,
        cards: [
          {
            ref: card,
            name: 'Roxinho',
            changed_invoices: [
              {
                month: '2026-03',
                before: { status: 'OVERDUE', amount_still_owed: 100 },
                after: { status: 'OVERDUE', amount_still_owed: 160 },
              },
            ],
          },
        ],
        debts: [
          {
            ref: debt.ref,
            name: 'Carro',
            before: {
              status: 'IN_PROGRESS',
              open_installments: 1,
              remaining_value: 1200,
              entry_value: 3000,
            },
            after: {
              status: 'OVERDUE',
              open_installments: 2,
              remaining_value: 2400,
            },
            reopened_installments: [1],
          },
        ],
        goals: [
          {
            ref: goal,
            name: 'Viagem',
            before: {
              status: 'ARCHIVED',
              total_saved: 500,
              returned_to_accounts: [{ account: 'Nubank', value: 500 }],
            },
            after: { status: 'ARCHIVED', total_saved: 0 },
          },
        ],
        borrowers: [
          {
            ref: joao,
            name: 'João',
            before: { owes: 90 },
            after: { owes: 0, overpaid: 10 },
          },
        ],
      });
      expect(preview.debts[0].after).not.toHaveProperty('entry_value');
      expect(preview.goals[0].after).not.toHaveProperty('returned_to_accounts');
      for (const list of ['cards', 'debts', 'goals', 'borrowers']) {
        expect(preview[list]).toHaveLength(1);
      }

      const reply = await confirm();
      expect(reply).toMatchObject({
        status: 'done',
        debts: preview.debts,
        borrowers: preview.borrowers,
      });
      expect((await readAll()).transactions).toHaveLength(3);
      expect(await getInvoice('2026-03')).toMatchObject({
        status: 'OVERDUE',
        amount_still_owed: 160,
      });
      const { debt: left } = await call('get_debts', { debt: 'Carro' });
      expect(left).toMatchObject({ remaining_value: 2400, paid_count: 1 });
      expect(left).not.toHaveProperty('entry');
      expect(left.open_installments.items.map(({ number }) => number)).toEqual([
        1, 3,
      ]);
      expect((await call('get_goals', { goal })).goal).toMatchObject({
        total_saved: 0,
        history: { total_items: 0 },
      });
      expect(
        (await call('get_borrowers', { borrower: joao })).borrower,
      ).toEqual(expect.objectContaining({ owes: 0, overpaid: 10 }));
    });

    it('refuses the account of an active goal before any preview', async () => {
      await createGoal();

      const reply = await expectRefused(
        () => remove('account', 'Nubank'),
        'goals',
      );
      expect(reply.goals).toEqual(['Viagem']);
    });
  });

  describe('deleting a transaction', () => {
    it('deletes an ordinary expense on the first call, and only that one', async () => {
      const lunch = await spend({ name: 'Almoço', value: 30 });
      const ref = await spend();

      await expect(remove('transaction', ref)).resolves.toEqual({
        status: 'done',
        message: 'Registro excluído.',
        deleted: {
          ref,
          type: 'EXPENSE',
          name: 'Mercado',
          value: 45,
          date: '2026-03-18',
          account: 'Nubank',
          category: 'Alimentação > Supermercado',
        },
      });
      expect((await readAll()).transactions).toMatchObject([
        { id: idOf(lunch) },
      ]);
    });

    it('offers all of the newest day, with references, when "the last one" says nothing', async () => {
      await spend({ name: 'Antigo', date: '2026-03-02' });
      await spend({ name: 'Almoço', value: 30 });
      await spend();

      const { items } = await call('list_transactions', { limit: 2 });
      expect(items.map(({ name }) => name).sort()).toEqual([
        'Almoço',
        'Mercado',
      ]);
      for (const { ref, date } of items) {
        expect(ref).toMatch(/^transaction:/);
        expect(date).toBe('2026-03-18');
      }
    });

    it('takes no name, because names repeat', async () => {
      await spend();
      await expectRefused(
        () => remove('transaction', 'Mercado'),
        'transaction:<uuid>',
      );
    });

    it('shows the invoice that owes again, and how to pay it again', async () => {
      await createCard();
      await buy();
      const ref = await payInvoice();

      const { preview, confirm } = await expectPreview((code) =>
        remove('transaction', ref, code),
      );
      expect(preview).toEqual({
        record: expect.objectContaining({
          ref,
          value: 200,
          linked_to: 'fatura de cartão',
        }),
        linked_record: {
          ref: expect.stringMatching(/^card:/),
          name: 'Roxinho',
          changed_invoices: [
            {
              month: '2026-03',
              before: { status: 'PAID', amount_still_owed: 0 },
              after: { status: 'OVERDUE', amount_still_owed: 200 },
            },
          ],
        },
        effects: ['Dá para lançar de novo com pay_card_invoice.'],
        account_balances: [{ account: 'Nubank', before: 4800, after: 5000 }],
      });

      await expect(confirm()).resolves.toMatchObject({
        status: 'done',
        deleted: { ref },
        account_balances: preview.account_balances,
      });
      expect(await getInvoice('2026-03')).toMatchObject({
        status: 'OVERDUE',
        amount_still_owed: 200,
      });
      expect(await getBalance()).toBe(5000);
      // What the preview promised works.
      await payInvoice();
      expect(await getInvoice('2026-03')).toMatchObject({ status: 'PAID' });
    });

    it('counts one deletion in the other when both are confirmed at the same moment', async () => {
      await createCard();
      await buy();
      const payments = [
        await payInvoice({ value: 100 }),
        await payInvoice({ value: 100 }),
      ];
      const previews = await Promise.all(
        payments.map((ref) => remove('transaction', ref)),
      );

      const replies = await Promise.all(
        payments.map((ref, index) =>
          remove('transaction', ref, {
            confirmation_code: previews[index].confirmation_code,
          }),
        ),
      );

      const done = replies.find(({ status }) => status === 'done');
      expect(done).toMatchObject({
        linked_record: {
          changed_invoices: [{ after: { amount_still_owed: 100 } }],
        },
        account_balances: [{ account: 'Nubank', before: 4800, after: 4900 }],
      });
      // The other preview was no longer true, so it comes again.
      const asked = replies.find(({ status }) => status !== 'done');
      expect(asked).toMatchObject({
        status: 'needs_confirmation',
        preview: {
          linked_record: {
            changed_invoices: [
              {
                before: { amount_still_owed: 100 },
                after: { amount_still_owed: 200 },
              },
            ],
          },
          account_balances: [{ account: 'Nubank', before: 4900, after: 5000 }],
        },
      });
      expect(await getBalance()).toBe(4900);

      await expect(
        remove('transaction', asked.preview.record.ref, {
          confirmation_code: asked.confirmation_code,
        }),
      ).resolves.toMatchObject({ status: 'done' });
      expect(await getBalance()).toBe(5000);
    });

    it('says that an invoice left without a balance takes no payment', async () => {
      await createCard();
      const purchase = await buy();
      const ref = await payInvoice();
      const { confirm } = await expectPreview((code) =>
        remove('card_purchase', purchase, code),
      );
      await confirm();

      const { preview } = await expectPreview((code) =>
        remove('transaction', ref, code),
      );
      expect(preview.effects).toEqual([
        'Não dá para lançar de novo: a fatura fica sem saldo a pagar.',
      ]);
    });

    it('shows the installments a payment reopens', async () => {
      const debt = await createDebt();
      const ref = await payDebt({ installments: [1, 2] });

      const { preview, confirm } = await expectPreview((code) =>
        remove('transaction', ref, code),
      );
      expect(preview).toMatchObject({
        linked_record: {
          ref: debt.ref,
          before: { open_installments: 1, remaining_value: 1200 },
          after: {
            status: 'OVERDUE',
            open_installments: 3,
            remaining_value: 3600,
          },
          reopened_installments: [1, 2],
        },
        effects: ['Dá para lançar de novo com pay_debt.'],
        account_balances: [{ before: 2600, after: 5000 }],
      });

      await confirm();
      const { debt: left } = await call('get_debts', { debt: 'Carro' });
      expect(left).toMatchObject({ remaining_value: 3600, paid_count: 0 });
    });

    it('warns that the loan entry of a debt cannot be recorded again', async () => {
      const debt = await createDebt({
        entry_account: nubank,
        entry_value: 3000,
      });

      const { preview, confirm } = await expectPreview((code) =>
        remove('transaction', debt.entry.ref, code),
      );
      expect(preview).toMatchObject({
        linked_record: {
          before: { remaining_value: 3600, entry_value: 3000 },
          after: { remaining_value: 3600 },
          reopened_installments: [],
        },
        effects: [
          'Não dá para lançar de novo: o dinheiro do empréstimo só é gravado ao cadastrar a dívida.',
        ],
        account_balances: [{ before: 8000, after: 5000 }],
      });

      await confirm();
      expect((await readAll()).transactions).toEqual([]);
      expect(await getBalance()).toBe(5000);
    });

    it('shows how much a goal loses, and if it still takes a contribution', async () => {
      await createGoal();
      await contribute(300);
      const ref = await contribute(200);

      const { preview, confirm } = await expectPreview((code) =>
        remove('transaction', ref, code),
      );
      expect(preview).toMatchObject({
        linked_record: {
          name: 'Viagem',
          before: { total_saved: 500, missing_amount: 9500 },
          after: { total_saved: 300, missing_amount: 9700 },
        },
        effects: ['Dá para lançar de novo com add_goal_contribution.'],
      });
      await confirm();
      expect((await call('get_goals', { goal: 'Viagem' })).goal).toMatchObject({
        total_saved: 300,
      });
    });

    it('says that a goal already over takes no contribution again', async () => {
      await createGoal({ end_date: '2026-04-30' });
      const ref = await contribute();
      setNow('2026-05-10T15:00:00.000Z');

      const { preview } = await expectPreview((code) =>
        remove('transaction', ref, code),
      );
      expect(preview.effects).toEqual([
        'Não dá para lançar de novo: a meta não aceita aportes agora.',
      ]);
    });

    it('shows what an archived goal already returned, which does not change', async () => {
      const goal = await createGoal();
      const ref = await contribute(500);
      await contribute(500);
      await archiveGoal(goal);
      expect(await getBalance()).toBe(5000);

      const { preview, confirm } = await expectPreview((code) =>
        remove('transaction', ref, code),
      );
      const returned_to_accounts = [{ account: 'Nubank', value: 1000 }];
      expect(preview).toMatchObject({
        linked_record: {
          before: {
            status: 'ARCHIVED',
            total_saved: 1000,
            returned_to_accounts,
          },
          after: { status: 'ARCHIVED', total_saved: 500, returned_to_accounts },
        },
        account_balances: [{ account: 'Nubank', before: 5000, after: 5500 }],
      });
      expect(preview.effects).toHaveLength(2);
      expect(preview.effects[0]).toContain('Essa receita não muda');
      expect(preview.effects[1]).toContain('Não dá para lançar de novo');

      await confirm();
      expect(await getBalance()).toBe(5500);
    });

    it('warns that the money a goal returned cannot be recorded again', async () => {
      const goal = await createGoal();
      await contribute();
      await archiveGoal(goal);
      const { goal: archived } = await call('get_goals', { goal });
      const { ref } = archived.history.items.find(
        ({ kind }) => kind === 'WITHDRAWAL',
      );

      const { preview, confirm } = await expectPreview((code) =>
        remove('transaction', ref, code),
      );
      expect(preview).toMatchObject({
        linked_record: {
          before: { total_saved: 500 },
          after: { total_saved: 500 },
        },
        effects: [
          'Não dá para lançar de novo: a retirada só é gravada ao arquivar a meta.',
        ],
        account_balances: [{ before: 5000, after: 4500 }],
      });
      await confirm();
      expect(await getBalance()).toBe(4500);
    });

    it('shows the balance of a person, and when a return no longer fits', async () => {
      await createBorrower(50);
      const loan = await lend();
      const back = await lend({ kind: 'RETURN', value: 120 });

      const { preview, confirm } = await expectPreview((code) =>
        remove('transaction', loan, code),
      );
      expect(preview).toMatchObject({
        linked_record: {
          name: 'João',
          before: { owes: 30 },
          after: { owes: 0, overpaid: 70 },
        },
        effects: ['Dá para lançar de novo com add_borrower_movement.'],
      });
      await confirm();

      const { preview: next } = await expectPreview((code) =>
        remove('transaction', back, code),
      );
      expect(next).toMatchObject({
        linked_record: { before: { overpaid: 70 }, after: { owes: 50 } },
        effects: [
          'Não dá para lançar de novo: a devolução passaria do que a pessoa deve.',
        ],
      });
    });
  });

  describe('changing a linked transaction', () => {
    it('shows the new balance of the invoice before a new value, and takes a new name at once', async () => {
      await createCard();
      await buy();
      const ref = await payInvoice();

      const { preview, confirm } = await expectPreview((code) =>
        edit(ref, { value: 150, ...code }),
      );
      expect(preview).toMatchObject({
        before: { value: 200 },
        after: { value: 150 },
        linked_record: {
          name: 'Roxinho',
          changed_invoices: [
            {
              month: '2026-03',
              before: { status: 'PAID', amount_still_owed: 0 },
              after: { status: 'OVERDUE', amount_still_owed: 50 },
            },
          ],
        },
        account_balances: [{ before: 4800, after: 4850 }],
      });
      await expect(confirm()).resolves.toMatchObject({
        status: 'done',
        before: { value: 200 },
        after: { value: 150, linked_to: 'fatura de cartão' },
      });
      expect(await getInvoice('2026-03')).toMatchObject({
        amount_still_owed: 50,
      });

      // The same code again changes nothing: the value is already that one.
      await expect(expectUnchanged(confirm)).resolves.toMatchObject({
        status: 'done',
      });
      await expect(
        edit(ref, { name: 'Fatura de março', category: 'Lazer' }),
      ).resolves.toMatchObject({
        status: 'done',
        after: { name: 'Fatura de março', value: 150 },
      });
    });

    it('writes nothing of a new name sent with a new value before the confirmation', async () => {
      await createDebt();
      const ref = await payDebt();

      const { preview, confirm } = await expectPreview((code) =>
        edit(ref, { name: 'Carro, março', value: 1250, ...code }),
      );
      expect(preview).toMatchObject({
        before: { value: 1200 },
        after: { name: 'Carro, março', value: 1250 },
        linked_record: { reopened_installments: [] },
        effects: [
          'As parcelas que este pagamento quita continuam quitadas, qualquer que seja o valor: 1.',
        ],
        account_balances: [{ before: 3800, after: 3750 }],
      });
      await confirm();

      const { transactions, debts } = await readAll();
      expect(transactions).toMatchObject([
        { name: 'Carro, março', value: 1250 },
      ]);
      expect(debts[0].installments[0].paymentTransactionId).toBe(idOf(ref));
    });

    it('shows both accounts when the money came from another one', async () => {
      const inter = await createAccount('Inter');
      await createCard();
      await buy();
      const ref = await payInvoice();

      const { preview, confirm } = await expectPreview((code) =>
        edit(ref, { account: inter, ...code }),
      );
      expect(preview.linked_record.changed_invoices).toEqual([]);
      expect(preview.effects).toEqual([
        'O registro ligado continua como está: só muda a conta.',
      ]);
      expect(preview.account_balances).toHaveLength(2);
      expect(preview.account_balances).toEqual(
        expect.arrayContaining([
          { account: 'Nubank', before: 4800, after: 5000 },
          { account: 'Inter', before: 5000, after: 4800 },
        ]),
      );

      await confirm();
      expect(await getBalance()).toBe(5000);
      expect(await getBalance('Inter')).toBe(4800);
    });

    it('says what becomes wrong when the type changes', async () => {
      await createCard();
      await buy();
      const payment = await payInvoice();
      await createDebt({ entry_account: nubank, entry_value: 3000 });
      const installment = await payDebt();
      const { debt } = await call('get_debts', { debt: 'Carro' });
      await createGoal();
      const contribution = await contribute();
      await createBorrower();
      const loan = await lend();

      const invoice = await expectPreview((code) =>
        edit(payment, { type: 'INCOME', category: 'Reembolso', ...code }),
      );
      expect(invoice.preview).toMatchObject({
        linked_record: {
          changed_invoices: [
            { before: { status: 'PAID' }, after: { amount_still_owed: 200 } },
          ],
        },
        effects: [expect.stringContaining('deixa de abater a fatura')],
      });
      await invoice.confirm();
      expect(await getInvoice('2026-03')).toMatchObject({
        amount_still_owed: 200,
      });

      const paid = await expectPreview((code) =>
        edit(installment, { type: 'INCOME', category: 'Reembolso', ...code }),
      );
      expect(paid.preview.effects).toEqual([
        expect.stringContaining('continuam quitadas sem que dinheiro'),
      ]);
      const entry = await expectPreview((code) =>
        edit(debt.entry.ref, { type: 'EXPENSE', category: 'Lazer', ...code }),
      );
      expect(entry.preview.effects).toEqual([
        expect.stringContaining('passa a sair da conta'),
      ]);
      const saved = await expectPreview((code) =>
        edit(contribution, { type: 'INCOME', ...code }),
      );
      expect(saved.preview).toMatchObject({
        linked_record: {
          before: { total_saved: 500 },
          after: { total_saved: 0 },
        },
        effects: [expect.stringContaining('vira uma retirada')],
      });

      // The name of the category exists for both types: it follows the link.
      const returned = await expectPreview((code) =>
        edit(loan, { type: 'INCOME', ...code }),
      );
      expect(returned.preview).toMatchObject({
        after: { type: 'INCOME', category: 'Empréstimos' },
        linked_record: {
          before: { owes: 100 },
          after: { owes: 0, overpaid: 100 },
        },
        effects: [expect.stringContaining('vira uma devolução')],
      });
      await returned.confirm();
      const { transactions, categories } = await readAll();
      const row = transactions.find(({ id }) => id === idOf(loan));
      expect(categories.find(({ id }) => id === row.categoryId)).toMatchObject({
        type: 'INCOME',
        key: 'loans',
      });
    });

    it('asks for a category when the link has none for the new type', async () => {
      await createCard();
      await buy();
      const ref = await payInvoice();

      await expect(
        expectUnchanged(() => edit(ref, { type: 'INCOME' })),
      ).resolves.toMatchObject({
        status: 'needs_choice',
        choices: [{ field: 'category' }],
      });
    });

    it('confirms a new day only for a contribution, the one that counts by the day', async () => {
      const goal = await createGoal();
      const ref = await contribute();
      await createDebt();
      const installment = await payDebt();

      await expect(
        edit(installment, { date: '2026-03-11' }),
      ).resolves.toMatchObject({
        status: 'done',
        after: { date: '2026-03-11' },
      });

      const { preview, confirm } = await expectPreview((code) =>
        edit(ref, { date: '2026-02-27', ...code }),
      );
      expect(preview).toMatchObject({
        after: { date: '2026-02-27' },
        linked_record: {
          before: { pending_months: [] },
          after: { pending_months: ['2026-03'] },
        },
        account_balances: [],
      });
      await confirm();

      await archiveGoal(goal);
      const { goal: archived } = await call('get_goals', { goal });
      const withdrawal = archived.history.items.find(
        ({ kind }) => kind === 'WITHDRAWAL',
      );
      await expect(
        edit(withdrawal.ref, { date: '2026-03-17' }),
      ).resolves.toMatchObject({ status: 'done' });
    });

    it('shows the money an archived goal returned before a new value', async () => {
      const goal = await createGoal();
      const ref = await contribute(500);
      await archiveGoal(goal);

      const { preview, confirm } = await expectPreview((code) =>
        edit(ref, { value: 800, ...code }),
      );
      expect(preview).toMatchObject({
        linked_record: {
          before: { total_saved: 500 },
          after: {
            total_saved: 800,
            returned_to_accounts: [{ account: 'Nubank', value: 500 }],
          },
        },
        effects: [expect.stringContaining('Essa receita não muda')],
        account_balances: [{ before: 5000, after: 4700 }],
      });
      await confirm();
      expect(await getBalance()).toBe(4700);
    });
  });

  describe('deleting a category', () => {
    it('asks for the destination of a group, and shows the subcategories and limits that go', async () => {
      const pets = await createCategory({ type: 'EXPENSE' });
      await createCategory({ name: 'Ração', parent: 'Pets' });
      await createCategory({ name: 'Banho', parent: 'Pets' });
      await setLimit({ category: 'Pets', amount: 300 });
      await setLimit({ category: 'Pets', amount: 500, month: '2026-04' });
      await setLimit({ category: 'Pets', amount: 400, month: '2026-03' });
      await setLimit({ category: 'Ração', amount: 200 });
      const ref = await spend({ name: 'Ração do Rex', category: 'Ração' });

      const question = await expectUnchanged(() => remove('category', 'Pets'));
      expect(question).toMatchObject({
        status: 'needs_choice',
        choices: [{ field: 'destination_category' }],
      });
      const names = question.choices[0].candidates.map(({ name }) => name);
      expect(names).toContain('Alimentação > Supermercado');
      for (const name of ['Pets', 'Pets > Ração', 'Dívidas', 'Salário']) {
        expect(names).not.toContain(name);
      }
      for (const [destination_category, reason] of [
        ['Pets', 'faz parte do que vai ser excluído'],
        ['Ração', 'faz parte do que vai ser excluído'],
        ['Dívidas', 'é do sistema'],
      ]) {
        await expectRefused(
          () => remove('category', 'Pets', { destination_category }),
          `"${destination_category}" (categoria) ${reason}`,
        );
      }

      const { preview, confirm } = await expectPreview((code) =>
        remove('category', 'Pets', {
          destination_category: 'Alimentação',
          ...code,
        }),
      );
      expect(preview).toEqual({
        record: expect.objectContaining({ ref: pets, name: 'Pets' }),
        items_move_to: 'Alimentação',
        moved_items: {
          transactions: 1,
          card_purchases: 0,
          recurring_charges: 0,
          wishlist_items: 0,
        },
        deleted_subcategories: ['Banho', 'Ração'],
        deleted_limits: [
          {
            category: 'Pets',
            amount: 300,
            months: [
              { month: '2026-03', amount: 400 },
              { month: '2026-04', amount: 500 },
            ],
          },
          { category: 'Pets > Ração', amount: 200, months: [] },
        ],
      });

      await expect(confirm()).resolves.toMatchObject({
        status: 'done',
        deleted: { ref: pets },
      });
      const { categories, transactions } = await readAll();
      expect(categories.filter(({ key }) => !key)).toEqual([]);
      expect(categories.filter(({ budget }) => budget)).toEqual([]);
      const row = transactions.find(({ id }) => id === idOf(ref));
      expect(categories.find(({ id }) => id === row.categoryId).key).toBe(
        categories.find(({ key }) => key === 'food').key,
      );
    });

    it('moves the items of a subcategory to its group, and nowhere else', async () => {
      await createCategory({ name: 'Feira', parent: 'Alimentação' });

      await expectRefused(
        () =>
          remove('category', 'Feira', { destination_category: 'Transporte' }),
        'vão sempre para o grupo dela',
      );
      const { preview, confirm } = await expectPreview((code) =>
        remove('category', 'Feira', code),
      );
      expect(preview).toMatchObject({
        items_move_to: 'Alimentação',
        deleted_subcategories: [],
        deleted_limits: [],
      });
      await confirm();
      expect((await readAll()).categories.filter(({ key }) => !key)).toEqual(
        [],
      );
    });

    it('says how many items of each kind move, and asks again when another comes in', async () => {
      await createCategory({ type: 'EXPENSE' });
      await createCategory({ name: 'Ração', parent: 'Pets' });
      const card = await createCard();
      for (const category of ['Pets', 'Ração', 'Ração', 'Ração']) {
        await spend({ category });
      }
      for (const category of ['Pets', 'Pets', 'Ração']) {
        await buy({ category });
      }
      for (const description of ['Plano do Rex', 'Banho mensal']) {
        await call('save_recurring_charge', {
          action: 'create',
          card,
          description,
          value: 39.9,
          category: 'Ração',
          first_charge_date: '2026-03-20',
        });
      }
      await createItem({ category: 'Pets' });
      // These are of another category, and stay where they are.
      await spend({ category: 'Lazer' });
      await buy({ category: 'Lazer' });
      const removePets = (input: object = {}) =>
        remove('category', 'Pets', { destination_category: 'Lazer', ...input });

      const { preview, confirmation_code } = await expectUnchanged(() =>
        removePets(),
      );
      expect(preview.moved_items).toEqual({
        transactions: 4,
        card_purchases: 3,
        recurring_charges: 2,
        wishlist_items: 1,
      });

      await createItem({ name: 'Coleira', category: 'Ração' });
      const again = await expectUnchanged(() =>
        removePets({ confirmation_code }),
      );
      expect(again).toMatchObject({
        status: 'needs_confirmation',
        preview: { moved_items: { transactions: 4, wishlist_items: 2 } },
      });

      const reply = await removePets({
        confirmation_code: again.confirmation_code,
      });
      expect(reply).toMatchObject({
        status: 'done',
        moved_items: again.preview.moved_items,
      });
      const { categories, transactions, cards, items } = await readAll();
      const { id } = categories.find(({ key }) => key === 'leisure');
      const countMoved = (rows: { categoryId: string }[]) =>
        rows.filter(({ categoryId }) => categoryId === id).length;
      expect(countMoved(transactions)).toBe(5);
      expect(countMoved(cards[0].purchases)).toBe(4);
      expect(countMoved(cards[0].recurringCharges)).toBe(2);
      expect(countMoved(items)).toBe(2);
    });

    it('counts the charges that fell due since the last read', async () => {
      await createCategory({ type: 'EXPENSE' });
      await call('save_recurring_charge', {
        action: 'create',
        card: await createCard(),
        description: 'Plano do Rex',
        value: 39.9,
        category: 'Pets',
        first_charge_date: '2026-03-20',
      });
      setNow('2026-05-21T15:00:00.000Z');

      const { preview } = await remove('category', 'Pets', {
        destination_category: 'Lazer',
      });

      expect(preview.moved_items).toMatchObject({
        card_purchases: 3,
        recurring_charges: 1,
      });
    });

    it('refuses a default category before asking for a destination', async () => {
      await expectRefused(
        () => remove('category', 'Alimentação'),
        'categoria padrão',
      );
    });
  });

  describe('deleting a limit', () => {
    it('shows that the limits of the months go with the general one', async () => {
      await setLimit({ category: 'Lazer', amount: 300 });
      await setLimit({ category: 'Lazer', amount: 500, month: '2026-12' });
      await setLimit({ category: 'Alimentação', amount: 900 });

      const { preview, confirm } = await expectPreview((code) =>
        remove('category_budget', 'Lazer', code),
      );
      expect(preview).toEqual({
        record: { category: 'Lazer', amount: 300 },
        deleted_month_limits: [{ month: '2026-12', amount: 500 }],
      });
      await confirm();

      const { categories } = await readAll();
      expect(
        categories.filter(({ budget }) => budget).map(({ key }) => key),
      ).toEqual(['food']);
    });

    it('deletes the limit of one month on the first call', async () => {
      await setLimit({ category: 'Lazer', amount: 300 });
      await setLimit({ category: 'Lazer', amount: 500, month: '2026-12' });
      await setLimit({ category: 'Lazer', amount: 200, month: '2026-04' });

      await expect(
        remove('category_month_budget', 'Lazer', { month: '2026-12' }),
      ).resolves.toMatchObject({
        status: 'done',
        deleted: { category: 'Lazer', month: '2026-12', amount: 500 },
      });
      const { categories } = await readAll();
      expect(categories.find(({ budget }) => budget).budget).toMatchObject({
        amount: 300,
        months: [{ amount: 200 }],
      });
    });

    it('says that there is no limit to delete', async () => {
      await expectRefused(
        () => remove('category_budget', 'Lazer'),
        'Lazer não tem limite',
      );
      await expectRefused(
        () => remove('category_month_budget', 'Lazer', { month: '2026-12' }),
        'Lazer não tem limite',
      );
      await setLimit({ category: 'Lazer', amount: 300 });
      await expectRefused(
        () => remove('category_month_budget', 'Lazer', { month: '2026-12' }),
        '2026-12',
      );
      await expectRefused(
        () => remove('category_month_budget', 'Lazer'),
        'month',
      );
      // A month sent for the general limit would erase much more than asked.
      await expectRefused(
        () => remove('category_budget', 'Lazer', { month: '2026-12' }),
        'category_month_budget',
      );
    });
  });

  describe('deleting a card', () => {
    it('shows the subscriptions that go, and does not charge them', async () => {
      const card = await createCard();
      await call('save_recurring_charge', {
        action: 'create',
        card,
        description: 'Netflix',
        value: 39.9,
        category: 'Streaming',
        first_charge_date: '2026-03-20',
      });
      // The charge is due, and the card would no longer be empty after it.
      setNow('2026-03-25T15:00:00.000Z');

      const { preview, confirm } = await expectPreview((code) =>
        remove('card', 'Roxinho', code),
      );
      expect(preview).toEqual({
        record: {
          ref: card,
          name: 'Roxinho',
          limit: 9000,
          closing_day: 28,
          due_day: 5,
          color: '#868E96',
        },
        deleted_recurring_charges: [
          expect.objectContaining({ description: 'Netflix', value: 39.9 }),
        ],
      });
      await confirm();
      expect((await readAll()).cards).toEqual([]);
    });

    it('refuses a card with a purchase before any preview', async () => {
      await createCard();
      await buy();
      await expectRefused(() => remove('card', 'Roxinho'), 'archived');
    });
  });

  describe('deleting a card purchase', () => {
    it('deletes at once what is only in the open invoice', async () => {
      await createCard();
      const ref = await buy({ date: '2026-03-10', installments_count: 2 });

      await expect(remove('card_purchase', ref)).resolves.toMatchObject({
        status: 'done',
        deleted: { ref, description: 'Tênis', total_value: 200 },
        changed_invoices: [
          { month: '2026-04', after: { amount_still_owed: 0 } },
          { month: '2026-05', after: { amount_still_owed: 0 } },
        ],
      });
      expect((await readAll()).cards[0].purchases).toEqual([]);
    });

    it('shows the invoices before it deletes from a closed or paid one', async () => {
      await createCard();
      const ref = await buy({ installments_count: 2 });
      await payInvoice({ value: 100 });

      const { preview, confirm } = await expectPreview((code) =>
        remove('card_purchase', ref, code),
      );
      expect(preview).toMatchObject({
        record: { ref, total_value: 200, installments_count: 2 },
        changed_invoices: [
          {
            month: '2026-03',
            before: { status: 'PAID', amount_still_owed: 0 },
            after: { credit_to_next_invoice: 100 },
          },
          {
            month: '2026-04',
            before: { amount_still_owed: 100 },
            after: { credit_to_next_invoice: 100 },
          },
        ],
      });
      await confirm();
      expect((await readAll()).cards[0].purchases).toEqual([]);
      expect(await getInvoice('2026-04')).toMatchObject({
        amount_still_owed: 0,
        credit_to_next_invoice: 100,
      });
    });

    it('says that a subscription goes on only while it does, and refuses an archived card', async () => {
      const card = await createCard();
      const { purchases_already_recorded } = await call(
        'save_recurring_charge',
        {
          action: 'create',
          card,
          description: 'Netflix',
          value: 39.9,
          category: 'Streaming',
          first_charge_date: '2026-02-10',
        },
      );
      const [february, march] = purchases_already_recorded
        .sort((a, b) => a.date.localeCompare(b.date))
        .map(({ ref }) => ref);
      await expect(remove('card_purchase', march)).resolves.toMatchObject({
        status: 'done',
        message: expect.stringContaining('cancel_recurring_charge'),
      });

      const netflix = { recurring_charge: 'Netflix' };
      const { confirmation_code } = await call(
        'cancel_recurring_charge',
        netflix,
      );
      await call('cancel_recurring_charge', { ...netflix, confirmation_code });
      const { preview, confirm } = await expectPreview((code) =>
        remove('card_purchase', february, code),
      );
      expect(preview).not.toHaveProperty('note');
      await expect(confirm()).resolves.toMatchObject({
        status: 'done',
        message: 'Registro excluído.',
      });

      const tenis = await buy();
      await payInvoice();
      await site('post', `/cards/${idOf(card)}/archive`);
      await expectRefused(
        () => remove('card_purchase', tenis),
        'Archived cards',
      );
    });
  });

  describe('deleting a goal, a debt or a person', () => {
    it('shows the goal and its marks, and refuses one with money or archived', async () => {
      const goal = await createGoal();
      await call('resolve_goal_reminder', {
        goal,
        action: 'SKIP',
        month: '2026-03',
      });

      const { preview, confirm } = await expectPreview((code) =>
        remove('goal', 'Viagem', code),
      );
      expect(preview).toEqual({
        record: expect.objectContaining({
          ref: goal,
          target_amount: 10000,
          monthly_contribution: 500,
        }),
        deleted_skipped_months: ['2026-03'],
      });
      await confirm();
      expect((await readAll()).goals).toEqual([]);

      const other = await createGoal();
      await contribute();
      await expectRefused(() => remove('goal', 'Viagem'), 'archived');
      await archiveGoal(other);
      await expectRefused(() => remove('goal', 'Viagem'), 'está arquivada');
    });

    it('shows the debt, and refuses one with a payment or a loan entry', async () => {
      const debt = await createDebt();

      const { preview, confirm } = await expectPreview((code) =>
        remove('debt', 'Carro', code),
      );
      expect(preview).toEqual({
        record: expect.objectContaining({
          ref: debt.ref,
          installments_count: 3,
          remaining_value: 3600,
          due_day: 10,
        }),
      });
      await confirm();
      expect((await readAll()).debts).toEqual([]);

      await createDebt();
      await payDebt();
      await expectRefused(() => remove('debt', 'Carro'), 'payments');
      await createDebt({
        name: 'Moto',
        entry_account: nubank,
        entry_value: 900,
      });
      await expectRefused(() => remove('debt', 'Moto'), 'loan entry');
    });

    it('shows what a person already owed, and refuses one with a movement', async () => {
      const joao = await createBorrower(200);

      const { preview, confirm } = await expectPreview((code) =>
        remove('borrower', 'João', code),
      );
      expect(preview).toEqual({
        record: { ref: joao, name: 'João', owes: 200, opening_balance: 200 },
      });
      await confirm();
      expect((await readAll()).borrowers).toEqual([]);

      await createBorrower();
      await lend();
      await expectRefused(() => remove('borrower', 'João'), 'movements');
    });
  });

  describe('deleting from the wishlist', () => {
    it('deletes an empty list at once, and shows the items of the others', async () => {
      await createList('Vazia');
      await expect(remove('wishlist', 'Vazia')).resolves.toMatchObject({
        status: 'done',
        deleted: { name: 'Vazia' },
      });

      const house = await createList();
      const sofa = await createItem({ name: 'Sofá', wishlist: house });
      const chair = await createItem({ name: 'Cadeira', wishlist: house });
      await createItem();
      await call('set_wishlist_item_status', {
        item: chair,
        action: 'give_up',
      });

      const { preview, confirm } = await expectPreview((code) =>
        remove('wishlist', 'Casa nova', code),
      );
      expect(preview).toEqual({
        record: { ref: house, name: 'Casa nova' },
        items_that_move_to_geral: [
          { ref: chair, name: 'Cadeira', status: 'GAVE_UP' },
          { ref: sofa, name: 'Sofá', status: 'ACTIVE' },
        ],
      });
      await confirm();

      const { wishlists, items } = await readAll();
      expect(wishlists).toMatchObject([{ key: 'general' }]);
      expect(items.map(({ wishlistId }) => wishlistId)).toEqual(
        Array(3).fill(wishlists[0].id),
      );

      await expectRefused(() => remove('wishlist', 'Geral'), 'lista padrão');
    });

    it('shows the prices that go with an item, and says that its expense is not deleted', async () => {
      const bare = await createItem({ name: 'Cadeira' });
      await expect(remove('wishlist_item', 'Cadeira')).resolves.toMatchObject({
        status: 'done',
        message: 'Registro excluído.',
        deleted: { ref: bare, name: 'Cadeira' },
      });

      const ref = await createItem({ category: 'Eletrônicos' });
      await createLink({ price: 380 });
      const purchase = { item: 'Fone', value: 380, account: nubank };
      const { confirmation_code } = await call(
        'purchase_wishlist_item',
        purchase,
      );
      await call('purchase_wishlist_item', { ...purchase, confirmation_code });

      const { preview, confirm } = await expectPreview((code) =>
        remove('wishlist_item', 'Fone', code),
      );
      expect(preview).toMatchObject({
        record: {
          ref,
          status: 'PURCHASED',
          links: [
            {
              store_name: 'Amazon',
              prices: [{ value: 380, date: '2026-03-18' }],
            },
          ],
        },
        note: expect.stringContaining(
          'Excluir o item não apaga a despesa desta compra.',
        ),
      });
      await expect(confirm()).resolves.toMatchObject({
        status: 'done',
        message: expect.stringContaining(
          'Excluir o item não apaga a despesa desta compra.',
        ),
      });
      const { items, transactions } = await readAll();
      expect(items).toEqual([]);
      expect(transactions).toMatchObject([{ name: 'Fone', value: 380 }]);
    });

    it('confirms a link with prices, and deletes at once a price or a link without any', async () => {
      await createItem();
      const amazon = await createLink({ price: 380 });
      const kabum = await createLink({
        url: 'https://www.kabum.com.br/fone',
        store_name: 'Kabum',
        price: 350,
      });

      const { preview, confirm } = await expectPreview((code) =>
        remove('wishlist_link', amazon.ref, code),
      );
      expect(preview).toMatchObject({
        record: {
          item: 'Fone',
          ref: amazon.ref,
          store_name: 'Amazon',
          prices: [{ value: 380 }],
        },
      });
      await confirm();

      await expect(
        remove('wishlist_price', kabum.current_price.ref),
      ).resolves.toMatchObject({
        status: 'done',
        deleted: { item: 'Fone', store_name: 'Kabum', value: 350 },
      });
      await expect(remove('wishlist_link', kabum.ref)).resolves.toMatchObject({
        status: 'done',
        deleted: { ref: kabum.ref, prices: [] },
      });
      expect((await readAll()).items).toMatchObject([
        { name: 'Fone', links: [] },
      ]);
    });
  });

  describe('every kind of record', () => {
    /** One record of each kind that Ana could delete, as delete_record takes it. */
    const createOfEachKind = async () => {
      const inter = await createAccount('Inter');
      const transaction = await spend();
      const category = await createCategory({ type: 'EXPENSE' });
      await setLimit({ category: 'Lazer', amount: 300 });
      await setLimit({ category: 'Lazer', amount: 500, month: '2026-12' });
      const { id: leisure } = await prisma.category.findFirst({
        where: { user: { email: ana.email }, key: 'leisure', type: 'EXPENSE' },
      });
      await createCard();
      const purchase = await buy({ date: '2026-03-10' });
      const empty = await createCard('Vazio');
      const goal = await createGoal();
      const debt = await createDebt();
      const borrower = await createBorrower();
      const wishlist = await createList();
      const item = await createItem();
      const link = await createLink({ price: 380 });

      return [
        ['account', inter],
        ['transaction', transaction],
        ['category', category, { destination_category: 'Alimentação' }],
        ['category_budget', `category:${leisure}`],
        ['category_month_budget', `category:${leisure}`, { month: '2026-12' }],
        ['card', empty],
        ['card_purchase', purchase],
        ['goal', goal],
        ['debt', debt.ref],
        ['borrower', borrower],
        ['wishlist', wishlist],
        ['wishlist_item', item],
        ['wishlist_link', link.ref],
        ['wishlist_price', link.current_price.ref],
      ] as [string, string, object?][];
    };

    it('stays out of reach of another person, with a code or without', async () => {
      const records = await createOfEachKind();
      expect(records).toHaveLength(14);
      const bia = await createUser(app, 'Bia');
      await createAccount('Nubank', bia);
      const before = await readAll(bia);

      for (const [record_type, record, input] of records) {
        // The code that serves Ana does not serve Bia.
        const confirmation_code =
          record_type === 'account'
            ? (await remove(record_type, record)).confirmation_code
            : undefined;
        const reply = await expectUnchanged(() =>
          call(
            'delete_record',
            {
              record_type,
              record,
              ...input,
              ...(confirmation_code && { confirmation_code }),
            },
            bia,
          ),
        );
        expect([record_type, reply.status]).toEqual([
          record_type,
          expect.stringMatching(/^(refused|needs_choice)$/),
        ]);
      }
      expect(await readAll(bia)).toEqual(before);
    });

    it('survives a reference that is missing, malformed or of another kind, and so do the limits of another person', async () => {
      const bia = await createUser(app, 'Bia');
      const limit = { category: 'Lazer', amount: 100 };
      await call('set_category_budget', limit, bia);
      await call('set_category_budget', { ...limit, month: '2026-12' }, bia);
      const before = await readAll(bia);
      const records = await createOfEachKind();

      for (const [record_type, record, input] of records) {
        const [kind] = record.split(':');
        for (const wrong of [
          undefined,
          null,
          '',
          ' ',
          'undefined',
          `${kind}:`,
          `${kind}:undefined`,
          `${kind}:123`,
          `${kind}:00000000-0000-4000-8000-000000000000`,
          'recurring_charge:00000000-0000-4000-8000-000000000000',
          ['x'],
        ]) {
          const reply = await expectUnchanged(() =>
            call('delete_record', { record_type, record: wrong, ...input }),
          );
          expect([record_type, wrong, reply.status]).toEqual([
            record_type,
            wrong,
            expect.stringMatching(/^(refused|needs_choice)$/),
          ]);
        }
      }
      for (const record_type of [undefined, 'recurring_charge', 'todos']) {
        await expectRefused(
          () => call('delete_record', { record_type, record: nubank }),
          'record_type',
        );
      }
      await expectRefused(
        () => remove('goal', nubank, { destination_category: 'Lazer' }),
        'destination_category',
      );

      expect(await readAll(bia)).toEqual(before);
    }, 60_000);
  });
});
