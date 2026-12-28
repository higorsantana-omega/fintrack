import { INestApplication, Logger } from '@nestjs/common';
import { PrismaService } from 'src/database/prisma.service';
import { DebtsService } from 'src/modules/debts/debts.service';
import {
  callSite,
  callTool,
  createUser,
  setNow,
  startApp,
  stopApp,
} from './harness';

type User = Awaited<ReturnType<typeof createUser>>;

describe('MCP tools for goals, debts and borrowers', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let ana: User;
  let nubank: string;

  const call = (name: string, input?: object, user = ana) =>
    callTool(app, user.key, name, input);
  const readSite = (path: string) => callSite(app, ana, 'get', path);
  const idOf = (ref: string) => ref.split(':')[1];

  const createAccount = async (name: string, user = ana) => {
    const { account } = await call(
      'save_bank_account',
      { action: 'create', name, type: 'CHECKING', initial_balance: 5000 },
      user,
    );
    return account.ref as string;
  };
  const getBalance = async (name: string) => {
    const { accounts } = await call('list_bank_accounts');
    return accounts.find((account) => account.name === name).current_balance;
  };
  const ofAna = () => ({ user: { email: ana.email } });
  const findTransactions = () =>
    prisma.transaction.findMany({
      where: ofAna(),
      orderBy: [{ date: 'asc' }, { value: 'asc' }, { id: 'asc' }],
    });

  /** The whole ledger of Ana, to prove that a call wrote nothing. */
  const readAll = async () => ({
    transactions: await findTransactions(),
    goals: await prisma.goal.findMany({
      where: ofAna(),
      include: { skippedMonths: true },
      orderBy: { id: 'asc' },
    }),
    debts: await prisma.debt.findMany({
      where: ofAna(),
      include: { installments: { orderBy: { number: 'asc' } } },
      orderBy: { id: 'asc' },
    }),
    borrowers: await prisma.borrower.findMany({
      where: ofAna(),
      orderBy: { id: 'asc' },
    }),
  });
  const expectNothingWritten = async <Reply>(run: () => Promise<Reply>) => {
    const before = await readAll();
    const reply = await run();
    expect(await readAll()).toEqual(before);
    return reply;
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

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });
  afterAll(() => stopApp(app));

  describe('goals', () => {
    const createGoal = async (input: object = {}) => {
      const { goal } = await call('save_goal', {
        action: 'create',
        name: 'Viagem',
        target_amount: 10000,
        monthly_contribution: 500,
        initial_saved: 1000,
        contribution_day: 5,
        start_date: '2026-01-01',
        end_date: '2026-12-31',
        account: 'Nubank',
        ...input,
      });
      // The database fills this column with the real clock, not with the false one.
      await prisma.goal.update({
        where: { id: idOf(goal.ref) },
        data: { createdAt: new Date('2026-01-01T15:00:00.000Z') },
      });
      return goal;
    };
    const contribute = (input: object = {}) =>
      call('add_goal_contribution', { goal: 'Viagem', ...input });

    it('shows the projection and the suggested contribution of the site', async () => {
      const goal = await createGoal();

      const reply = await call('get_goals', { goal: 'viagem' });

      expect(reply).toEqual({
        status: 'done',
        goal: {
          ref: goal.ref,
          name: 'Viagem',
          status: 'IN_PROGRESS',
          target_reached: false,
          target_amount: 10000,
          total_saved: 1000,
          missing_amount: 9000,
          monthly_contribution: 500,
          initial_saved: 1000,
          contribution_day: 5,
          start_date: '2026-01-01',
          end_date: '2026-12-31',
          account: 'Nubank',
          projection: {
            months_left: 12,
            projected_total: 7000,
            projected_shortfall: 3000,
            suggested_monthly_contribution: 750,
          },
          history: { total_items: 0, items: [] },
        },
      });

      await expect(readSite(`/goals/${idOf(goal.ref)}`)).resolves.toMatchObject(
        {
          planning: {
            remainingMonths: 12,
            projection: 7000,
            missing: 3000,
            suggestion: 750,
          },
        },
      );

      setNow('2027-01-10T15:00:00.000Z');
      const { goal: ended } = await call('get_goals', { goal: 'Viagem' });
      expect(ended.status).toBe('COMPLETED');
      expect(ended).not.toHaveProperty('projection');
    });

    it('lists every goal with the totals, and the history of one, the newest first', async () => {
      await createGoal();
      await createGoal({ name: 'Reserva', initial_saved: 0 });
      const first = await contribute({ date: '2026-02-05', value: 200.1 });
      const second = await contribute({ value: 300.2 });
      await call('resolve_goal_reminder', {
        goal: 'Viagem',
        month: '2026-01',
        action: 'SKIP',
      });

      await expect(call('get_goals')).resolves.toMatchObject({
        total_saved: 1500.3,
        monthly_contribution: 1000,
        total_items: 2,
        items: expect.arrayContaining([
          expect.objectContaining({
            name: 'Viagem',
            total_saved: 1500.3,
            missing_amount: 8499.7,
          }),
          expect.objectContaining({ name: 'Reserva', total_saved: 0 }),
        ]),
      });
      const { goal } = await call('get_goals', { goal: 'Viagem' });
      expect(goal.history.items).toEqual([
        {
          ref: second.contribution.ref,
          kind: 'CONTRIBUTION',
          date: '2026-03-18',
          value: 300.2,
          account: 'Nubank',
        },
        {
          ref: first.contribution.ref,
          kind: 'CONTRIBUTION',
          date: '2026-02-05',
          value: 200.1,
          account: 'Nubank',
        },
        // Nothing can change this mark, so it has no reference.
        { kind: 'SKIPPED', month: '2026-01' },
      ]);
    });

    it('gives the last contribution recorded first within a day', async () => {
      await createGoal();
      const values = [10, 20, 30, 40, 50];
      const refs = [];
      for (const value of values) {
        refs.push((await contribute({ value })).contribution.ref);
      }
      // An edit moves the row to another place in the table.
      await call('save_transaction', {
        action: 'edit',
        record_to_edit: refs[0],
        name: 'Primeiro aporte',
      });

      const { goal } = await call('get_goals', { goal: 'Viagem' });
      expect(goal.history.items.map(({ value }) => value)).toEqual(
        [...values].reverse(),
      );
      const { history } = await readSite(`/goals/${idOf(goal.ref)}`);
      expect(history.map(({ value }) => value)).toEqual(values);
    });

    it('starts today with nothing saved when the person did not say, and lists all that is missing', async () => {
      await expect(
        call('save_goal', { action: 'create' }),
      ).resolves.toMatchObject({
        status: 'needs_choice',
        message: expect.stringContaining(
          'Campos que faltam: name, target_amount, monthly_contribution, contribution_day, end_date.',
        ),
        choices: [{ field: 'account', candidates: [{ ref: nubank }] }],
      });

      await expect(
        createGoal({ start_date: undefined, initial_saved: undefined }),
      ).resolves.toMatchObject({
        status: 'IN_PROGRESS',
        start_date: '2026-03-18',
        initial_saved: 0,
      });
    });

    it('keeps the start, the end and the amounts when only the name changes', async () => {
      await createGoal();
      const { goals } = await readAll();

      const reply = await call('save_goal', {
        action: 'edit',
        record_to_edit: 'Viagem',
        name: 'Viagem de julho',
      });

      expect((await readAll()).goals).toEqual([
        { ...goals[0], name: 'Viagem de julho' },
      ]);
      expect(reply).toMatchObject({
        status: 'done',
        before: { name: 'Viagem', start_date: '2026-01-01' },
        after: { name: 'Viagem de julho', end_date: '2026-12-31' },
      });
    });

    it('stores the day and the account sent on an edit', async () => {
      await createGoal();
      const inter = await createAccount('Inter');

      await call('save_goal', {
        action: 'edit',
        record_to_edit: 'Viagem',
        end_date: '2026-11-30',
        account: 'inter',
      });

      expect((await readAll()).goals).toMatchObject([
        {
          startDate: new Date('2026-01-01T00:00:00.000Z'),
          endDate: new Date('2026-11-30T00:00:00.000Z'),
          bankAccountId: idOf(inter),
        },
      ]);
    });

    it('takes money out of the account of the goal, by default the monthly value today', async () => {
      await createGoal();

      const reply = await contribute();

      expect(reply).toMatchObject({
        status: 'done',
        contribution: {
          ref: expect.stringMatching(/^transaction:/),
          value: 500,
          date: '2026-03-18',
          account: 'Nubank',
        },
        goal: { total_saved: 1500, missing_amount: 8500 },
      });
      expect(await findTransactions()).toMatchObject([
        {
          id: idOf(reply.contribution.ref),
          type: 'EXPENSE',
          name: 'Aporte: Viagem',
          goalId: idOf(reply.goal.ref),
        },
      ]);
      expect(await getBalance('Nubank')).toBe(4500);
    });

    it('explains why a goal takes no contribution', async () => {
      await createGoal({ name: 'Moto', start_date: '2026-05-01' });
      await createGoal({ name: 'Curso', initial_saved: 10000 });
      await createGoal({ name: 'Natal', end_date: '2026-03-17' });

      for (const [goal, reason] of [
        ['Moto', 'só começa em 2026-05-01'],
        ['Curso', 'já atingiu o valor'],
        ['Natal', 'terminou em 2026-03-17'],
      ]) {
        const reply = await expectNothingWritten(() => contribute({ goal }));
        expect(reply.status).toBe('refused');
        expect(reply.message).toContain(reason);
      }
    });

    describe('resolve_goal_reminder', () => {
      const resolve = (input: object) =>
        call('resolve_goal_reminder', { goal: 'Viagem', ...input });

      it('skips a pending month at once, without moving money', async () => {
        await createGoal();

        await expect(
          resolve({ action: 'SKIP', month: '2026-02' }),
        ).resolves.toMatchObject({
          status: 'done',
          month: '2026-02',
          goal: { total_saved: 1000 },
        });
        const { goals, transactions } = await readAll();
        expect(transactions).toEqual([]);
        expect(goals[0].skippedMonths).toMatchObject([
          { month: new Date('2026-02-01T00:00:00.000Z') },
        ]);
      });

      it('asks for the month when more than one is pending, and takes the only one', async () => {
        await createGoal();

        await expect(
          expectNothingWritten(() => resolve({ action: 'CONFIRM' })),
        ).resolves.toMatchObject({
          status: 'needs_choice',
          choices: [
            {
              field: 'month',
              candidates: [
                { month: '2026-01', due_date: '2026-01-05' },
                { month: '2026-02', due_date: '2026-02-05' },
                { month: '2026-03', due_date: '2026-03-05' },
              ],
            },
          ],
        });

        await resolve({ action: 'SKIP', month: '2026-01' });
        await resolve({ action: 'SKIP', month: '2026-02' });
        // Dated on the due day, not today, with the monthly value.
        await expect(resolve({ action: 'CONFIRM' })).resolves.toMatchObject({
          status: 'done',
          month: '2026-03',
          contribution: { value: 500, date: '2026-03-05', account: 'Nubank' },
          goal: { total_saved: 1500 },
        });
      });

      it('refuses a month that is not due yet, and a goal with nothing pending', async () => {
        await createGoal({ start_date: '2026-03-01' });

        const early = await expectNothingWritten(() =>
          resolve({ action: 'SKIP', month: '2026-04' }),
        );
        expect(early.status).toBe('refused');
        expect(early.message).toContain('Pendentes: 2026-03.');

        await resolve({ action: 'SKIP' });
        const nothing = await expectNothingWritten(() =>
          resolve({ action: 'CONFIRM' }),
        );
        expect(nothing.status).toBe('refused');
        expect(nothing.message).toContain('add_goal_contribution');
      });

      it('refuses a value for a month that is being skipped', async () => {
        await createGoal();

        await expect(
          expectNothingWritten(() =>
            resolve({ action: 'SKIP', month: '2026-02', value: 100 }),
          ),
        ).resolves.toMatchObject({ status: 'refused' });
      });
    });

    describe('archive_goal', () => {
      const archive = (input: object = {}) =>
        call('archive_goal', { goal: 'Viagem', ...input });

      it('asks about the money, shows how much returns to each account, and returns it', async () => {
        await createGoal();
        const { contribution } = await contribute({ value: 300 });
        await contribute({ value: 200 });
        await createAccount('Inter');
        await prisma.transaction.update({
          where: { id: idOf(contribution.ref) },
          data: { bankAccountId: idOf((await getAccount('Inter')).ref) },
        });

        const question = await expectNothingWritten(() => archive());
        expect(question).toMatchObject({
          status: 'needs_choice',
          choices: [
            {
              field: 'return_money',
              candidates: [{ value: true }, { value: false }],
            },
          ],
        });
        expect(question).not.toHaveProperty('confirmation_code');

        const ask = await expectNothingWritten(() =>
          archive({ return_money: true }),
        );
        expect(ask.status).toBe('needs_confirmation');
        expect(ask.preview.total_returned).toBe(500);
        expect(ask.preview.returned_to_accounts).toHaveLength(2);
        expect(ask.preview.returned_to_accounts).toEqual(
          expect.arrayContaining([
            { account: 'Inter', value: 300 },
            { account: 'Nubank', value: 200 },
          ]),
        );

        // The other answer is another action: the code does not serve it.
        await expect(
          expectNothingWritten(() =>
            archive({
              return_money: false,
              confirmation_code: ask.confirmation_code,
            }),
          ),
        ).resolves.toMatchObject({ status: 'needs_confirmation' });

        const reply = await archive({
          return_money: true,
          confirmation_code: ask.confirmation_code,
        });
        expect(reply).toMatchObject({
          status: 'done',
          before: { status: 'IN_PROGRESS' },
          after: { status: 'ARCHIVED' },
        });
        expect(reply.returned_to_accounts).toHaveLength(2);
        expect(reply.returned_to_accounts[0]).toEqual({
          ref: expect.stringMatching(/^transaction:/),
          account: expect.any(String),
          value: expect.any(Number),
          date: '2026-03-18',
        });
        expect(await getBalance('Nubank')).toBe(5000);
        expect(await getBalance('Inter')).toBe(5000);

        await expect(
          expectNothingWritten(() => archive({ return_money: true })),
        ).resolves.toMatchObject({
          status: 'refused',
          message: expect.stringContaining('já está arquivada'),
        });
      });

      it('shows a new preview when a contribution came in between', async () => {
        await createGoal();
        await contribute();
        const { confirmation_code } = await archive({ return_money: true });
        await contribute({ value: 50 });

        await expect(
          expectNothingWritten(() =>
            archive({ return_money: true, confirmation_code }),
          ),
        ).resolves.toMatchObject({
          status: 'needs_confirmation',
          preview: { total_returned: 550 },
        });
      });

      it('leaves the accounts alone when the person keeps the money saved', async () => {
        await createGoal();
        await contribute();
        const input = { return_money: false };

        const ask = await archive(input);
        expect(ask.preview.returned_to_accounts).toEqual([]);

        await archive({ ...input, confirmation_code: ask.confirmation_code });
        expect(await getBalance('Nubank')).toBe(4500);
        expect((await readAll()).goals[0].archivedAt).not.toBeNull();
      });

      it.each([
        [true, [{ value: 300, date: '2026-03-18' }], 5200],
        [false, [], 4900],
      ])(
        'leaves out what had already come back before it, with return_money %p',
        async (return_money, returned, balance) => {
          await createGoal();
          const { contribution } = await contribute({
            value: 200,
            date: '2026-03-02',
          });
          await contribute({ value: 300, date: '2026-03-03' });
          // No tool does this, but the API of the site takes it.
          await prisma.transaction.update({
            where: { id: idOf(contribution.ref) },
            data: { type: 'INCOME' },
          });
          expect(await getBalance('Nubank')).toBe(4900);

          const ask = await archive({ return_money });
          const reply = await archive({
            return_money,
            confirmation_code: ask.confirmation_code,
          });

          expect(reply.status).toBe('done');
          expect(reply.returned_to_accounts).toEqual(
            returned.map((money) => ({
              ref: expect.stringMatching(/^transaction:/),
              account: 'Nubank',
              ...money,
            })),
          );
          expect(await getBalance('Nubank')).toBe(balance);
        },
      );

      it('has nothing to ask about a goal without contributions', async () => {
        await createGoal();

        await expect(
          expectNothingWritten(() => archive()),
        ).resolves.toMatchObject({
          status: 'needs_confirmation',
          preview: { returned_to_accounts: [], total_returned: 0 },
        });
      });

      it('frees the name of an archived goal, which only explains why it takes nothing', async () => {
        const old = await createGoal();
        const duplicate = await call('save_goal', {
          action: 'create',
          name: 'VIAGEM',
          target_amount: 1,
          monthly_contribution: 1,
          contribution_day: 1,
          end_date: '2026-12-31',
          account: 'Nubank',
        });
        expect(duplicate).toMatchObject({
          status: 'needs_choice',
          choices: [
            { field: 'record_to_edit', candidates: [{ ref: old.ref }] },
          ],
        });

        const { confirmation_code } = await archive();
        await archive({ confirmation_code });
        for (const reply of [
          await contribute(),
          await call('save_goal', {
            action: 'edit',
            record_to_edit: 'Viagem',
            name: 'Praia',
          }),
        ]) {
          expect(reply.status).toBe('refused');
          expect(reply.message).toContain('está arquivada');
        }

        const goal = await createGoal();
        // The new one is the only that takes money: the name is enough.
        await expect(contribute()).resolves.toMatchObject({
          status: 'done',
          goal: { ref: goal.ref },
        });
      });
    });

    const getAccount = async (name: string) => {
      const { accounts } = await call('list_bank_accounts');
      return accounts.find((account) => account.name === name);
    };
  });

  describe('debts', () => {
    // Due on the 10th: on March 18, the installments of January to March are overdue.
    const createDebt = (input: object = {}) =>
      call('save_debt', {
        action: 'create',
        name: 'Carro',
        installment_value: 1200,
        installments_count: 12,
        due_day: 10,
        next_installment_month: '2026-01',
        ...input,
      });
    const pay = (input: object = {}) =>
      call('pay_debt', { debt: 'Carro', account: 'Nubank', ...input });
    const edit = (input: object) =>
      call('save_debt', { action: 'edit', record_to_edit: 'Carro', ...input });
    const findInstallments = async () => {
      const { debts } = await readAll();
      return debts[0].installments;
    };
    const findValues = async () =>
      (await findInstallments()).map(({ expectedValue }) => expectedValue);

    it('lists all that is missing, and does not guess the month of the next installment', async () => {
      await expect(
        call('save_debt', { action: 'create', entry_value: 500 }),
      ).resolves.toMatchObject({
        status: 'needs_choice',
        message: expect.stringContaining(
          'Campos que faltam: name, installment_value, installments_count, due_day, next_installment_month.',
        ),
        choices: [{ field: 'entry_account' }],
      });
      await expect(
        createDebt({ entry_account: 'Nubank' }),
      ).resolves.toMatchObject({
        status: 'refused',
        message: 'Nada foi feito. Campos que faltam: entry_value.',
      });
      expect((await readAll()).debts).toEqual([]);
    });

    it('creates a debt in progress with the money that came in, and returns both references', async () => {
      const reply = await createDebt({
        next_installment: 4,
        next_installment_month: '2026-04',
        entry_account: 'nubank',
        entry_value: 14000,
      });

      expect(reply).toEqual({
        status: 'done',
        message: 'Dívida cadastrada.',
        debt: {
          ref: expect.stringMatching(/^debt:/),
          name: 'Carro',
          status: 'IN_PROGRESS',
          due_day: 10,
          installments_count: 12,
          paid_count: 3,
          overdue_count: 0,
          remaining_value: 10800,
          ends_in: '2026-12',
          next_installment: 4,
          next_installment_month: '2026-04',
          next_due_date: '2026-04-10',
          installment_value: 1200,
          entry: {
            ref: expect.stringMatching(/^transaction:/),
            value: 14000,
            date: '2026-03-18',
            account: 'Nubank',
          },
        },
      });
      expect(await getBalance('Nubank')).toBe(19000);
      await expect(
        readSite(`/debts/${idOf(reply.debt.ref)}`),
      ).resolves.toMatchObject({
        entry: {
          transactionId: idOf(reply.debt.entry.ref),
          value: 14000,
          bankAccount: { name: 'Nubank' },
        },
      });

      const refused = await expectNothingWritten(() =>
        edit({ entry_value: 13000 }),
      );
      expect(refused.status).toBe('refused');
      expect(refused.message).toContain(reply.debt.entry.ref);
      expect(refused.message).toContain('save_transaction');
    });

    it('answers how much is owed, for all the debts and for one', async () => {
      const { debt } = await createDebt();
      await createDebt({ name: 'Moto', installments_count: 1 });
      const { payment } = await pay({ installments: [1, 2], value: 2500 });
      await call('save_borrower', {
        action: 'create',
        name: 'João',
        opening_balance: 80,
      });

      await expect(call('get_debts')).resolves.toMatchObject({
        status: 'done',
        total_owed: 13200,
        due_until_end_of_month: 2400,
        ends_in: '2026-12',
        people_owe_to_user: 80,
        total_items: 2,
        items: [
          { name: 'Carro', remaining_value: 12000, status: 'OVERDUE' },
          { name: 'Moto', remaining_value: 1200 },
        ],
      });

      const reply = await call('get_debts', { debt: 'carro' });
      expect(reply.debt).toMatchObject({
        ref: debt.ref,
        paid_count: 2,
        overdue_count: 1,
        remaining_value: 12000,
        open_installments: { total_items: 10 },
        payments: {
          total_items: 1,
          items: [
            {
              ref: payment.ref,
              installments: [1, 2],
              value: 2500,
              date: '2026-03-18',
              account: 'Nubank',
            },
          ],
        },
      });
      expect(reply.debt.open_installments.items.slice(0, 2)).toEqual([
        { number: 3, due_date: '2026-03-10', value: 1200, state: 'OVERDUE' },
        { number: 4, due_date: '2026-04-10', value: 1200, state: 'OPEN' },
      ]);
    });

    it('gives the last payment recorded first within a day, whatever its installment', async () => {
      await createDebt({ installments_count: 5 });
      const inter = await createAccount('Inter');
      const numbers = [1, 5, 2, 4, 3];
      const refs = [];
      for (const number of numbers) {
        const { payment } = await call('pay_debt', {
          debt: 'Carro',
          account: number === 3 ? inter : nubank,
          installments: [number],
        });
        refs.push(payment.ref);
      }
      // An edit moves the row to another place in the table.
      await call('save_transaction', {
        action: 'edit',
        record_to_edit: refs[0],
        name: 'Primeira parcela',
      });

      const { debt } = await call('get_debts', { debt: 'Carro' });
      const { lastPaymentBankAccountId } = await readSite(
        `/debts/${idOf(debt.ref)}`,
      );
      expect(lastPaymentBankAccountId).toBe(idOf(inter));
      expect(
        debt.payments.items.map(({ installments }) => installments[0]),
      ).toEqual([...numbers].reverse());
    });

    it('fits a debt of 480 installments, with the rest in other pages', async () => {
      await createDebt({ installments_count: 480 });

      const { debt } = await call('get_debts', { debt: 'Carro' });
      expect(debt.open_installments).toMatchObject({
        total_items: 480,
        next_offset: 50,
      });
      expect(debt.open_installments.items).toHaveLength(50);

      const last = await call('get_debts', { debt: 'Carro', offset: 450 });
      expect(last.debt.open_installments.items).toHaveLength(30);
      expect(last.debt.open_installments.next_offset).toBeUndefined();
    });

    describe('pay_debt', () => {
      it.each([[undefined], [1200]])(
        'pays the lowest open installment when the value is %p, and counts the overdue ones',
        async (value) => {
          await createDebt();

          const reply = await pay({ value });

          expect(reply).toMatchObject({
            status: 'done',
            message: expect.stringContaining('Seguem 2 parcelas atrasadas.'),
            payment: {
              ref: expect.stringMatching(/^transaction:/),
              installments: [1],
              value: 1200,
              date: '2026-03-18',
              account: 'Nubank',
            },
            debt: { next_installment: 2, overdue_count: 2 },
          });
          const { transactions, debts } = await readAll();
          expect(transactions).toMatchObject([
            { type: 'EXPENSE', value: 1200, debtId: debts[0].id },
          ]);
          expect(
            debts[0].installments.filter((row) => row.paymentTransactionId),
          ).toHaveLength(1);
        },
      );

      it('compares the value in cents', async () => {
        await createDebt({ installment_value: 1200.35 });

        await expect(pay({ value: 1200.36 })).resolves.toMatchObject({
          status: 'needs_choice',
        });
        await expect(pay({ value: 1200.35 })).resolves.toMatchObject({
          status: 'done',
        });
      });

      it.each([[100], [2450]])(
        'asks which installment a payment of %p is for, and records nothing',
        async (value) => {
          await createDebt({ next_installment_month: '2026-02' });

          const reply = await expectNothingWritten(() => pay({ value }));

          expect(reply.status).toBe('needs_choice');
          expect(reply.message).toContain('quita por inteiro');
          expect(reply.choices).toHaveLength(1);
          expect(reply.choices[0].field).toBe('installments');
          expect(reply.choices[0].candidates).toHaveLength(12);
          expect(reply.choices[0].candidates.slice(0, 3)).toEqual([
            {
              number: 1,
              due_date: '2026-02-10',
              value: 1200,
              state: 'OVERDUE',
            },
            {
              number: 2,
              due_date: '2026-03-10',
              value: 1200,
              state: 'OVERDUE',
            },
            { number: 3, due_date: '2026-04-10', value: 1200, state: 'OPEN' },
          ]);

          await expect(
            pay({ value, installments: [1, 2] }),
          ).resolves.toMatchObject({
            status: 'done',
            payment: { value, installments: [1, 2] },
            debt: { paid_count: 2, overdue_count: 0 },
          });
        },
      );

      it('asks for the account and the installment in one reply', async () => {
        await createDebt();

        const reply = await expectNothingWritten(() =>
          call('pay_debt', { debt: 'Carro', value: 100 }),
        );

        expect(reply.status).toBe('needs_choice');
        expect(reply.choices.map(({ field }) => field)).toEqual([
          'account',
          'installments',
        ]);
      });

      it('adds up in cents the installments chosen', async () => {
        await createDebt({ installment_value: 0.1 });
        await edit({ installment_value: 0.2, from_installment: 2 });

        await expect(pay({ installments: [2, 1] })).resolves.toMatchObject({
          payment: { value: 0.3, installments: [1, 2] },
        });
      });

      it('refuses an empty list, and asks again about what is not open', async () => {
        await createDebt();
        await pay();

        await expect(
          expectNothingWritten(() => pay({ installments: [] })),
        ).resolves.toMatchObject({
          status: 'refused',
          message: expect.stringContaining('installments'),
        });
        for (const [installments, numbers] of [
          [[1, 2], '1'],
          [[12, 13], '13'],
        ] as const) {
          const reply = await expectNothingWritten(() => pay({ installments }));
          expect(reply.status).toBe('needs_choice');
          expect(reply.message).toContain(
            `Não estão em aberto: parcelas ${numbers}.`,
          );
        }
      });

      it('frees the name of a debt paid off, which only explains why it takes nothing', async () => {
        await createDebt({ installments_count: 1 });
        await expect(createDebt()).resolves.toMatchObject({
          status: 'needs_choice',
          choices: [{ field: 'record_to_edit' }],
        });
        await expect(pay()).resolves.toMatchObject({
          debt: { status: 'PAID', remaining_value: 0, overdue_count: 0 },
        });

        const refused = await expectNothingWritten(() => pay());
        expect(refused.status).toBe('refused');
        expect(refused.message).toContain('já está quitada');

        const { debt } = await createDebt();
        await expect(pay()).resolves.toMatchObject({
          status: 'done',
          debt: { ref: debt.ref },
        });
      });
    });

    describe('edits', () => {
      it('changes the name and the due day at once, and keeps the rest', async () => {
        await createDebt();
        await pay();
        const { debts } = await readAll();

        const reply = await edit({ name: 'Carro novo', due_day: 20 });

        expect(reply).toMatchObject({
          status: 'done',
          before: { name: 'Carro', due_day: 10 },
          after: { name: 'Carro novo', due_day: 20, installments_count: 12 },
        });
        expect((await readAll()).debts).toEqual([
          { ...debts[0], name: 'Carro novo', dueDay: 20 },
        ]);
      });

      it('shows installments 11 and 12 before removing them', async () => {
        await createDebt();

        const ask = await expectNothingWritten(() =>
          edit({ installments_count: 10 }),
        );

        expect(ask.status).toBe('needs_confirmation');
        expect(ask.preview.removed_installments).toEqual([
          { number: 11, due_date: '2026-11-10', value: 1200, state: 'OPEN' },
          { number: 12, due_date: '2026-12-10', value: 1200, state: 'OPEN' },
        ]);

        await expect(
          edit({
            installments_count: 10,
            confirmation_code: ask.confirmation_code,
          }),
        ).resolves.toMatchObject({
          status: 'done',
          before: { installments_count: 12 },
          after: { installments_count: 10, remaining_value: 12000 },
        });
        expect(await findInstallments()).toHaveLength(10);
      });

      it('refuses fewer installments on a debt with a payment, before any preview', async () => {
        await createDebt();
        await pay();

        const reply = await expectNothingWritten(() =>
          edit({ installments_count: 10 }),
        );

        expect(reply.status).toBe('refused');
        expect(reply).not.toHaveProperty('confirmation_code');
      });

      it('changes at once the value of installments that are all the same, from the next one to come', async () => {
        await createDebt();

        const reply = await edit({ installment_value: 1300 });

        expect(reply.status).toBe('done');
        expect(reply.message).toContain('A partir da parcela 4');
        // The three overdue ones keep the value they had.
        expect(await findValues()).toEqual([
          1200,
          1200,
          1200,
          ...Array(9).fill(1300),
        ]);
      });

      it('shows the different values before overwriting them', async () => {
        await createDebt();
        await edit({ installment_value: 900, from_installment: 11 });

        const ask = await expectNothingWritten(() =>
          edit({ installment_value: 1300, from_installment: 10 }),
        );

        expect(ask).toMatchObject({
          status: 'needs_confirmation',
          preview: {
            removed_installments: [],
            overwritten_installments: [
              { number: 10, value: 1200 },
              { number: 11, value: 900 },
              { number: 12, value: 900 },
            ],
            new_installment_value: 1300,
          },
        });

        await edit({
          installment_value: 1300,
          from_installment: 10,
          confirmation_code: ask.confirmation_code,
        });
        expect((await findValues()).slice(8)).toEqual([1200, 1300, 1300, 1300]);
      });

      it('refuses to start a new value at an installment that is not open', async () => {
        await createDebt({ installments_count: 3 });
        await pay();

        for (const [input, reason] of [
          [{ installment_value: 1300, from_installment: 1 }, 'parcela 1'],
          // Only overdue ones are left: which one is up to the person.
          [{ installment_value: 1300 }, 'from_installment'],
          [{ from_installment: 2 }, 'installment_value'],
        ] as const) {
          const reply = await expectNothingWritten(() => edit(input));
          expect(reply.status).toBe('refused');
          expect(reply.message).toContain(reason);
        }
      });

      it('refuses to change the next installment without its month', async () => {
        await createDebt();

        const reply = await expectNothingWritten(() =>
          edit({ next_installment: 3 }),
        );
        expect(reply.status).toBe('refused');
        expect(reply.message).toContain('next_installment_month');

        // The one it already has changes nothing.
        await expect(
          edit({ next_installment: 1, name: 'Carro' }),
        ).resolves.toMatchObject({ status: 'done' });
        await expect(
          edit({ next_installment: 3, next_installment_month: '2026-03' }),
        ).resolves.toMatchObject({
          after: { next_installment: 3, next_due_date: '2026-03-10' },
        });
        expect((await findInstallments())[0].dueMonth).toEqual(
          new Date('2026-01-01T00:00:00.000Z'),
        );
      });

      it('confirms the installments and the value in one preview, and writes both', async () => {
        await createDebt();
        const input = {
          name: 'Carro novo',
          installments_count: 10,
          installment_value: 1500,
        };

        const ask = await expectNothingWritten(() => edit(input));
        expect(ask.preview).toMatchObject({
          before: { name: 'Carro', installments_count: 12 },
          after: { name: 'Carro novo', installments_count: 10 },
          new_installment_value: 1500,
          from_installment: 4,
        });
        expect(ask.preview.removed_installments).toHaveLength(2);
        expect(ask.preview.overwritten_installments).toHaveLength(7);

        await expect(
          edit({ ...input, confirmation_code: ask.confirmation_code }),
        ).resolves.toMatchObject({
          status: 'done',
          after: { name: 'Carro novo', installments_count: 10 },
        });
        expect(await findValues()).toEqual([
          1200,
          1200,
          1200,
          ...Array(7).fill(1500),
        ]);
      });

      it('writes neither part when the second is not valid', async () => {
        await createDebt();

        for (const input of [
          { installment_value: 1500, from_installment: 13 },
          // Installment 12 exists now, but not after the first part.
          {
            installments_count: 10,
            installment_value: 1500,
            from_installment: 12,
          },
        ]) {
          await expect(
            expectNothingWritten(() => edit({ name: 'Outro', ...input })),
          ).resolves.toMatchObject({ status: 'refused' });
        }
      });

      it('says what was saved when the second part fails', async () => {
        const { debt } = await createDebt();
        const error = new Error('connection lost');
        const log = jest.spyOn(Logger.prototype, 'error').mockImplementation();
        jest
          .spyOn(app.get(DebtsService), 'updateExpectedValue')
          .mockRejectedValueOnce(error);

        const reply = await edit({
          name: 'Carro novo',
          installment_value: 1500,
        });

        expect(reply).toMatchObject({
          status: 'done',
          message: expect.stringContaining('Só uma parte foi gravada.'),
          after: { ref: debt.ref, name: 'Carro novo', installment_value: 1200 },
          missing: { installment_value: 1500, from_installment: 4 },
        });
        expect(log).toHaveBeenCalledWith(expect.any(String), error.stack);
        expect((await readAll()).debts).toMatchObject([{ name: 'Carro novo' }]);
      });
    });
  });

  describe('borrowers', () => {
    const createBorrower = (input: object = {}) =>
      call('save_borrower', { action: 'create', name: 'João', ...input });
    const move = (input: object) =>
      call('add_borrower_movement', { account: 'Nubank', ...input });

    it('lends to someone new only after the person is registered', async () => {
      const { borrower: joao } = await createBorrower();
      const loan = { kind: 'LEND', borrower: 'Bia', value: 100 };

      await expect(
        expectNothingWritten(() => move(loan)),
      ).resolves.toMatchObject({
        status: 'needs_choice',
        message: expect.stringContaining('Não existe pessoa com o nome "Bia"'),
        choices: [
          { field: 'borrower', candidates: [{ ref: joao.ref, name: 'João' }] },
        ],
      });

      await createBorrower({ name: 'Bia' });
      await expect(move(loan)).resolves.toMatchObject({
        status: 'done',
        movement: {
          ref: expect.stringMatching(/^transaction:/),
          kind: 'LEND',
          value: 100,
          date: '2026-03-18',
          account: 'Nubank',
        },
        borrower: { name: 'Bia', owes: 100 },
      });
      expect(await getBalance('Nubank')).toBe(4900);
    });

    it('asks before writing on a name with another accent, and takes both', async () => {
      await createBorrower({ name: 'Avó' });
      const loan = { kind: 'LEND', borrower: 'Avô', value: 100 };

      await expect(
        expectNothingWritten(() => move(loan)),
      ).resolves.toMatchObject({
        status: 'needs_choice',
        message: expect.stringContaining('só com outro acento'),
        choices: [{ field: 'borrower', candidates: [{ name: 'Avó' }] }],
      });

      await createBorrower({ name: 'Avô' });
      await expect(move(loan)).resolves.toMatchObject({
        status: 'done',
        borrower: { name: 'Avô', owes: 100 },
      });
    });

    it('asks for the person and the account in one reply', async () => {
      await createBorrower();

      const reply = await expectNothingWritten(() =>
        call('add_borrower_movement', { kind: 'LEND', value: 100 }),
      );

      expect(reply.status).toBe('needs_choice');
      expect(reply.choices.map(({ field }) => field)).toEqual([
        'borrower',
        'account',
      ]);
    });

    it('refuses a return above what the person owes, with the maximum', async () => {
      await createBorrower({ opening_balance: 30 });
      const giveBack = (value: number) =>
        move({ kind: 'RETURN', borrower: 'joao', value });

      const reply = await expectNothingWritten(() => giveBack(50));
      expect(reply.status).toBe('refused');
      expect(reply.message).toContain('R$ 30.00');

      await expect(giveBack(30)).resolves.toMatchObject({
        status: 'done',
        movement: { kind: 'RETURN', value: 30 },
        borrower: { owes: 0 },
      });
      expect(await getBalance('Nubank')).toBe(5030);

      const nothing = await expectNothingWritten(() => giveBack(1));
      expect(nothing.message).toContain('não deve nada');
    });

    it('shows who owes, and the movements of one person', async () => {
      const { borrower } = await createBorrower({ opening_balance: 20.1 });
      await createBorrower({ name: 'Bia' });
      const loan = await move({
        kind: 'LEND',
        borrower: 'João',
        value: 100.2,
        date: '2026-03-01',
      });
      const back = await move({ kind: 'RETURN', borrower: 'João', value: 50 });

      await expect(call('get_borrowers')).resolves.toEqual({
        status: 'done',
        total_owed_to_user: 70.3,
        total_items: 2,
        items: [
          { ref: borrower.ref, name: 'João', owes: 70.3 },
          { ref: expect.any(String), name: 'Bia', owes: 0 },
        ],
      });
      await expect(
        call('get_borrowers', { borrower: 'joão' }),
      ).resolves.toEqual({
        status: 'done',
        borrower: {
          ref: borrower.ref,
          name: 'João',
          owes: 70.3,
          opening_balance: 20.1,
          movements: {
            total_items: 2,
            items: [back.movement, loan.movement],
          },
        },
      });
    });

    it('gives the last movement recorded first within a day', async () => {
      await createBorrower();
      const values = [10, 20, 30, 40, 50];
      for (const value of values) {
        await move({ kind: 'LEND', borrower: 'João', value });
      }

      const { borrower } = await call('get_borrowers', { borrower: 'João' });
      expect(borrower.movements.items.map(({ value }) => value)).toEqual(
        [...values].reverse(),
      );
    });

    it('keeps what was not sent, and says when someone gave back too much', async () => {
      await createBorrower({ opening_balance: 100 });
      await move({ kind: 'RETURN', borrower: 'João', value: 80 });

      await expect(
        call('save_borrower', {
          action: 'edit',
          record_to_edit: 'João',
          name: 'João Silva',
        }),
      ).resolves.toMatchObject({
        status: 'done',
        before: { name: 'João', opening_balance: 100 },
        after: { name: 'João Silva', opening_balance: 100, owes: 20 },
      });
      await expect(
        call('save_borrower', {
          action: 'edit',
          record_to_edit: 'João Silva',
          opening_balance: 50,
        }),
      ).resolves.toMatchObject({
        after: { opening_balance: 50, owes: 0, overpaid: 30 },
      });
      await expect(
        createBorrower({ name: 'joao silva' }),
      ).resolves.toMatchObject({
        status: 'needs_choice',
        choices: [{ field: 'record_to_edit' }],
      });
    });
  });

  it('never reaches the records of another person', async () => {
    const debt = await call('save_debt', {
      action: 'create',
      name: 'Carro',
      installment_value: 10,
      installments_count: 2,
      due_day: 10,
      next_installment_month: '2026-04',
    });
    const goal = await call('save_goal', {
      action: 'create',
      name: 'Viagem',
      target_amount: 10,
      monthly_contribution: 1,
      contribution_day: 1,
      end_date: '2026-12-31',
      account: 'Nubank',
    });
    const borrower = await call('save_borrower', {
      action: 'create',
      name: 'João',
    });
    const bruno = await createUser(app, 'Bruno');
    await createAccount('Inter', bruno);
    const [debtRef, goalRef, borrowerRef] = [
      debt.debt.ref,
      goal.goal.ref,
      borrower.borrower.ref,
    ];

    await expectNothingWritten(async () => {
      for (const [name, input] of [
        ['get_goals', { goal: goalRef }],
        ['save_goal', { action: 'edit', record_to_edit: goalRef, name: 'x' }],
        ['archive_goal', { goal: goalRef }],
        ['add_goal_contribution', { goal: goalRef }],
        ['resolve_goal_reminder', { goal: goalRef, action: 'SKIP' }],
        ['get_debts', { debt: debtRef }],
        ['save_debt', { action: 'edit', record_to_edit: debtRef, name: 'x' }],
        ['pay_debt', { debt: debtRef, account: 'Inter' }],
        ['get_borrowers', { borrower: borrowerRef }],
        [
          'save_borrower',
          { action: 'edit', record_to_edit: borrowerRef, name: 'x' },
        ],
        [
          'add_borrower_movement',
          { kind: 'LEND', borrower: borrowerRef, value: 1, account: 'Inter' },
        ],
      ] as const) {
        const reply = await call(name, input, bruno);
        expect([name, reply.status]).toEqual([name, 'needs_choice']);
        expect(JSON.stringify(reply.choices)).not.toContain(idOf(goalRef));
        expect(reply.choices[0].candidates).toEqual([]);
      }
    });
  });
});
