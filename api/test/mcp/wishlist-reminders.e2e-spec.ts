import { ConflictException, INestApplication } from '@nestjs/common';
import { CreditCardsRepository } from 'src/database/repositories/credit-cards.repositories';
import { PrismaService } from 'src/database/prisma.service';
import { WishlistService } from 'src/modules/wishlist/wishlist.service';
import {
  callSite,
  callTool,
  createUser,
  postMcp,
  readResult,
  setNow,
  startApp,
  stopApp,
} from './harness';

type User = Awaited<ReturnType<typeof createUser>>;

describe('MCP tools for the wishlist and the reminders', () => {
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

  const idOf = (ref: string) => ref.split(':')[1];
  const noon = (day: string) => `${day}T12:00:00.000Z`;
  const getCategoryId = async (key: string) => {
    const { id } = await prisma.category.findFirst({
      where: { key, type: 'EXPENSE', user: { email: ana.email } },
    });
    return id;
  };
  const createAccount = async (name: string, user = ana) => {
    const { account } = await call(
      'save_bank_account',
      { action: 'create', name, type: 'CHECKING', initial_balance: 5000 },
      user,
    );
    return account.ref as string;
  };
  const createCard = async (name = 'Roxinho') => {
    const { id } = await site('post', '/cards', {
      name,
      color: '#868E96',
      limit: 9000,
      closingDay: 28,
      dueDay: 5,
    });
    return `card:${id}`;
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
  const buyOnCard = async (card: string, body: object = {}) => {
    const { id } = await site('post', `/cards/${idOf(card)}/purchases`, {
      kind: 'PURCHASE',
      description: 'Fone',
      value: 380,
      date: noon('2026-12-20'),
      categoryId: await getCategoryId('electronics'),
      ...body,
    });
    return `card_purchase:${id}`;
  };
  const createItem = async (input: object = {}) => {
    const { item } = await call('save_wishlist_item', {
      action: 'create',
      name: 'Fone',
      category: 'Eletrônicos',
      ...input,
    });
    return item;
  };
  const buy = (input: object = {}) =>
    call('purchase_wishlist_item', {
      item: 'fone',
      value: 380,
      account: 'Nubank',
      ...input,
    });
  /** The whole flow: the preview, and the same call with its code. */
  const confirm = async (input: object = {}) => {
    const { status, confirmation_code } = await buy(input);
    expect(status).toBe('needs_confirmation');
    return buy({ ...input, confirmation_code });
  };

  const findRows = async (user = ana) => {
    const where = { user: { email: user.email } };
    const [items, transactions, purchases] = await Promise.all([
      prisma.wishlistItem.findMany({ where, orderBy: { createdAt: 'asc' } }),
      prisma.transaction.findMany({ where, orderBy: { name: 'asc' } }),
      prisma.cardPurchase.findMany({
        where: { creditCard: where },
        orderBy: { description: 'asc' },
      }),
    ]);
    return { items, transactions, purchases };
  };
  const findPrices = () =>
    prisma.wishlistPrice.findMany({
      where: { link: { item: { user: { email: ana.email } } } },
      orderBy: { createdAt: 'asc' },
    });

  beforeAll(async () => {
    app = await startApp();
    prisma = app.get(PrismaService);
  });

  beforeEach(async () => {
    setNow('2026-12-26T15:00:00.000Z');
    ana = await createUser(app, 'Ana');
    nubank = await createAccount('Nubank');
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });
  afterAll(() => stopApp(app));

  it('publishes the seven tools, and only the purchase as destructive', async () => {
    const response = await postMcp(app, 'tools/list').auth(ana.key, {
      type: 'bearer',
    });
    const tools = readResult(response).tools.filter(({ name }) =>
      /wishlist|reminders/.test(name),
    );

    expect(
      tools.map(({ name, annotations }) => [
        name,
        annotations.readOnlyHint,
        annotations.destructiveHint,
      ]),
    ).toEqual([
      ['get_wishlist', true, false],
      ['save_wishlist', false, false],
      ['save_wishlist_item', false, false],
      ['set_wishlist_item_status', false, false],
      ['purchase_wishlist_item', false, true],
      ['save_wishlist_link', false, false],
      ['get_reminders', true, false],
    ]);
    expect(
      tools.find(({ name }) => name === 'get_reminders').description,
    ).toContain('não tem lembrete livre');
  });

  describe('lists', () => {
    it('creates and renames a list, and never repeats a name', async () => {
      const { wishlist } = await call('save_wishlist', {
        action: 'create',
        name: 'Casa',
      });
      expect(wishlist).toEqual({
        ref: expect.stringMatching(/^wishlist:/),
        name: 'Casa',
      });

      for (const input of [
        { action: 'create', name: ' geral' },
        { action: 'edit', record_to_edit: 'casa', name: 'GERAL' },
      ]) {
        await expect(call('save_wishlist', input)).resolves.toMatchObject({
          status: 'needs_choice',
          choices: [
            { field: 'record_to_edit', candidates: [{ name: 'Geral' }] },
          ],
        });
      }

      await expect(
        call('save_wishlist', {
          action: 'edit',
          record_to_edit: 'casa',
          name: 'Casa nova',
        }),
      ).resolves.toMatchObject({
        status: 'done',
        before: wishlist,
        after: { ...wishlist, name: 'Casa nova' },
      });
      const { wishlists } = await call('get_wishlist');
      expect(wishlists.map(({ name }) => name)).toEqual(['Geral', 'Casa nova']);
    });
  });

  describe('items', () => {
    const planned = {
      wishlist: 'Casa',
      category: 'Eletrônicos',
      planned_month: '2027-03',
      planned_day: 15,
    };

    beforeEach(() => call('save_wishlist', { action: 'create', name: 'Casa' }));

    it('creates an item in Geral, and one with everything the person said', async () => {
      await expect(
        call('save_wishlist_item', { action: 'create', name: ' Cadeira ' }),
      ).resolves.toEqual({
        status: 'done',
        message: 'Item criado. Nenhuma despesa foi lançada.',
        item: {
          ref: expect.stringMatching(/^wishlist_item:/),
          name: 'Cadeira',
          status: 'ACTIVE',
          wishlist: 'Geral',
          category: null,
          planned_month: null,
          planned_day: null,
          next_reminder: '2027-01-25',
          lowest_price: null,
          links: [],
        },
      });
      await expect(createItem(planned)).resolves.toMatchObject({
        ...planned,
        category: 'Compras > Eletrônicos',
        next_reminder: '2027-03-15',
      });

      const { items, transactions } = await findRows();
      expect(items).toHaveLength(2);
      expect(transactions).toEqual([]);
    });

    it('keeps the list, the category and the date on an edit of the name', async () => {
      const item = await createItem(planned);

      const reply = await call('save_wishlist_item', {
        action: 'edit',
        record_to_edit: 'fone',
        name: 'Fone novo',
      });

      expect(reply).toMatchObject({
        status: 'done',
        before: item,
        after: { ...item, name: 'Fone novo' },
      });
    });

    it('clears with null: the day alone, the month with its day, and the category', async () => {
      const item = await createItem(planned);
      const edit = async (input: object) => {
        const { after } = await call('save_wishlist_item', {
          action: 'edit',
          record_to_edit: item.ref,
          ...input,
        });
        return after;
      };

      const withoutDay = await edit({ planned_day: null });
      expect(withoutDay).toEqual({
        ...item,
        planned_day: null,
        next_reminder: '2027-03-01',
      });
      await edit({ planned_day: 20 });
      const withoutMonth = await edit({ planned_month: null });
      expect(withoutMonth).toEqual({
        ...item,
        planned_month: null,
        planned_day: null,
        next_reminder: '2027-01-25',
      });
      await expect(edit({ category: null })).resolves.toEqual({
        ...withoutMonth,
        category: null,
      });
    });

    it('takes the same name in two lists, and then asks which one', async () => {
      const general = await createItem();
      const house = await createItem({ wishlist: 'Casa' });

      const reply = await call('set_wishlist_item_status', {
        item: 'fone',
        action: 'give_up',
      });
      expect(reply.status).toBe('needs_choice');
      expect(reply.choices[0].candidates).toEqual([
        { ref: general.ref, name: 'Fone', detail: 'ativo, lista Geral' },
        { ref: house.ref, name: 'Fone', detail: 'ativo, lista Casa' },
      ]);

      await call('set_wishlist_item_status', {
        item: house.ref,
        action: 'give_up',
      });
      expect((await findRows()).items).toMatchObject([
        { id: idOf(general.ref), status: 'ACTIVE' },
        { id: idOf(house.ref), status: 'GAVE_UP' },
      ]);
    });

    it('gives up, reactivates, keeps and postpones', async () => {
      const item = await createItem();
      const setStatus = (action: string, input: object = {}) =>
        call('set_wishlist_item_status', { item: 'Fone', action, ...input });

      await expect(setStatus('give_up')).resolves.toMatchObject({
        status: 'done',
        before: item,
        after: { status: 'GAVE_UP', next_reminder: null },
      });
      expect((await call('get_wishlist')).items).toEqual([]);
      expect((await call('get_wishlist', { status: 'GAVE_UP' })).items).toEqual(
        [expect.objectContaining({ ref: item.ref })],
      );
      // An item asked by name comes whatever its status is.
      await expect(
        call('get_wishlist', { item: 'fone', status: 'PURCHASED' }),
      ).resolves.toMatchObject({
        status: 'done',
        item: { ref: item.ref, status: 'GAVE_UP' },
      });
      for (const action of ['give_up', 'keep']) {
        await expect(setStatus(action)).resolves.toMatchObject({
          status: 'refused',
          message: expect.stringContaining('está como desistido'),
        });
      }

      await expect(setStatus('reactivate')).resolves.toMatchObject({
        after: item,
      });
      setNow('2026-12-28T15:00:00.000Z');
      await expect(setStatus('keep')).resolves.toMatchObject({
        after: { status: 'ACTIVE', next_reminder: '2027-01-27' },
      });
      await expect(setStatus('postpone')).resolves.toMatchObject({
        status: 'refused',
        message: 'Nada foi feito. Campos que faltam: planned_month.',
      });
      await expect(
        setStatus('give_up', { planned_month: '2027-02' }),
      ).resolves.toMatchObject({ status: 'refused' });
      await expect(
        setStatus('postpone', { planned_month: '2027-02', planned_day: 10 }),
      ).resolves.toMatchObject({
        after: {
          planned_month: '2027-02',
          planned_day: 10,
          next_reminder: '2027-02-10',
        },
      });
    });
  });

  describe('links and prices', () => {
    const url = 'https://www.amazon.com.br/fone';
    const saveLink = (input: object) => call('save_wishlist_link', input);

    beforeEach(() => createItem());

    it('saves the link and the price in one call, under the domain without a store name', async () => {
      const reply = await saveLink({
        action: 'create',
        item: 'fone',
        url,
        price: 399.9,
      });

      expect(reply).toEqual({
        status: 'done',
        message: 'Link gravado, com o preço de hoje.',
        link: {
          item: 'Fone',
          ref: expect.stringMatching(/^wishlist_link:/),
          store_name: 'amazon.com.br',
          url,
          current_price: {
            ref: expect.stringMatching(/^wishlist_price:/),
            value: 399.9,
            date: '2026-12-26',
          },
          change_since_first_price: null,
        },
      });
      expect(await findPrices()).toMatchObject([
        { id: idOf(reply.link.current_price.ref), value: 399.9 },
      ]);
    });

    it('records the price of today by the name of the store and of the item', async () => {
      await saveLink({
        action: 'create',
        item: 'fone',
        url,
        store_name: 'Amazon',
        price: 400,
      });

      const reply = await saveLink({
        action: 'edit',
        item: 'fone',
        record_to_edit: 'amazon',
        price: 350,
        date: '2026-12-26',
      });

      expect(reply).toMatchObject({
        status: 'done',
        before: { store_name: 'Amazon', current_price: { value: 400 } },
        after: {
          item: 'Fone',
          store_name: 'Amazon',
          url,
          current_price: { value: 350 },
          change_since_first_price: -50,
        },
      });
      const { item } = await call('get_wishlist', { item: 'fone' });
      expect(item).toMatchObject({
        lowest_price: { value: 350, store_name: 'Amazon' },
        links: [{ prices: [{ value: 400 }, { value: 350 }] }],
      });
    });

    it('refuses the price of yesterday, and saves neither the price nor the link', async () => {
      await expect(
        saveLink({
          action: 'create',
          item: 'fone',
          url,
          price: 300,
          date: '2026-12-25',
        }),
      ).resolves.toEqual({
        status: 'refused',
        message:
          'Nada foi feito. O fintrack só registra o preço de hoje, 2026-12-26. O de outro dia não pode ser gravado.',
      });
      expect((await call('get_wishlist')).items).toMatchObject([{ links: [] }]);
    });

    it('changes only the field sent, and refuses a store without its item', async () => {
      const { link } = await saveLink({
        action: 'create',
        item: 'fone',
        url,
        store_name: 'Amazon',
      });

      await expect(
        saveLink({
          action: 'edit',
          record_to_edit: link.ref,
          store_name: 'Amazon BR',
        }),
      ).resolves.toMatchObject({
        status: 'done',
        before: link,
        after: { ...link, store_name: 'Amazon BR' },
      });
      await expect(
        saveLink({ action: 'edit', record_to_edit: 'Amazon BR', price: 1 }),
      ).resolves.toMatchObject({
        status: 'needs_choice',
        choices: [{ field: 'item' }],
      });
      await expect(
        saveLink({ action: 'edit', item: 'fone', record_to_edit: link.ref }),
      ).resolves.toMatchObject({ status: 'refused' });
      await expect(
        saveLink({ action: 'create', item: 'fone', url: 'amazon' }),
      ).resolves.toMatchObject({
        status: 'refused',
        reasons: ['url precisa ser um endereço http ou https'],
      });
      expect(await findPrices()).toEqual([]);
    });

    it('answers what was saved and what is missing when the price fails', async () => {
      jest
        .spyOn(app.get(WishlistService), 'createPrice')
        .mockRejectedValueOnce(new Error('connection lost'));

      const reply = await saveLink({
        action: 'create',
        item: 'fone',
        url,
        price: 350,
      });

      const [{ links }] = await site('get', '/wishlist/items');
      expect(links).toHaveLength(1);
      expect(reply).toMatchObject({
        message: expect.stringContaining('Só a primeira parte foi gravada'),
        link: { ref: `wishlist_link:${links[0].id}`, current_price: null },
        missing: expect.stringContaining('350'),
      });
      await expect(
        saveLink({
          action: 'edit',
          record_to_edit: reply.link.ref,
          price: 350,
        }),
      ).resolves.toMatchObject({ after: { current_price: { value: 350 } } });
    });
  });

  describe('purchase_wishlist_item', () => {
    it('shows the expense and a similar one, writes nothing, and then writes both', async () => {
      const card = await createCard();
      const item = await createItem();
      const similar = await buyOnCard(card, { description: 'Fone JBL' });
      const before = await findRows();
      const input = {
        account: undefined,
        card: 'roxinho',
        installments_count: 2,
      };

      const preview = await buy(input);

      expect(preview).toMatchObject({
        status: 'needs_confirmation',
        preview: {
          item: { ref: item.ref, name: 'Fone', wishlist: 'Geral' },
          expense_to_create: {
            name: 'Fone',
            value: 380,
            date: '2026-12-26',
            card: 'Roxinho',
            installments_count: 2,
            category: 'Compras > Eletrônicos',
          },
          similar_expenses: [
            {
              ref: similar,
              name: 'Fone JBL',
              value: 380,
              date: '2026-12-20',
              card: 'Roxinho',
            },
          ],
        },
      });
      expect(preview.preview.effect).toContain('não volta');
      expect(await findRows()).toEqual(before);

      const { confirmation_code } = preview;
      // The code is for this value only.
      await expect(
        buy({ ...input, value: 390, confirmation_code }),
      ).resolves.toMatchObject({ status: 'needs_confirmation' });
      expect(await findRows()).toEqual(before);

      const reply = await buy({ ...input, confirmation_code });

      const { items, purchases, transactions } = await findRows();
      expect(transactions).toEqual([]);
      expect(purchases).toMatchObject([
        {
          description: 'Fone',
          kind: 'PURCHASE',
          totalValue: 380,
          installmentsCount: 2,
          purchaseDate: new Date(noon('2026-12-26')),
        },
        { description: 'Fone JBL' },
      ]);
      expect(items).toMatchObject([
        {
          status: 'PURCHASED',
          paidValue: 380,
          paidDate: new Date('2026-12-26'),
        },
      ]);
      expect(reply).toMatchObject({
        status: 'done',
        expense: { ref: `card_purchase:${purchases[0].id}`, value: 380 },
        before: { status: 'ACTIVE' },
        after: {
          status: 'PURCHASED',
          paid_value: 380,
          paid_date: '2026-12-26',
        },
      });
    });

    it('writes an expense in an account, on the day and in the category sent', async () => {
      await createItem({ category: null });

      await expect(buy()).resolves.toMatchObject({
        status: 'needs_choice',
        choices: [{ field: 'category' }],
      });
      await expect(
        confirm({ category: 'Presentes', date: '2026-12-10' }),
      ).resolves.toMatchObject({
        status: 'done',
        expense: { account: 'Nubank', date: '2026-12-10' },
        after: { paid_date: '2026-12-10' },
      });
      expect((await findRows()).transactions).toMatchObject([
        { type: 'EXPENSE', name: 'Fone', value: 380 },
      ]);
    });

    it('says the invoice of an old purchase, and the new balance of each one it changes', async () => {
      const card = await createCard();
      await createItem();
      await createItem({ name: 'Cadeira' });
      await buyOnCard(card, { value: 200, date: noon('2026-11-20') });
      await site('post', `/cards/${idOf(card)}/invoices/2026-12/payments`, {
        bankAccountId: idOf(nubank),
        value: 200,
        date: noon('2026-12-01'),
      });
      // Charged on November 25 and still not turned into a purchase.
      await prisma.recurringCharge.create({
        data: {
          creditCardId: idOf(card),
          categoryId: await getCategoryId('electronics'),
          description: 'Netflix',
          value: 20,
          firstChargeDate: new Date('2026-11-25'),
          materializedThrough: new Date('2026-11-24'),
        },
      });
      const input = {
        account: undefined,
        card: 'roxinho',
        date: '2026-11-21',
      };

      const { preview } = await buy(input);
      expect(preview.expense_to_create).toMatchObject({
        invoice_month: '2026-12',
      });

      await expect(confirm(input)).resolves.toMatchObject({
        expense: { invoice_month: '2026-12' },
        changed_invoices: [
          {
            month: '2026-12',
            before: { status: 'OVERDUE', amount_still_owed: 20 },
            after: { status: 'OVERDUE', amount_still_owed: 400 },
          },
        ],
      });
      await expect(
        confirm({
          ...input,
          item: 'Cadeira',
          installments_count: 3,
          value: 90,
        }),
      ).resolves.toMatchObject({
        expense: { invoice_month: '2026-12' },
        changed_invoices: [
          { month: '2026-12', after: { amount_still_owed: 430 } },
          { month: '2027-01', after: { amount_still_owed: 50 } },
          { month: '2027-02', after: { amount_still_owed: 30 } },
        ],
      });
    });

    it('refuses a bought and a given up item before any preview, even with fields missing', async () => {
      await createItem();
      await createItem({ name: 'Cadeira' });
      await confirm();
      await call('set_wishlist_item_status', {
        item: 'cadeira',
        action: 'give_up',
      });
      const before = await findRows();

      for (const input of [{}, { account: undefined, value: undefined }]) {
        await expect(buy(input)).resolves.toEqual({
          status: 'refused',
          message: expect.stringContaining('já foi comprado'),
        });
      }
      await expect(buy({ item: 'Cadeira' })).resolves.toEqual({
        status: 'refused',
        message: expect.stringContaining('está como desistido'),
      });
      expect(await findRows()).toEqual(before);
    });

    it('asks which one when an account and a card look alike, whichever field was sent', async () => {
      const card = await createCard('Nubank Roxinho');
      await createItem();

      for (const input of [
        { account: 'nubank' },
        { account: undefined, card: 'nubank' },
        { account: undefined },
      ]) {
        const reply = await buy(input);

        expect(reply.status).toBe('needs_choice');
        expect(
          reply.choices[0].candidates.map(({ ref }) => ref).sort(),
        ).toEqual([nubank, card].sort());
      }
      await expect(buy({ account: nubank })).resolves.toMatchObject({
        status: 'needs_confirmation',
      });
      await expect(
        buy({ account: undefined, card: 'nubank', installments_count: 3 }),
      ).resolves.toMatchObject({
        choices: [{ field: 'card', candidates: [{ ref: card }] }],
      });
    });

    it('refuses what the second write would refuse before the preview', async () => {
      await createCard();
      await createItem();

      for (const input of [
        { date: '2010-01-01' },
        { card: 'Roxinho' },
        { installments_count: 3 },
      ]) {
        await expect(buy(input)).resolves.toMatchObject({ status: 'refused' });
      }
      expect((await findRows()).transactions).toEqual([]);
    });

    it('looks for similar expenses in accounts and cards, and never among incomes, refunds, payments and subscriptions', async () => {
      const card = await createCard();
      await createItem();
      const sameValue = await spend({ name: 'Loja', value: 380 });
      const sameName = await buyOnCard(card, { value: 99 });
      await spend({ value: 379.99 });
      await spend({ name: 'Fone', date: '2026-11-25' });
      await spend({ type: 'INCOME', name: 'Fone', category: 'Reembolso' });
      await buyOnCard(card, { kind: 'REFUND' });
      await site('post', `/cards/${idOf(card)}/recurring-charges`, {
        description: 'Fone por assinatura',
        value: 380,
        categoryId: await getCategoryId('electronics'),
        firstChargeDate: noon('2026-12-01'),
      });
      await site('post', `/cards/${idOf(card)}/invoices/2027-01/payments`, {
        bankAccountId: idOf(nubank),
        value: 380,
        date: noon('2026-12-26'),
      });

      const { preview } = await buy();

      expect(preview.similar_expenses).toEqual([
        {
          ref: sameValue,
          name: 'Loja',
          value: 380,
          date: '2026-12-26',
          account: 'Nubank',
        },
        {
          ref: sameName,
          name: 'Fone',
          value: 99,
          date: '2026-12-20',
          card: 'Roxinho',
        },
      ]);
    });

    it('uses an expense already saved, in an account or on a card, and launches nothing', async () => {
      const card = await createCard();
      await createItem();
      await createItem({ name: 'Cadeira' });
      const saved = await site('post', '/transactions', {
        name: 'Loja de som',
        value: 365.5,
        // Still December 21 in São Paulo.
        date: '2026-12-22T01:00:00.000Z',
        type: 'EXPENSE',
        bankAccountId: idOf(nubank),
        categoryId: await getCategoryId('electronics'),
      });
      const purchase = await buyOnCard(card, {
        description: 'Móveis',
        value: 900,
        installmentsCount: 3,
      });
      const before = await findRows();
      const use = async (item: string, existing_expense: string) => {
        const input = { item, existing_expense };
        const { status, preview, confirmation_code } = await call(
          'purchase_wishlist_item',
          input,
        );
        expect(status).toBe('needs_confirmation');
        const reply = await call('purchase_wishlist_item', {
          ...input,
          confirmation_code,
        });
        expect(reply).toMatchObject({
          status: 'done',
          expense: preview.existing_expense,
        });
        return reply;
      };

      await expect(
        use('Fone', `transaction:${saved.id}`),
      ).resolves.toMatchObject({
        expense: { value: 365.5, date: '2026-12-21', account: 'Nubank' },
        after: { paid_value: 365.5, paid_date: '2026-12-21' },
      });
      await expect(use('Cadeira', purchase)).resolves.toMatchObject({
        expense: { value: 900, date: '2026-12-20', card: 'Roxinho' },
        after: { paid_value: 900, paid_date: '2026-12-20' },
      });

      const after = await findRows();
      expect(after.transactions).toEqual(before.transactions);
      expect(after.purchases).toEqual(before.purchases);
      expect(after.items.map(({ status }) => status)).toEqual([
        'PURCHASED',
        'PURCHASED',
      ]);
    });

    it('refuses an income, a refund, a linked payment, an unknown expense and any field of a new one', async () => {
      const card = await createCard();
      await createItem();
      const expense = await spend();
      const income = await spend({ type: 'INCOME', category: 'Reembolso' });
      const refund = await buyOnCard(card, { kind: 'REFUND' });
      const purchase = await buyOnCard(card);
      const payment = await site(
        'post',
        `/cards/${idOf(card)}/invoices/2027-01/payments`,
        {
          bankAccountId: idOf(nubank),
          value: 10,
          date: noon('2026-12-26'),
        },
      );
      const bia = await createUser(app, 'Bia');
      await call('save_wishlist_item', { action: 'create', name: 'Fone' }, bia);
      const before = await findRows();
      const refuse = async (input: object, message: string, user = ana) =>
        expect(
          await call(
            'purchase_wishlist_item',
            { item: 'Fone', ...input },
            user,
          ),
        ).toEqual({
          status: 'refused',
          message: expect.stringContaining(message),
        });

      await refuse({ existing_expense: income }, 'receita');
      await refuse({ existing_expense: refund }, 'estorno');
      await refuse(
        { existing_expense: `transaction:${payment.id}` },
        'fatura de cartão',
      );
      await refuse(
        { existing_expense: purchase.replace('card_purchase', 'transaction') },
        'Não existe despesa',
      );
      await refuse({ existing_expense: 'Fone' }, 'transaction:<uuid>');
      await refuse(
        { existing_expense: expense, value: 45, account: 'Nubank' },
        'Tire: value, account.',
      );
      await refuse({ existing_expense: expense }, 'Não existe despesa', bia);
      await refuse({ existing_expense: purchase }, 'Não existe despesa', bia);

      expect(await findRows()).toEqual(before);
    });

    it('answers the expense it saved and what is missing when the item is not marked', async () => {
      await createItem();
      jest
        .spyOn(app.get(WishlistService), 'purchase')
        .mockRejectedValueOnce(new ConflictException('not active'));

      const reply = await confirm();

      const { items, transactions } = await findRows();
      expect(items).toMatchObject([{ status: 'ACTIVE', paidValue: null }]);
      expect(transactions).toHaveLength(1);
      const ref = `transaction:${transactions[0].id}`;
      expect(reply).toMatchObject({
        message: expect.stringContaining(`existing_expense=${ref}`),
        expense: { ref, value: 380, account: 'Nubank' },
        missing: 'Marcar o item como comprado.',
      });

      await expect(
        call('purchase_wishlist_item', { item: 'Fone', existing_expense: ref }),
      ).resolves.toMatchObject({ status: 'needs_confirmation' });
    });
  });

  describe('get_reminders', () => {
    const createDebt = (body: object = {}) =>
      site('post', '/debts', {
        name: 'Carro',
        installmentValue: 350,
        installmentsCount: 10,
        dueDay: 5,
        nextInstallment: 1,
        nextInstallmentMonth: '2027-01',
        ...body,
      });
    const createGoal = (body: object = {}) =>
      site('post', '/goals', {
        name: 'Viagem',
        targetAmount: 9000,
        monthlyContribution: 300,
        initialSaved: 0,
        contributionDay: 20,
        startDate: noon('2026-12-01'),
        endDate: noon('2027-12-31'),
        bankAccountId: idOf(nubank),
        ...body,
      });

    it('has the installment due on day 5 when asked up to day 10, and not without a day', async () => {
      const { id } = await createDebt();

      const reply = await call('get_reminders', { until: '2027-01-10' });

      expect(reply).toMatchObject({
        status: 'done',
        today: '2026-12-26',
        until: '2027-01-10',
        debt_installments: {
          total: 350,
          total_items: 1,
          items: [
            {
              ref: `debt:${id}`,
              debt: 'Carro',
              installment: 1,
              value: 350,
              due_date: '2027-01-05',
              days_until_due: 10,
            },
          ],
        },
      });
      expect((await call('get_reminders')).debt_installments).toMatchObject({
        total: 0,
        items: [],
      });
    });

    it('returns the reminders of the site without a day, and how far each group goes', async () => {
      const card = await createCard();
      await buyOnCard(card, { value: 100.1, date: noon('2026-11-10') });
      await buyOnCard(card, { value: 500 });
      await site('post', `/cards/${idOf(card)}/recurring-charges`, {
        description: 'Netflix',
        value: 55.9,
        categoryId: await getCategoryId('electronics'),
        firstChargeDate: noon('2027-01-02'),
      });
      await createDebt({
        name: 'Sofá',
        dueDay: 30,
        nextInstallmentMonth: '2026-11',
      });
      await createDebt();
      await createGoal();
      const fone = await createItem({ planned_month: '2027-01' });
      setNow('2027-01-01T15:00:00.000Z');

      const reply = await call('get_reminders');
      const [invoices, debts, goals, items] = await Promise.all(
        ['cards', 'debts', 'goals', 'wishlist'].map((area) =>
          site('get', `/${area}/reminders`),
        ),
      );

      expect(reply.invoices).toMatchObject({
        reach: expect.stringContaining('5 dias'),
        total: 600.1,
        items: [
          {
            ref: card,
            card: 'Roxinho',
            month: '2026-12',
            invoice_status: 'OVERDUE',
            value: 100.1,
            due_date: '2026-12-05',
            days_until_due: -27,
          },
          {
            month: '2027-01',
            invoice_status: 'CLOSED',
            value: 500,
            due_date: '2027-01-05',
            days_until_due: 4,
          },
        ],
      });
      expect(
        invoices.map(({ month, balance, status }) => [month, balance, status]),
      ).toEqual([
        ['2026-12', 100.1, 'OVERDUE'],
        ['2027-01', 500, 'CLOSED'],
      ]);

      expect(reply.debt_installments).toMatchObject({
        reach: expect.stringContaining('5 dias'),
        total: 1050,
        items: [
          { debt: 'Sofá', installment: 1, due_date: '2026-11-30' },
          { debt: 'Sofá', installment: 2, due_date: '2026-12-30' },
          { debt: 'Carro', installment: 1, due_date: '2027-01-05' },
        ],
      });
      expect(
        debts.map(({ debtName, installments }) => [
          debtName,
          installments.map(({ number }) => number),
        ]),
      ).toEqual([
        ['Sofá', [1, 2]],
        ['Carro', [1]],
      ]);

      expect(reply.goal_contributions).toMatchObject({
        reach: expect.stringContaining('já chegou'),
        total: 300,
        items: [
          {
            goal: 'Viagem',
            month: '2026-12',
            value: 300,
            account: 'Nubank',
            due_date: '2026-12-20',
          },
        ],
      });
      expect(
        goals.map(({ goalId, month }) => [`goal:${goalId}`, month]),
      ).toEqual(
        reply.goal_contributions.items.map(({ ref, month }) => [ref, month]),
      );

      expect(reply.wishlist_items.items).toMatchObject([
        { ref: fone.ref, name: 'Fone', wishlist: 'Geral' },
      ]);
      expect(items.map(({ id }) => `wishlist_item:${id}`)).toEqual([fone.ref]);
      expect(reply.recurring_charges).toEqual({
        reach: expect.stringContaining('until'),
      });
    });

    it('keeps the subscription and the invoice that has it in two groups, each with its total and no sum', async () => {
      const card = await createCard();
      await buyOnCard(card, { value: 500 });
      const { id } = await site(
        'post',
        `/cards/${idOf(card)}/recurring-charges`,
        {
          description: 'Netflix',
          value: 55.9,
          categoryId: await getCategoryId('electronics'),
          firstChargeDate: noon('2027-01-10'),
        },
      );

      const reply = await call('get_reminders', { until: '2027-02-05' });

      expect(reply.invoices).toMatchObject({
        total: 555.9,
        items: [
          { month: '2027-01', invoice_status: 'OPEN', value: 500 },
          {
            month: '2027-02',
            invoice_status: 'FUTURE',
            value: 55.9,
            subscriptions_forecast: 55.9,
          },
        ],
      });
      expect(reply.recurring_charges).toMatchObject({
        total: 55.9,
        items: [
          {
            ref: `recurring_charge:${id}`,
            description: 'Netflix',
            card: 'Roxinho',
            value: 55.9,
            due_date: '2027-01-10',
          },
        ],
      });
      expect(reply.rule).toContain('não se somam');
      expect(reply).not.toHaveProperty('total');

      // The day before the charge, and an invoice still not due.
      await expect(
        call('get_reminders', { until: '2027-01-09' }),
      ).resolves.toMatchObject({
        invoices: { total: 500 },
        recurring_charges: { total: 0, items: [] },
      });
    });

    it('keeps the pending months of a goal that ends before the day, and what is overdue', async () => {
      await createGoal({ endDate: noon('2027-01-31') });
      await createDebt({ dueDay: 10, nextInstallmentMonth: '2026-12' });

      await expect(
        call('get_reminders', { until: '2027-02-10' }),
      ).resolves.toMatchObject({
        goal_contributions: {
          total: 600,
          items: [
            { month: '2026-12', days_until_due: -6 },
            { month: '2027-01', days_until_due: 25 },
          ],
        },
        debt_installments: {
          items: [
            { installment: 1, days_until_due: -16 },
            { installment: 2 },
            { installment: 3, due_date: '2027-02-10' },
          ],
        },
      });
      // Overdue ones come in even when the day asked is today.
      await expect(
        call('get_reminders', { until: '2026-12-26' }),
      ).resolves.toMatchObject({
        goal_contributions: { total: 300 },
        debt_installments: { total: 350 },
      });
    });

    it('refuses a day too far or already past before loading a card', async () => {
      const load = jest.spyOn(
        app.get(CreditCardsRepository),
        'findManyByUserId',
      );

      await expect(
        call('get_reminders', { until: '2099-12-31' }),
      ).resolves.toEqual({
        status: 'refused',
        message:
          'Nada foi feito. O dia de until pode ir até 10 anos a partir de hoje.',
      });
      await expect(
        call('get_reminders', { until: '2026-12-25' }),
      ).resolves.toMatchObject({
        status: 'refused',
        message: expect.stringContaining('hoje é 2026-12-26'),
      });
      expect(load).not.toHaveBeenCalled();
    });

    it('cuts a long group and still totals all of it', async () => {
      await createDebt();

      await expect(
        call('get_reminders', { until: '2027-12-31', limit: 2 }),
      ).resolves.toMatchObject({
        debt_installments: {
          total: 3500,
          total_items: 10,
          next_offset: 2,
          items: [{ installment: 1 }, { installment: 2 }],
        },
      });
    });
  });

  it("does not show or change another person's records, by name or by reference", async () => {
    const { wishlist } = await call('save_wishlist', {
      action: 'create',
      name: 'Casa',
    });
    const item = await createItem({ wishlist: 'Casa' });
    const { link } = await call('save_wishlist_link', {
      action: 'create',
      item: 'fone',
      url: 'https://amazon.com.br',
    });
    const before = await findRows();
    const bia = await createUser(app, 'Bia');

    expect(await call('get_wishlist', {}, bia)).toMatchObject({
      wishlists: [{ name: 'Geral' }],
      items: [],
    });
    for (const [tool, input] of [
      ['get_wishlist', { item: item.ref }],
      ['get_wishlist', { item: 'Fone' }],
      [
        'save_wishlist',
        { action: 'edit', record_to_edit: wishlist.ref, name: 'x' },
      ],
      [
        'save_wishlist_item',
        { action: 'edit', record_to_edit: item.ref, name: 'x' },
      ],
      [
        'save_wishlist_item',
        { action: 'create', name: 'x', wishlist: wishlist.ref },
      ],
      ['set_wishlist_item_status', { item: item.ref, action: 'give_up' }],
      ['purchase_wishlist_item', { item: item.ref, value: 1 }],
      [
        'save_wishlist_link',
        { action: 'edit', record_to_edit: link.ref, price: 1 },
      ],
      ['save_wishlist_link', { action: 'create', item: item.ref, url: 'x' }],
    ] as const) {
      await expect(call(tool, input, bia)).resolves.toMatchObject({
        status: 'needs_choice',
      });
    }
    expect(await findRows()).toEqual(before);
    expect((await findRows(bia)).items).toEqual([]);
    expect(await findPrices()).toEqual([]);
  });
});
