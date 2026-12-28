import { INestApplication } from '@nestjs/common';
import { CardPurchasesRepository } from 'src/database/repositories/card-purchases.repositories';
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

describe('MCP tools for cards', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let ana: User;
  // Closes on the 28th and is due on the 5th: on March 18 the April invoice is
  // open, and the March one closed on February 28 and is past its due day.
  let roxinho: string;

  const call = (name: string, input?: object, user = ana) =>
    callTool(app, user.key, name, input);
  const site = (
    method: 'get' | 'post' | 'put' | 'delete',
    path: string,
    body?: object,
    user = ana,
  ) => callSite(app, user, method, path, body);
  const idOf = (ref: string) => ref.split(':')[1];

  const createCard = async (name: string, input: object = {}, user = ana) => {
    const { card } = await call(
      'save_card',
      {
        action: 'create',
        name,
        limit: 9000,
        closing_day: 28,
        due_day: 5,
        ...input,
      },
      user,
    );
    return card.ref as string;
  };
  const createAccount = async (name: string, user = ana) => {
    const { account } = await call(
      'save_bank_account',
      { action: 'create', name, type: 'CHECKING', initial_balance: 1000 },
      user,
    );
    return account.ref as string;
  };
  const buy = (input: object = {}, user = ana) =>
    call(
      'save_card_purchase',
      {
        action: 'create',
        kind: 'PURCHASE',
        card: 'Nubank Roxinho',
        description: 'Tênis',
        category: 'Roupas',
        ...input,
      },
      user,
    );
  const subscribe = (input: object = {}, user = ana) =>
    call(
      'save_recurring_charge',
      {
        action: 'create',
        card: 'Nubank Roxinho',
        description: 'Netflix',
        value: 39.9,
        category: 'Streaming',
        first_charge_date: '2026-03-20',
        ...input,
      },
      user,
    );
  const findPurchases = (user = ana) =>
    prisma.cardPurchase.findMany({
      where: { creditCard: { user: { email: user.email } } },
      include: { installments: { orderBy: { number: 'asc' } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
  const findPayments = () =>
    prisma.transaction.findMany({
      where: { user: { email: ana.email }, creditCardId: { not: null } },
      orderBy: { cardInvoiceMonth: 'asc' },
    });
  const findCards = () =>
    prisma.creditCard.findMany({
      where: { user: { email: ana.email } },
      include: { cycles: { orderBy: { effectiveFrom: 'asc' } } },
      orderBy: { createdAt: 'asc' },
    });
  const findSubscriptions = () =>
    prisma.recurringCharge.findMany({
      where: { creditCard: { user: { email: ana.email } } },
      orderBy: { createdAt: 'asc' },
    });

  /** The first call only previews, and the second runs with its code. */
  const confirm = async (name: string, input: object) => {
    const { confirmation_code } = await call(name, input);
    expect(confirmation_code).toBeTruthy();

    return call(name, { ...input, confirmation_code });
  };

  beforeAll(async () => {
    app = await startApp();
    prisma = app.get(PrismaService);
  });

  beforeEach(async () => {
    setNow('2026-03-18T15:00:00.000Z');
    ana = await createUser(app, 'Ana');
    // Not the default color, so that an edit that loses it shows.
    roxinho = await createCard('Nubank Roxinho', { color: '#7950F2' });
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });
  afterAll(() => stopApp(app));

  describe('save_card', () => {
    it('answers the new card with the invoice that is open today', async () => {
      const reply = await call('save_card', {
        action: 'create',
        name: 'Inter',
        limit: 3000.5,
        closing_day: 10,
        due_day: 20,
      });

      expect(reply).toMatchObject({
        status: 'done',
        card: {
          ref: expect.stringMatching(/^card:/),
          name: 'Inter',
          limit: 3000.5,
          limit_used: 0,
          closing_day: 10,
          due_day: 20,
          open_invoice: {
            month: '2026-04',
            closing_date: '2026-04-10',
            due_date: '2026-04-20',
          },
        },
      });
    });

    it('lists every field that is missing and asks about a name that exists', async () => {
      const { message } = await call('save_card', { action: 'create' });
      expect(message).toContain('name, limit, closing_day, due_day');

      await expect(
        call('save_card', {
          action: 'create',
          name: 'nubank  roxinho',
          limit: 100,
          closing_day: 1,
          due_day: 10,
        }),
      ).resolves.toMatchObject({
        status: 'needs_choice',
        choices: [{ field: 'record_to_edit', candidates: [{ ref: roxinho }] }],
      });
      expect(await findCards()).toHaveLength(1);
    });

    it('changes the name directly and keeps the rest', async () => {
      const [before] = await findCards();

      await expect(
        call('save_card', {
          action: 'edit',
          record_to_edit: 'Nubank Roxinho',
          name: 'Nubank Preto',
        }),
      ).resolves.toMatchObject({
        status: 'done',
        before: { name: 'Nubank Roxinho' },
        after: { ref: roxinho, name: 'Nubank Preto', limit: 9000 },
      });
      expect(await findCards()).toEqual([{ ...before, name: 'Nubank Preto' }]);
    });

    it('shows the new dates before it changes the due day', async () => {
      const [before] = await findCards();
      const edit = { action: 'edit', record_to_edit: roxinho, due_day: 12 };

      const ask = await call('save_card', edit);

      expect(ask).toMatchObject({
        status: 'needs_confirmation',
        preview: {
          card: 'Nubank Roxinho',
          before: { closing_day: 28, due_day: 5 },
          after: { closing_day: 28, due_day: 12 },
          first_invoice_that_changes: {
            month: '2026-04',
            is_open_now: true,
            before: { closing_date: '2026-03-28', due_date: '2026-04-05' },
            after: { closing_date: '2026-03-28', due_date: '2026-04-12' },
          },
        },
      });
      expect(await findCards()).toEqual([before]);

      // The code only serves the day that was shown.
      await expect(
        call('save_card', {
          ...edit,
          due_day: 13,
          confirmation_code: ask.confirmation_code,
        }),
      ).resolves.toMatchObject({
        status: 'needs_confirmation',
        preview: { after: { due_day: 13 } },
      });
      expect(await findCards()).toEqual([before]);

      await expect(
        call('save_card', {
          ...edit,
          confirmation_code: ask.confirmation_code,
        }),
      ).resolves.toMatchObject({
        status: 'done',
        before: { due_day: 5 },
        after: { due_day: 12, open_invoice: { due_date: '2026-04-12' } },
      });
    });

    it('starts in the next invoice when the new closing day has already passed', async () => {
      await expect(
        call('save_card', {
          action: 'edit',
          record_to_edit: roxinho,
          closing_day: 15,
        }),
      ).resolves.toMatchObject({
        preview: {
          first_invoice_that_changes: {
            month: '2026-05',
            is_open_now: false,
            before: { closing_date: '2026-04-28', due_date: '2026-05-05' },
            after: { closing_date: '2026-04-15', due_date: '2026-05-05' },
          },
        },
      });
    });

    it('writes nothing of a new name sent with a new day before the confirmation', async () => {
      const [before] = await findCards();
      const edit = {
        action: 'edit',
        record_to_edit: roxinho,
        name: 'Nubank Preto',
        due_day: 12,
      };

      const ask = await call('save_card', edit);
      expect(ask.status).toBe('needs_confirmation');
      expect(await findCards()).toEqual([before]);

      await call('save_card', {
        ...edit,
        confirmation_code: ask.confirmation_code,
      });
      const [after] = await findCards();
      expect(after.name).toBe('Nubank Preto');
      expect(after.cycles.pop()).toMatchObject({ closingDay: 28, dueDay: 12 });
    });
  });

  describe('archive_card', () => {
    it('refuses a card that owes before any preview', async () => {
      await buy({ total_value: 350 });

      const reply = await call('archive_card', { card: roxinho });

      expect(reply).toMatchObject({ status: 'refused', owed: 350 });
      expect(reply.confirmation_code).toBeUndefined();
      expect((await findCards())[0].archivedAt).toBeNull();
    });

    it('shows the subscriptions it cancels, and archives only with the code', async () => {
      await subscribe({ description: 'Spotify', value: 21.9 });
      await subscribe();

      const ask = await call('archive_card', { card: 'nubank roxinho' });

      expect(ask).toMatchObject({
        status: 'needs_confirmation',
        preview: {
          card: 'Nubank Roxinho',
          cancelled_recurring_charges: [
            { description: 'Netflix', value: 39.9 },
            { description: 'Spotify', value: 21.9 },
          ],
        },
      });
      expect(JSON.stringify(ask.preview)).toContain('desarquivar');
      expect((await findCards())[0].archivedAt).toBeNull();

      await expect(
        call('archive_card', {
          card: 'nubank roxinho',
          confirmation_code: ask.confirmation_code,
        }),
      ).resolves.toMatchObject({
        status: 'done',
        card: { ref: roxinho, archived: true },
      });
      expect((await findCards())[0].archivedAt).toBeTruthy();
      expect(
        (await findSubscriptions()).every(({ cancelledAt }) => cancelledAt),
      ).toBe(true);

      await expect(buy({ total_value: 10 })).resolves.toMatchObject({
        status: 'refused',
        message: expect.stringContaining('está arquivado'),
      });
      await expect(
        call('get_cards', { card: 'Nubank Roxinho' }),
      ).resolves.toMatchObject({ status: 'done', card: { archived: true } });
    });
  });

  describe('pay_card_invoice', () => {
    const pay = (input: object = {}) =>
      call('pay_card_invoice', {
        card: 'Nubank Roxinho',
        account: 'Conta Nubank',
        ...input,
      });

    beforeEach(() => createAccount('Conta Nubank'));

    it('pays the oldest closed invoice that owes, for its balance', async () => {
      await buy({ total_value: 120, date: '2026-01-10' });
      await buy({ total_value: 80, date: '2026-02-10' });
      await buy({ total_value: 350, date: '2026-03-10' });

      await expect(pay()).resolves.toMatchObject({
        status: 'done',
        payment: {
          ref: expect.stringMatching(/^transaction:/),
          value: 120,
          date: '2026-03-18',
          account: 'Conta Nubank',
        },
        invoice: { month: '2026-02', status: 'PAID', amount_still_owed: 0 },
      });
      await expect(pay()).resolves.toMatchObject({
        status: 'done',
        payment: { value: 80 },
        invoice: { month: '2026-03' },
      });

      expect(await findPayments()).toMatchObject([
        { value: 120, cardInvoiceMonth: new Date('2026-02-01T00:00:00.000Z') },
        { value: 80, cardInvoiceMonth: new Date('2026-03-01T00:00:00.000Z') },
      ]);
    });

    it('returns the last closed and the open invoices when only the open one owes', async () => {
      await buy({ total_value: 350, date: '2026-03-10' });

      for (const input of [{}, { value: 350 }]) {
        const reply = await pay(input);

        expect(reply).toMatchObject({
          status: 'needs_choice',
          message: expect.stringContaining('set_invoice_opening_adjustment'),
          choices: [
            {
              field: 'month',
              candidates: [
                { month: '2026-03', amount_still_owed: 0 },
                { month: '2026-04', amount_still_owed: 350, status: 'OPEN' },
              ],
            },
          ],
        });
      }
      expect(await findPayments()).toEqual([]);

      await expect(pay({ month: '2026-04' })).resolves.toMatchObject({
        status: 'done',
        payment: { value: 350 },
        invoice: { month: '2026-04', amount_still_owed: 0 },
      });

      // Now no invoice owes anything, with or without the month.
      for (const input of [{}, { month: '2026-04' }, { month: '2026-03' }]) {
        await expect(pay({ ...input, value: 10 })).resolves.toMatchObject({
          status: 'refused',
          message: expect.stringContaining('não tem saldo a pagar'),
        });
      }
      await expect(pay({ month: '2026-05' })).resolves.toMatchObject({
        status: 'refused',
      });
      expect(await findPayments()).toHaveLength(1);
    });

    it('pays part of an invoice, and what goes over becomes credit', async () => {
      await buy({ total_value: 200, date: '2026-02-10' });

      await expect(
        pay({ value: 60.5, date: '2026-03-02' }),
      ).resolves.toMatchObject({
        payment: { value: 60.5, date: '2026-03-02' },
        invoice: { month: '2026-03', amount_still_owed: 139.5 },
      });
      await expect(pay({ value: 150 })).resolves.toMatchObject({
        invoice: { amount_still_owed: 0, credit_to_next_invoice: 10.5 },
      });
    });

    it('lists the accounts when the person did not say which one', async () => {
      await buy({ total_value: 200, date: '2026-02-10' });

      await expect(
        call('pay_card_invoice', { card: roxinho }),
      ).resolves.toMatchObject({
        status: 'needs_choice',
        choices: [{ field: 'account', candidates: [{ name: 'Conta Nubank' }] }],
      });
      expect(await findPayments()).toEqual([]);
    });

    it('pays an archived card only while it owes', async () => {
      await buy({ total_value: 80, date: '2026-02-10' });
      const { payment } = await pay();
      await confirm('archive_card', { card: roxinho });

      await expect(pay()).resolves.toMatchObject({
        status: 'refused',
        message: expect.stringContaining('está arquivado'),
      });

      // Deleting the payment on the site makes the archived card owe again.
      await site('delete', `/transactions/${idOf(payment.ref)}`);
      await expect(pay()).resolves.toMatchObject({
        status: 'done',
        payment: { value: 80 },
      });
    });

    it('pays the overdue invoice of an archived card that has credit after it', async () => {
      await buy({ total_value: 80, date: '2026-02-10' });
      await buy({ kind: 'REFUND', total_value: 100, date: '2026-03-10' });
      await confirm('archive_card', { card: roxinho });

      await expect(pay()).resolves.toMatchObject({
        status: 'done',
        payment: { value: 80 },
        invoice: { month: '2026-03', amount_still_owed: 0 },
      });
    });
  });

  describe('set_invoice_opening_adjustment', () => {
    const adjust = (input: object) => ({
      card: 'Nubank Roxinho',
      month: '2026-04',
      ...input,
    });
    const name = 'set_invoice_opening_adjustment';

    beforeEach(() => buy({ total_value: 200, date: '2026-03-10' }));

    it('adds only what is missing to the whole amount the bank asks for', async () => {
      const ask = await call(name, adjust({ amount_still_owed: 500 }));

      expect(ask).toMatchObject({
        status: 'needs_confirmation',
        preview: {
          card: 'Nubank Roxinho',
          month: '2026-04',
          before: { amount_still_owed: 200, adjustment: null },
          after: {
            amount_still_owed: 500,
            adjustment: {
              kind: 'PURCHASE',
              description: 'Compras antes do fintrack',
              total_value: 300,
            },
          },
        },
      });
      expect(await findPurchases()).toHaveLength(1);

      const done = await call(
        name,
        adjust({
          amount_still_owed: 500,
          confirmation_code: ask.confirmation_code,
        }),
      );
      const [, adjustment] = await findPurchases();
      expect(adjustment).toMatchObject({ kind: 'PURCHASE', totalValue: 300 });
      expect(done).toMatchObject({
        status: 'done',
        before: { amount_still_owed: 200 },
        after: {
          amount_still_owed: 500,
          adjustment: { ref: `card_purchase:${adjustment.id}` },
        },
      });
    });

    it('shows the next invoice, which loses the credit of this one', async () => {
      // March passes 50 of credit to April, which then owes 150 of its 200.
      await buy({ total_value: 100, date: '2026-02-10' });
      await buy({ kind: 'REFUND', total_value: 150, date: '2026-02-12' });
      const change = adjust({ month: '2026-03', amount_still_owed: 0 });
      const changed_invoices = [
        {
          month: '2026-03',
          before: {
            status: 'PAID',
            amount_still_owed: 0,
            credit_to_next_invoice: 50,
          },
          after: { status: 'PAID', amount_still_owed: 0 },
        },
        {
          month: '2026-04',
          before: { status: 'OPEN', amount_still_owed: 150 },
          after: { status: 'OPEN', amount_still_owed: 200 },
        },
      ];

      const ask = await call(name, change);
      expect(ask.status).toBe('needs_confirmation');
      expect(ask.preview.changed_invoices).toEqual(changed_invoices);

      const { confirmation_code } = ask;
      const done = await call(name, { ...change, confirmation_code });
      expect(done.status).toBe('done');
      expect(done.changed_invoices).toEqual(changed_invoices);
      await expect(call('get_cards', { card: roxinho })).resolves.toMatchObject(
        { card: { open_invoice: { amount_still_owed: 200 } } },
      );
    });

    it('answers that the amount is already that one, and shows both when it changes', async () => {
      await confirm(name, adjust({ amount_still_owed: 500 }));
      const saved = await findPurchases();

      const same = await call(name, adjust({ amount_still_owed: 500 }));
      expect(same).toMatchObject({
        status: 'done',
        message: expect.stringContaining('já'),
      });
      expect(same.confirmation_code).toBeUndefined();
      expect(await findPurchases()).toEqual(saved);

      await expect(
        call(name, adjust({ amount_still_owed: 450 })),
      ).resolves.toMatchObject({
        status: 'needs_confirmation',
        preview: {
          before: { amount_still_owed: 500, adjustment: { total_value: 300 } },
          after: { amount_still_owed: 450, adjustment: { total_value: 250 } },
        },
      });

      // 200 is what the purchases add up to: the adjustment goes away.
      await expect(
        confirm(name, adjust({ amount_still_owed: 200 })),
      ).resolves.toMatchObject({
        status: 'done',
        after: { amount_still_owed: 200, adjustment: null },
      });
      expect(await findPurchases()).toHaveLength(1);
    });

    it('says what was saved and what is missing when it stops halfway', async () => {
      await confirm(name, adjust({ amount_still_owed: 500 }));
      const [, old] = await findPurchases();
      const change = adjust({ amount_still_owed: 150 });
      const { confirmation_code } = await call(name, change);

      // From a purchase of 300 to a refund of 50: one is deleted, the other created.
      jest
        .spyOn(app.get(CardPurchasesRepository), 'create')
        .mockRejectedValueOnce(new Error('connection lost'));
      const reply = await call(name, { ...change, confirmation_code });

      expect(reply).toMatchObject({
        status: 'done',
        message: expect.stringContaining('Só uma parte foi gravada'),
        deleted: { ref: `card_purchase:${old.id}`, total_value: 300 },
        missing: { kind: 'REFUND', total_value: 50 },
        invoice: { month: '2026-04', amount_still_owed: 200 },
      });

      await expect(confirm(name, change)).resolves.toMatchObject({
        status: 'done',
        after: { amount_still_owed: 150 },
      });
    });

    it('refuses an invoice that takes no adjustment, before any preview', async () => {
      const reply = await call(
        name,
        adjust({ month: '2026-01', amount_still_owed: 500 }),
      );

      expect(reply.status).toBe('refused');
      expect(reply.confirmation_code).toBeUndefined();
    });
  });

  describe('save_card_purchase, new', () => {
    it('saves 10x of 89.90 as 899 and answers both values', async () => {
      await expect(
        buy({ installment_value: 89.9, installments_count: 10 }),
      ).resolves.toMatchObject({
        status: 'done',
        purchase: {
          ref: expect.stringMatching(/^card_purchase:/),
          card: 'Nubank Roxinho',
          category: 'Compras > Roupas',
          date: '2026-03-18',
          total_value: 899,
          installments_count: 10,
          installment_value: 89.9,
        },
      });

      const [saved] = await findPurchases();
      expect(saved.totalValue).toBe(899);
      expect(saved.installments.map(({ value }) => value)).toEqual(
        Array(10).fill(89.9),
      );
    });

    it('splits a total and refuses both values together', async () => {
      const reply = await buy({
        total_value: 300,
        installment_value: 100,
        installments_count: 3,
      });
      expect(reply).toMatchObject({
        status: 'refused',
        message: expect.stringContaining('nunca os dois'),
      });
      expect(await findPurchases()).toEqual([]);

      await expect(
        buy({ total_value: 300, installments_count: 3 }),
      ).resolves.toMatchObject({
        purchase: { total_value: 300, installment_value: 100 },
        changed_invoices: [
          { month: '2026-04', after: { amount_still_owed: 100 } },
          { month: '2026-05', after: { amount_still_owed: 100 } },
          { month: '2026-06', after: { amount_still_owed: 100 } },
        ],
      });
    });

    it('records a purchase in progress from the fourth installment', async () => {
      const phone = {
        description: 'Celular',
        category: 'Eletrônicos',
        installment_value: 200,
        installments_count: 10,
        current_installment: 4,
      };

      const asked = await buy(phone);
      expect(asked).toMatchObject({
        status: 'refused',
        message: expect.stringContaining('date'),
      });
      await expect(
        buy({ ...phone, installment_value: undefined, total_value: 2000 }),
      ).resolves.toMatchObject({ status: 'refused' });
      expect(await findPurchases()).toEqual([]);

      await expect(
        buy({ ...phone, date: '2025-12-20' }),
      ).resolves.toMatchObject({
        status: 'done',
        purchase: {
          total_value: 2000,
          installment_value: 200,
          current_installment: 4,
          invoice_month: '2026-04',
          date: '2025-12-20',
        },
      });
      const [saved] = await findPurchases();
      expect(saved.totalValue).toBe(2000);
      expect(
        saved.installments.map(({ number, invoiceMonth }) => [
          number,
          invoiceMonth.toISOString().slice(0, 7),
        ]),
      ).toEqual([
        [4, '2026-04'],
        [5, '2026-05'],
        [6, '2026-06'],
        [7, '2026-07'],
        [8, '2026-08'],
        [9, '2026-09'],
        [10, '2026-10'],
      ]);
    });

    it('takes one installment as a purchase in one payment', async () => {
      const { purchase } = await buy({
        total_value: 90,
        installments_count: 1,
      });
      expect(purchase.total_value).toBe(90);
      expect(purchase).not.toHaveProperty('installments_count');

      await expect(
        buy({ installment_value: 90, installments_count: 1 }),
      ).resolves.toMatchObject({
        status: 'refused',
        message: expect.stringContaining('envie total_value'),
      });
      await expect(
        buy({
          installment_value: 90,
          installments_count: 1,
          current_installment: 1,
          date: '2026-03-10',
        }),
      ).resolves.toMatchObject({
        status: 'refused',
        message: expect.stringContaining('envie installments_count'),
      });
      expect(await findPurchases()).toHaveLength(1);
    });

    it('asks between an account and a card with a similar name', async () => {
      const account = await createAccount('Nubank');

      for (const input of [{}, { installments_count: 1 }]) {
        await expect(
          buy({ card: 'nubank', total_value: 30, ...input }),
        ).resolves.toMatchObject({
          status: 'needs_choice',
          choices: [
            {
              field: 'card',
              candidates: [{ ref: roxinho }, { ref: account }],
            },
          ],
        });
      }
      // An account has no installments, so only the cards are left.
      await expect(
        buy({ card: 'nubank', total_value: 30, installments_count: 2 }),
      ).resolves.toMatchObject({
        choices: [{ field: 'card', candidates: [{ ref: roxinho }] }],
      });

      await createAccount('Itaú');
      await expect(
        buy({ card: 'Itaú', total_value: 30 }),
      ).resolves.toMatchObject({
        status: 'refused',
        message: expect.stringContaining('save_transaction'),
      });
      expect(await findPurchases()).toEqual([]);

      await expect(
        buy({ card: roxinho, total_value: 30 }),
      ).resolves.toMatchObject({ status: 'done' });
    });

    it('records an old purchase directly and shows the paid invoice that owes again', async () => {
      await createAccount('Conta');
      await buy({ total_value: 80, date: '2026-02-10' });
      await call('pay_card_invoice', { card: roxinho, account: 'Conta' });

      await expect(
        buy({ total_value: 25, date: '2026-02-12' }),
      ).resolves.toMatchObject({
        status: 'done',
        changed_invoices: [
          {
            month: '2026-03',
            before: { status: 'PAID', amount_still_owed: 0 },
            after: { status: 'OVERDUE', amount_still_owed: 25 },
          },
        ],
      });
    });

    it('takes a refund without a category, but not a purchase', async () => {
      await expect(
        buy({ kind: 'REFUND', category: undefined, total_value: 50 }),
      ).resolves.toMatchObject({
        status: 'done',
        purchase: { kind: 'REFUND', category: null, total_value: 50 },
      });

      await expect(
        buy({ kind: 'REFUND', total_value: 50, installments_count: 2 }),
      ).resolves.toMatchObject({
        status: 'refused',
        message: expect.stringContaining('não tem parcelas'),
      });

      const reply = await buy({ category: undefined, total_value: 50 });
      expect(reply.status).toBe('needs_choice');
      expect(reply.choices).toMatchObject([{ field: 'category' }]);
    });
  });

  describe('save_card_purchase, edit', () => {
    const edit = (ref: string, input: object) =>
      call('save_card_purchase', {
        action: 'edit',
        record_to_edit: ref,
        ...input,
      });
    const createPhone = async (input: object = {}) => {
      const { purchase } = await buy({
        description: 'Celular',
        category: 'Eletrônicos',
        installment_value: 200,
        installments_count: 10,
        current_installment: 4,
        date: '2025-12-20',
        ...input,
      });
      return purchase.ref as string;
    };

    it('does not multiply the value of a purchase in progress again', async () => {
      const ref = await createPhone();
      const [before] = await findPurchases();

      await expect(
        edit(ref, { description: 'Celular da Ana' }),
      ).resolves.toMatchObject({
        status: 'done',
        before: { description: 'Celular', total_value: 2000 },
        after: { description: 'Celular da Ana', total_value: 2000 },
      });
      expect(await findPurchases()).toEqual([
        { ...before, description: 'Celular da Ana' },
      ]);

      await expect(edit(ref, { total_value: 2500 })).resolves.toMatchObject({
        status: 'refused',
        message: expect.stringContaining('installment_value'),
      });
      await expect(
        edit(ref, { installment_value: 250 }),
      ).resolves.toMatchObject({
        status: 'done',
        after: { total_value: 2500, installment_value: 250 },
      });
      const [after] = await findPurchases();
      expect(after.totalValue).toBe(2500);
      expect(after.installments).toHaveLength(7);
    });

    it('refuses another card, with the data to record it again there', async () => {
      const inter = await createCard('Inter');
      const { purchase } = await buy({
        total_value: 300,
        installments_count: 3,
        date: '2026-03-10',
      });
      const before = await findPurchases();

      const reply = await edit(purchase.ref, { card: 'Inter' });

      expect(reply).toMatchObject({
        status: 'refused',
        message: expect.stringContaining('o cartão'),
        record_again: {
          action: 'create',
          kind: 'PURCHASE',
          card: inter,
          description: 'Tênis',
          total_value: 300,
          installments_count: 3,
          date: '2026-03-10',
          category: expect.stringMatching(/^category:/),
        },
      });
      expect(await findPurchases()).toEqual(before);

      // The same card is not a change.
      await expect(
        edit(purchase.ref, { card: roxinho, description: 'Tênis azul' }),
      ).resolves.toMatchObject({ status: 'done' });

      // The data goes back into the tool as it came.
      await expect(
        call('save_card_purchase', reply.record_again),
      ).resolves.toMatchObject({
        status: 'done',
        purchase: { card: 'Inter', total_value: 300, installment_value: 100 },
      });
    });

    it('moves a purchase in progress to another card at the installment of today', async () => {
      const ref = await createPhone();
      await createCard('Inter');
      // Two months later the open invoice, due in June, holds installment 6.
      setNow('2026-05-18T15:00:00.000Z');

      const { message, record_again } = await edit(ref, { card: 'Inter' });
      expect(message).toContain(
        'A nova começa na parcela 5, na fatura de 2026-05. Fica de fora: parcela 4, R$ 200.00 no total, porque o fintrack só aceita a partir da última fatura fechada. Pergunte à pessoa se é isso.',
      );
      const { purchase } = await call('save_card_purchase', record_again);

      const [, moved] = await findPurchases();
      expect(purchase).toMatchObject({ card: 'Inter', total_value: 2000 });
      expect(
        moved.installments.map(({ number, invoiceMonth }) => [
          number,
          invoiceMonth.toISOString().slice(0, 7),
        ]),
      ).toEqual([
        [5, '2026-05'],
        [6, '2026-06'],
        [7, '2026-07'],
        [8, '2026-08'],
        [9, '2026-09'],
        [10, '2026-10'],
      ]);
    });

    it('moves it with the number the person gives for the open invoice', async () => {
      const ref = await createPhone();
      await createCard('Inter');
      // The invoice due in June is the open one, two months after the first.
      setNow('2026-05-18T15:00:00.000Z');

      const { message, record_again } = await edit(ref, {
        card: 'Inter',
        current_installment: 7,
      });
      expect(message).toContain(
        'A nova começa na parcela 6, na fatura de 2026-05. Com a exclusão, sai do cartão Nubank Roxinho o que esta compra tem nas faturas já fechadas de 2026-04, R$ 200.00 no total.',
      );
      await expect(
        call('save_card_purchase', record_again),
      ).resolves.toMatchObject({
        status: 'done',
        purchase: { card: 'Inter', total_value: 2000 },
        // The last closed invoice stays too, with number 6.
        changed_invoices: [
          { month: '2026-05', after: { amount_still_owed: 200 } },
          { month: '2026-06', after: { amount_still_owed: 200 } },
          { month: '2026-07', after: { amount_still_owed: 200 } },
          { month: '2026-08', after: { amount_still_owed: 200 } },
          { month: '2026-09', after: { amount_still_owed: 200 } },
        ],
      });
    });

    it.each([
      [
        'whose earlier invoice is still open',
        {},
        { closing_day: 18, due_day: 29 },
        { current_installment: 4, invoice_month: '2026-03' },
        1400,
      ],
      [
        'where the same installment is in the next month',
        {
          current_installment: 1,
          invoice_month: '2026-03',
          date: '2026-02-10',
        },
        { closing_day: 5, due_day: 1 },
        { current_installment: 1, invoice_month: '2026-04' },
        2000,
      ],
    ])(
      'moves it whole, without a warning, to a card %s',
      async (_, recorded, cycle, again, owed) => {
        setNow('2026-03-10T15:00:00.000Z');
        const ref = await createPhone(recorded);
        const inter = await createCard('Inter', cycle);

        const { message, record_again } = await edit(ref, { card: 'Inter' });

        expect(message).not.toContain('Com a exclusão');
        expect(message).not.toContain('Fica de fora');
        expect(record_again).toMatchObject(again);
        await expect(
          call('save_card_purchase', record_again),
        ).resolves.toMatchObject({ status: 'done' });
        const { card } = await call('get_cards', { card: inter });
        expect(card.limit_used).toBe(owed);
      },
    );

    // Recorded in March as 4 of 10 in the April invoice, so three months later
    // the July one is open and holds number 7.
    it.each([
      [
        '8 in the open invoice',
        { current_installment: 8 },
        ['2026-07', '2026-08', '2026-09'],
      ],
      [
        '8 in the open invoice, with its month',
        { current_installment: 8, invoice_month: '2026-07' },
        ['2026-07', '2026-08', '2026-09'],
      ],
      [
        '7 in the last closed invoice',
        { current_installment: 7, invoice_month: '2026-06' },
        ['2026-07', '2026-08', '2026-09'],
      ],
      [
        '6 in the open invoice',
        { current_installment: 6 },
        ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11'],
      ],
    ])(
      'corrects the number months later: %s',
      async (_, input, monthsThatOwe) => {
        const ref = await createPhone();
        await createAccount('Conta');
        setNow('2026-06-18T15:00:00.000Z');
        for (const month of ['2026-04', '2026-05', '2026-06']) {
          await call('pay_card_invoice', {
            card: roxinho,
            account: 'Conta',
            month,
          });
        }
        const findOwed = async () => {
          const { invoices } = await call('get_cards', { card: roxinho });

          return invoices
            .filter(({ amount_still_owed }) => amount_still_owed > 0)
            .map(({ month, amount_still_owed }) => [month, amount_still_owed]);
        };
        expect(await findOwed()).toEqual([
          ['2026-07', 200],
          ['2026-08', 200],
          ['2026-09', 200],
          ['2026-10', 200],
        ]);

        await expect(
          confirm('save_card_purchase', {
            action: 'edit',
            record_to_edit: ref,
            ...input,
          }),
        ).resolves.toMatchObject({ status: 'done' });

        expect(await findOwed()).toEqual(
          monthsThatOwe.map((month) => [month, 200]),
        );
      },
    );

    it.each([
      [4, 1400],
      [3, 1600],
    ])(
      'records it again from the last closed invoice when number %i falls there',
      async (current_installment, owed) => {
        const ref = await createPhone();

        const { status, message, record_again } = await edit(ref, {
          current_installment,
          invoice_month: '2026-03',
        });
        expect(status).toBe('refused');
        expect(message).not.toContain('A nova começa');
        await call('save_card_purchase', record_again);
        await call('delete_record', {
          record_type: 'card_purchase',
          record: ref,
        });

        const { card, invoices } = await call('get_cards', { card: roxinho });
        expect(card.limit_used).toBe(owed);
        expect(
          invoices.find(({ amount_still_owed }) => amount_still_owed > 0),
        ).toMatchObject({ month: '2026-03', amount_still_owed: 200 });
      },
    );

    it('refuses the number of an invoice that has not opened yet', async () => {
      const ref = await createPhone();

      await expect(
        edit(ref, { current_installment: 5, invoice_month: '2026-05' }),
      ).resolves.toMatchObject({
        status: 'refused',
        message: expect.stringContaining('a de 2026-04.'),
      });
    });

    it('refuses a number that would start before the first installment, or after the last', async () => {
      const ref = await createPhone();
      const before = await findPurchases();
      setNow('2026-06-18T15:00:00.000Z');

      // 4 in July is 1 in April, the invoice the purchase was recorded in.
      await expect(
        edit(ref, { current_installment: 4 }),
      ).resolves.toMatchObject({
        status: 'needs_confirmation',
        preview: {
          after: { current_installment: 1, invoice_month: '2026-04' },
        },
      });
      const reply = await edit(ref, { current_installment: 3 });
      expect(reply).toMatchObject({
        status: 'refused',
        message: expect.stringContaining(
          'sairia do cartão o que ela tem nas faturas já fechadas de 2026-04, 2026-05, R$ 400.00 no total. Só faça isso se a pessoa disser que essas cobranças não existiram. Na fatura aberta, a de 2026-07, cai a parcela 7. Para corrigir o número, envie só current_installment, com o dessa fatura, a partir de 4.',
        ),
      });
      // Recording it again would take the closed invoices away.
      expect(reply).not.toHaveProperty('record_again');
      await expect(
        edit(ref, { current_installment: 11 }),
      ).resolves.toMatchObject({
        status: 'refused',
        message: expect.stringContaining('installments_count'),
      });
      // The month alone would move the purchase to other invoices.
      await expect(
        edit(ref, { invoice_month: '2026-07' }),
      ).resolves.toMatchObject({
        status: 'refused',
        message: expect.stringContaining('a fatura da parcela atual'),
      });
      expect(await findPurchases()).toEqual(before);
    });

    it.each([
      [
        'the number and the month',
        { current_installment: 1, invoice_month: '2026-01' },
        [3, 'parcelas 1 a 2, R$ 400.00'],
      ],
      [
        'the month alone',
        { invoice_month: '2026-01' },
        [6, 'parcelas 4 a 5, R$ 400.00'],
      ],
      [
        'the month, on another card',
        { card: 'Inter', invoice_month: '2026-02' },
        [5, 'parcela 4, R$ 200.00'],
      ],
    ])(
      'says what stays out before the last closed invoice: %s',
      async (_, input, [current_installment, leftOut]) => {
        const ref = await createPhone();
        await createCard('Inter');

        const { message, record_again } = await edit(ref, input);

        expect(record_again).toMatchObject({
          current_installment,
          invoice_month: '2026-03',
        });
        expect(message).toContain(
          `A nova começa na parcela ${current_installment}, na fatura de 2026-03. Fica de fora: ${leftOut} no total`,
        );
      },
    );

    it('keeps on the card what is in closed invoices, unless the person says it never existed', async () => {
      const ref = await createPhone({ installments_count: 5 });
      const { purchase } = await buy({
        total_value: 1000,
        installments_count: 10,
        date: '2026-02-10',
      });
      setNow('2026-05-18T15:00:00.000Z');
      const before = await findPurchases();
      const refuse = async (record: string, input: object, reason: string) => {
        const reply = await edit(record, input);
        expect(reply).toMatchObject({
          status: 'refused',
          message: expect.stringContaining(reason),
        });
        expect(reply.message).toContain('Não corrija gravando outra');
        expect(reply).not.toHaveProperty('record_again');
        return reply.message;
      };

      // It began in fintrack: its day decides the invoices.
      await refuse(purchase.ref, { current_installment: 6 }, 'corrija só date');
      const message = await refuse(
        ref,
        { installments_count: 1 },
        'nas faturas já fechadas de 2026-04, 2026-05, R$ 400.00 no total',
      );
      expect(message).not.toContain('current_installment');
      await refuse(
        ref,
        { invoice_month: '2026-05' },
        'Nenhuma parcela cai na fatura aberta',
      );
      expect(await findPurchases()).toEqual(before);

      // The number is corrected with the month it was recorded in.
      await expect(
        edit(ref, { current_installment: 3, invoice_month: '2026-04' }),
      ).resolves.toMatchObject({
        status: 'needs_confirmation',
        preview: { after: { current_installment: 3 } },
      });
      // The whole purchase goes along with its day, so nothing is lost.
      await expect(
        edit(purchase.ref, { installments_count: 1 }),
      ).resolves.toMatchObject({
        record_again: { total_value: 1000, date: '2026-02-10' },
      });
    });

    // In the last closed invoice, due in March, since it was recorded.
    it.each([
      [
        'a new purchase that was in progress',
        { total_value: 2000, installments_count: 10 },
        { current_installment: 4, invoice_month: '2026-03' },
        1400,
      ],
      [
        'the same, with the number of the open invoice',
        { total_value: 2000, installments_count: 10 },
        { current_installment: 5 },
        1400,
      ],
      [
        'one payment that was an installment',
        { total_value: 200 },
        {
          installments_count: 10,
          installment_value: 200,
          current_installment: 3,
          invoice_month: '2026-03',
        },
        1600,
      ],
      [
        'installments that were one payment',
        {
          installment_value: 200,
          installments_count: 10,
          current_installment: 1,
          invoice_month: '2026-03',
        },
        { installments_count: 1, total_value: 200 },
        200,
      ],
    ])(
      'offers to record it again when nothing is lost: %s',
      async (_, recorded, input, owed) => {
        const { purchase } = await buy({ date: '2026-02-10', ...recorded });

        const { message, record_again } = await edit(purchase.ref, input);
        expect(message).not.toContain('Com a exclusão');
        expect(message).not.toContain('Fica de fora');
        await expect(
          call('save_card_purchase', record_again),
        ).resolves.toMatchObject({ status: 'done' });
        await confirm('delete_record', {
          record_type: 'card_purchase',
          record: purchase.ref,
        });

        const { card, invoices } = await call('get_cards', { card: roxinho });
        expect(card.limit_used).toBe(owed);
        expect(
          invoices.find(({ amount_still_owed }) => amount_still_owed > 0),
        ).toMatchObject({ month: '2026-03', amount_still_owed: 200 });
      },
    );

    it('refuses a day that does not exist before it gives the data to record again', async () => {
      const ref = await createPhone();
      await createCard('Inter');

      const reply = await edit(ref, { card: 'Inter', date: '2026-02-31' });

      expect(reply).toMatchObject({
        status: 'refused',
        message: expect.stringContaining('um dia que existe'),
      });
      expect(reply).not.toHaveProperty('record_again');
    });

    it('moves it to the invoice of the purchase day on a card that closes earlier', async () => {
      const { purchase } = await buy({
        installment_value: 200,
        installments_count: 10,
        current_installment: 1,
        date: '2026-03-10',
      });
      await createCard('Inter', { closing_day: 5, due_day: 1 });

      const { record_again } = await edit(purchase.ref, { card: 'Inter' });

      expect(record_again).toMatchObject({
        current_installment: 1,
        invoice_month: '2026-05',
      });
      // The invoice the person named had already closed on that day.
      await expect(
        edit(purchase.ref, { card: 'Inter', invoice_month: '2026-04' }),
      ).resolves.toMatchObject({
        message: expect.stringContaining(
          'A nova começa na parcela 1, na fatura de 2026-05. Pergunte à pessoa se é isso.',
        ),
        record_again,
      });
      await expect(
        call('save_card_purchase', record_again),
      ).resolves.toMatchObject({ status: 'done' });
    });

    it('counts every closed invoice that leaves the card, not only the skipped number', async () => {
      const ref = await createPhone();
      await createCard('Inter');
      setNow('2026-06-18T15:00:00.000Z');

      // The number and the month are the ones already recorded.
      const { message, record_again } = await edit(ref, {
        card: 'Inter',
        current_installment: 5,
        invoice_month: '2026-05',
      });

      expect(record_again).toMatchObject({
        current_installment: 6,
        invoice_month: '2026-06',
      });
      expect(message).toContain(
        'nas faturas já fechadas de 2026-04, 2026-05, R$ 400.00 no total',
      );
      expect(message).not.toContain('Fica de fora');
    });

    it('refuses any change in a purchase of an archived card', async () => {
      const { purchase } = await buy({ total_value: 200 });
      await createCard('Inter');
      await prisma.creditCard.updateMany({
        where: { name: 'Nubank Roxinho' },
        data: { archivedAt: new Date('2026-03-18T15:00:00.000Z') },
      });

      // The one recorded there could not be deleted, and would be on two cards.
      const reply = await edit(purchase.ref, { card: 'Inter' });

      expect(reply).toMatchObject({
        status: 'refused',
        message: expect.stringContaining('está arquivado'),
      });
      expect(reply).not.toHaveProperty('record_again');
    });

    it('offers no data to record again a purchase in progress that already ended', async () => {
      const ref = await createPhone({ installments_count: 5 });
      await createCard('Inter');

      // In May the last closed invoice holds the fifth and last installment.
      setNow('2026-05-18T15:00:00.000Z');
      await expect(edit(ref, { card: 'Inter' })).resolves.toMatchObject({
        status: 'refused',
        record_again: { current_installment: 5, invoice_month: '2026-05' },
      });

      setNow('2026-06-18T15:00:00.000Z');
      const reply = await edit(ref, { card: 'Inter' });
      expect(reply).toMatchObject({
        status: 'refused',
        message: expect.stringContaining(
          'no cartão Inter, a última parcela cairia antes da última fatura fechada',
        ),
      });
      expect(reply.message).not.toContain('record_again');
      expect(reply).not.toHaveProperty('record_again');

      // On its own card, there is no number left to correct.
      const ended = await edit(ref, {
        current_installment: 5,
        invoice_month: '2026-01',
      });
      expect(ended).toMatchObject({
        status: 'refused',
        message: expect.stringContaining(
          'Pergunte à pessoa se a compra já terminou: se for isso, exclua esta com delete_record.',
        ),
      });
      expect(ended.message).not.toContain('envie só current_installment');
      expect(ended).not.toHaveProperty('record_again');
    });

    it('says how to divide one payment of an old invoice into installments', async () => {
      const { purchase } = await buy({ total_value: 200, date: '2026-02-10' });
      setNow('2026-05-18T15:00:00.000Z');
      const input = {
        installments_count: 10,
        installment_value: 200,
        date: '2025-12-10',
      };

      await expect(
        edit(purchase.ref, {
          ...input,
          current_installment: 3,
          invoice_month: '2026-03',
        }),
      ).resolves.toMatchObject({
        message: expect.stringContaining(
          'envie de novo sem current_installment e sem invoice_month',
        ),
      });
      const { record_again } = await edit(purchase.ref, input);
      const { purchase: again } = await call(
        'save_card_purchase',
        record_again,
      );
      expect(again).toMatchObject({ total_value: 2000, date: '2025-12-10' });
    });

    it('refuses to change installments into one payment, with the data to record it again', async () => {
      const { purchase } = await buy({
        total_value: 300,
        installments_count: 3,
      });
      const phone = await createPhone();
      const before = await findPurchases();

      const reply = await edit(purchase.ref, { installments_count: 1 });
      expect(reply).toMatchObject({
        status: 'refused',
        message: expect.stringContaining('ser parcelada'),
        record_again: { action: 'create', total_value: 300 },
      });
      const { record_again } = await edit(phone, { installments_count: 1 });
      expect(record_again).toMatchObject({
        total_value: 2000,
        date: '2025-12-20',
      });
      expect(await findPurchases()).toEqual(before);

      for (const data of [reply.record_again, record_again]) {
        const { status, purchase: again } = await call(
          'save_card_purchase',
          data,
        );
        expect(status).toBe('done');
        expect(again.total_value).toBe(data.total_value);
        expect(again).not.toHaveProperty('installments_count');
      }
    });

    it.each([
      ['the kind', { kind: 'REFUND' }, { kind: 'REFUND', total_value: 90 }],
      [
        'one payment into installments',
        { installments_count: 3 },
        { total_value: 90, installments_count: 3 },
      ],
      [
        'the invoice of the current installment',
        {
          installments_count: 3,
          installment_value: 30,
          current_installment: 2,
          invoice_month: '2026-03',
          date: '2026-02-10',
        },
        {
          installment_value: 30,
          installments_count: 3,
          current_installment: 2,
          invoice_month: '2026-03',
        },
      ],
    ])('refuses to change %s', async (_, input, data) => {
      const { purchase } = await buy({ total_value: 90 });
      const before = await findPurchases();

      const reply = await edit(purchase.ref, input);

      expect(reply).toMatchObject({ status: 'refused', record_again: data });
      expect(await findPurchases()).toEqual(before);
    });

    it('shows the invoices before a new value reaches a closed one', async () => {
      // Installments in March, closed, April, open, and May.
      const { purchase } = await buy({
        total_value: 300,
        installments_count: 3,
        date: '2026-02-10',
      });
      const before = await findPurchases();

      const ask = await edit(purchase.ref, { total_value: 600 });

      expect(ask).toMatchObject({
        status: 'needs_confirmation',
        preview: {
          before: { total_value: 300, installment_value: 100 },
          after: { total_value: 600, installment_value: 200 },
          changed_invoices: [
            {
              month: '2026-03',
              before: { status: 'OVERDUE', amount_still_owed: 100 },
              after: { status: 'OVERDUE', amount_still_owed: 200 },
            },
            {
              month: '2026-04',
              before: { amount_still_owed: 100 },
              after: { amount_still_owed: 200 },
            },
            {
              month: '2026-05',
              before: { amount_still_owed: 100 },
              after: { amount_still_owed: 200 },
            },
          ],
        },
      });
      expect(await findPurchases()).toEqual(before);

      // The name of the purchase never reaches an invoice.
      await expect(
        edit(purchase.ref, { description: 'Tênis azul' }),
      ).resolves.toMatchObject({ status: 'done' });

      await expect(
        confirm('save_card_purchase', {
          action: 'edit',
          record_to_edit: purchase.ref,
          total_value: 600,
        }),
      ).resolves.toMatchObject({
        status: 'done',
        before: { total_value: 300 },
        after: { total_value: 600 },
      });
      expect((await findPurchases())[0].totalValue).toBe(600);
    });

    it('shows the credit that moves to another month', async () => {
      await createAccount('Conta');
      const { purchase } = await buy({ total_value: 300, date: '2026-02-10' });
      await buy({ total_value: 150, date: '2026-03-10' });
      await call('pay_card_invoice', { card: roxinho, account: 'Conta' });

      await expect(
        edit(purchase.ref, { total_value: 200 }),
      ).resolves.toMatchObject({
        status: 'needs_confirmation',
        preview: {
          changed_invoices: [
            {
              month: '2026-03',
              before: { amount_still_owed: 0 },
              after: { amount_still_owed: 0, credit_to_next_invoice: 100 },
            },
            {
              month: '2026-04',
              before: { amount_still_owed: 150 },
              after: { amount_still_owed: 50 },
            },
          ],
        },
      });
    });

    it.each([
      ['into', { date: '2026-03-10' }, { date: '2026-02-10' }, [90, 0]],
      ['out of', { date: '2026-02-10' }, { date: '2026-03-10' }, [0, 90]],
    ])(
      'asks before a new date moves a purchase %s a closed invoice',
      async (_, from, to, [march, april]) => {
        const { purchase } = await buy({ total_value: 90, ...from });
        const before = await findPurchases();

        await expect(edit(purchase.ref, to)).resolves.toMatchObject({
          status: 'needs_confirmation',
          preview: {
            changed_invoices: [
              { month: '2026-03', after: { amount_still_owed: march } },
              { month: '2026-04', after: { amount_still_owed: april } },
            ],
          },
        });
        expect(await findPurchases()).toEqual(before);
      },
    );

    it('changes directly what is only in the open invoice and after it', async () => {
      const { purchase } = await buy({
        total_value: 300,
        installments_count: 3,
      });

      await expect(
        edit(purchase.ref, { installments_count: 2 }),
      ).resolves.toMatchObject({
        status: 'done',
        after: { total_value: 300, installment_value: 150 },
        changed_invoices: [
          { month: '2026-04', after: { amount_still_owed: 150 } },
          { month: '2026-05', after: { amount_still_owed: 150 } },
          { month: '2026-06', after: { amount_still_owed: 0 } },
        ],
      });
      await expect(
        edit(purchase.ref, { installment_value: 99.9 }),
      ).resolves.toMatchObject({ after: { total_value: 199.8 } });
    });

    it('clears the category of a refund and only of a refund', async () => {
      const { purchase: refund } = await buy({
        kind: 'REFUND',
        total_value: 50,
      });
      const { purchase } = await buy({ total_value: 50 });

      await expect(edit(refund.ref, { category: null })).resolves.toMatchObject(
        { status: 'done', after: { category: null } },
      );
      await expect(
        edit(purchase.ref, { category: null }),
      ).resolves.toMatchObject({ status: 'needs_choice' });
    });
  });

  describe('subscriptions', () => {
    it('says when the next charge comes and returns the one already made', async () => {
      await expect(subscribe()).resolves.toMatchObject({
        status: 'done',
        recurring_charge: {
          ref: expect.stringMatching(/^recurring_charge:/),
          card: 'Nubank Roxinho',
          description: 'Netflix',
          value: 39.9,
          category: 'Serviços digitais > Streaming',
          first_charge_date: '2026-03-20',
          next_charge_date: '2026-03-20',
        },
        purchases_already_recorded: [],
      });
      await expect(
        subscribe({ description: 'Spotify', first_charge_date: undefined }),
      ).resolves.toMatchObject({
        recurring_charge: {
          first_charge_date: '2026-03-18',
          next_charge_date: '2026-04-18',
        },
        purchases_already_recorded: [
          {
            ref: expect.stringMatching(/^card_purchase:/),
            date: '2026-03-18',
          },
        ],
      });
    });

    it('shows the paid invoice that owes again after a first charge in the past', async () => {
      await createAccount('Conta');
      await buy({ total_value: 100, date: '2026-02-10' });
      await call('pay_card_invoice', { card: roxinho, account: 'Conta' });

      await expect(
        subscribe({ value: 40, first_charge_date: '2026-02-15' }),
      ).resolves.toMatchObject({
        status: 'done',
        changed_invoices: [
          {
            month: '2026-03',
            before: { status: 'PAID', amount_still_owed: 0 },
            after: { status: 'OVERDUE', amount_still_owed: 40 },
          },
          {
            month: '2026-04',
            before: { amount_still_owed: 0 },
            after: { amount_still_owed: 40 },
          },
        ],
      });
    });

    it('cancels "Netflix" without asking which of the three cards it is in', async () => {
      await createCard('Inter');
      await createCard('Itaú Black');
      await subscribe({ card: 'Inter' });
      await subscribe({ card: 'Itaú Black', description: 'Spotify' });
      const before = await findSubscriptions();

      const ask = await call('cancel_recurring_charge', {
        recurring_charge: 'netflix',
      });

      expect(ask).toMatchObject({
        status: 'needs_confirmation',
        preview: {
          recurring_charge: {
            description: 'Netflix',
            card: 'Inter',
            value: 39.9,
          },
        },
      });
      expect(JSON.stringify(ask.preview)).toContain('retomar');
      expect(await findSubscriptions()).toEqual(before);

      await expect(
        call('cancel_recurring_charge', {
          recurring_charge: 'netflix',
          confirmation_code: ask.confirmation_code,
        }),
      ).resolves.toMatchObject({ status: 'done' });
      const [netflix, spotify] = await findSubscriptions();
      expect(netflix.cancelledAt).toBeTruthy();
      expect(spotify.cancelledAt).toBeNull();

      await expect(
        call('cancel_recurring_charge', { recurring_charge: 'netflix' }),
      ).resolves.toMatchObject({
        status: 'refused',
        message: expect.stringContaining('está cancelada'),
      });
    });

    it('asks which one when two cards have it', async () => {
      await createCard('Inter');
      await subscribe();
      await subscribe({ card: 'Inter' });

      const reply = await call('save_recurring_charge', {
        action: 'edit',
        record_to_edit: 'Netflix',
        value: 44.9,
      });

      expect(reply.status).toBe('needs_choice');
      expect(
        reply.choices[0].candidates.map(({ detail }) => detail).sort(),
      ).toEqual([
        'R$ 39.90 por mês, cartão Inter',
        'R$ 39.90 por mês, cartão Nubank Roxinho',
      ]);
    });

    it('changes the next charges and keeps the one already made', async () => {
      await subscribe({ first_charge_date: '2026-03-15' });

      await expect(
        call('save_recurring_charge', {
          action: 'edit',
          record_to_edit: 'netflix',
          value: 44.9,
        }),
      ).resolves.toMatchObject({
        status: 'done',
        before: { value: 39.9 },
        after: { value: 44.9, next_charge_date: '2026-04-15' },
      });
      expect((await findPurchases())[0].totalValue).toBe(39.9);
    });

    it('refuses another card or first charge, with the data to record it again', async () => {
      const inter = await createCard('Inter');
      await subscribe({ first_charge_date: '2026-03-15' });
      const before = await findSubscriptions();
      const edit = (input: object) =>
        call('save_recurring_charge', {
          action: 'edit',
          record_to_edit: 'Netflix',
          ...input,
        });

      const reply = await edit({ card: 'Inter' });
      expect(reply).toMatchObject({
        status: 'refused',
        message: expect.stringContaining('cancel_recurring_charge'),
        record_again: {
          action: 'create',
          card: inter,
          description: 'Netflix',
          value: 39.9,
          // The charge of March 15 already is on the old card.
          first_charge_date: '2026-04-15',
        },
      });
      expect(reply.message).not.toContain('todo dia');
      await expect(
        edit({ first_charge_date: '2026-03-25' }),
      ).resolves.toMatchObject({
        status: 'refused',
        message: expect.stringContaining('Já há uma cobrança em 2026-03'),
        record_again: { card: roxinho, first_charge_date: '2026-03-25' },
      });
      await expect(
        edit({ first_charge_date: '2026-05-15' }),
      ).resolves.toMatchObject({
        message: expect.stringContaining(
          'As cobranças de 2026-04-15 até antes de 2026-05-15 ficam de fora',
        ),
        record_again: { first_charge_date: '2026-05-15' },
      });
      expect(await findSubscriptions()).toEqual(before);

      await expect(
        call('save_recurring_charge', reply.record_again),
      ).resolves.toMatchObject({ status: 'done' });
    });

    it.each([
      [
        'after the old one, in a month already charged',
        '2026-02-10',
        '2026-02-15',
        '2026-04-15',
        ['2026-02-10', '2026-03-10', '2026-04-15'],
      ],
      [
        'before the old one, in a month not charged yet',
        '2026-02-25',
        '2026-02-10',
        '2026-03-10',
        ['2026-02-25', '2026-03-10', '2026-04-10'],
      ],
    ])(
      'charges each month once after a first charge moves to a day %s',
      async (_, oldDate, newDate, recordedDate, chargeDates) => {
        const { recurring_charge } = await subscribe({
          value: 40,
          first_charge_date: oldDate,
        });

        const reply = await call('save_recurring_charge', {
          action: 'edit',
          record_to_edit: recurring_charge.ref,
          first_charge_date: newDate,
        });
        await call('save_recurring_charge', reply.record_again);
        await confirm('cancel_recurring_charge', {
          recurring_charge: recurring_charge.ref,
        });

        setNow('2026-04-20T15:00:00.000Z');
        const months = await Promise.all(
          [
            { from: '2026-02-01', to: '2026-02-28' },
            { from: '2026-03-01', to: '2026-03-31' },
            { from: '2026-04-01', to: '2026-04-30' },
          ].map((period) => call('get_spending', period)),
        );
        expect(months.map(({ total }) => total)).toEqual([40, 40, 40]);
        expect(
          months.flatMap(({ items }) => items.map(({ date }) => date)),
        ).toEqual(chargeDates);
        expect(reply).toMatchObject({
          status: 'refused',
          message: expect.stringContaining('save_card_purchase'),
          record_again: { first_charge_date: recordedDate },
        });
      },
    );

    it('keeps the day asked when the subscription has not charged yet', async () => {
      await subscribe({ first_charge_date: '2026-04-10' });

      await expect(
        call('save_recurring_charge', {
          action: 'edit',
          record_to_edit: 'Netflix',
          first_charge_date: '2026-03-10',
        }),
      ).resolves.toMatchObject({
        status: 'refused',
        message: expect.stringContaining('as cobranças desde 2026-03-10'),
        record_again: { first_charge_date: '2026-03-10' },
      });
    });

    it('refuses a first charge before the last closed invoice when nothing was charged yet', async () => {
      await subscribe({ first_charge_date: '2026-04-10' });

      const reply = await call('save_recurring_charge', {
        action: 'edit',
        record_to_edit: 'Netflix',
        first_charge_date: '2026-01-10',
      });

      expect(reply).toMatchObject({
        status: 'refused',
        message: expect.stringContaining('a partir de 2026-01-28'),
      });
      expect(reply.record_again).toBeUndefined();
    });

    it('warns of a second charge in the month only while the month has one', async () => {
      const askFor25 = () =>
        call('save_recurring_charge', {
          action: 'edit',
          record_to_edit: 'Netflix',
          first_charge_date: '2026-03-25',
        });
      const { recurring_charge, purchases_already_recorded } = await subscribe({
        first_charge_date: '2026-03-10',
      });

      // Corrected once: the charge of March stays on the cancelled subscription.
      await subscribe({ first_charge_date: '2026-04-15' });
      await confirm('cancel_recurring_charge', {
        recurring_charge: recurring_charge.ref,
      });
      expect((await askFor25()).message).toContain(
        'Já há uma cobrança em 2026-03',
      );

      await call('delete_record', {
        record_type: 'card_purchase',
        record: purchases_already_recorded[0].ref,
      });
      expect((await askFor25()).message).not.toContain('Já há uma cobrança');
    });

    it('offers a first charge that the API takes when two invoices closed in the same month', async () => {
      const inter = await createCard('Inter', { closing_day: 3, due_day: 10 });
      await subscribe({ card: 'Inter', first_charge_date: '2026-03-28' });
      // The May invoice now closes on April 25, after the April one on April 3.
      setNow('2026-04-10T15:00:00.000Z');
      await confirm('save_card', {
        action: 'edit',
        record_to_edit: inter,
        closing_day: 25,
        due_day: 5,
      });
      setNow('2026-04-27T15:00:00.000Z');

      const reply = await call('save_recurring_charge', {
        action: 'edit',
        record_to_edit: 'Netflix',
        first_charge_date: '2026-03-01',
      });

      expect(reply.record_again.first_charge_date).toBe('2026-04-28');
      expect(reply.message).toContain('todo dia 28, e não mais no dia 1.');
      await expect(
        call('save_recurring_charge', reply.record_again),
      ).resolves.toMatchObject({ status: 'done' });
    });

    it('says that the charge day changes when the next charge falls in a short month', async () => {
      setNow('2026-02-05T15:00:00.000Z');
      await createCard('Inter');
      await subscribe({ first_charge_date: '2026-01-31' });

      const reply = await call('save_recurring_charge', {
        action: 'edit',
        record_to_edit: 'Netflix',
        card: 'Inter',
      });

      expect(reply).toMatchObject({
        status: 'refused',
        record_again: { first_charge_date: '2026-02-28' },
      });
      expect(reply.message).toContain('todo dia 28, e não mais no dia 31');
    });

    it('says the same when the day asked does not exist in the month of the next charge', async () => {
      setNow('2026-02-05T15:00:00.000Z');
      await subscribe({ first_charge_date: '2026-01-10' });
      const edit = (first_charge_date: string) =>
        call('save_recurring_charge', {
          action: 'edit',
          record_to_edit: 'Netflix',
          first_charge_date,
        });

      const reply = await edit('2026-01-31');

      expect(reply).toMatchObject({
        status: 'refused',
        record_again: { first_charge_date: '2026-02-28' },
      });
      expect(reply.message).toContain('todo dia 28, e não mais no dia 31');
      // January already has its charge: day 31 can only come back in March.
      expect(reply.message).toContain('o primeiro dia 31 depois de 2026-02-28');

      await expect(edit('2026-01-32')).resolves.toMatchObject({
        status: 'refused',
        message: expect.stringContaining('um dia que existe'),
      });
    });
  });

  describe('get_cards', () => {
    it('shows what each card owes and the active subscriptions of all of them', async () => {
      const inter = await createCard('Inter', { closing_day: 10, due_day: 20 });
      await buy({ total_value: 120, date: '2026-02-10' });
      await buy({ total_value: 300, installments_count: 3 });
      const { recurring_charge: netflix } = await subscribe();
      const { recurring_charge: spotify } = await subscribe({
        card: 'Inter',
        description: 'Spotify',
        value: 21.9,
      });
      await subscribe({ description: 'Academia' });
      await confirm('cancel_recurring_charge', {
        recurring_charge: 'Academia',
      });

      const reply = await call('get_cards');

      expect(reply).toMatchObject({
        status: 'done',
        today: '2026-03-18',
        total_owed: 420,
        cards: [
          { ref: inter, name: 'Inter', limit_used: 0, unpaid_invoices: [] },
          {
            ref: roxinho,
            limit: 9000,
            limit_used: 420,
            limit_available: 8580,
            open_invoice: {
              month: '2026-04',
              due_date: '2026-04-05',
              amount_still_owed: 100,
            },
            unpaid_invoices: [
              { month: '2026-03', status: 'OVERDUE', amount_still_owed: 120 },
            ],
          },
        ],
        recurring_charges: [
          { ref: netflix.ref, description: 'Netflix', card: 'Nubank Roxinho' },
          { ref: spotify.ref, description: 'Spotify', card: 'Inter' },
        ],
      });
      expect(reply.recurring_charges).toHaveLength(2);
      expect(reply.invoices_by_month).toHaveLength(13);
    });

    it('brings the purchases of the open and the last closed invoices, or of the month asked', async () => {
      await createAccount('Conta');
      await buy({
        description: 'Antiga',
        total_value: 10,
        date: '2025-04-10',
      });
      await buy({
        description: 'Fechada',
        total_value: 20,
        date: '2026-02-10',
      });
      await buy({
        description: 'Aberta',
        total_value: 90,
        installments_count: 3,
        date: '2026-03-10',
      });
      const { payment } = await call('pay_card_invoice', {
        card: roxinho,
        account: 'Conta',
        month: '2026-03',
      });

      const reply = await call('get_cards', { card: 'Nubank Roxinho' });

      expect(reply.purchases).toMatchObject({
        total_items: 2,
        items: [
          {
            ref: expect.stringMatching(/^card_purchase:/),
            invoice_month: '2026-04',
            description: 'Aberta',
            value: 30,
            installment_number: 1,
            installments_count: 3,
            total_value: 90,
          },
          { invoice_month: '2026-03', description: 'Fechada', value: 20 },
        ],
      });
      expect(reply.payments).toEqual([
        {
          ref: payment.ref,
          invoice_month: '2026-03',
          value: 20,
          date: '2026-03-18',
          account: 'Conta',
        },
      ]);
      expect(reply.invoices.length).toBeGreaterThanOrEqual(13);

      await expect(
        call('get_cards', { card: roxinho, month: '2025-05' }),
      ).resolves.toMatchObject({
        invoices: [{ month: '2025-05', amount_still_owed: 10 }],
        purchases: { total_items: 1, items: [{ description: 'Antiga' }] },
      });
      for (const input of [
        { month: '2026-03' },
        { card: roxinho, month: '9999-12' },
      ]) {
        await expect(call('get_cards', input)).resolves.toMatchObject({
          status: 'refused',
        });
      }
    });

    it('gives the last purchase recorded first within a day, and the site the first one', async () => {
      const names = ['Pão', 'Leite', 'Ovos', 'Café', 'Suco'];
      const refs = [];
      for (const description of names) {
        const { purchase } = await buy({ description, total_value: 10 });
        refs.push(purchase.ref);
      }
      // An edit moves the row to another place in the table.
      await call('save_card_purchase', {
        action: 'edit',
        record_to_edit: refs[0],
        total_value: 9,
      });

      const { purchases } = await call('get_cards', { card: roxinho });
      expect(purchases.items.map(({ description }) => description)).toEqual(
        [...names].reverse(),
      );
      const { invoices } = await site('get', `/cards/${idOf(roxinho)}`);
      const { entries } = invoices.find(({ month }) => month === '2026-04');
      expect(entries.map(({ description }) => description)).toEqual(names);
    });

    it('keeps the payments of a day in the order of recording, and the account of the last one', async () => {
      await buy({ total_value: 100, date: '2026-02-10' });
      const refs = [];
      for (const account of ['Conta', 'Inter', 'Caixa']) {
        await createAccount(account);
        const { payment } = await call('pay_card_invoice', {
          card: roxinho,
          account,
          month: '2026-03',
          value: 10,
        });
        refs.push(payment.ref);
      }
      await call('save_transaction', {
        action: 'edit',
        record_to_edit: refs[0],
        name: 'Primeiro pagamento',
      });

      const { payments } = await call('get_cards', { card: roxinho });
      expect(payments.map(({ ref }) => ref)).toEqual(refs);
      const card = await site('get', `/cards/${idOf(roxinho)}`);
      const caixa = await prisma.bankAccount.findFirst({
        where: { name: 'Caixa', user: { email: ana.email } },
      });
      expect(card.lastPaymentBankAccountId).toBe(caixa.id);
    });

    it('stays under 40 thousand characters with 13 invoices of 40 purchases', async () => {
      const { id: categoryId } = await prisma.category.findFirst({
        where: { key: 'household_items', user: { email: ana.email } },
      });
      for (let month = 0; month < 13; month++) {
        for (let index = 0; index < 40; index++) {
          const invoiceMonth = new Date(Date.UTC(2025, 9 + month, 1));
          await prisma.cardPurchase.create({
            data: {
              creditCardId: idOf(roxinho),
              categoryId,
              kind: 'PURCHASE',
              description: `Compra com um nome comprido número ${index}`,
              totalValue: 1234.56,
              purchaseDate: new Date(Date.UTC(2025, 8 + month, 5, 12)),
              installmentsCount: 10,
              installments: {
                create: { number: 3, value: 123.45, invoiceMonth },
              },
            },
          });
        }
      }

      const reply = await call('get_cards', { card: roxinho });

      expect(JSON.stringify(reply).length).toBeLessThan(40000);
      expect(reply.invoices).toHaveLength(13);
      expect(reply.purchases).toMatchObject({
        total_items: 80,
        next_offset: 50,
      });
      expect(reply.purchases.items).toHaveLength(50);
      expect(reply.purchases.items.every(({ ref }) => ref)).toBe(true);

      const rest = await call('get_cards', { card: roxinho, offset: 50 });
      const refs = [reply, rest].flatMap(({ purchases }) =>
        purchases.items.map(({ ref }) => ref),
      );
      expect(new Set(refs).size).toBe(80);
    });
  });

  it('never reaches the cards, purchases or subscriptions of another person', async () => {
    const bruno = await createUser(app, 'Bruno');
    await createCard('Cartão do Bruno', {}, bruno);
    await call(
      'save_bank_account',
      {
        action: 'create',
        name: 'Conta do Bruno',
        type: 'CHECKING',
        initial_balance: 0,
      },
      bruno,
    );
    const { purchase } = await buy({ total_value: 90 });
    const { recurring_charge } = await subscribe();
    const before = [
      await findCards(),
      await findPurchases(),
      await findSubscriptions(),
    ];

    for (const [name, input] of [
      ['get_cards', { card: roxinho }],
      ['save_card', { action: 'edit', record_to_edit: roxinho, name: 'x' }],
      ['archive_card', { card: roxinho }],
      ['pay_card_invoice', { card: roxinho, account: 'Conta do Bruno' }],
      [
        'set_invoice_opening_adjustment',
        { card: roxinho, month: '2026-04', amount_still_owed: 1 },
      ],
      [
        'save_card_purchase',
        { action: 'edit', record_to_edit: purchase.ref, total_value: 1 },
      ],
      [
        'save_recurring_charge',
        { action: 'edit', record_to_edit: recurring_charge.ref, value: 1 },
      ],
      ['cancel_recurring_charge', { recurring_charge: recurring_charge.ref }],
    ] as const) {
      const reply = await call(name, input, bruno);

      expect(['refused', 'needs_choice']).toContain(reply.status);
      expect(JSON.stringify(reply)).not.toContain('Nubank Roxinho');
    }
    expect([
      await findCards(),
      await findPurchases(),
      await findSubscriptions(),
    ]).toEqual(before);
  });
});
