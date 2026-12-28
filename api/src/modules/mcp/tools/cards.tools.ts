import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { CardWithRelations } from 'src/database/repositories/credit-cards.repositories';
import {
  formatMonthKey,
  fromCents,
  getDayInMonth,
  getMonthKey,
  getMonthStart,
  getToday,
  parseMonthKey,
  toCalendarDate,
  toCents,
} from 'src/shared/calendar';
import { BankAccountsService } from '../../bank-accounts/bank-accounts.service';
import {
  CardSnapshot,
  Invoice,
  addDays,
  getCardSeries,
  getCardsSeries,
  getChangedInvoices,
  getInvoiceDates,
  getInvoiceMonth,
  getInvoices,
  getLimit,
  getNextChargeDate,
  hasBalanceToPay,
  isWithinDateWindow,
  splitInstallmentValues,
} from '../../cards/card-calculations';
import { CardEntriesService } from '../../cards/card-entries.service';
import { CardsService } from '../../cards/cards.service';
import { CreateCardDto } from '../../cards/dto/create-card.dto';
import {
  CreateCardPurchaseDto,
  MAX_INSTALLMENTS,
} from '../../cards/dto/create-card-purchase.dto';
import { CreateInvoicePaymentDto } from '../../cards/dto/create-invoice-payment.dto';
import { CreateRecurringChargeDto } from '../../cards/dto/create-recurring-charge.dto';
import { SetOpeningAdjustmentDto } from '../../cards/dto/set-opening-adjustment.dto';
import { UpdateCardPurchaseDto } from '../../cards/dto/update-card-purchase.dto';
import { UpdateCardDto } from '../../cards/dto/update-card.dto';
import { UpdateRecurringChargeDto } from '../../cards/dto/update-recurring-charge.dto';
import { CategoriesService } from '../../categories/categories.service';
import { askConfirmation, confirmationCodeField } from '../confirmation';
import { formatDay, formatStoredDay, getTodayForApi, parseDay } from '../days';
import {
  DEFAULT_COLOR,
  EXPENSE_CATEGORY_NAMES,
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
  getFullName,
  notFound,
  parseReference,
  toAccountRecords,
  toCardRecords,
  toCategoryRecords,
  toReference,
} from '../names';
import { toDto } from '../to-dto';
import { Tool, ToolReply } from '../tool';

type Card = CardWithRelations;
type Purchase = Card['purchases'][number];
type Charge = Card['recurringCharges'][number];
type Category = Awaited<ReturnType<CardsTools['findCategories']>>[number];

const cardField = nameField(
  'Cartão de crédito, pelo nome ou pela referência. Se o nome não for o nome completo de um só, nada é gravado e voltam os candidatos.',
);

const expenseCategoryField = (rule: string) =>
  nameField(
    `Categoria de despesa, pela referência ou só pelo nome: Roupas. ${rule} Escolha a que mais combina, de preferência uma subcategoria. Estas são as padrão, em grupo: subcategorias. ${EXPENSE_CATEGORY_NAMES}. As que a pessoa criou também valem.`,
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
    {
      name: 'save_card_purchase',
      title: 'Lançar ou corrigir compra no cartão',
      description: `Lança ou corrige uma compra no cartão de crédito, à vista ou parcelada, ou um estorno. Ex.: "comprei um tênis de 300 em 3x no Nubank", "10x de 89,90 no Inter", "já paguei 3 de 10 do celular".
Não use para:
- assinatura que se repete todo mês: save_recurring_charge
- pagar a fatura: pay_card_invoice
- débito, Pix ou dinheiro: save_transaction
- comprar um item da lista de desejos: purchase_wishlist_item
Para corrigir, use action=edit com a referência. Só mudam os campos enviados, e a correção vale para a compra inteira, nunca para uma parcela só. Se ela mexer em fatura fechada ou paga, volta uma prévia e nada muda até a pessoa confirmar.
O cartão, o tipo e ser à vista ou parcelada nunca mudam: a tool recusa e devolve em record_again os campos para gravar de novo. Grave a certa primeiro e só depois exclua a errada, com delete_record. Sem record_again, não faça isso: siga a mensagem.
Se a pessoa não disse o cartão, pergunte. Conte a ela o que foi gravado: o cartão, a categoria, o valor da parcela e o total.`,
      inputSchema: {
        type: 'object',
        properties: {
          action: actionField,
          record_to_edit: {
            type: 'string',
            description:
              'Qual compra corrigir: só a referência, como card_purchase:<uuid>, devolvida ao gravar, por get_cards ou por get_spending. Só com action=edit.',
          },
          kind: {
            type: 'string',
            enum: ['PURCHASE', 'REFUND'],
            description:
              'PURCHASE é compra, REFUND é estorno, dinheiro que voltou para o cartão. Obrigatório ao criar.',
          },
          card: nameField(
            'Cartão, pelo nome ou pela referência. Obrigatório ao criar. Se o nome servir para mais de um registro, nada é gravado e voltam os candidatos: pergunte qual, a menos que a pessoa já tenha dito "conta" ou "cartão".',
          ),
          description: nameField(
            'O que foi, em poucas palavras: Tênis. Obrigatório ao criar. Ao editar, é o texto novo.',
          ),
          total_value: amountField(
            'Valor total em reais, positivo, com ponto: "300 em 3x" é 300.00. Envie este ou installment_value, nunca os dois.',
          ),
          installment_value: amountField(
            'Valor de cada parcela, quando a pessoa disse o da parcela: "10x de 89,90" é 89.90. Junto com installments_count.',
          ),
          installments_count: {
            type: 'integer',
            minimum: 1,
            maximum: MAX_INSTALLMENTS,
            description: `Em quantas parcelas, até ${MAX_INSTALLMENTS}. 1 é à vista, e ao criar também pode omitir.`,
          },
          current_installment: {
            type: 'integer',
            minimum: 1,
            description:
              'Só para uma compra que já estava sendo paga antes de entrar no fintrack: o número da próxima parcela a pagar. "Já paguei 3 de 10" é 4. Pede installment_value, installments_count e o dia original em date.',
          },
          invoice_month: monthField(
            'Só junto com current_installment: a fatura em que essa parcela cai, YYYY-MM do vencimento. Omita para a fatura aberta. Também aceita a última fechada.',
          ),
          category: {
            ...expenseCategoryField(
              'Obrigatória ao criar uma compra, opcional em um estorno. null tira a de um estorno.',
            ),
            type: ['string', 'null'],
          },
          date: dayField(
            'O dia da compra, YYYY-MM-DD, que decide a fatura. Omita para hoje ao criar.',
          ),
          confirmation_code: confirmationCodeField,
        },
        required: ['action'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: async (userId, input) =>
        isEdit(input)
          ? this.editPurchase(userId, input)
          : this.createPurchase(userId, input),
    },
    {
      name: 'save_recurring_charge',
      title: 'Criar ou corrigir assinatura no cartão',
      description: `Cria ou corrige uma assinatura: um valor que o cartão cobra todo mês, no mesmo dia. Ex.: "assinei a Netflix por 39,90 no Nubank", "o Spotify subiu para 23,90".
O fintrack lança a compra sozinho a cada mês: não chame também save_card_purchase.
Não use para compra parcelada (save_card_purchase), nem para conta fixa fora do cartão, que o fintrack não repete.
Uma correção vale para as próximas cobranças, e as já feitas ficam como estão. O cartão e a primeira cobrança nunca mudam: a tool recusa e devolve em record_again os campos para gravar de novo. Grave a certa primeiro e só depois cancele a errada.
Se a pessoa não disse o cartão, pergunte. Conte a ela quando vem a próxima cobrança.`,
      inputSchema: {
        type: 'object',
        properties: {
          action: actionField,
          record_to_edit: {
            ...recordToEditField,
            description: `${recordToEditField.description} Não precisa dizer o cartão.`,
          },
          card: nameField(
            'Cartão que é cobrado, pelo nome ou pela referência. Obrigatório ao criar.',
          ),
          description: nameField(
            'Nome da assinatura: Netflix. Obrigatório ao criar. Ao editar, é o nome novo.',
          ),
          value: amountField(
            'Valor de cada mês em reais, positivo, com ponto: 39.90. Obrigatório ao criar.',
          ),
          category: expenseCategoryField('Obrigatória ao criar.'),
          first_charge_date: dayField(
            'O dia da primeira cobrança no fintrack, YYYY-MM-DD. As outras vêm nesse mesmo dia do mês. Se a pessoa disse "todo dia 10", envie o próximo dia 10. Omita para hoje ao criar.',
          ),
        },
        required: ['action'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: async (userId, input) =>
        isEdit(input)
          ? this.editCharge(userId, input)
          : this.createCharge(userId, input),
    },
    {
      name: 'cancel_recurring_charge',
      title: 'Cancelar assinatura no cartão',
      description: `Cancela uma assinatura a partir de hoje, no fintrack: "cancela a Netflix". Não precisa dizer o cartão. As cobranças já feitas ficam, e não há como retomar a assinatura. Não cancela no site do serviço: lembre a pessoa.
A primeira chamada só devolve uma prévia, e nada muda até a pessoa confirmar.`,
      inputSchema: {
        type: 'object',
        properties: {
          recurring_charge: nameField(
            'A assinatura, pelo nome ou pela referência.',
          ),
          confirmation_code: confirmationCodeField,
        },
        required: ['recurring_charge'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
      run: (userId, input) => this.cancelCharge(userId, input),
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

  // Purchases ------------------------------------------------------------------

  private async createPurchase(userId: string, input: any): Promise<ToolReply> {
    const isRefund = input.kind === 'REFUND';
    const isInProgress = input.current_installment !== undefined;
    const count = input.installments_count;
    refuseMixedFields(input, { isRefund, isInProgress, count });

    const [cards, accounts, categories] = await Promise.all([
      this.findCards(userId),
      this.findAccounts(userId),
      this.findCategories(userId),
    ]);
    const isInstallments =
      isInProgress || count > 1 || input.installment_value !== undefined;
    const { reply, card, category } = findRecords(
      input,
      {
        card: {
          kind: 'card',
          records: cards,
          // Only a purchase in one payment could have left an account.
          confusedWith: input.kind === 'PURCHASE' &&
            !isInstallments && {
              kind: 'account',
              records: accounts,
              instead: 'save_transaction',
            },
        },
        category: {
          kind: 'category',
          records: categories,
          optional: isRefund,
        },
      },
      [
        'kind',
        'description',
        ...(isInProgress
          ? ['installment_value', 'installments_count', 'date']
          : input.installment_value === undefined
          ? ['total_value']
          : ['installments_count']),
      ],
    );
    if (reply) return reply;

    const today = getToday();
    const { id } = await this.cardEntriesService.createPurchase(
      userId,
      card.id,
      await toDto(CreateCardPurchaseDto, {
        kind: input.kind,
        description: input.description.trim(),
        categoryId: category?.id,
        value: isInProgress
          ? input.installment_value
          : getTotalValue(input, count),
        date: input.date ? parseDay('date', input.date) : getTodayForApi(),
        installmentsCount: count > 1 ? count : undefined,
        currentInstallment: input.current_installment,
        anchorInvoiceMonth: isInProgress
          ? input.invoice_month ??
            formatMonthKey(getInvoiceMonth(card.cycles, today))
          : undefined,
      }),
    );
    const saved = await this.findCard(userId, card.id);

    return {
      status: 'done',
      message: isRefund ? 'Estorno gravado.' : 'Compra gravada.',
      purchase: toPurchaseReply(
        saved,
        saved.purchases.find((purchase) => purchase.id === id),
        categories,
      ),
      changed_invoices: toChangedInvoiceReplies(card, saved, today),
    };
  }

  private async editPurchase(userId: string, input: any): Promise<ToolReply> {
    const today = getToday();
    const id = parseReference(
      'record_to_edit',
      'card_purchase',
      input.record_to_edit,
    );
    const cards = await this.findCards(userId);
    const owner = findPurchaseOwner(cards, id);
    const purchase = owner?.purchases.find((item) => item.id === id);
    if (!purchase) throw notFound('compra no cartão', input.record_to_edit);
    if (owner.archivedAt) {
      throw new BadRequestException(
        `Nada mudou. O cartão ${owner.name} está arquivado, e as compras dele não mudam.`,
      );
    }

    const isRefund = (input.kind ?? purchase.kind) === 'REFUND';
    const isAnchored = !!purchase.anchorInvoiceMonth;
    const count = input.installments_count ?? purchase.installmentsCount;
    const isInProgress =
      input.current_installment !== undefined || (isAnchored && count > 1);
    refuseMixedFields(input, { isRefund, isInProgress, count });

    const categories = await this.findCategories(userId, purchase.category?.id);
    const { reply, card, category } = findRecords(input, {
      card: { kind: 'card', records: cards, optional: true },
      category: {
        kind: 'category',
        records: categories,
        optional: isRefund || (input.category !== null && !!purchase.category),
      },
    });
    if (reply) return reply;

    const openMonth = getInvoiceMonth((card ?? owner).cycles, today);
    if (input.invoice_month && parseMonthKey(input.invoice_month) > openMonth) {
      throw new BadRequestException(
        `Nada mudou. A fatura de ${
          input.invoice_month
        } ainda não abriu. Envie em current_installment o número da parcela que cai na fatura aberta, a de ${formatMonthKey(
          openMonth,
        )}.`,
      );
    }
    // The stored number is the one of the invoice the purchase was recorded in.
    const monthsLater = isAnchored
      ? getNumberMonth(input, purchase, openMonth) -
        getMonthKey(purchase.anchorInvoiceMonth)
      : 0;
    const hasNumber = input.current_installment !== undefined;
    const currentInstallment = hasNumber
      ? input.current_installment - monthsLater
      : purchase.currentInstallment;
    const categoryId =
      input.category === null
        ? undefined
        : category?.id ?? purchase.category?.id;
    const fixed = [
      card && card.id !== owner.id && 'o cartão',
      input.kind && input.kind !== purchase.kind && 'o tipo',
      count > 1 && purchase.installmentsCount === 1 && 'ser à vista',
      count === 1 && purchase.installmentsCount > 1 && 'ser parcelada',
      isInProgress && !isAnchored && 'ter começado no fintrack',
      // No installment falls before the invoice the purchase was recorded in.
      isAnchored &&
        (hasNumber
          ? monthsLater < 0 || currentInstallment < 1
          : monthsLater !== 0) &&
        'a fatura da parcela atual',
    ].filter(Boolean);
    if (fixed.length > 0) {
      const { record_again, nextStep } = planNewPurchase(input, purchase, {
        from: owner,
        to: card ?? owner,
        categoryId,
        today,
      });

      return {
        status: 'refused',
        message: `Nada mudou. Em uma compra já gravada não muda: ${fixed.join(
          ', ',
        )}. ${nextStep}`,
        purchase: toPurchaseReply(owner, purchase, categories),
        record_again,
      };
    }

    const fields = await toDto(UpdateCardPurchaseDto, {
      description: input.description?.trim() ?? purchase.description,
      categoryId,
      // In progress, the API takes one installment and multiplies it again.
      value: isAnchored
        ? input.installment_value ?? getInstallmentValue(purchase)
        : getTotalValue(input, count) ?? purchase.totalValue,
      date:
        !input.date || input.date === formatDay(purchase.purchaseDate)
          ? purchase.purchaseDate.toISOString()
          : parseDay('date', input.date),
      installmentsCount: count > 1 ? count : undefined,
      currentInstallment: isAnchored ? currentInstallment : undefined,
    });
    const plan = await this.cardEntriesService.planPurchaseUpdate(
      userId,
      owner.id,
      id,
      fields,
    );
    const after = {
      ...plan.purchase,
      ...plan.data,
      category: categories.find((item) => item.id === categoryId) ?? null,
      installments: plan.installments ?? plan.purchase.installments,
    };
    const cardAfter = {
      ...plan.card,
      purchases: plan.card.purchases.map((item) =>
        item.id === id ? after : item,
      ),
    };
    const changes = {
      before: toPurchaseReply(plan.card, plan.purchase, categories),
      after: toPurchaseReply(cardAfter, after, categories),
      changed_invoices: toChangedInvoiceReplies(plan.card, cardAfter, today),
    };

    if (
      plan.installments &&
      reachesClosedInvoice(
        plan.card,
        [...plan.purchase.installments, ...plan.installments],
        today,
      )
    ) {
      const ask = askConfirmation({
        userId,
        action: {
          tool: 'save_card_purchase',
          card_id: owner.id,
          purchase_id: id,
          ...fields,
        },
        preview: changes,
        code: input.confirmation_code,
      });
      if (ask) return ask;
    }

    await this.cardEntriesService.updatePurchase(userId, owner.id, id, fields);

    return {
      status: 'done',
      message: 'Compra corrigida.',
      ...changes,
    };
  }

  // Subscriptions --------------------------------------------------------------

  private async createCharge(userId: string, input: any): Promise<ToolReply> {
    const today = getToday();
    const [cards, categories] = await Promise.all([
      this.findCards(userId),
      this.findCategories(userId),
    ]);
    const { reply, card, category } = findRecords(
      input,
      {
        card: { kind: 'card', records: cards },
        category: { kind: 'category', records: categories },
      },
      ['description', 'value'],
    );
    if (reply) return reply;

    const { id } = await this.cardEntriesService.createRecurringCharge(
      userId,
      card.id,
      await toDto(CreateRecurringChargeDto, {
        description: input.description.trim(),
        value: input.value,
        categoryId: category.id,
        firstChargeDate: input.first_charge_date
          ? parseDay('first_charge_date', input.first_charge_date)
          : getTodayForApi(),
      }),
    );
    // Reading the card again records the charges due up to today.
    const saved = await this.findCard(userId, card.id);

    return {
      status: 'done',
      message: 'Assinatura gravada.',
      recurring_charge: toChargeReply(
        saved,
        saved.recurringCharges.find((charge) => charge.id === id),
        categories,
        today,
      ),
      purchases_already_recorded: saved.purchases
        .filter(({ recurringChargeId }) => recurringChargeId === id)
        .map((purchase) => toPurchaseReply(saved, purchase, categories)),
      changed_invoices: toChangedInvoiceReplies(card, saved, today),
    };
  }

  private async editCharge(userId: string, input: any): Promise<ToolReply> {
    const today = getToday();
    const [cards, categories] = await Promise.all([
      this.findCards(userId),
      this.findCategories(userId),
    ]);
    const { reply: notFound, record_to_edit: current } = findRecords(input, {
      record_to_edit: {
        kind: 'recurring_charge',
        records: toChargeRecords(cards),
      },
    });
    if (notFound) return notFound;

    const { reply, card, category } = findRecords(input, {
      card: { kind: 'card', records: cards, optional: true },
      category: {
        kind: 'category',
        records: categories,
        optional: !!current.category,
      },
    });
    if (reply) return reply;

    const owner = current.card;
    const before = toChargeReply(owner, current, categories, today);
    const categoryId = category?.id ?? current.category.id;
    const fixed = [
      card && card.id !== owner.id && 'o cartão',
      input.first_charge_date &&
        input.first_charge_date !== before.first_charge_date &&
        'a primeira cobrança',
    ].filter(Boolean);
    if (fixed.length > 0) {
      const { cycles, id: cardId } = card ?? owner;
      const next = getNextChargeDate(current, today);
      const asked =
        input.first_charge_date &&
        toCalendarDate(
          new Date(parseDay('first_charge_date', input.first_charge_date)),
        );
      const hasCharges = owner.purchases.some(
        ({ recurringChargeId }) => recurringChargeId === current.id,
      );
      const { periodStart } = getInvoiceDates(
        cycles,
        getInvoiceMonth(cycles, today) - 1,
      );
      if (!hasCharges && asked < periodStart) {
        throw new BadRequestException(
          `Nada mudou. O fintrack só aceita a primeira cobrança a partir de ${formatStoredDay(
            periodStart,
          )}, o começo da última fatura fechada.`,
        );
      }
      const isPastChange = hasCharges && asked <= today;
      let first = asked || next;
      if (isPastChange) {
        // The charges already made stay on this one, so the new one starts in
        // the first month without a charge.
        first = getDayInMonth(getMonthKey(next), asked.getUTCDate());
        // The API takes no first charge before the last closed invoice.
        if (first < periodStart) first = next;
      }
      const firstDate = formatStoredDay(first);
      const day = (asked || current.firstChargeDate).getUTCDate();
      const newDay = first.getUTCDate();
      // A short month brings the charge forward, and the new one would keep that day.
      const dayChange =
        newDay !== day
          ? ` A próxima cobrança cai em ${firstDate}, então a nova seria cobrada todo dia ${newDay}, e não mais no dia ${day}. Pergunte à pessoa se serve. Para manter o dia ${day}, envie em first_charge_date o primeiro dia ${day} depois de ${firstDate}: a cobrança de ${firstDate} fica de fora.`
          : '';
      const month = getMonthKey(first);
      const nextMonth = getMonthKey(next);
      // After a first correction, the charges are on the cancelled subscription.
      const isChargedTwice = owner.purchases.some(
        ({ recurringChargeId, description, purchaseDate }) =>
          recurringChargeId &&
          (recurringChargeId === current.id ||
            description === current.description) &&
          getMonthKey(purchaseDate) === month,
      );
      let monthChange = '';
      if (!hasCharges && asked <= today) {
        monthChange = ` A nova grava de uma vez as cobranças desde ${firstDate}: veja antes com get_cards se elas já não estão no cartão.`;
      } else if (isChargedTwice) {
        monthChange = ` Já há uma cobrança em ${formatMonthKey(
          month,
        )}, e a nova faria outra no mesmo mês. Pergunte à pessoa se é isso. Para uma só por mês, a primeira cobrança precisa cair em um mês sem cobrança.`;
      } else if (hasCharges && month > nextMonth) {
        monthChange = ` As cobranças de ${formatStoredDay(
          next,
        )} até antes de ${firstDate} ficam de fora. Pergunte à pessoa se é isso.`;
      }

      return {
        status: 'refused',
        message: `Nada mudou. Em uma assinatura já gravada não muda: ${fixed.join(
          ', ',
        )}. Para corrigir, grave outra com os campos de record_again e depois cancele esta com cancel_recurring_charge. As cobranças já feitas ficam nesta${
          isPastChange
            ? ', no dia que têm hoje. Para corrigir o dia de uma delas, use save_card_purchase'
            : ''
        }.${dayChange}${monthChange}`,
        recurring_charge: before,
        record_again: {
          action: 'create',
          card: toReference('card', cardId),
          description: input.description?.trim() ?? current.description,
          value: input.value ?? current.value,
          category: toReference('category', categoryId),
          first_charge_date: firstDate,
        },
      };
    }

    await this.cardEntriesService.updateRecurringCharge(
      userId,
      owner.id,
      current.id,
      await toDto(UpdateRecurringChargeDto, {
        description: input.description?.trim() ?? current.description,
        value: input.value ?? current.value,
        categoryId,
      }),
    );
    const saved = await this.findCard(userId, owner.id);

    return {
      status: 'done',
      message:
        'Assinatura corrigida. Vale para as próximas cobranças, e as já feitas ficam como estão.',
      before,
      after: toChargeReply(
        saved,
        saved.recurringCharges.find(({ id }) => id === current.id),
        categories,
        today,
      ),
    };
  }

  private async cancelCharge(userId: string, input: any): Promise<ToolReply> {
    const [cards, categories] = await Promise.all([
      this.findCards(userId),
      this.findCategories(userId),
    ]);
    const { reply, recurring_charge: charge } = findRecords(input, {
      recurring_charge: {
        kind: 'recurring_charge',
        records: toChargeRecords(cards),
      },
    });
    if (reply) return reply;

    const cancelled = toChargeReply(
      charge.card,
      charge,
      categories,
      getToday(),
    );
    const ask = askConfirmation({
      userId,
      action: {
        tool: 'cancel_recurring_charge',
        recurring_charge_id: charge.id,
      },
      preview: {
        recurring_charge: cancelled,
        effect:
          'Para de ser cobrada a partir de hoje. As cobranças já feitas ficam no cartão. Não há como retomar.',
      },
      code: input.confirmation_code,
    });
    if (ask) return ask;

    await this.cardEntriesService.cancelRecurringCharge(
      userId,
      charge.card.id,
      charge.id,
    );

    return {
      status: 'done',
      message: 'Assinatura cancelada. As cobranças já feitas ficam no cartão.',
      recurring_charge: { ...cancelled, next_charge_date: null },
    };
  }

  // Records --------------------------------------------------------------------

  /** Every read and preview starts here, once the charges due up to today exist. */
  async findCards(userId: string) {
    return toCardRecords(await this.cardsService.loadCards(userId, getToday()));
  }

  private async findCard(userId: string, cardId: string) {
    const cards = await this.findCards(userId);

    return cards.find(({ id }) => id === cardId);
  }

  private async findAccounts(userId: string) {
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

// Values -----------------------------------------------------------------------

export const findPurchaseOwner = <T extends { purchases: { id: string }[] }>(
  cards: T[],
  purchaseId: string,
) =>
  cards.find(({ purchases }) => purchases.some(({ id }) => id === purchaseId));

/** What pay_card_invoice takes: up to the open invoice, the oldest first. */
const getUnpaidInvoices = (card: Card, today: Date) =>
  getInvoices(card, today, {
    fromMonth: Number.NEGATIVE_INFINITY,
    toMonth: getInvoiceMonth(card.cycles, today),
  }).filter(hasBalanceToPay);

/** Changing a closed invoice, paid or not, needs a confirmation. An open one never does. */
export function reachesClosedInvoice(
  { cycles }: Card,
  installments: { invoiceMonth: Date }[],
  today: Date,
) {
  const openMonth = getInvoiceMonth(cycles, today);

  return installments.some(
    ({ invoiceMonth }) => getMonthKey(invoiceMonth) < openMonth,
  );
}

/** Refuses the fields of save_card_purchase that do not go together. */
function refuseMixedFields(
  input: {
    total_value?: number;
    installment_value?: number;
    installments_count?: number;
    current_installment?: number;
    invoice_month?: string;
  },
  {
    isRefund,
    isInProgress,
    count,
  }: { isRefund: boolean; isInProgress: boolean; count?: number },
) {
  const refuse = (reason: string) => {
    throw new BadRequestException(`Nada foi feito. ${reason}`);
  };

  if (isRefund) {
    const installmentFields = [
      input.installment_value,
      input.installments_count,
      input.current_installment,
      input.invoice_month,
    ];
    if (installmentFields.some((value) => value !== undefined)) {
      refuse('Um estorno não tem parcelas: envie só total_value.');
    }
    return;
  }

  if (input.invoice_month && !isInProgress) {
    refuse(
      'A fatura de uma compra segue o dia dela: mude date. O campo invoice_month só vale junto com current_installment.',
    );
  }
  if (count === 1 && input.current_installment !== undefined) {
    refuse(
      'Uma compra em andamento é parcelada: envie installments_count com o total de parcelas.',
    );
  }
  if (input.current_installment > count) {
    refuse(
      'O número em current_installment não pode passar do total em installments_count.',
    );
  }
  if (count === 1 && input.installment_value !== undefined) {
    refuse('Uma compra à vista não tem valor de parcela: envie total_value.');
  }
  if (input.total_value === undefined) return;
  if (isInProgress) {
    refuse(
      'Uma compra já em andamento é gravada pelo valor da parcela: envie installment_value no lugar de total_value.',
    );
  }
  if (input.installment_value !== undefined) {
    refuse('Envie total_value ou installment_value, nunca os dois.');
  }
}

/** The total the person gave, in one of the two ways, or nothing. */
const getTotalValue = (
  input: { total_value?: number; installment_value?: number },
  installmentsCount: number,
) =>
  input.installment_value === undefined
    ? input.total_value
    : fromCents(toCents(input.installment_value) * installmentsCount);

/** The leftover cents of a split are in the first installment. */
const getInstallmentValue = ({
  totalValue,
  installmentsCount,
}: Pick<Purchase, 'totalValue' | 'installmentsCount'>) =>
  splitInstallmentValues(totalValue, installmentsCount)[installmentsCount - 1];

/** The invoice of the current installment: a number sent alone is the one of the open invoice. */
const getNumberMonth = (
  input: { invoice_month?: string; current_installment?: number },
  { anchorInvoiceMonth }: Purchase,
  openMonth: number,
) => {
  if (input.invoice_month) return parseMonthKey(input.invoice_month);

  return input.current_installment === undefined && anchorInvoiceMonth
    ? getMonthKey(anchorInvoiceMonth)
    : openMonth;
};

type NewPurchase = {
  date: string;
  installment_value?: number;
  current_installment?: number;
  /** Only in a purchase in progress. */
  invoice_month?: string;
  [field: string]: unknown;
};

/**
 * What to send to save_card_purchase to record a purchase again, with what
 * changed. Nothing for a purchase in progress whose installments have ended.
 */
function toNewPurchase(
  input: any,
  purchase: Purchase,
  { card, categoryId, today }: { card: Card; categoryId?: string; today: Date },
): NewPurchase | undefined {
  const kind = input.kind ?? purchase.kind;
  const installmentsCount =
    input.installments_count ?? purchase.installmentsCount;
  const isInProgress =
    kind !== 'REFUND' &&
    installmentsCount > 1 &&
    (input.current_installment !== undefined || !!purchase.anchorInvoiceMonth);
  const date = input.date ?? formatDay(purchase.purchaseDate);
  const purchaseDay = new Date(parseDay('date', date));
  const base = {
    action: 'create',
    kind,
    card: toReference('card', card.id),
    description: input.description?.trim() ?? purchase.description,
    category: categoryId && toReference('category', categoryId),
    date,
  };

  if (!isInProgress) {
    return {
      ...base,
      total_value:
        getTotalValue(input, installmentsCount) ?? purchase.totalValue,
      installments_count:
        kind !== 'REFUND' && installmentsCount > 1
          ? installmentsCount
          : undefined,
    };
  }

  const openMonth = getInvoiceMonth(card.cycles, today);
  const lastClosed = openMonth - 1;
  // The API takes no invoice that closed before the purchase. One that closes
  // on the day of the purchase is fine.
  const firstMonth = getInvoiceMonth(card.cycles, addDays(purchaseDay, -1));
  // Another card can still have open an invoice that this one has closed.
  const month = Math.min(
    openMonth,
    Math.max(getNumberMonth(input, purchase, openMonth), firstMonth),
  );
  const number = input.current_installment ?? purchase.currentInstallment;
  const isInLastClosed = purchase.installments.some(
    ({ invoiceMonth }) => getMonthKey(invoiceMonth) === lastClosed,
  );
  // Only the open and the last closed invoices take a purchase in progress. It
  // starts at the last closed one when it comes from before, or is already there.
  const start =
    month < lastClosed || (isInLastClosed && number > 1)
      ? Math.max(firstMonth, lastClosed)
      : month;
  const currentInstallment = number + start - month;
  if (currentInstallment > installmentsCount) return;

  return {
    ...base,
    installment_value:
      input.installment_value ??
      getInstallmentValue(
        purchase.installmentsCount > 1
          ? purchase
          : { totalValue: purchase.totalValue, installmentsCount },
      ),
    installments_count: installmentsCount,
    current_installment: currentInstallment,
    invoice_month: formatMonthKey(start),
  };
}

/** How to correct what an edit cannot change, and what the person has to know first. */
function planNewPurchase(
  input: any,
  purchase: Purchase,
  {
    from,
    to,
    categoryId,
    today,
  }: { from: Card; to: Card; categoryId?: string; today: Date },
) {
  const isSameCard = from.id === to.id;
  const record_again = toNewPurchase(input, purchase, {
    card: to,
    categoryId,
    today,
  });
  const removed = record_again
    ? getRemovedInstallments(input, purchase, record_again, { from, to, today })
    : [];
  const removedValue = `${removed
    .map(({ invoiceMonth }) => toMonth(invoiceMonth))
    .join(', ')}, ${toReais(
    removed.reduce((sum, { value }) => sum + toCents(value), 0),
  )} no total`;

  // On the same card, what was paid would become credit, and what is overdue
  // would be gone.
  if (record_again && !(isSameCard && removed.length > 0)) {
    const { invoice_month, current_installment, installment_value } =
      record_again;
    const asked = input.current_installment ?? purchase.currentInstallment;
    const skipped = invoice_month ? current_installment - asked : 0;
    const leftOut =
      skipped > 0 && skipped >= removed.length
        ? `Fica de fora: ${
            skipped > 1
              ? `parcelas ${asked} a ${current_installment - 1}`
              : `parcela ${asked}`
          }, ${toReais(
            toCents(installment_value) * skipped,
          )} no total, porque o fintrack só aceita a partir da última fatura fechada.`
        : removed.length > 0 &&
          `Com a exclusão, sai do cartão ${from.name} o que esta compra tem nas faturas já fechadas de ${removedValue}.`;

    const isOtherMonth =
      input.invoice_month && input.invoice_month !== invoice_month;
    const hasToAsk = leftOut || isOtherMonth;

    return {
      record_again,
      nextStep: [
        'Para corrigir, grave outra com os campos de record_again e depois exclua esta com delete_record.',
        hasToAsk &&
          invoice_month &&
          `A nova começa na parcela ${current_installment}, na fatura de ${invoice_month}.`,
        leftOut,
        hasToAsk && 'Pergunte à pessoa se é isso.',
      ]
        .filter(Boolean)
        .join(' '),
    };
  }

  if (!record_again && isSameCard && purchase.anchorInvoiceMonth) {
    return {
      nextStep:
        'Por esses dados, a última parcela caiu antes da última fatura fechada. Pergunte à pessoa se a compra já terminou: se for isso, exclua esta com delete_record.',
    };
  }

  const isAboutNumber = input.current_installment || input.invoice_month;

  return {
    nextStep: [
      record_again
        ? `Não corrija gravando outra: com a exclusão desta, sairia do cartão o que ela tem nas faturas já fechadas de ${removedValue}. Só faça isso se a pessoa disser que essas cobranças não existiram.`
        : `Também não dá para gravar outra: no cartão ${to.name}, a última parcela cairia antes da última fatura fechada.`,
      isSameCard &&
        isAboutNumber &&
        explainNumber(purchase, getInvoiceMonth(from.cycles, today)),
    ]
      .filter(Boolean)
      .join(' '),
  };
}

/** The installments in closed invoices that the purchase, recorded again, would not reach. */
function getRemovedInstallments(
  input: any,
  { anchorInvoiceMonth, installments }: Purchase,
  { date, invoice_month, current_installment }: NewPurchase,
  { from, to, today }: { from: Card; to: Card; today: Date },
) {
  // Without a current installment, the whole purchase goes along with its day.
  if (!invoice_month && !anchorInvoiceMonth) return [];

  const newMonth = getInvoiceMonth(to.cycles, new Date(date));
  // An installment keeps its number on another card, but can change month.
  const keepsNumbers =
    from.id !== to.id && !input.current_installment && !input.invoice_month;
  const isLeftOut = ({ number, invoiceMonth }: Purchase['installments'][0]) => {
    const month = getMonthKey(invoiceMonth);
    if (!invoice_month) return month !== newMonth;

    return keepsNumbers
      ? number < current_installment
      : month < parseMonthKey(invoice_month);
  };

  return installments.filter(
    (installment) =>
      reachesClosedInvoice(from, [installment], today) &&
      isLeftOut(installment),
  );
}

/** How to correct the number of an installment without recording the purchase again. */
function explainNumber(
  { anchorInvoiceMonth, installments }: Purchase,
  openMonth: number,
) {
  if (!anchorInvoiceMonth) {
    return installments.length === 1
      ? 'Para dividir esta compra em parcelas, envie de novo sem current_installment e sem invoice_month, com o dia da compra em date.'
      : 'Esta compra começou no fintrack, e as faturas seguem o dia dela: para mudar as parcelas de mês, corrija só date.';
  }

  const anchorMonth = getMonthKey(anchorInvoiceMonth);
  const current = installments.find(
    ({ invoiceMonth }) => getMonthKey(invoiceMonth) === openMonth,
  );

  return current
    ? `Na fatura aberta, a de ${formatMonthKey(openMonth)}, cai a parcela ${
        current.number
      }. Para corrigir o número, envie só current_installment, com o dessa fatura, a partir de ${
        openMonth - anchorMonth + 1
      }.`
    : `Nenhuma parcela cai na fatura aberta. Para corrigir o número, envie current_installment com o da parcela de ${formatMonthKey(
        anchorMonth,
      )}, e esse mês em invoice_month.`;
}

const toReais = (cents: number) => `R$ ${fromCents(cents).toFixed(2)}`;

// Replies ----------------------------------------------------------------------

const toMonth = (monthStart: Date) => formatMonthKey(getMonthKey(monthStart));

const toCategoryName = (
  category: { id: string } | null,
  categories: Category[],
) => {
  const record = categories.find(({ id }) => id === category?.id);

  return record ? getFullName(record) : null;
};

/** What save_card takes. */
export function toCardSettings(card: Card) {
  const { closingDay, dueDay } = card.cycles[card.cycles.length - 1];

  return {
    name: card.name,
    limit: card.limit,
    closing_day: closingDay,
    due_day: dueDay,
    color: card.color,
  };
}

function toCardReply(card: Card, today: Date) {
  const limit = getLimit(card);
  const invoices = getInvoices(card, today, {
    fromMonth: Number.NEGATIVE_INFINITY,
    toMonth: getInvoiceMonth(card.cycles, today),
  });
  const openInvoice = invoices.pop();

  return {
    ref: toReference('card', card.id),
    ...toCardSettings(card),
    archived: card.archivedAt ? true : undefined,
    limit_used: limit.used,
    limit_available: limit.available,
    open_invoice: toInvoiceReply(openInvoice),
    unpaid_invoices: invoices.filter(hasBalanceToPay).map(toInvoiceReply),
  };
}

function toInvoiceDates(cycles: Card['cycles'], month: number) {
  const { closingDate, dueDate } = getInvoiceDates(cycles, month);

  return {
    closing_date: formatStoredDay(closingDate),
    due_date: formatStoredDay(dueDate),
  };
}

/** A negative balance is credit, which the next invoice takes. */
const toOwed = ({ balance, creditOut }: Invoice) => ({
  amount_still_owed: Math.max(0, balance),
  credit_to_next_invoice: creditOut || undefined,
});

const toInvoiceReply = (invoice: Invoice) => ({
  month: formatMonthKey(invoice.month),
  status: invoice.status,
  closing_date: formatStoredDay(invoice.closingDate),
  due_date: formatStoredDay(invoice.dueDate),
  total: invoice.total,
  ...toOwed(invoice),
  forecast: invoice.forecast || undefined,
});

export const toChangedInvoiceReplies = (
  before: CardSnapshot,
  after: CardSnapshot,
  today: Date,
) =>
  getChangedInvoices(before, after, today).map((pair) => ({
    month: formatMonthKey(pair.before.month),
    before: { status: pair.before.status, ...toOwed(pair.before) },
    after: { status: pair.after.status, ...toOwed(pair.after) },
  }));

export const toPurchaseReply = (
  card: Card,
  purchase: Purchase,
  categories: Category[],
) => ({
  ref: toReference('card_purchase', purchase.id),
  kind: purchase.kind,
  card: card.name,
  description: purchase.description,
  category: toCategoryName(purchase.category, categories),
  date: formatDay(purchase.purchaseDate),
  total_value: purchase.totalValue,
  ...(purchase.installmentsCount > 1 && {
    installments_count: purchase.installmentsCount,
    installment_value: getInstallmentValue(purchase),
  }),
  ...(purchase.anchorInvoiceMonth && {
    current_installment: purchase.currentInstallment,
    invoice_month: toMonth(purchase.anchorInvoiceMonth),
  }),
});

/** The part of each purchase that falls in one invoice, the newest first. */
const toEntryReplies = (card: Card, month: number, categories: Category[]) =>
  card.purchases
    .flatMap((purchase) =>
      purchase.installments
        .filter(({ invoiceMonth }) => getMonthKey(invoiceMonth) === month)
        .map((installment) => ({ purchase, installment })),
    )
    .sort(
      (a, b) =>
        b.purchase.purchaseDate.getTime() - a.purchase.purchaseDate.getTime() ||
        b.purchase.createdAt.getTime() - a.purchase.createdAt.getTime() ||
        a.purchase.id.localeCompare(b.purchase.id),
    )
    .map(({ purchase, installment }) => ({
      ref: toReference('card_purchase', purchase.id),
      invoice_month: formatMonthKey(month),
      kind: purchase.kind,
      date: formatDay(purchase.purchaseDate),
      description: purchase.description,
      category: toCategoryName(purchase.category, categories),
      value: installment.value,
      ...(purchase.installmentsCount > 1 && {
        installment_number: installment.number,
        installments_count: purchase.installmentsCount,
        total_value: purchase.totalValue,
      }),
      from_recurring_charge: purchase.recurringChargeId ? true : undefined,
    }));

/** The subscriptions of every card, by name, ready for `findRecords`. */
const toChargeRecords = (cards: Card[]) =>
  cards
    .flatMap((card) =>
      card.recurringCharges.map((charge) => ({
        ...charge,
        card,
        name: charge.description,
        detail: `R$ ${charge.value.toFixed(2)} por mês, cartão ${card.name}`,
        unavailable: charge.cancelledAt ? 'está cancelada' : undefined,
      })),
    )
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name, 'pt-BR') || a.id.localeCompare(b.id),
    );

export const toActiveChargeReplies = (
  cards: Card[],
  categories: Category[],
  today: Date,
) =>
  toChargeRecords(cards)
    .filter(({ unavailable }) => !unavailable)
    .map((charge) => toChargeReply(charge.card, charge, categories, today));

const toChargeReply = (
  card: Card,
  charge: Charge,
  categories: Category[],
  today: Date,
) => ({
  ref: toReference('recurring_charge', charge.id),
  card: card.name,
  description: charge.description,
  value: charge.value,
  category: toCategoryName(charge.category, categories),
  first_charge_date: formatStoredDay(charge.firstChargeDate),
  next_charge_date: formatStoredDay(getNextChargeDate(charge, today)),
});
