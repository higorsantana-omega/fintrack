import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { CardWithRelations } from 'src/database/repositories/credit-cards.repositories';
import {
  formatMonthKey,
  fromCents,
  getMonthKey,
  getMonthStart,
  getToday,
  parseMonthKey,
  toCents,
} from 'src/shared/calendar';
import { BankAccountsService } from '../../bank-accounts/bank-accounts.service';
import {
  getCardSeries,
  getCardsSeries,
  getInvoiceMonth,
  getInvoices,
  getLimit,
  hasBalanceToPay,
  isWithinDateWindow,
} from '../../cards/card-calculations';
import { CardEntriesService } from '../../cards/card-entries.service';
import { CardsService } from '../../cards/cards.service';
import { CreateCardDto } from '../../cards/dto/create-card.dto';
import { CreateInvoicePaymentDto } from '../../cards/dto/create-invoice-payment.dto';
import { SetOpeningAdjustmentDto } from '../../cards/dto/set-opening-adjustment.dto';
import { UpdateCardDto } from '../../cards/dto/update-card.dto';
import { CategoriesService } from '../../categories/categories.service';
import { askConfirmation, confirmationCodeField } from '../confirmation';
import { formatDay, getTodayForApi, parseDay } from '../days';
import {
  DEFAULT_COLOR,
  actionField,
  amountField,
  colorField,
  dayField,
  dayOfMonthField,
  isEdit,
  monthField,
  nameField,
  pageFields,
  recordToEditField,
  takePage,
} from '../fields';
import {
  askIfNameExists,
  findRecords,
  toAccountRecords,
  toCardRecords,
  toCategoryRecords,
  toReference,
} from '../names';
import { toDto } from '../to-dto';
import { Tool, ToolReply } from '../tool';
import {
  toActiveChargeReplies,
  toCardReply,
  toCardSettings,
  toChangedInvoiceReplies,
  toEntryReplies,
  toInvoiceDates,
  toInvoiceReply,
  toMonth,
  toOwed,
  toPurchaseReply,
} from './cards-replies';

const cardField = nameField(
  'Cartão de crédito, pelo nome ou pela referência. Se o nome não for o nome completo de um só, nada é gravado e voltam os candidatos.',
);

@Injectable()
export class CardsTools {
  private readonly logger = new Logger(CardsTools.name);

  constructor(
    private readonly cardsService: CardsService,
    private readonly cardEntriesService: CardEntriesService,
    private readonly bankAccountsService: BankAccountsService,
    private readonly categoriesService: CategoriesService,
  ) {}

  readonly tools: Tool[] = [
    {
      name: 'get_cards',
      title: 'Ver cartões e faturas',
      description: `Cartões de crédito, faturas, compras e assinaturas. Use para "quanto devo no cartão?", "quanto está a fatura do Nubank?", "quais assinaturas eu tenho?" e para obter a referência de uma compra antes de corrigir ou excluir.
Sem card: todos os cartões, com a fatura aberta e as já fechadas sem pagar, os totais de 13 meses e as assinaturas ativas de todos.
Com card: as faturas dele, os pagamentos e as compras da fatura aberta e da última fechada. Para as compras de outra fatura, envie também month.
Não use para "quanto gastei": get_spending, que conta a compra pelo dia dela.
O mês de uma fatura é o do vencimento. Ao dizer quanto a pessoa deve, separe o que já fechou, o que está na fatura aberta e o total com as parcelas futuras.`,
      inputSchema: {
        type: 'object',
        properties: {
          card: nameField(
            'Só deste cartão: o nome ou a referência. Omita para todos.',
          ),
          month: monthField(
            'YYYY-MM do vencimento, para ver as compras de outra fatura. Só junto com card.',
          ),
          ...pageFields,
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
      run: (userId, input) => this.getCards(userId, input),
    },
    {
      name: 'save_card',
      title: 'Criar ou corrigir cartão',
      description: `Cria ou corrige um cartão de crédito. Ex.: "cadastra meu Nubank, limite 5.000, fecha dia 3 e vence dia 10", "meu limite subiu pra 8.000".
Não use para compras (save_card_purchase), nem para limite de gasto por categoria (set_category_budget).
Mudar o dia de fechamento ou de vencimento muda as datas das próximas faturas: volta uma prévia, e nada é gravado antes da confirmação, nem os outros campos enviados juntos.
Se a pessoa não disse os dias, pergunte.`,
      inputSchema: {
        type: 'object',
        properties: {
          action: actionField,
          record_to_edit: recordToEditField,
          name: nameField(
            'Nome do cartão. Obrigatório ao criar. Ao editar, é o nome novo.',
          ),
          limit: amountField(
            'Limite total em reais, positivo, com ponto: 5000.00. Obrigatório ao criar.',
          ),
          closing_day: dayOfMonthField(
            'Dia do mês em que a fatura fecha. A compra feita nesse dia já vai para a próxima. Obrigatório ao criar.',
          ),
          due_day: dayOfMonthField(
            'Dia do mês em que a fatura vence. Obrigatório ao criar.',
          ),
          color: colorField,
          confirmation_code: confirmationCodeField,
        },
        required: ['action'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: async (userId, input) =>
        isEdit(input)
          ? this.editCard(userId, input)
          : this.createCard(userId, input),
    },
    {
      name: 'archive_card',
      title: 'Arquivar cartão',
      description: `Arquiva um cartão que a pessoa não usa mais. O histórico fica, as assinaturas dele são canceladas e não há como desarquivar. Um cartão que ainda deve não pode ser arquivado.
A primeira chamada só devolve uma prévia, e nada muda até a pessoa confirmar.`,
      inputSchema: {
        type: 'object',
        properties: {
          card: cardField,
          confirmation_code: confirmationCodeField,
        },
        required: ['card'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
      run: (userId, input) => this.archiveCard(userId, input),
    },
    {
      name: 'pay_card_invoice',
      title: 'Pagar fatura do cartão',
      description: `Registra o pagamento de uma fatura de cartão com dinheiro de uma conta. Ex.: "paguei a fatura do Nubank", "paguei 500 da fatura".
Sem month, paga a fatura fechada mais antiga que ainda deve. Sem value, paga tudo que falta nela. Se só a fatura aberta deve, nada é pago e voltam as duas para a pessoa escolher.
Não use para compras no cartão (save_card_purchase), nem para corrigir o valor de uma fatura (set_invoice_opening_adjustment). Para corrigir um pagamento já registrado, use save_transaction.
Cada chamada registra um pagamento: não repita a que deu certo. O que passar do saldo vira crédito na fatura seguinte. Conte à pessoa o mês, o valor e a conta usados.`,
      inputSchema: {
        type: 'object',
        properties: {
          card: cardField,
          account: nameField(
            'De qual conta saiu o dinheiro, pelo nome ou pela referência. Não suponha que é a do mesmo banco do cartão. Se a pessoa não disse, omita: voltam as contas para você perguntar.',
          ),
          month: monthField(
            'YYYY-MM do vencimento da fatura. Envie só se a pessoa disse qual fatura.',
          ),
          value: amountField(
            'Quanto foi pago, em reais, com ponto: 350.90. Envie só se a pessoa disse o valor.',
          ),
          date: dayField('O dia do pagamento, YYYY-MM-DD. Omita para hoje.'),
        },
        required: ['card'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: (userId, input) => this.payInvoice(userId, input),
    },
    {
      name: 'set_invoice_opening_adjustment',
      title: 'Ajustar o saldo inicial de uma fatura',
      description: `Acerta quanto falta pagar numa fatura que já tinha compras antes de a pessoa usar o fintrack. O fintrack grava a diferença como "Compras antes do fintrack". Ex.: "a fatura de janeiro do Nubank está em 800 no banco".
Só vale para a fatura aberta e a última fechada. Não use para pagar (pay_card_invoice), nem quando só falta lançar uma compra que a pessoa lembra (save_card_purchase).
A primeira chamada só devolve uma prévia, e nada muda até a pessoa confirmar.`,
      inputSchema: {
        type: 'object',
        properties: {
          card: cardField,
          month: monthField('YYYY-MM do vencimento da fatura.'),
          amount_still_owed: {
            type: 'number',
            minimum: 0,
            multipleOf: 0.01,
            description:
              'Quanto o banco diz que falta pagar hoje nessa fatura inteira, em reais, já contando as compras registradas no fintrack: 800.00. Não é só a parte de antes: se a pessoa disser "já devia 500 antes", pergunte o total que o banco mostra.',
          },
          confirmation_code: confirmationCodeField,
        },
        required: ['card', 'month', 'amount_still_owed'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
      run: (userId, input) => this.setOpeningAdjustment(userId, input),
    },
  ];

  // Cards ----------------------------------------------------------------------

  private async getCards(userId: string, input: any): Promise<ToolReply> {
    const today = getToday();
    const month = input.month ? parseMonthKey(input.month) : null;
    if (month !== null && !input.card) {
      throw new BadRequestException(
        'Envie month só junto com card. Sem card, invoices_by_month já traz os meses.',
      );
    }
    if (month !== null && !isWithinDateWindow(getMonthStart(month), today)) {
      throw new BadRequestException(
        'O campo month aceita até 10 anos antes ou depois de hoje.',
      );
    }

    const [cards, categories] = await Promise.all([
      this.findCards(userId),
      this.findCategories(userId),
    ]);
    const { reply, card } = findRecords(input, {
      card: {
        kind: 'card',
        // A read also takes the archived ones.
        records: cards.map((record) => ({
          ...record,
          unavailable: undefined,
        })),
        optional: true,
      },
    });
    if (reply) return reply;

    const base = { status: 'done' as const, today: formatDay(new Date()) };
    if (!card) {
      return {
        ...base,
        rule: 'O mês de uma fatura é o do vencimento. total_owed e limit_used somam tudo que falta pagar, com as parcelas futuras. forecast são assinaturas que ainda vão ser cobradas, fora dos outros valores.',
        total_owed: fromCents(
          cards.reduce(
            (cents, item) => cents + Math.max(0, toCents(getLimit(item).used)),
            0,
          ),
        ),
        cards: cards.map((item) => toCardReply(item, today)),
        invoices_by_month: getCardsSeries(cards, today).map((point) => ({
          month: point.month,
          total: point.total,
          forecast: point.forecast || undefined,
        })),
        recurring_charges: toActiveChargeReplies(cards, categories, today),
      };
    }

    const series = getCardSeries(card, today);
    const openMonth = getInvoiceMonth(card.cycles, today);
    const months = month !== null ? [month] : [openMonth, openMonth - 1];

    return {
      ...base,
      rule: `O mês de uma fatura é o do vencimento. purchases e payments são só de ${months
        .map(formatMonthKey)
        .join(
          ' e ',
        )}, e value é a parte da compra que cai naquela fatura. limit_used soma tudo que falta pagar, com as parcelas futuras. forecast são assinaturas que ainda vão ser cobradas, fora dos outros valores.`,
      card: toCardReply(card, today),
      invoices: getInvoices(card, today, {
        fromMonth: month ?? parseMonthKey(series[0].month),
        toMonth: month ?? parseMonthKey(series[series.length - 1].month),
      }).map(toInvoiceReply),
      payments: card.payments
        .filter(
          ({ type, cardInvoiceMonth }) =>
            type === 'EXPENSE' &&
            cardInvoiceMonth &&
            months.includes(getMonthKey(cardInvoiceMonth)),
        )
        .map((payment) => ({
          ref: toReference('transaction', payment.id),
          invoice_month: toMonth(payment.cardInvoiceMonth),
          value: payment.value,
          date: formatDay(payment.date),
          account: payment.bankAccount.name,
        })),
      purchases: takePage(
        months.flatMap((shown) => toEntryReplies(card, shown, categories)),
        input,
      ),
      recurring_charges: toActiveChargeReplies([card], categories, today),
    };
  }

  private async createCard(userId: string, input: any): Promise<ToolReply> {
    const { reply } = findRecords(input, {}, [
      'name',
      'limit',
      'closing_day',
      'due_day',
    ]);
    if (reply) return reply;

    const cards = await this.findCards(userId);
    const ask = askIfNameExists('card', input.name, cards);
    if (ask) return ask;

    const { id } = await this.cardsService.create(
      userId,
      await toDto(CreateCardDto, {
        name: input.name.trim(),
        color: input.color ?? DEFAULT_COLOR,
        limit: input.limit,
        closingDay: input.closing_day,
        dueDay: input.due_day,
      }),
    );

    return {
      status: 'done',
      message: 'Cartão criado.',
      card: toCardReply(await this.findCard(userId, id), getToday()),
    };
  }

  private async editCard(userId: string, input: any): Promise<ToolReply> {
    const today = getToday();
    const cards = await this.findCards(userId);
    const { reply, record_to_edit: current } = findRecords(input, {
      record_to_edit: { kind: 'card', records: cards },
    });
    if (reply) return reply;

    if (input.name) {
      const others = cards.filter(({ id }) => id !== current.id);
      const ask = askIfNameExists('card', input.name, others);
      if (ask) return ask;
    }

    const latest = current.cycles[current.cycles.length - 1];
    const fields = await toDto(UpdateCardDto, {
      name: input.name?.trim() ?? current.name,
      color: input.color ?? current.color,
      limit: input.limit ?? current.limit,
      closingDay: input.closing_day ?? latest.closingDay,
      dueDay: input.due_day ?? latest.dueDay,
    });
    const { cycle } = await this.cardsService.planUpdate(
      userId,
      current.id,
      fields,
    );

    if (cycle) {
      const month = getMonthKey(cycle.effectiveFrom);
      const ask = askConfirmation({
        userId,
        action: { tool: 'save_card', card_id: current.id, ...fields },
        preview: {
          card: current.name,
          before: toCardSettings(current),
          after: {
            name: fields.name,
            limit: fields.limit,
            closing_day: fields.closingDay,
            due_day: fields.dueDay,
            color: fields.color,
          },
          first_invoice_that_changes: {
            month: formatMonthKey(month),
            is_open_now: month === getInvoiceMonth(current.cycles, today),
            before: toInvoiceDates(current.cycles, month),
            after: toInvoiceDates(
              [
                ...current.cycles.filter(
                  ({ effectiveFrom }) => effectiveFrom < cycle.effectiveFrom,
                ),
                cycle,
              ],
              month,
            ),
          },
          effect:
            'As datas novas valem dessa fatura em diante. As compras já lançadas ficam nas faturas em que estão.',
        },
        code: input.confirmation_code,
      });
      if (ask) return ask;
    }

    await this.cardsService.update(userId, current.id, fields);
    const saved = await this.findCard(userId, current.id);

    return {
      status: 'done',
      message: 'Cartão corrigido.',
      before: toCardReply(current, today),
      after: toCardReply(saved, today),
    };
  }

  private async archiveCard(userId: string, input: any): Promise<ToolReply> {
    const today = getToday();
    const { reply, card } = findRecords(input, {
      card: { kind: 'card', records: await this.findCards(userId) },
    });
    if (reply) return reply;

    const [planned, categories] = await Promise.all([
      this.cardsService.planArchive(userId, card.id),
      this.findCategories(userId),
    ]);
    const { used } = getLimit(planned);
    const ask = askConfirmation({
      userId,
      action: { tool: 'archive_card', card_id: card.id },
      preview: {
        card: card.name,
        effect:
          'O cartão para de aceitar compras e fica só no histórico. Não há como desarquivar.',
        cancelled_recurring_charges: toActiveChargeReplies(
          [planned],
          categories,
          today,
        ),
        credit_left_on_the_card: used < 0 ? -used : undefined,
      },
      code: input.confirmation_code,
    });
    if (ask) return ask;

    await this.cardsService.archive(userId, card.id);

    return {
      status: 'done',
      message: 'Cartão arquivado.',
      card: toCardReply(await this.findCard(userId, card.id), today),
    };
  }

  // Invoices -------------------------------------------------------------------

  private async payInvoice(userId: string, input: any): Promise<ToolReply> {
    const today = getToday();
    const [cards, accounts] = await Promise.all([
      this.findCards(userId),
      this.findAccounts(userId),
    ]);
    const { reply, card, account } = findRecords(input, {
      card: {
        kind: 'card',
        // An archived card still takes the payment of an invoice that owes.
        records: cards.map((record) => ({
          ...record,
          unavailable:
            getUnpaidInvoices(record, today).length > 0
              ? undefined
              : record.unavailable,
        })),
      },
      account: { kind: 'account', records: accounts },
    });
    if (reply) return reply;

    const openMonth = getInvoiceMonth(card.cycles, today);
    const unpaid = getUnpaidInvoices(card, today);
    const invoice = input.month
      ? unpaid.find(({ month }) => formatMonthKey(month) === input.month)
      : unpaid[0];

    if (!invoice) {
      throw new BadRequestException(
        `Nada foi pago. ${
          input.month
            ? `A fatura de ${input.month} do cartão ${card.name}`
            : `O cartão ${card.name}`
        } não tem saldo a pagar no fintrack. Se a fatura tinha compras de antes do fintrack, informe antes quanto faltava pagar com set_invoice_opening_adjustment. Uma fatura futura só pode ser paga depois que abrir.`,
      );
    }
    if (!input.month && invoice.month === openMonth) {
      return {
        status: 'needs_choice',
        message:
          'Nada foi pago. Só a fatura aberta tem saldo, e a última fechada não deve nada no fintrack. Diga em month qual a pessoa pagou. Uma fatura fechada sem lançamentos precisa antes de set_invoice_opening_adjustment, com quanto faltava pagar nela.',
        choices: [
          {
            field: 'month',
            candidates: getInvoices(card, today, {
              fromMonth: openMonth - 1,
              toMonth: openMonth,
            }).map(toInvoiceReply),
          },
        ],
      };
    }

    const payment = await this.cardsService.payInvoice(
      userId,
      card.id,
      formatMonthKey(invoice.month),
      await toDto(CreateInvoicePaymentDto, {
        bankAccountId: account.id,
        value: input.value ?? invoice.balance,
        date: input.date ? parseDay('date', input.date) : getTodayForApi(),
      }),
    );
    const [paid] = getInvoices(await this.findCard(userId, card.id), today, {
      fromMonth: invoice.month,
      toMonth: invoice.month,
    });

    return {
      status: 'done',
      message: 'Pagamento gravado.',
      card: card.name,
      payment: {
        ref: toReference('transaction', payment.id),
        value: payment.value,
        date: formatDay(payment.date),
        account: account.name,
      },
      invoice: toInvoiceReply(paid),
    };
  }

  private async setOpeningAdjustment(
    userId: string,
    input: any,
  ): Promise<ToolReply> {
    const { reply, card } = findRecords(input, {
      card: { kind: 'card', records: await this.findCards(userId) },
    });
    if (reply) return reply;

    const { month } = input;
    const fields = await toDto(SetOpeningAdjustmentDto, {
      remaining: input.amount_still_owed,
    });
    const getPlan = () =>
      this.cardEntriesService.planOpeningAdjustment(
        userId,
        card.id,
        month,
        fields,
      );
    const plan = await getPlan();
    if (toCents(plan.invoice.balance) === toCents(fields.remaining)) {
      return {
        status: 'done',
        message: `Nada mudou. O saldo dessa fatura já é R$ ${fields.remaining.toFixed(
          2,
        )}.`,
        invoice: toInvoiceReply(plan.invoice),
      };
    }

    const categories = await this.findCategories(userId);
    const toState = ({ invoice, current }: typeof plan) => ({
      ...toOwed(invoice),
      adjustment: current ? toPurchaseReply(card, current, categories) : null,
    });
    const { entry } = plan;
    const added = entry && {
      kind: entry.kind,
      description: entry.data.description,
      total_value: entry.data.totalValue,
    };
    // Credit that this invoice loses or gains reaches the next ones.
    const changed_invoices = toChangedInvoiceReplies(
      plan.card,
      {
        ...plan.card,
        purchases: [
          ...plan.card.purchases.filter(({ id }) => id !== plan.current?.id),
          ...(entry ? [entry] : []),
        ],
      },
      getToday(),
    );
    const ask = askConfirmation({
      userId,
      action: {
        tool: 'set_invoice_opening_adjustment',
        card_id: card.id,
        month,
        amount_still_owed: fields.remaining,
      },
      preview: {
        card: card.name,
        month,
        before: toState(plan),
        after: { amount_still_owed: fields.remaining, adjustment: added },
        changed_invoices,
      },
      code: input.confirmation_code,
    });
    if (ask) return ask;

    try {
      await this.cardEntriesService.setOpeningAdjustment(
        userId,
        card.id,
        month,
        fields,
      );
    } catch (error) {
      // An adjustment that changes kind is two writes: the old one goes first.
      const left = await getPlan();
      if (!plan.current || left.current) throw error;

      this.logger.error('Opening adjustment stopped halfway', error.stack);
      return {
        status: 'done',
        message:
          'Só uma parte foi gravada: o ajuste antigo dessa fatura foi apagado, e o novo não entrou. Repita a chamada sem confirmation_code para completar.',
        deleted: toPurchaseReply(card, plan.current, categories),
        missing: added,
        invoice: toInvoiceReply(left.invoice),
      };
    }

    return {
      status: 'done',
      message: 'Saldo da fatura ajustado.',
      card: card.name,
      month,
      before: toState(plan),
      after: toState(await getPlan()),
      changed_invoices,
    };
  }

  // Records --------------------------------------------------------------------

  /** Every read and preview starts here, once the charges due up to today exist. */
  async findCards(userId: string) {
    return toCardRecords(await this.cardsService.loadCards(userId, getToday()));
  }

  async findCard(userId: string, cardId: string) {
    const cards = await this.findCards(userId);

    return cards.find(({ id }) => id === cardId);
  }

  async findAccounts(userId: string) {
    return toAccountRecords(
      await this.bankAccountsService.findAllByUserId(userId),
    );
  }

  /** The expense categories: a card takes no other. */
  async findCategories(userId: string, keptId?: string) {
    const categories = await this.categoriesService.findAllByUserId(userId);

    return toCategoryRecords(categories, keptId).filter(
      ({ type }) => type === 'EXPENSE',
    );
  }
}

/** What pay_card_invoice takes: up to the open invoice, the oldest first. */
const getUnpaidInvoices = (card: CardWithRelations, today: Date) =>
  getInvoices(card, today, {
    fromMonth: Number.NEGATIVE_INFINITY,
    toMonth: getInvoiceMonth(card.cycles, today),
  }).filter(hasBalanceToPay);
