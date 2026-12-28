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

describe('MCP tools for accounts, transactions, categories and spending', () => {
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
    user = ana,
  ) => callSite(app, user, method, path, body);

  const createAccount = async (name: string, user = ana) => {
    const { account } = await call(
      'save_bank_account',
      { action: 'create', name, type: 'CHECKING', initial_balance: 1000 },
      user,
    );
    return account.ref as string;
  };
  const spend = (input: object = {}, user = ana) =>
    call(
      'save_transaction',
      {
        action: 'create',
        type: 'EXPENSE',
        name: 'Mercado',
        value: 45,
        account: 'Nubank',
        category: 'Supermercado',
        ...input,
      },
      user,
    );
  const findRows = (user = ana) =>
    prisma.transaction.findMany({
      where: { user: { email: user.email } },
      orderBy: { name: 'asc' },
    });
  const getCategoryId = async (key: string, user = ana) => {
    const { id } = await prisma.category.findFirst({
      where: { key, user: { email: user.email } },
    });
    return id;
  };
  const idOf = (ref: string) => ref.split(':')[1];
  const createCard = (name = 'Roxinho') =>
    site('post', '/cards', {
      name,
      color: '#868E96',
      limit: 9000,
      closingDay: 28,
      dueDay: 5,
    });
  const createDebt = () =>
    site('post', '/debts', {
      name: 'Carro',
      installmentValue: 350,
      installmentsCount: 10,
      dueDay: 20,
      nextInstallment: 1,
      nextInstallmentMonth: '2026-03',
    });

  beforeAll(async () => {
    app = await startApp();
    prisma = app.get(PrismaService);
  });

  beforeEach(async () => {
    // A Wednesday. The week goes from Sunday, March 15, to Saturday, March 21.
    setNow('2026-03-18T15:00:00.000Z');
    ana = await createUser(app, 'Ana');
    nubank = await createAccount('Nubank');
  });

  afterEach(() => jest.useRealTimers());
  afterAll(() => stopApp(app));

  describe('bank accounts', () => {
    it('lists the balances, with the total', async () => {
      await call('save_bank_account', {
        action: 'create',
        name: 'Carteira',
        type: 'CASH',
        initial_balance: 20.1,
      });
      await spend({ value: 45.2 });

      await expect(call('list_bank_accounts')).resolves.toEqual({
        status: 'done',
        total_balance: 974.9,
        accounts: [
          expect.objectContaining({ name: 'Carteira', current_balance: 20.1 }),
          {
            ref: nubank,
            name: 'Nubank',
            type: 'CHECKING',
            color: '#868E96',
            initial_balance: 1000,
            current_balance: 954.8,
          },
        ],
      });
    });

    it('changes only the field sent and answers before and after', async () => {
      const reply = await call('save_bank_account', {
        action: 'edit',
        record_to_edit: 'nubank',
        name: 'Nubank PJ',
      });

      expect(reply).toMatchObject({
        status: 'done',
        before: { ref: nubank, name: 'Nubank' },
        after: { ref: nubank, name: 'Nubank PJ' },
      });
      expect({ ...reply.after, name: 'Nubank' }).toEqual(reply.before);
    });

    it('returns the account that already has the name, to a new one and to a renamed one', async () => {
      await createAccount('Inter');
      const expected = {
        status: 'needs_choice',
        choices: [{ field: 'record_to_edit', candidates: [{ ref: nubank }] }],
      };

      await expect(
        call('save_bank_account', {
          action: 'create',
          name: ' NUBANK ',
          type: 'CASH',
          initial_balance: 0,
        }),
      ).resolves.toMatchObject(expected);
      await expect(
        call('save_bank_account', {
          action: 'edit',
          record_to_edit: 'Inter',
          name: 'nubank',
        }),
      ).resolves.toMatchObject(expected);
      expect((await call('list_bank_accounts')).accounts).toHaveLength(2);
    });

    it('lists every field that is missing on a new account', async () => {
      await expect(
        call('save_bank_account', { action: 'create' }),
      ).resolves.toEqual({
        status: 'refused',
        message:
          'Nada foi feito. Campos que faltam: name, type, initial_balance.',
      });
    });
  });

  describe('save_transaction', () => {
    it('corrects the same expense from 45 to 54', async () => {
      const { transaction } = await spend();
      expect(transaction).toEqual({
        ref: expect.stringMatching(/^transaction:/),
        type: 'EXPENSE',
        name: 'Mercado',
        value: 45,
        date: '2026-03-18',
        account: 'Nubank',
        category: 'Alimentação > Supermercado',
      });

      const reply = await call('save_transaction', {
        action: 'edit',
        record_to_edit: transaction.ref,
        value: 54,
      });

      expect(reply).toMatchObject({
        status: 'done',
        before: transaction,
        after: { ...transaction, value: 54 },
      });
      expect(await findRows()).toMatchObject([
        { id: idOf(transaction.ref), value: 54 },
      ]);
    });

    it('refuses an action that does not match the record to edit', async () => {
      const { transaction } = await spend();
      const before = await findRows();

      for (const input of [
        { action: 'create', record_to_edit: transaction.ref, value: 54 },
        { action: 'edit', value: 54 },
        { action: 'edit', record_to_edit: transaction.ref },
        // Nothing here can be cleared.
        { action: 'edit', record_to_edit: transaction.ref, category: null },
      ]) {
        await expect(call('save_transaction', input)).resolves.toMatchObject({
          status: 'refused',
        });
      }
      expect(await findRows()).toEqual(before);
    });

    it('keeps everything else on an edit of the name, even the hour the site saved at 22h', async () => {
      const row = await site('post', '/transactions', {
        name: 'Jantar',
        value: 120.35,
        date: '2026-03-14T01:00:00.000Z',
        type: 'EXPENSE',
        bankAccountId: idOf(nubank),
        categoryId: await getCategoryId('restaurants'),
      });
      const [before] = await findRows();

      const reply = await call('save_transaction', {
        action: 'edit',
        record_to_edit: `transaction:${row.id}`,
        name: 'Jantar de aniversário',
        // The day the site shows: sending it again is not a change.
        date: '2026-03-13',
      });

      expect(reply.after.date).toBe('2026-03-13');
      expect(await findRows()).toEqual([
        { ...before, name: 'Jantar de aniversário' },
      ]);
    });

    it('moves the day, the account and the category when they are sent', async () => {
      await createAccount('Inter');
      const { transaction } = await spend();

      const { after } = await call('save_transaction', {
        action: 'edit',
        record_to_edit: transaction.ref,
        date: '2026-03-01',
        account: 'inter',
        category: 'restaurantes',
      });

      expect(after).toMatchObject({
        name: 'Mercado',
        value: 45,
        date: '2026-03-01',
        account: 'Inter',
        category: 'Alimentação > Restaurantes',
      });
    });

    it('refuses an unknown field, a third decimal place and a day that does not exist', async () => {
      await expect(spend({ valor: 45 })).resolves.toMatchObject({
        status: 'refused',
        message: 'Nada foi feito. Campos que não existem: valor.',
      });
      await expect(spend({ value: 45.123 })).resolves.toMatchObject({
        message: 'Nada foi feito. Campos com valor inválido: value.',
      });
      await expect(spend({ date: '2026-02-31' })).resolves.toMatchObject({
        status: 'refused',
        message: expect.stringContaining('date'),
      });
      expect(await findRows()).toEqual([]);
    });

    it('refuses the category "Dívidas" and names pay_debt', async () => {
      const reply = await spend({ category: 'Dívidas' });

      expect(reply.status).toBe('refused');
      expect(reply.message).toContain('pay_debt');
      expect(await findRows()).toEqual([]);
    });

    it('refuses an income in "Dívidas" and names save_debt, which records the money that came in', async () => {
      const reply = await spend({ type: 'INCOME', category: 'Dívidas' });

      expect(reply.status).toBe('refused');
      expect(reply.message).toContain('save_debt');
      expect(await findRows()).toEqual([]);
    });

    it('refuses a category of the other type', async () => {
      const reply = await spend({ category: 'Salário' });

      expect(reply).toMatchObject({
        status: 'needs_choice',
        choices: [{ field: 'category' }],
      });
      expect(await findRows()).toEqual([]);
    });

    it('sends a name that is only a card to save_card_purchase', async () => {
      const card = await createCard('Inter Black');

      const reply = await spend({ account: 'inter black' });

      expect(reply.status).toBe('refused');
      expect(reply.message).toContain('save_card_purchase');

      await site('post', `/cards/${card.id}/archive`);
      await expect(spend({ account: 'inter black' })).resolves.toMatchObject({
        status: 'refused',
        message: expect.stringContaining('está arquivado'),
      });
      expect(await findRows()).toEqual([]);
    });

    it('asks for the account and the category in one reply', async () => {
      const reply = await call('save_transaction', {
        action: 'create',
        type: 'EXPENSE',
        name: 'Mercado',
        value: 45,
      });

      expect(reply.status).toBe('needs_choice');
      expect(reply.choices.map(({ field }) => field)).toEqual([
        'account',
        'category',
      ]);
      expect(reply.choices[0].candidates).toEqual([
        {
          ref: nubank,
          name: 'Nubank',
          detail: 'conta corrente, saldo de R$ 1000.00',
        },
      ]);
    });

    it('changes the type of an ordinary transaction only with a category of the new type', async () => {
      const { transaction } = await spend();
      const edit = { action: 'edit', record_to_edit: transaction.ref };

      await expect(
        call('save_transaction', { ...edit, type: 'INCOME' }),
      ).resolves.toMatchObject({
        status: 'needs_choice',
        choices: [{ field: 'category' }],
      });
      await expect(
        call('save_transaction', {
          ...edit,
          type: 'INCOME',
          category: 'Reembolso',
        }),
      ).resolves.toMatchObject({
        status: 'done',
        after: { type: 'INCOME', category: 'Outras receitas > Reembolso' },
      });
    });

    it('asks for a category on the first edit of an old transaction without one', async () => {
      const { transaction } = await spend();
      const id = idOf(transaction.ref);
      await prisma.transaction.update({
        where: { id },
        data: { categoryId: null },
      });
      const edit = { action: 'edit', record_to_edit: transaction.ref };

      await expect(
        call('save_transaction', { ...edit, value: 54 }),
      ).resolves.toMatchObject({
        status: 'needs_choice',
        choices: [{ field: 'category' }],
      });
      expect(await findRows()).toMatchObject([{ value: 45, categoryId: null }]);

      await expect(
        call('save_transaction', { ...edit, value: 54, category: 'Presentes' }),
      ).resolves.toMatchObject({
        before: { category: null },
        after: { value: 54, category: 'Doações > Presentes' },
      });
    });

    it('changes the name of a linked transaction at once, but asks before what would change the linked record', async () => {
      const goal = await site('post', '/goals', {
        name: 'Viagem',
        targetAmount: 10000,
        monthlyContribution: 300,
        initialSaved: 0,
        contributionDay: 5,
        startDate: '2026-01-01T12:00:00.000Z',
        endDate: '2026-12-31T12:00:00.000Z',
        bankAccountId: idOf(nubank),
      });
      await site('post', `/goals/${goal.id}/contributions`, {
        value: 300,
        date: '2026-03-18T12:00:00.000Z',
      });
      await createAccount('Inter');
      const [before] = await findRows();
      const edit = {
        action: 'edit',
        record_to_edit: `transaction:${before.id}`,
      };

      for (const [field, value] of Object.entries({
        value: 200,
        account: 'Inter',
        date: '2026-03-01',
      })) {
        const reply = await call('save_transaction', {
          ...edit,
          [field]: value,
        });
        expect([field, reply.status]).toEqual([field, 'needs_confirmation']);
      }
      expect(await findRows()).toEqual([before]);

      await expect(
        call('save_transaction', {
          ...edit,
          name: 'Viagem de julho',
          value: 300,
          account: 'Nubank',
          category: 'Metas',
          date: '2026-03-18',
        }),
      ).resolves.toMatchObject({
        status: 'done',
        after: { name: 'Viagem de julho', linked_to: 'meta' },
      });
      expect(await findRows()).toEqual([
        { ...before, name: 'Viagem de julho' },
      ]);
    });

    it.each([
      [
        'fatura de cartão',
        async (payment: object) => {
          const { id } = await createCard();
          await site('post', `/cards/${id}/invoices/2026-04/payments`, payment);
        },
      ],
      [
        'dívida',
        async (payment: object) => {
          const { id } = await createDebt();
          await site('post', `/debts/${id}/payments`, {
            ...payment,
            installmentNumbers: [1],
          });
        },
      ],
      [
        'pessoa',
        async (payment: object) => {
          const { id } = await site('post', '/borrowers', { name: 'Bruno' });
          await site('post', `/borrowers/${id}/movements`, {
            ...payment,
            kind: 'LEND',
          });
        },
      ],
    ])(
      'asks before it changes the value or the account of what is linked to a "%s"',
      async (link, register) => {
        await register({
          bankAccountId: idOf(nubank),
          value: 350,
          date: '2026-03-17T12:00:00.000Z',
        });
        await createAccount('Inter');
        const [before] = await findRows();
        const edit = {
          action: 'edit',
          record_to_edit: `transaction:${before.id}`,
        };

        for (const [field, value] of Object.entries({
          value: 200,
          account: 'Inter',
        })) {
          const reply = await call('save_transaction', {
            ...edit,
            [field]: value,
          });
          expect([field, reply.status]).toEqual([field, 'needs_confirmation']);
        }
        expect(await findRows()).toEqual([before]);

        // Only a goal counts the day of its transactions.
        await expect(
          call('save_transaction', { ...edit, date: '2026-03-16' }),
        ).resolves.toMatchObject({
          status: 'done',
          after: { date: '2026-03-16', value: 350, linked_to: link },
        });
      },
    );
  });

  describe('list_transactions', () => {
    it('adds up the whole year in one call, however long the list is', async () => {
      const { id: userId } = await prisma.user.findUnique({
        where: { email: ana.email },
      });
      const salary = await getCategoryId('salary');
      await prisma.transaction.createMany({
        data: Array.from({ length: 60 }, (_, index) => ({
          userId,
          bankAccountId: idOf(nubank),
          categoryId: salary,
          name: `Plantão ${index}`,
          value: 100.1,
          type: 'INCOME' as const,
          date: new Date(Date.UTC(2026, index % 12, 10, 12)),
        })),
      });
      await spend();
      const year = { from: '2026-01-01', to: '2026-12-31' };

      const reply = await call('list_transactions', year);

      expect(reply).toMatchObject({
        status: 'done',
        period: { ...year, today: '2026-03-18', today_weekday: 'quarta-feira' },
        total_income: 6006,
        total_expenses: 45,
        total_items: 61,
        next_offset: 50,
      });
      expect(reply.items).toHaveLength(50);

      const last = await call('list_transactions', { ...year, offset: 50 });
      expect(last.next_offset).toBeUndefined();
      expect(last.total_income).toBe(6006);
      const refs = [...reply.items, ...last.items].map(({ ref }) => ref);
      expect(new Set(refs).size).toBe(61);
    });

    it('puts what the site saved at 22h of December 31 in December', async () => {
      await site('post', '/transactions', {
        name: 'Champanhe',
        value: 80,
        date: '2026-01-01T01:00:00.000Z',
        type: 'EXPENSE',
        bankAccountId: idOf(nubank),
        categoryId: await getCategoryId('supermarket'),
      });

      await expect(
        call('list_transactions', { from: '2025-12-01', to: '2025-12-31' }),
      ).resolves.toMatchObject({
        total_expenses: 80,
        items: [{ name: 'Champanhe', date: '2025-12-31' }],
      });
      await expect(
        call('list_transactions', { from: '2026-01-01', to: '2026-01-31' }),
      ).resolves.toMatchObject({ total_expenses: 0, items: [] });

      // The Dashboard, which counts January from 0, and the Categories page.
      const readSite = async (year: number, month: number) => {
        const list = await site(
          'get',
          `/transactions?year=${year}&month=${month - 1}`,
        );
        const summary = await site(
          'get',
          `/categories/summary/${year}-${String(month).padStart(
            2,
            '0',
          )}?type=EXPENSE`,
        );

        return [list.length, summary.items.length, summary.net];
      };
      await expect(readSite(2025, 12)).resolves.toEqual([1, 1, 80]);
      await expect(readSite(2026, 1)).resolves.toEqual([0, 0, 0]);
    });

    it('gives the last one recorded first within a day, with the card purchases too', async () => {
      await createCard();
      const categoryId = await getCategoryId('supermarket');
      const person = await prisma.user.findUnique({
        where: { email: ana.email },
      });
      // The old rows of the site hold the hour, and the migration copied it.
      await prisma.transaction.createMany({
        data: ['2026-03-19T01:00:00.000Z', '2026-03-18T15:00:00.000Z'].map(
          (date, index) => ({
            userId: person.id,
            name: `Antiga ${2 - index}`,
            value: 1,
            date,
            createdAt: date,
            type: 'EXPENSE' as const,
            bankAccountId: idOf(nubank),
            categoryId,
          }),
        ),
      });
      const names = ['Pão', 'Leite', 'Ovos', 'Café', 'Suco'];
      for (const name of names) {
        await spend({ name });
        await call('save_card_purchase', {
          action: 'create',
          kind: 'PURCHASE',
          card: 'Roxinho',
          description: `${name} no cartão`,
          total_value: 10,
          category: 'Supermercado',
        });
      }
      const newest = [...names].reverse();
      const inAccounts = [...newest, 'Antiga 2', 'Antiga 1'];
      const all = [
        ...newest.flatMap((name) => [`${name} no cartão`, name]),
        'Antiga 2',
        'Antiga 1',
      ];
      const getNames = (items: { name?: string; description?: string }[]) =>
        items.map(({ name, description }) => name ?? description);

      const list = await call('list_transactions');
      expect(getNames(list.items)).toEqual(inAccounts);
      const spending = await call('get_spending');
      expect(getNames(spending.items)).toEqual(all);
      const summary = await site(
        'get',
        '/categories/summary/2026-04?type=EXPENSE',
      );
      expect(getNames(summary.items)).toEqual(
        newest.map((name) => `${name} no cartão`),
      );
    });

    it('keeps the Dashboard in the order of recording after an edit', async () => {
      const names = ['Pão', 'Leite', 'Ovos', 'Café', 'Suco'];
      for (const name of names) await spend({ name });
      const [first] = await prisma.transaction.findMany({
        where: { user: { email: ana.email }, name: 'Pão' },
      });
      await call('save_transaction', {
        action: 'edit',
        record_to_edit: `transaction:${first.id}`,
        value: 9,
      });

      const list = await site('get', '/transactions?year=2026&month=2');
      expect(list.map(({ name }) => name)).toEqual(names);
    });

    it('filters by account, type and a piece of the name, in the current month by default', async () => {
      await createAccount('Inter');
      await spend({ name: 'Almoço no Ítalo', value: 30 });
      await spend({ name: 'Almoço no Ítalo', value: 7, account: 'Inter' });
      await spend({ name: 'Almoço de fevereiro', date: '2026-02-28' });
      await spend({ name: 'Farmácia', category: 'Farmácia', value: 9 });
      await spend({ type: 'INCOME', category: 'Reembolso', name: 'Almoço' });

      const reply = await call('list_transactions', {
        search: 'almoco',
        account: 'Nubank',
        type: 'EXPENSE',
      });

      expect(reply).toMatchObject({
        period: { from: '2026-03-01', to: '2026-03-31' },
        total_expenses: 30,
        items: [{ name: 'Almoço no Ítalo', account: 'Nubank' }],
      });
      // There was income: zero would be a lie.
      expect(reply).not.toHaveProperty('total_income');
    });
  });

  describe('categories', () => {
    it('lists them in Portuguese, with a reference only on the ones that can change', async () => {
      const { category } = await call('save_category', {
        action: 'create',
        name: 'Feira',
        parent: 'Alimentação',
      });

      const { expense_categories, income_categories } = await call(
        'list_categories',
      );
      const names = [...expense_categories, ...income_categories].map(
        ({ name }) => name,
      );

      expect(
        expense_categories.find(({ name }) => name === 'Alimentação'),
      ).toEqual({
        name: 'Alimentação',
        subcategories: [
          { name: 'Delivery' },
          { ref: category.ref, name: 'Feira' },
          { name: 'Restaurantes' },
          { name: 'Supermercado' },
        ],
      });
      expect(names).toEqual(
        expect.arrayContaining(['Dívidas', 'Investimentos']),
      );
      expect(names).not.toEqual(expect.arrayContaining(['Metas']));
      expect(names).not.toEqual(expect.arrayContaining(['Fatura de cartão']));
    });

    it('takes "Presentes" in another group, and returns the one the same group has', async () => {
      const create = (parent: string) =>
        call('save_category', { action: 'create', name: 'Presentes', parent });
      await call('save_category', {
        action: 'create',
        name: 'Natal',
        type: 'EXPENSE',
      });

      await expect(create('Natal')).resolves.toMatchObject({
        status: 'done',
        category: { name: 'Presentes', parent: 'Natal', type: 'EXPENSE' },
      });
      await expect(create('Doações')).resolves.toMatchObject({
        status: 'needs_choice',
        choices: [{ candidates: [{ name: 'Doações > Presentes' }] }],
      });
      await expect(
        call('save_category', {
          action: 'create',
          name: 'compras',
          type: 'EXPENSE',
        }),
      ).resolves.toMatchObject({
        status: 'needs_choice',
        choices: [{ candidates: [{ name: 'Compras' }] }],
      });
      await expect(
        call('save_category', {
          action: 'edit',
          record_to_edit: 'Natal',
          name: 'compras',
        }),
      ).resolves.toMatchObject({
        status: 'needs_choice',
        choices: [{ candidates: [{ name: 'Compras' }] }],
      });
    });

    it('takes no subcategory in a system group, and does not offer one', async () => {
      const create = (parent: string) =>
        call('save_category', { action: 'create', name: 'Banco', parent });

      for (const parent of ['Dívidas', 'Metas']) {
        await expect(create(parent)).resolves.toEqual({
          status: 'refused',
          message: `Nada foi feito. "${parent}" (categoria) é do sistema e não aceita subcategorias.`,
        });
      }

      const { choices } = await create('Supermercado');
      const names = choices[0].candidates.map(({ name }) => name);
      expect(names).toContain('Alimentação');
      expect(names).not.toContain('Dívidas');
    });

    it('edits an own group and keeps what was not sent', async () => {
      const { category } = await call('save_category', {
        action: 'create',
        name: 'Casamento',
        type: 'EXPENSE',
        color: '#E64980',
      });

      await expect(
        call('save_category', {
          action: 'edit',
          record_to_edit: 'casamento',
          name: 'Festa',
        }),
      ).resolves.toEqual({
        status: 'done',
        message: 'Categoria corrigida.',
        before: category,
        after: { ...category, name: 'Festa' },
      });
      expect(category).toMatchObject({ color: '#E64980', icon: 'ellipsis' });
    });

    it('refuses what never changes', async () => {
      const own = await call('save_category', {
        action: 'create',
        name: 'Feira',
        parent: 'Alimentação',
      });

      await expect(
        call('save_category', {
          action: 'edit',
          record_to_edit: 'Alimentação',
          name: 'Comida',
        }),
      ).resolves.toMatchObject({
        message: expect.stringContaining('padrão'),
        choices: [{ candidates: [{ name: 'Alimentação > Feira' }] }],
      });
      for (const fields of [
        { parent: 'Lazer' },
        { type: 'INCOME' },
        { color: '#E64980' },
      ]) {
        await expect(
          call('save_category', {
            action: 'edit',
            record_to_edit: own.category.ref,
            ...fields,
          }),
        ).resolves.toMatchObject({ status: 'refused' });
      }
      await expect(
        call('save_category', { action: 'create', name: 'Feira' }),
      ).resolves.toMatchObject({
        status: 'refused',
        message: 'Nada foi feito. Campos que faltam: type.',
      });
    });
  });

  describe('limits', () => {
    it('sets the general limit, then the one of a month, and shows what is left', async () => {
      await spend({ value: 250 });

      await expect(
        call('set_category_budget', { category: 'Alimentação', amount: 600 }),
      ).resolves.toEqual({
        status: 'done',
        message: 'Limite gravado.',
        before: { category: 'Alimentação', month: null, amount: null },
        after: { category: 'Alimentação', month: null, amount: 600 },
      });
      await expect(
        call('set_category_budget', {
          category: 'Alimentação',
          amount: 300,
          month: '2026-03',
        }),
      ).resolves.toMatchObject({
        before: { month: '2026-03', amount: null },
        after: { month: '2026-03', amount: 300 },
      });

      await expect(call('get_category_summary')).resolves.toEqual({
        status: 'done',
        month: '2026-03',
        type: 'EXPENSE',
        rule: expect.any(String),
        total: 250,
        remaining_in_limits: 50,
        categories: [
          {
            category: 'Alimentação',
            total: 250,
            limit: 300,
            limit_only_for_this_month: true,
            remaining: 50,
            limit_status: 'WARNING',
            subcategories: [{ category: 'Supermercado', total: 250 }],
          },
        ],
      });
      await expect(
        call('get_category_summary', { month: '2026-04' }),
      ).resolves.toMatchObject({
        total: 0,
        categories: [
          { limit: 600, limit_only_for_this_month: false, remaining: 600 },
        ],
      });

      for (const [month, replaced] of [
        [undefined, 600],
        ['2026-03', 300],
      ]) {
        await expect(
          call('set_category_budget', {
            category: 'Alimentação',
            amount: 450,
            month,
          }),
        ).resolves.toMatchObject({
          before: { amount: replaced },
          after: { amount: 450 },
        });
      }
    });

    it('refuses the limit of a month on a category without a general one, and says why', async () => {
      const reply = await call('set_category_budget', {
        category: 'Lazer',
        amount: 100,
        month: '2026-03',
      });

      expect(reply.status).toBe('refused');
      expect(reply.message).toContain('limite geral');
      expect(
        await prisma.categoryBudget.count({
          where: { category: { user: { email: ana.email } } },
        }),
      ).toBe(0);
    });

    it('takes a limit on "Dívidas", but on no other system category', async () => {
      await expect(
        call('set_category_budget', { category: 'Dívidas', amount: 100 }),
      ).resolves.toMatchObject({ status: 'done' });
      await expect(
        call('set_category_budget', { category: 'Metas', amount: 100 }),
      ).resolves.toMatchObject({ status: 'refused' });
    });
  });

  describe('get_spending', () => {
    const week = { from: '2026-03-15', to: '2026-03-21' };
    const noon = (day: string) => `${day}T12:00:00.000Z`;

    it('matches the sum made by hand, in a week with every kind of entry', async () => {
      const bankAccountId = idOf(nubank);
      const card = await createCard();

      // Counts: an expense of the account.
      const market = await spend({ value: 45.9, date: '2026-03-16' });
      // Counts: Saturday at 22h on the site, already Sunday in UTC.
      await site('post', '/transactions', {
        name: 'Pizza',
        value: 20,
        date: '2026-03-22T01:00:00.000Z',
        type: 'EXPENSE',
        bankAccountId,
        categoryId: await getCategoryId('restaurants'),
      });
      // Does not count: 22h of the Saturday before, already Sunday in UTC.
      await site('post', '/transactions', {
        name: 'Hambúrguer',
        value: 33,
        date: '2026-03-15T01:00:00.000Z',
        type: 'EXPENSE',
        bankAccountId,
        categoryId: await getCategoryId('restaurants'),
      });
      // Does not count: income.
      await spend({ type: 'INCOME', category: 'Salário', value: 5000 });

      // Counts: an installment of a debt.
      const debt = await createDebt();
      await site('post', `/debts/${debt.id}/payments`, {
        installmentNumbers: [1],
        bankAccountId,
        value: 350,
        date: noon('2026-03-17'),
      });

      // Counts whole: 12x of 100 bought on Tuesday.
      await site('post', `/cards/${card.id}/purchases`, {
        kind: 'PURCHASE',
        description: 'Notebook',
        value: 1200,
        date: noon('2026-03-17'),
        installmentsCount: 12,
        categoryId: await getCategoryId('electronics'),
      });
      // Subtracts: a refund on the card.
      await site('post', `/cards/${card.id}/purchases`, {
        kind: 'REFUND',
        description: 'Estorno da camisa',
        value: 80.1,
        date: noon('2026-03-16'),
        categoryId: await getCategoryId('clothing'),
      });

      // Does not count: an invoice payment.
      await site('post', `/cards/${card.id}/invoices/2026-04/payments`, {
        bankAccountId,
        value: 800,
        date: noon('2026-03-17'),
      });
      // Does not count: a goal contribution.
      const goal = await site('post', '/goals', {
        name: 'Viagem',
        targetAmount: 10000,
        monthlyContribution: 300,
        initialSaved: 0,
        contributionDay: 5,
        startDate: noon('2026-03-01'),
        endDate: noon('2026-12-31'),
        bankAccountId,
      });
      await site('post', `/goals/${goal.id}/contributions`, {
        value: 300,
        date: noon('2026-03-18'),
      });
      // Does not count: a loan to a person.
      const bruno = await site('post', '/borrowers', { name: 'Bruno' });
      await site('post', `/borrowers/${bruno.id}/movements`, {
        kind: 'LEND',
        bankAccountId,
        value: 100,
        date: noon('2026-03-18'),
      });
      // Does not count: "Compras antes do fintrack", dated today.
      await site(
        'put',
        `/cards/${card.id}/invoices/2026-04/opening-adjustment`,
        {
          remaining: 2000,
        },
      );

      // Counts: a subscription charged on Monday that no read turned into a purchase yet.
      const subscribe = async (
        description: string,
        day: string,
        value: number,
      ) =>
        site('post', `/cards/${card.id}/recurring-charges`, {
          description,
          value,
          firstChargeDate: noon(day),
          categoryId: await getCategoryId('streaming'),
        });
      await subscribe('Netflix', '2026-03-16', 55.9);
      // Does not count: it will only be charged on Friday.
      await subscribe('Disney', '2026-03-20', 43.9);
      expect(
        await prisma.cardPurchase.count({
          where: { creditCardId: card.id, description: 'Netflix' },
        }),
      ).toBe(0);
      // The adjustment is there, or its absence from the total would prove nothing.
      expect(
        await prisma.cardPurchase.count({
          where: {
            creditCardId: card.id,
            category: { key: 'pre_fintrack' },
            purchaseDate: new Date(noon('2026-03-18')),
          },
        }),
      ).toBe(1);

      const reply = await call('get_spending', week);

      // 45.90 + 20 + 350 + 1200 - 80.10 + 55.90
      expect(reply).toMatchObject({
        status: 'done',
        period: week,
        total: 1591.7,
        categories: [
          {
            category: 'Compras',
            total: 1119.9,
            subcategories: [
              { category: 'Eletrônicos', total: 1200 },
              { category: 'Roupas', total: -80.1 },
            ],
          },
          { category: 'Dívidas', total: 350 },
          {
            category: 'Alimentação',
            total: 65.9,
            subcategories: [
              { category: 'Supermercado', total: 45.9 },
              { category: 'Restaurantes', total: 20 },
            ],
          },
          {
            category: 'Serviços digitais',
            total: 55.9,
            subcategories: [{ category: 'Streaming', total: 55.9 }],
          },
        ],
        total_items: 6,
      });
      expect(
        reply.items.map(({ description, date, value }) => [
          description,
          date,
          value,
        ]),
      ).toEqual(
        expect.arrayContaining([
          ['Pizza', '2026-03-21', 20],
          ['Notebook', '2026-03-17', 1200],
          ['Netflix', '2026-03-16', 55.9],
          ['Estorno da camisa', '2026-03-16', -80.1],
        ]),
      );
      expect(reply.items).toContainEqual({
        ref: market.transaction.ref,
        date: '2026-03-16',
        description: 'Mercado',
        value: 45.9,
        account: 'Nubank',
        category: 'Alimentação > Supermercado',
      });
      expect(
        reply.items.find(({ description }) => description === 'Notebook'),
      ).toEqual({
        ref: expect.stringMatching(/^card_purchase:/),
        date: '2026-03-17',
        description: 'Notebook',
        value: 1200,
        card: 'Roxinho',
        installments_count: 12,
        category: 'Compras > Eletrônicos',
      });

      // The 12x purchase counts nothing in the week after.
      await expect(
        call('get_spending', { from: '2026-03-22', to: '2026-03-28' }),
      ).resolves.toMatchObject({ total: 0, total_items: 0, items: [] });
    });

    it('is negative in a period with only a refund, under "Sem categoria" without one', async () => {
      const card = await createCard();
      await site('post', `/cards/${card.id}/purchases`, {
        kind: 'REFUND',
        description: 'Estorno',
        value: 80.1,
        date: noon('2026-03-16'),
      });

      await expect(call('get_spending', week)).resolves.toMatchObject({
        total: -80.1,
        categories: [{ category: 'Sem categoria', total: -80.1 }],
        items: [{ value: -80.1, category: null }],
      });
    });

    it('refuses only one day, or a first day after the last', async () => {
      for (const input of [
        { from: '2026-03-15' },
        { to: '2026-03-15' },
        { from: '2026-03-16', to: '2026-03-15' },
      ]) {
        await expect(call('get_spending', input)).resolves.toMatchObject({
          status: 'refused',
        });
      }
    });

    it('answers up to the end of 9998, and refuses the year after with what to send', async () => {
      await spend({ value: 10 });

      for (const tool of ['get_spending', 'list_transactions']) {
        await expect(
          call(tool, { from: '1900-01-01', to: '9998-12-31' }),
        ).resolves.toMatchObject({ status: 'done', total_items: 1 });
        await expect(
          call(tool, { from: '1900-01-01', to: '9999-12-31' }),
        ).resolves.toEqual({
          status: 'refused',
          message:
            'Nada foi feito. O campo to vai até 9998-12-31. Para tudo até hoje, envie 2026-03-18.',
        });
      }
    });

    it('covers the current month when no day is sent, and the total does not depend on the page', async () => {
      await spend({ value: 10 });
      await spend({ value: 20, date: '2026-03-01' });
      await spend({ value: 40, date: '2026-02-28' });

      await expect(call('get_spending', { limit: 1 })).resolves.toMatchObject({
        period: { from: '2026-03-01', to: '2026-03-31' },
        total: 30,
        total_items: 2,
        next_offset: 1,
        items: [{ value: 10 }],
      });
    });
  });

  it("does not show or change another person's records, by name or by reference", async () => {
    const { transaction } = await spend();
    const { category } = await call('save_category', {
      action: 'create',
      name: 'Natal',
      type: 'EXPENSE',
    });
    const before = await findRows();
    const bia = await createUser(app, 'Bia');
    const callAsBia = (name: string, input?: object) => call(name, input, bia);

    expect((await callAsBia('list_bank_accounts')).accounts).toEqual([]);
    expect((await callAsBia('list_transactions')).items).toEqual([]);
    expect((await callAsBia('get_spending')).items).toEqual([]);
    for (const account of ['Nubank', nubank]) {
      await expect(spend({ account }, bia)).resolves.toMatchObject({
        status: 'needs_choice',
        choices: [{ field: 'account', candidates: [] }],
      });
      await expect(
        callAsBia('save_bank_account', {
          action: 'edit',
          record_to_edit: account,
          name: 'Da Bia',
        }),
      ).resolves.toMatchObject({ status: 'needs_choice' });
      await expect(
        callAsBia('list_transactions', { account }),
      ).resolves.toMatchObject({ status: 'needs_choice' });
    }
    await expect(
      callAsBia('save_transaction', {
        action: 'edit',
        record_to_edit: transaction.ref,
        value: 1,
      }),
    ).resolves.toMatchObject({ status: 'refused' });
    await expect(
      callAsBia('set_category_budget', { category: category.ref, amount: 1 }),
    ).resolves.toMatchObject({ status: 'needs_choice' });

    expect(await findRows()).toEqual(before);
    expect(await findRows(bia)).toEqual([]);
    expect((await call('list_bank_accounts')).accounts).toMatchObject([
      { ref: nubank, name: 'Nubank' },
    ]);
  });
});
