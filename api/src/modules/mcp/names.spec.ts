import { BadRequestException } from '@nestjs/common';
import {
  askIfNameExists,
  findRecords,
  parseReference,
  includesText,
  toAccountRecords,
  toCategoryRecords,
  toReference,
} from './names';

const uuid = (digit: number) =>
  `00000000-0000-4000-8000-${String(digit).padStart(12, '0')}`;

const named = (digit: number, name: string, extra: object = {}) => ({
  id: uuid(digit),
  name,
  ...extra,
});

describe('findRecords', () => {
  describe('one kind', () => {
    const findBorrower = (borrower: unknown, ...names: string[]) =>
      findRecords(
        { borrower },
        {
          borrower: {
            kind: 'borrower',
            records: names.map((name, index) => named(index, name)),
          },
        },
      );

    it.each([['itau'], ['ITAÚ'], ['  Itaú '], ['Itau\u0301']])(
      'finds "Itaú" by %p and returns the record it was given',
      (account) => {
        const itau = named(1, 'Itaú', { initialBalance: 10 });

        const found = findRecords(
          { account },
          { account: { kind: 'account', records: [named(2, 'Inter'), itau] } },
        );

        expect(found.reply).toBeUndefined();
        expect(found.account).toBe(itau);
      },
    );

    it('ignores repeated spaces inside a name', () => {
      expect(findBorrower('ana  paula', 'Ana Paula').borrower.id).toBe(uuid(0));
    });

    it('takes the complete name over a longer one that contains it', () => {
      expect(findBorrower('ana', 'Ana Paula', 'Ana').borrower.id).toBe(uuid(1));
    });

    it.each([
      ['Avô', ['Avó', 'Avô'], 1],
      ['avó', ['Avó', 'Avô'], 0],
      // Typed with some accents missing, or registered without them.
      ['Jose Antônio', ['José Antônio'], 0],
      ['Avô', ['Avo'], 0],
      ['José Antonio', ['Jose Antônio'], 0],
      ['Itáu', ['Itaú'], 0],
      ['Vô 👴🏽', ['Vô 👴🏽'], 0],
    ])('finds %p among %p', (borrower, names, index) => {
      expect(findBorrower(borrower, ...names).borrower.id).toBe(uuid(index));
    });

    it('asks when the only similar name has another accent', () => {
      const found = findBorrower('avô', 'Avó', 'Bruno');

      expect(found.borrower).toBeUndefined();
      expect(found.reply).toEqual({
        status: 'needs_choice',
        message:
          'Nada foi feito. Não existe pessoa com o nome "avô", só com outro acento. Pergunte à pessoa se é o mesmo registro.',
        choices: [
          {
            field: 'borrower',
            candidates: [{ ref: `borrower:${uuid(0)}`, name: 'Avó' }],
          },
        ],
      });
    });

    it('asks which one when the name comes without the accent', () => {
      const { reply } = findBorrower('avo', 'Avó', 'Avô');

      expect(reply.message).toContain('"avo" serve para mais de um registro.');
      expect(reply.choices[0].candidates).toHaveLength(2);
    });

    it('returns the only similar record as a candidate, never as the answer', () => {
      const found = findBorrower('ana', 'Ana Paula', 'Bruno');

      expect(found.borrower).toBeUndefined();
      expect(found.reply).toEqual({
        status: 'needs_choice',
        message: 'Nada foi feito. "ana" não é um nome completo.',
        choices: [
          {
            field: 'borrower',
            candidates: [{ ref: `borrower:${uuid(0)}`, name: 'Ana Paula' }],
          },
        ],
      });
    });

    it('returns every record when the name does not exist', () => {
      const { reply } = findBorrower('Bia', 'Ana Paula', 'Bruno');

      expect(reply.status).toBe('needs_choice');
      expect(reply.message).toBe(
        'Nada foi feito. Não existe pessoa com o nome "Bia".',
      );
      expect(reply.choices[0].candidates).toHaveLength(2);
    });

    it('returns both records that share a name, told apart by the detail', () => {
      const { reply } = findRecords(
        { charge: 'netflix' },
        {
          charge: {
            kind: 'recurring_charge',
            records: [
              named(1, 'Netflix', { detail: 'cartão Inter' }),
              named(2, 'Netflix', { detail: 'cartão Nubank' }),
            ],
          },
        },
      );

      expect(reply).toMatchObject({
        status: 'needs_choice',
        message: 'Nada foi feito. "netflix" serve para mais de um registro.',
        choices: [
          {
            candidates: [
              { ref: toReference('recurring_charge', uuid(1)) },
              { detail: 'cartão Nubank' },
            ],
          },
        ],
      });
    });

    it('stops at 20 candidates and says how many there are', () => {
      const names = Array.from({ length: 25 }, (_, index) => `Pessoa ${index}`);

      const choice = findBorrower('pessoa', ...names).reply.choices[0];

      expect(choice.candidates).toHaveLength(20);
      expect(choice.total).toBe(25);
    });

    it('returns an empty list and the tool that registers when there is nothing yet', () => {
      const { reply } = findRecords(
        { account: 'nubank' },
        { account: { kind: 'account', records: [] } },
      );

      expect(reply).toEqual({
        status: 'needs_choice',
        message:
          'Nada foi feito. Não há registro de conta em uso no fintrack. Cadastre com save_bank_account.',
        choices: [{ field: 'account', candidates: [] }],
      });
    });
  });

  describe('records the action does not take', () => {
    const archived = named(1, 'Viagem', { unavailable: 'está arquivada' });
    const findGoal = (goal: string, ...others: ReturnType<typeof named>[]) =>
      findRecords(
        { goal },
        { goal: { kind: 'goal', records: [archived, ...others] } },
      );

    it.each([['viagem'], ['via'], [`goal:${uuid(1)}`]])(
      'says why when %p only fits one of them',
      (goal) => {
        expect(findGoal(goal, named(2, 'Carro'))).toEqual({
          reply: {
            status: 'refused',
            message: 'Nada foi feito. "Viagem" (meta) está arquivada.',
          },
        });
      },
    );

    it('prefers the record in use with the same name', () => {
      expect(findGoal('viagem', named(2, 'Viagem')).goal.id).toBe(uuid(2));
    });

    it('says why its complete name does not serve, next to the longer ones that would', () => {
      expect(findGoal('viagem', named(2, 'Viagem 2027')).reply).toEqual({
        status: 'needs_choice',
        message: 'Nada foi feito. "Viagem" (meta) está arquivada.',
        choices: [
          {
            field: 'goal',
            candidates: [{ ref: `goal:${uuid(2)}`, name: 'Viagem 2027' }],
          },
        ],
      });
    });

    it('leaves them out of the candidates', () => {
      expect(
        findGoal('casa', named(2, 'Carro')).reply.choices[0].candidates,
      ).toEqual([{ ref: `goal:${uuid(2)}`, name: 'Carro' }]);
    });

    it.each([['carro'], [''], [`goal:${uuid(9)}`]])(
      'names the tool that registers when none is left and %p fits none',
      (goal) => {
        expect(findGoal(goal).reply).toEqual({
          status: 'needs_choice',
          message:
            'Nada foi feito. Não há registro de meta em uso no fintrack. Cadastre com save_goal.',
          choices: [{ field: 'goal', candidates: [] }],
        });
      },
    );
  });

  describe('an expense, where accounts and cards are mixed up', () => {
    const findAccount = (
      account: string,
      accounts: string[],
      cards: ReturnType<typeof named>[],
    ) =>
      findRecords(
        { account },
        {
          account: {
            kind: 'account',
            records: accounts.map((name, index) => named(index, name)),
            confusedWith: {
              kind: 'card',
              records: cards,
              instead: 'save_card_purchase',
            },
          },
        },
      );
    const roxinho = named(8, 'Nubank Roxinho');

    it('asks when the complete name of an account is a piece of the name of a card', () => {
      const { account, reply } = findAccount('nubank', ['Nubank'], [roxinho]);

      expect(account).toBeUndefined();
      expect(reply).toEqual({
        status: 'needs_choice',
        message:
          'Nada foi feito. "nubank" serve para mais de um registro. Para cartão, use save_card_purchase.',
        choices: [
          {
            field: 'account',
            candidates: [
              { ref: `account:${uuid(0)}`, name: 'Nubank' },
              { ref: `card:${uuid(8)}`, name: 'Nubank Roxinho' },
            ],
          },
        ],
      });
    });

    it('takes the reference of the account when a card has the same name', () => {
      const cards = [named(9, 'Nubank')];

      expect(
        findAccount('nubank', ['Nubank'], cards).reply.choices[0].candidates,
      ).toHaveLength(2);
      expect(
        findAccount(`account:${uuid(0)}`, ['Nubank'], cards).account.id,
      ).toBe(uuid(0));
    });

    it.each([[`card:${uuid(8)}`], ['nubank roxinho']])(
      'refuses %p, which is a card, and names the right tool',
      (account) => {
        expect(findAccount(account, ['Nubank'], [roxinho])).toEqual({
          reply: {
            status: 'refused',
            message: `Nada foi feito. "${account}" é de cartão, e o campo account espera conta. Para cartão, use save_card_purchase.`,
          },
        });
      },
    );

    it('finds the account when no card looks like it', () => {
      expect(findAccount('inter', ['Inter'], [roxinho]).account.id).toBe(
        uuid(0),
      );
    });

    it('does not ask because of an archived card, but says when it is the only match', () => {
      const cards = [{ ...roxinho, unavailable: 'está arquivado' }];

      expect(findAccount('nubank', ['Nubank'], cards).account.id).toBe(uuid(0));
      expect(findAccount('roxinho', ['Nubank'], cards).reply).toEqual({
        status: 'refused',
        message: 'Nada foi feito. "Nubank Roxinho" (cartão) está arquivado.',
      });
    });

    describe('when a card is asked for and the similar one is archived', () => {
      const findCard = (account: string, archivedCard: string) =>
        findRecords(
          { card: 'nubank' },
          {
            card: {
              kind: 'card',
              records: [
                named(8, archivedCard, { unavailable: 'está arquivado' }),
              ],
              confusedWith: {
                kind: 'account',
                records: [named(1, account)],
                instead: 'save_transaction',
              },
            },
          },
        ).reply;

      it('points at the account with that complete name, not at the card with a longer one', () => {
        expect(findCard('Nubank', 'Nubank Roxinho')).toEqual({
          status: 'refused',
          message:
            'Nada foi feito. "nubank" é de conta, e o campo card espera cartão. Para conta, use save_transaction.',
        });
      });

      it('says that the card is archived when the account has the same name', () => {
        expect(findCard('Nubank', 'Nubank')).toEqual({
          status: 'refused',
          message: 'Nada foi feito. "Nubank" (cartão) está arquivado.',
        });
      });

      it.each([['Nubank Roxinho'], ['Nubank']])(
        'offers the account with a similar name, not the card "%s"',
        (archivedCard) => {
          expect(findCard('Nubank Conta', archivedCard)).toEqual({
            status: 'needs_choice',
            message:
              'Nada foi feito. "nubank" não é um nome completo. Para conta, use save_transaction.',
            choices: [
              {
                field: 'card',
                candidates: [
                  { ref: `account:${uuid(1)}`, name: 'Nubank Conta' },
                ],
              },
            ],
          });
        },
      );
    });
  });

  describe('references', () => {
    const findAccount = (account: string) =>
      findRecords(
        { account },
        { account: { kind: 'account', records: [named(1, 'Nubank')] } },
      );

    it('refuses the reference of another kind and names its tool', () => {
      expect(findAccount(`goal:${uuid(1)}`).reply).toEqual({
        status: 'refused',
        message: `Nada foi feito. "goal:${uuid(
          1,
        )}" é de meta, e o campo account espera conta. A tool de meta é save_goal.`,
      });
    });

    it('asks again when nobody in the list has it, as with the record of another person', () => {
      const { account, reply } = findAccount(`account:${uuid(2)}`);

      expect(account).toBeUndefined();
      expect(reply).toMatchObject({
        status: 'needs_choice',
        choices: [{ candidates: [{ ref: `account:${uuid(1)}` }] }],
      });
    });

    it.each([['account:'], ['account:undefined'], ['account:123']])(
      'refuses %p',
      (account) => {
        expect(findAccount(account).reply).toEqual({
          status: 'refused',
          message:
            'Nada foi feito. O campo account precisa de uma referência como account:<uuid>, devolvida por outra tool.',
        });
      },
    );
  });

  describe('categories', () => {
    const categories = toCategoryRecords(
      [
        { id: uuid(1), key: 'donations', name: 'Donations', parentId: null },
        { id: uuid(2), key: 'gifts', name: 'Gifts', parentId: uuid(1) },
        { id: uuid(3), key: null, name: 'Natal', parentId: null },
        { id: uuid(4), key: null, name: 'Presentes', parentId: uuid(3) },
        { id: uuid(5), key: null, name: 'Ceia', parentId: uuid(3) },
      ].map((category) => ({ ...category, type: 'EXPENSE' as const })),
    );
    const findCategory = (category: string) =>
      findRecords(
        { category },
        { category: { kind: 'category', records: categories } },
      );

    it('knows a default category by the name the site shows', () => {
      expect(findCategory('doacoes').category.id).toBe(uuid(1));
      expect(findCategory('donations').category).toBeUndefined();
    });

    it('finds a subcategory by its own name when only one group has it', () => {
      expect(findCategory('ceia').category.id).toBe(uuid(5));
    });

    it('returns a name found in two groups as group > subcategory', () => {
      expect(findCategory('presentes').reply.choices[0].candidates).toEqual([
        {
          ref: `category:${uuid(2)}`,
          name: 'Doações > Presentes',
          detail: 'despesa',
        },
        {
          ref: `category:${uuid(4)}`,
          name: 'Natal > Presentes',
          detail: 'despesa',
        },
      ]);
    });

    it('tells an expense and an income with the same name apart', () => {
      const pets = { key: null, name: 'Pets', parentId: null };
      const records = toCategoryRecords([
        { ...pets, id: uuid(7), type: 'EXPENSE' },
        { ...pets, id: uuid(8), type: 'INCOME' },
      ]);

      const { reply } = findRecords(
        { category: 'pets' },
        { category: { kind: 'category', records } },
      );

      expect(reply.choices[0].candidates).toEqual([
        { ref: `category:${uuid(7)}`, name: 'Pets', detail: 'despesa' },
        { ref: `category:${uuid(8)}`, name: 'Pets', detail: 'receita' },
      ]);
    });

    it.each([['Natal > Presentes'], ['natal>presentes']])(
      'finds the one named %p',
      (category) => {
        expect(findCategory(category).category.id).toBe(uuid(4));
      },
    );

    it.each([
      ['EXPENSE', 'card_payment', 'Fatura de cartão', 'pay_card_invoice'],
      ['EXPENSE', 'goals', 'Metas', 'add_goal_contribution'],
      ['INCOME', 'goals', 'Metas', 'archive_goal'],
      ['EXPENSE', 'debts', 'Dívidas', 'pay_debt'],
      ['INCOME', 'debts', 'Dívidas', 'save_debt'],
      ['EXPENSE', 'loans', 'Empréstimos', 'add_borrower_movement'],
      ['INCOME', 'loans', 'Empréstimos', 'add_borrower_movement'],
      [
        'EXPENSE',
        'pre_fintrack',
        'Compras antes do fintrack',
        'set_invoice_opening_adjustment',
      ],
    ] as const)(
      'refuses the %s system category %s and names its tool',
      (type, key, name, tool) => {
        const system = {
          id: uuid(6),
          key,
          name: 'Stored',
          parentId: null,
          type,
        };
        const find = (keptId?: string) =>
          findRecords(
            { category: name },
            {
              category: {
                kind: 'category',
                records: toCategoryRecords([system], keptId),
              },
            },
          );

        expect(find().reply).toEqual({
          status: 'refused',
          message: `Nada foi feito. "${name}" (categoria) é do sistema: quem lança nela é ${tool}.`,
        });
        expect(find(uuid(6)).category.id).toBe(uuid(6));
      },
    );

    it('comes in the order of the complete names', () => {
      expect(categories.map(({ name }) => name)).toEqual([
        'Doações',
        'Presentes',
        'Natal',
        'Ceia',
        'Presentes',
      ]);
    });

    it('returns every name, even above 20', () => {
      const records = Array.from({ length: 30 }, (_, index) =>
        named(index, `Categoria ${index}`),
      );

      const { reply } = findRecords(
        { category: 'mercado' },
        { category: { kind: 'category', records } },
      );

      expect(reply.choices[0].candidates).toHaveLength(30);
    });
  });

  describe('several fields', () => {
    const lookups = {
      borrower: { kind: 'borrower' as const, records: [named(1, 'Bruno')] },
      account: { kind: 'account' as const, records: [named(2, 'Nubank')] },
    };

    it('reports everything missing or wrong in one reply', () => {
      expect(
        findRecords({ borrower: 'Bia', account: ' ' }, lookups, [
          'kind',
          'value',
        ]).reply,
      ).toEqual({
        status: 'needs_choice',
        message:
          'Nada foi feito. Campos que faltam: kind, value. Não existe pessoa com o nome "Bia". Falta informar account (conta).',
        choices: [
          {
            field: 'borrower',
            candidates: [{ ref: `borrower:${uuid(1)}`, name: 'Bruno' }],
          },
          {
            field: 'account',
            candidates: [{ ref: `account:${uuid(2)}`, name: 'Nubank' }],
          },
        ],
      });
    });

    it('gives no record at all while one of them is wrong', () => {
      expect(
        findRecords({ borrower: 'Bruno', account: null }, lookups),
      ).toEqual({ reply: expect.anything() });
    });

    it('refuses, without a question to the person, when only plain fields are missing', () => {
      expect(
        findRecords({ borrower: 'bruno', account: 'nubank' }, lookups, [
          'value',
        ]),
      ).toEqual({
        reply: {
          status: 'refused',
          message: 'Nada foi feito. Campos que faltam: value.',
        },
      });
    });

    it('skips an optional field that was not sent, but not a blank one', () => {
      const optional = { account: { ...lookups.account, optional: true } };

      expect(findRecords({}, optional)).toEqual({});
      expect(findRecords({ account: null }, optional)).toEqual({});
      expect(findRecords({ account: '' }, optional).reply.status).toBe(
        'needs_choice',
      );
    });
  });
});

describe('askIfNameExists', () => {
  const itau = named(1, 'Itaú', { detail: 'R$ 10,00' });

  it.each([['Itaú'], ['itau'], ['  ITAU ']])(
    'returns the record that already has the name %p',
    (name) => {
      expect(
        askIfNameExists('account', name, [itau, named(2, 'Inter')]),
      ).toEqual({
        status: 'needs_choice',
        message:
          'Nada foi feito. Já existe registro de conta com esse nome. Edite o que existe ou escolha outro nome.',
        choices: [
          {
            field: 'record_to_edit',
            candidates: [
              { ref: `account:${uuid(1)}`, name: 'Itaú', detail: 'R$ 10,00' },
            ],
          },
        ],
      });
    },
  );

  it.each([['Reserva 💰'], ['Itáu 💰']])('knows %p by its emoji', (name) => {
    const records = [named(1, 'Reserva 💰'), named(2, 'Itaú 💰')];

    expect(askIfNameExists('account', name, records)).toMatchObject({
      status: 'needs_choice',
    });
  });

  it('accepts a name with another accent', () => {
    expect(
      askIfNameExists('borrower', 'Avô', [named(1, 'Avó')]),
    ).toBeUndefined();
  });

  it('accepts a name that is only a piece of another', () => {
    expect(
      askIfNameExists('borrower', 'Ana', [named(1, 'Ana Paula')]),
    ).toBeUndefined();
  });

  it('accepts the name of a record that is no longer in use', () => {
    expect(
      askIfNameExists('goal', 'Viagem', [
        named(1, 'Viagem', { unavailable: 'está arquivada' }),
      ]),
    ).toBeUndefined();
  });
});

describe('parseReference', () => {
  const parse = (value: unknown) =>
    parseReference('record_to_edit', 'transaction', value);

  it('returns the id of a reference of the right kind', () => {
    expect(parse(toReference('transaction', uuid(1)))).toBe(uuid(1));
  });

  it.each([
    [undefined],
    [null],
    [''],
    ['Mercado'],
    [uuid(1)],
    ['transaction:'],
    ['transaction:undefined'],
    ['transaction:1'],
  ])('refuses %p', (value) => {
    expect(() => parse(value)).toThrow(BadRequestException);
    expect(() => parse(value)).toThrow(
      'O campo record_to_edit precisa de uma referência como transaction:<uuid>, devolvida por outra tool.',
    );
  });

  it('refuses another kind and names its tool', () => {
    expect(() => parse(`card_purchase:${uuid(1)}`)).toThrow(
      'é de compra no cartão, e o campo record_to_edit espera transação. A tool de compra no cartão é save_card_purchase.',
    );
  });
});

describe('toAccountRecords', () => {
  it('sorts by name, rounds the balance and tells the accounts apart', () => {
    const account = { type: 'CHECKING' as const, initialBalance: 0 };

    expect(
      toAccountRecords([
        { ...account, id: uuid(1), name: 'Nubank', currentBalance: 0.1 + 0.2 },
        { ...account, id: uuid(2), name: 'Itaú', currentBalance: -1250.5 },
      ]),
    ).toEqual([
      expect.objectContaining({
        id: uuid(2),
        currentBalance: -1250.5,
        detail: 'conta corrente, saldo de R$ -1250.50',
      }),
      expect.objectContaining({ id: uuid(1), currentBalance: 0.3 }),
    ]);
  });
});

describe('includesText', () => {
  it.each([
    ['Almoço no Ítalo', 'almoco', true],
    ['Almoço no Ítalo', 'ITALO', true],
    ['Almoço no Ítalo', 'jantar', false],
  ])('%p contains %p: %p', (text, typed, expected) => {
    expect(includesText(text, typed)).toBe(expected);
  });
});
