import { BadRequestException, Injectable } from '@nestjs/common';
import { Transaction } from '@prisma/client';
import { CreditCardsRepository } from 'src/database/repositories/credit-cards.repositories';
import { TransactionsRepository } from 'src/database/repositories/transactions.repositories';
import { fromCents, toCents } from 'src/shared/calendar';
import { BankAccountsService } from '../../bank-accounts/bank-accounts.service';
import { CategoriesService } from '../../categories/categories.service';
import { CreateTransactionDto } from '../../transactions/dto/create-transaction.dto';
import { UpdateTransactionDto } from '../../transactions/dto/update-transaction.dto';
import { TransactionsService } from '../../transactions/transactions.service';
import { askConfirmation, confirmationCodeField } from '../confirmation';
import { formatDay, getTodayForApi, parseDay, readPeriod } from '../days';
import {
  EXPENSE_CATEGORY_NAMES,
  INCOME_CATEGORY_NAMES,
  actionField,
  amountField,
  dayField,
  isEdit,
  nameField,
  pageFields,
  periodFields,
  takePage,
} from '../fields';
import { LinkedTransactionService } from '../linked-transaction';
import {
  findRecords,
  getFullName,
  includesText,
  notFound,
  parseReference,
  toAccountRecords,
  toCardRecords,
  toCategoryRecords,
  toReference,
} from '../names';
import { toDto } from '../to-dto';
import { Tool, ToolReply } from '../tool';

@Injectable()
export class TransactionsTools {
  constructor(
    private readonly transactionsService: TransactionsService,
    private readonly bankAccountsService: BankAccountsService,
    private readonly categoriesService: CategoriesService,
    private readonly transactionsRepository: TransactionsRepository,
    private readonly creditCardsRepository: CreditCardsRepository,
    private readonly linkedTransactionService: LinkedTransactionService,
  ) {}

  readonly tools: Tool[] = [
    {
      name: 'list_transactions',
      title: 'Ver receitas e despesas das contas',
      description: `Receitas e despesas das contas entre dois dias, da mais nova para a mais antiga, com os totais do período inteiro. Use para "quanto entrou esse ano?" (uma chamada só, com o ano inteiro), "o que saiu do Nubank em janeiro?", para achar um lançamento e para obter a referência antes de corrigir ou excluir.
Não use para:
- "quanto gastei": get_spending, que também conta o cartão
- compras no cartão: get_cards
- saldo das contas: list_bank_accounts
Sem from e to, vale o mês atual. Conte à pessoa o período usado.`,
      inputSchema: {
        type: 'object',
        properties: {
          ...periodFields,
          account: nameField(
            'Só desta conta: o nome ou a referência. Omita para todas.',
          ),
          type: {
            type: 'string',
            enum: ['INCOME', 'EXPENSE'],
            description:
              'INCOME é só receitas, EXPENSE é só despesas. Omita para as duas.',
          },
          search: nameField(
            'Só os lançamentos com este texto no nome, sem diferenciar acento nem maiúscula.',
          ),
          ...pageFields,
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
      run: (userId, input) => this.listTransactions(userId, input),
    },
    {
      name: 'save_transaction',
      title: 'Lançar ou corrigir receita ou despesa',
      description: `Lança ou corrige uma receita ou despesa em uma conta: dinheiro, débito, Pix, salário. Ex.: "gastei 45 no mercado", "recebi 3.000 de salário", "na verdade foi 54".
Não use para:
- compra no cartão de crédito: save_card_purchase
- pagar fatura de cartão: pay_card_invoice
- pagar parcela de dívida ou financiamento: pay_debt
- guardar dinheiro em uma meta: add_goal_contribution
- emprestar a alguém, ou receber de volta: add_borrower_movement
- comprar algo que está na lista de desejos: purchase_wishlist_item
- passar dinheiro entre contas da própria pessoa ("passei 500 do nubank pro inter"): o fintrack não tem transferência. Diga isso e não lance nada, a menos que a pessoa peça depois de saber.
- conta fixa fora do cartão ("pago 100 de luz todo mês"): o fintrack não repete lançamentos. Diga isso e não lance nada, a menos que a pessoa peça depois de saber.
Para corrigir o que já foi lançado, use action=edit com a referência que a gravação devolveu. Só mudam os campos enviados. Pagamentos, aportes e empréstimos já lançados também são corrigidos aqui: se a correção mexer na fatura, dívida, meta ou pessoa, volta uma prévia e nada muda até a pessoa confirmar.
Se a pessoa não disse a conta, pergunte. Devolve o registro com a referência. Conte à pessoa o que foi gravado, com a conta e a categoria.`,
      inputSchema: {
        type: 'object',
        properties: {
          action: actionField,
          record_to_edit: {
            type: 'string',
            description:
              'Qual lançamento corrigir: só a referência, como transaction:<uuid>, devolvida ao gravar ou por list_transactions. Só com action=edit.',
          },
          type: {
            type: 'string',
            enum: ['EXPENSE', 'INCOME'],
            description:
              'EXPENSE é dinheiro que saiu, INCOME é dinheiro que entrou. Obrigatório ao criar. Ao editar, não muda em um lançamento ligado a fatura, dívida, meta ou pessoa.',
          },
          name: nameField(
            'O que foi, em poucas palavras: Mercado. Obrigatório ao criar. Ao editar, é o nome novo.',
          ),
          value: amountField(
            'Valor em reais, positivo, com ponto: 45.90. Obrigatório ao criar.',
          ),
          account: nameField(
            'Conta, pelo nome ou pela referência. Obrigatório ao criar. Se o nome servir para mais de um registro, nada é gravado e voltam os candidatos: pergunte qual, a menos que a pessoa já tenha dito "conta" ou "cartão".',
          ),
          category: nameField(
            `Categoria, pela referência ou só pelo nome: Supermercado. Obrigatória ao criar. Escolha a que mais combina, de preferência uma subcategoria. Estas são as padrão, em grupo: subcategorias. De despesa: ${EXPENSE_CATEGORY_NAMES}. De receita: ${INCOME_CATEGORY_NAMES}. As que a pessoa criou também valem.`,
          ),
          date: dayField(
            'O dia do lançamento, YYYY-MM-DD. Omita para hoje ao criar.',
          ),
          confirmation_code: confirmationCodeField,
        },
        required: ['action'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: async (userId, input) =>
        isEdit(input)
          ? this.editTransaction(userId, input)
          : this.createTransaction(userId, input),
    },
  ];

  private async listTransactions(
    userId: string,
    input: any,
  ): Promise<ToolReply> {
    const { from, to, period } = readPeriod(input);
    const names = await this.findNames(userId);
    const { reply, account } = findRecords(input, {
      account: { kind: 'account', records: names.accounts, optional: true },
    });
    if (reply) return reply;

    const inPeriod = await this.transactionsService.findAllByPeriod(userId, {
      from,
      to,
      bankAccountId: account?.id,
      type: input.type,
    });
    const transactions = inPeriod.filter(({ name }) =>
      includesText(name, input.search ?? ''),
    );
    const getTotal = (type: Transaction['type']) => {
      // The type left out of the search has an unknown total, not zero.
      if (input.type && input.type !== type) return undefined;

      return fromCents(
        transactions
          .filter((transaction) => transaction.type === type)
          .reduce((cents, { value }) => cents + toCents(value), 0),
      );
    };

    return {
      status: 'done',
      period,
      rule: 'Só o que entrou e saiu das contas. Compras no cartão ficam fora, e o pagamento da fatura entra. As receitas incluem empréstimos recebidos, retiradas de meta e devoluções de pessoas.',
      total_income: getTotal('INCOME'),
      total_expenses: getTotal('EXPENSE'),
      ...takePage(
        transactions.map((transaction) =>
          toTransactionReply(transaction, names),
        ),
        input,
      ),
    };
  }

  private async createTransaction(
    userId: string,
    input: any,
  ): Promise<ToolReply> {
    const [names, cards] = await Promise.all([
      this.findNames(userId),
      // Only an expense could have been paid with a card.
      input.type === 'EXPENSE'
        ? this.creditCardsRepository.findManyByUserId(userId)
        : [],
    ]);
    const { reply, account, category } = findRecords(
      input,
      {
        account: {
          kind: 'account',
          records: names.accounts,
          confusedWith: input.type === 'EXPENSE' && {
            kind: 'card',
            records: toCardRecords(cards),
            instead: 'save_card_purchase',
          },
        },
        category: {
          kind: 'category',
          records: names.categories.filter(
            ({ type }) => !input.type || type === input.type,
          ),
        },
      },
      ['type', 'name', 'value'],
    );
    if (reply) return reply;

    const saved = await this.transactionsService.create(
      userId,
      await toDto(CreateTransactionDto, {
        type: input.type,
        name: input.name.trim(),
        value: input.value,
        bankAccountId: account.id,
        categoryId: category.id,
        date: input.date ? parseDay('date', input.date) : getTodayForApi(),
      }),
    );

    return {
      status: 'done',
      message:
        input.type === 'INCOME' ? 'Receita gravada.' : 'Despesa gravada.',
      transaction: toTransactionReply(saved, names),
    };
  }

  private async editTransaction(
    userId: string,
    input: any,
  ): Promise<ToolReply> {
    const id = parseReference(
      'record_to_edit',
      'transaction',
      input.record_to_edit,
    );
    const current = await this.transactionsRepository.findFirst(userId, id);
    if (!current) throw notFound('lançamento', input.record_to_edit);

    const type = input.type ?? current.type;
    const link = getLink(current);
    if (link && type !== current.type) {
      throw new BadRequestException(
        `Nada mudou. Este lançamento está ligado a uma ${link} e não troca entre receita e despesa. Se foi lançado errado, veja com a pessoa o que era. Antes de excluir com delete_record, confira se o certo pode ser gravado: a entrada de uma dívida só é gravada ao cadastrar a dívida, a retirada de uma meta só ao arquivar a meta, e uma devolução não passa do que a pessoa deve.`,
      );
    }
    const names = await this.findNames(userId, current.categoryId);
    const stored = names.categories.find(({ id }) => id === current.categoryId);
    // Another type needs another category.
    const kept = type === current.type ? stored : undefined;
    const { reply, account, category } = findRecords(input, {
      account: { kind: 'account', records: names.accounts, optional: true },
      category: {
        kind: 'category',
        records: names.categories.filter((record) => record.type === type),
        optional: !!kept,
      },
    });
    if (reply) return reply;

    const isSameDay = !input.date || input.date === formatDay(current.date);
    const fields = await toDto(UpdateTransactionDto, {
      type,
      name: input.name?.trim() ?? current.name,
      value: input.value ?? current.value,
      bankAccountId: account?.id ?? current.bankAccountId,
      categoryId: category?.id ?? kept.id,
      // Old rows of the site hold the hour: only another day replaces it.
      date: isSameDay
        ? current.date.toISOString()
        : parseDay('date', input.date),
    });

    const before = toTransactionReply(current, names);
    const changesLink =
      link &&
      (fields.value !== current.value ||
        fields.bankAccountId !== current.bankAccountId ||
        // Only a contribution counts by its day.
        (current.goalId && current.type === 'EXPENSE' && !isSameDay));
    const date = new Date(fields.date);
    const linkedChanges =
      changesLink &&
      (await this.linkedTransactionService.previewChange(userId, current, {
        type: fields.type,
        value: fields.value,
        bankAccountId: fields.bankAccountId,
        date,
      }));
    if (linkedChanges) {
      const ask = askConfirmation({
        userId,
        action: { tool: 'save_transaction', transaction_id: id, ...fields },
        preview: {
          before,
          after: toTransactionReply({ ...current, ...fields, date }, names),
          ...linkedChanges,
        },
        code: input.confirmation_code,
      });
      if (ask) return ask;
    }

    const saved = await this.transactionsService.update(userId, id, fields);

    return {
      status: 'done',
      message: 'Lançamento corrigido.',
      before,
      after: toTransactionReply(saved, names),
      ...linkedChanges,
    };
  }

  async findNames(userId: string, keptCategoryId?: string) {
    const [accounts, categories] = await Promise.all([
      this.bankAccountsService.findAllByUserId(userId),
      this.categoriesService.findAllByUserId(userId),
    ]);

    return {
      accounts: toAccountRecords(accounts),
      categories: toCategoryRecords(categories, keptCategoryId),
    };
  }
}

/** The record a transaction pays or feeds: changing the money changes it too. */
export function getLink(
  transaction: Pick<
    Transaction,
    'creditCardId' | 'goalId' | 'debtId' | 'borrowerId'
  >,
) {
  if (transaction.creditCardId) return 'fatura de cartão';
  if (transaction.goalId) return 'meta';
  if (transaction.debtId) return 'dívida';
  if (transaction.borrowerId) return 'pessoa';
}

export function toTransactionReply(
  transaction: Transaction,
  {
    accounts,
    categories,
  }: {
    accounts: { id: string; name: string }[];
    categories: { id: string; name: string; group?: string }[];
  },
) {
  const category = categories.find(({ id }) => id === transaction.categoryId);

  return {
    ref: toReference('transaction', transaction.id),
    type: transaction.type,
    name: transaction.name,
    value: transaction.value,
    date: formatDay(transaction.date),
    account: accounts.find(({ id }) => id === transaction.bankAccountId)?.name,
    category: category ? getFullName(category) : null,
    linked_to: getLink(transaction),
  };
}
