import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { WishlistItemStatus } from '@prisma/client';
import { CardWithRelations } from 'src/database/repositories/credit-cards.repositories';
import { TransactionsRepository } from 'src/database/repositories/transactions.repositories';
import { formatMonthKey, getToday, toCalendarDate } from 'src/shared/calendar';
import { BankAccountsService } from '../../bank-accounts/bank-accounts.service';
import {
  addDays,
  getInvoiceMonth,
  isWithinDateWindow,
} from '../../cards/card-calculations';
import { CardEntriesService } from '../../cards/card-entries.service';
import { CardsService } from '../../cards/cards.service';
import {
  CardPurchaseKind,
  CreateCardPurchaseDto,
  MAX_INSTALLMENTS,
  MIN_INSTALLMENTS,
} from '../../cards/dto/create-card-purchase.dto';
import { CategoriesService } from '../../categories/categories.service';
import { CreateTransactionDto } from '../../transactions/dto/create-transaction.dto';
import { TransactionType } from '../../transactions/entities/transaction.entity';
import { TransactionsService } from '../../transactions/transactions.service';
import { CreateWishlistPriceDto } from '../../wishlist/dto/create-wishlist-price.dto';
import { PostponeWishlistItemDto } from '../../wishlist/dto/postpone-wishlist-item.dto';
import { PurchaseWishlistItemDto } from '../../wishlist/dto/purchase-wishlist-item.dto';
import { SaveWishlistItemDto } from '../../wishlist/dto/save-wishlist-item.dto';
import { SaveWishlistLinkDto } from '../../wishlist/dto/save-wishlist-link.dto';
import { SaveWishlistListDto } from '../../wishlist/dto/save-wishlist-list.dto';
import {
  SIMILAR_EXPENSE_DAYS,
  findSimilarExpenses,
} from '../../wishlist/wishlist-calculations';
import { WishlistService } from '../../wishlist/wishlist.service';
import { askConfirmation, confirmationCodeField } from '../confirmation';
import { formatDay, getTodayForApi, parseDay } from '../days';
import {
  EXPENSE_CATEGORY_NAMES,
  actionField,
  amountField,
  dayField,
  isEdit,
  monthField,
  nameField,
  pageFields,
  recordToEditField,
  takePage,
} from '../fields';
import {
  NamedRecord,
  askIfNameExists,
  findRecords,
  getFullName,
  parseReference,
  toAccountRecords,
  toCardRecords,
  toCategoryRecords,
  toReference,
} from '../names';
import { toDto } from '../to-dto';
import { Tool, ToolReply } from '../tool';
import { toChangedInvoiceReplies } from './cards.tools';
import { getLink } from './transactions.tools';

const STATUS_NAMES: Record<WishlistItemStatus, string> = {
  ACTIVE: 'ativo',
  PURCHASED: 'comprado',
  GAVE_UP: 'desistido',
};

// Why an action that starts from another status does not take the item.
const WRONG_STATUS: Record<WishlistItemStatus, string> = {
  ACTIVE: 'já está ativo na lista',
  PURCHASED: 'já foi comprado, e isso não volta atrás',
  GAVE_UP:
    'está como desistido. Para trazer de volta, use set_wishlist_item_status com action=reactivate',
};

const itemField = nameField('O item, pelo nome ou pela referência.');

// `null` is what clears a field of an item.
const clearable = (field: { type: string; description: string }) => ({
  ...field,
  type: [field.type, 'null'],
});

const plannedDayField = (description: string) => ({
  type: 'integer',
  minimum: 1,
  maximum: 31,
  description,
});

@Injectable()
export class WishlistTools {
  private readonly logger = new Logger(WishlistTools.name);

  constructor(
    private readonly wishlistService: WishlistService,
    private readonly transactionsService: TransactionsService,
    private readonly cardEntriesService: CardEntriesService,
    private readonly cardsService: CardsService,
    private readonly bankAccountsService: BankAccountsService,
    private readonly categoriesService: CategoriesService,
    private readonly transactionsRepository: TransactionsRepository,
  ) {}

  readonly tools: Tool[] = [
    {
      name: 'get_wishlist',
      title: 'Ver lista de desejos',
      description:
        'As listas de desejos e os itens que a pessoa quer comprar, com os links de loja e o preço atual de cada um. Sem item, traz os itens ativos. Com item, traz só ele, com o histórico de preços. Use para "o que tem na minha lista?", "qual o menor preço do fone?" e para saber se algo está na lista antes de lançar a compra.',
      inputSchema: {
        type: 'object',
        properties: {
          item: nameField(
            'Só este item, com o histórico de preços: o nome ou a referência.',
          ),
          status: {
            type: 'string',
            enum: ['ACTIVE', 'PURCHASED', 'GAVE_UP'],
            description:
              'ACTIVE é o que a pessoa ainda quer, PURCHASED é o que comprou e GAVE_UP é o que desistiu de comprar. Omita para os ativos. Com item, não muda nada: ele vem em qualquer status.',
          },
          ...pageFields,
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
      run: (userId, input) => this.getWishlist(userId, input),
    },
    {
      name: 'save_wishlist',
      title: 'Criar ou renomear lista de desejos',
      description:
        'Cria ou renomeia uma lista de desejos. Ex.: "cria uma lista pra casa nova". Toda pessoa já tem a lista Geral. Para colocar algo em uma lista, use save_wishlist_item.',
      inputSchema: {
        type: 'object',
        properties: {
          action: actionField,
          record_to_edit: recordToEditField,
          name: nameField('Nome da lista. Ao editar, é o nome novo.'),
        },
        required: ['action'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: async (userId, input) =>
        isEdit(input)
          ? this.editList(userId, input)
          : this.createList(userId, input),
    },
    {
      name: 'save_wishlist_item',
      title: 'Criar ou corrigir item da lista de desejos',
      description: `Coloca na lista de desejos algo que a pessoa quer comprar, ou corrige um item. Ex.: "quero comprar um fone, coloca na minha lista", "muda o fone pra março".
O item não guarda preço: o preço fica em um link de loja, por save_wishlist_link. Se a pessoa disser um valor sem o endereço da loja, crie o item sem ele e diga que o valor não foi guardado. Não ponha o valor no nome.
Não use para:
- o que ela já comprou: purchase_wishlist_item
- desistir, reativar, manter ou adiar: set_wishlist_item_status
Não lança nenhuma despesa.`,
      inputSchema: {
        type: 'object',
        properties: {
          action: actionField,
          record_to_edit: recordToEditField,
          name: nameField(
            'O que a pessoa quer comprar: Fone. Obrigatório ao criar. Ao editar, é o nome novo.',
          ),
          wishlist: nameField(
            'A lista onde o item fica, pelo nome ou pela referência. Ao criar, omita para a lista Geral.',
          ),
          category: clearable(
            nameField(
              `Categoria de despesa da compra, pela referência ou só pelo nome. Opcional: envie se for clara. null tira a categoria. Estas são as padrão, em grupo: subcategorias. ${EXPENSE_CATEGORY_NAMES}. As que a pessoa criou também valem.`,
            ),
          ),
          planned_month: clearable(
            monthField(
              'Mês em que a pessoa pretende comprar, YYYY-MM. Envie só se ela disser. null tira o mês e o dia.',
            ),
          ),
          planned_day: clearable(
            plannedDayField(
              'Dia desse mês, de 1 a 31. Só junto de um mês. null tira só o dia.',
            ),
          ),
        },
        required: ['action'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: async (userId, input) =>
        isEdit(input)
          ? this.editItem(userId, input)
          : this.createItem(userId, input),
    },
    {
      name: 'set_wishlist_item_status',
      title: 'Desistir, reativar, manter ou adiar item',
      description:
        'Registra o que a pessoa decidiu sobre um item da lista de desejos: desistiu ("desisti da cadeira"), quer de novo, ainda quer, ou adiou a compra. O item fica guardado com os links e os preços. Se ela comprou, use purchase_wishlist_item.',
      inputSchema: {
        type: 'object',
        properties: {
          item: itemField,
          action: {
            type: 'string',
            enum: ['give_up', 'reactivate', 'keep', 'postpone'],
            description:
              'give_up tira dos ativos porque a pessoa desistiu. reactivate traz de volta um item desistido. keep é "ainda quero", para um item sem mês planejado: o próximo lembrete vem em 30 dias. postpone muda o mês planejado e exige planned_month.',
          },
          planned_month: monthField(
            'O novo mês da compra, YYYY-MM. Só com postpone.',
          ),
          planned_day: plannedDayField(
            'O novo dia, de 1 a 31. Só com postpone. Sem ele, o item fica sem dia.',
          ),
        },
        required: ['item', 'action'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: (userId, input) => this.setStatus(userId, input),
    },
    {
      name: 'purchase_wishlist_item',
      title: 'Comprar item da lista de desejos',
      description: `Registra a compra de um item da lista de desejos: lança a despesa, em conta ou cartão, e marca o item como comprado. Ex.: "comprei o fone no nubank por 380". Se o que a pessoa comprou está na lista (veja em get_wishlist), use esta, e não save_transaction nem save_card_purchase: a despesa já é lançada aqui.
A primeira chamada só devolve a prévia, sem gravar. Mostre a despesa. Se vierem similar_expenses, pergunte se a compra já está lançada em uma delas: se estiver, chame de novo só com item e existing_expense.
Se ela já lançou a despesa, envie só item e existing_expense: o valor e o dia vêm de lá, e nada novo é lançado.
O item não volta para a lista depois de comprado.`,
      inputSchema: {
        type: 'object',
        properties: {
          item: itemField,
          value: amountField(
            'Quanto a pessoa pagou, em reais, com ponto: 380.00. Em uma compra parcelada, é o total. Obrigatório, sem existing_expense.',
          ),
          account: nameField(
            'A conta de onde saiu o dinheiro, pelo nome ou pela referência. Envie account ou card, nunca os dois. Se o nome servir para uma conta e um cartão, voltam os candidatos: pergunte qual.',
          ),
          card: nameField(
            'O cartão de crédito usado, pelo nome ou pela referência. Envie card ou account, nunca os dois.',
          ),
          installments_count: {
            type: 'integer',
            minimum: MIN_INSTALLMENTS,
            maximum: MAX_INSTALLMENTS,
            description: 'Em quantas parcelas, só no cartão. Omita à vista.',
          },
          category: nameField(
            `Categoria da despesa, pela referência ou só pelo nome. Omita para usar a do item. Se o item não tem, é obrigatória: escolha a que mais combina. Estas são as padrão, em grupo: subcategorias. ${EXPENSE_CATEGORY_NAMES}. As que a pessoa criou também valem.`,
          ),
          date: dayField('O dia da compra, YYYY-MM-DD. Omita para hoje.'),
          existing_expense: {
            type: 'string',
            description:
              'Só quando a despesa já está lançada: a referência dela, transaction:<uuid> ou card_purchase:<uuid>, que vem em similar_expenses, list_transactions ou get_spending.',
          },
          confirmation_code: confirmationCodeField,
        },
        required: ['item'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
      run: (userId, input) => this.purchaseItem(userId, input),
    },
    {
      name: 'save_wishlist_link',
      title: 'Salvar link ou preço de loja',
      description: `Guarda onde um item da lista de desejos é vendido e quanto custa hoje.
- Loja nova: action=create, com item e url, e price se a pessoa disser o preço. Só com o endereço que ela mandou: se faltar, peça e nunca invente.
- Preço de hoje em uma loja que o item já tem ("o fone tá 350 na amazon"): action=edit, com item, o nome da loja em record_to_edit e price.
Um preço não muda depois de gravado, e só dá para registrar o de hoje. O de outro dia é recusado.`,
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['create', 'edit'],
            description:
              'create guarda uma loja nova no item. edit corrige uma loja que o item já tem, ou registra o preço de hoje nela.',
          },
          item: nameField(
            'O item, pelo nome ou pela referência. Obrigatório, a menos que record_to_edit seja uma referência.',
          ),
          record_to_edit: {
            type: 'string',
            description:
              'Qual link: a referência, ou o nome da loja junto com item. Só com action=edit.',
          },
          url: nameField(
            'Endereço da página do produto, com http ou https. Obrigatório ao criar.',
          ),
          store_name: nameField(
            'Nome da loja: Amazon. Sem ele, vale o endereço do site.',
          ),
          price: amountField('O preço de hoje, em reais, com ponto: 350.00.'),
          date: dayField(
            'O dia do preço, YYYY-MM-DD, só se a pessoa disser um. Um dia que não é hoje é recusado.',
          ),
        },
        required: ['action'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: async (userId, { item, ...input }) =>
        isEdit(input)
          ? this.editLink(userId, { item, ...input })
          : this.createLink(userId, { item, ...input }),
    },
  ];

  // Lists ----------------------------------------------------------------------

  private async getWishlist(userId: string, input: any): Promise<ToolReply> {
    const names = await this.findNames(userId);
    const { reply, item } = findRecords(input, {
      item: {
        kind: 'wishlist_item',
        records: names.items,
        optional: true,
      },
    });
    if (reply) return reply;
    if (item) {
      return {
        status: 'done',
        item: toItemDetailReply(item, names),
      };
    }

    const status = input.status ?? 'ACTIVE';

    return {
      status: 'done',
      wishlists: names.lists.map(toListReply),
      items_status: status,
      ...takePage(
        names.items
          .filter((record) => record.status === status)
          .map((record) => toItemReply(record, names)),
        input,
      ),
    };
  }

  private async createList(userId: string, input: any): Promise<ToolReply> {
    const { reply } = findRecords(input, {}, ['name']);
    if (reply) return reply;

    const lists = await this.wishlistService.findLists(userId);
    const ask = askIfNameExists('wishlist', input.name, lists);
    if (ask) return ask;

    const list = await this.wishlistService.createList(
      userId,
      await toDto(SaveWishlistListDto, { name: input.name.trim() }),
    );

    return {
      status: 'done',
      message: 'Lista criada.',
      wishlist: toListReply(list),
    };
  }

  private async editList(userId: string, input: any): Promise<ToolReply> {
    const lists = await this.wishlistService.findLists(userId);
    const { reply, record_to_edit: current } = findRecords(input, {
      record_to_edit: { kind: 'wishlist', records: lists },
    });
    if (reply) return reply;

    const ask = askIfNameExists(
      'wishlist',
      input.name,
      lists.filter(({ id }) => id !== current.id),
    );
    if (ask) return ask;

    const list = await this.wishlistService.updateList(
      userId,
      current.id,
      await toDto(SaveWishlistListDto, { name: input.name.trim() }),
    );

    return {
      status: 'done',
      message: 'Lista renomeada.',
      before: toListReply(current),
      after: toListReply(list),
    };
  }

  // Items ----------------------------------------------------------------------

  private async createItem(userId: string, input: any): Promise<ToolReply> {
    const names = await this.findNames(userId);
    const { reply, wishlist, category } = findRecords(
      input,
      {
        wishlist: { kind: 'wishlist', records: names.lists, optional: true },
        category: {
          kind: 'category',
          records: names.categories,
          optional: true,
        },
      },
      ['name'],
    );
    if (reply) return reply;

    const item = await this.wishlistService.createItem(
      userId,
      await toDto(SaveWishlistItemDto, {
        name: input.name.trim(),
        wishlistId: wishlist?.id,
        categoryId: category?.id,
        plannedMonth: input.planned_month,
        plannedDay: input.planned_day,
      }),
    );

    return {
      status: 'done',
      message: 'Item criado. Nenhuma despesa foi lançada.',
      item: toItemReply(item, names),
    };
  }

  private async editItem(userId: string, input: any): Promise<ToolReply> {
    const names = await this.findNames(userId);
    const {
      reply,
      record_to_edit: current,
      wishlist,
      category,
    } = findRecords(input, {
      record_to_edit: { kind: 'wishlist_item', records: names.items },
      wishlist: { kind: 'wishlist', records: names.lists, optional: true },
      category: { kind: 'category', records: names.categories, optional: true },
    });
    if (reply) return reply;

    // The API clears what is missing, so everything the person kept goes again.
    const {
      planned_month: plannedMonth = current.plannedMonth,
      planned_day: plannedDay = plannedMonth && current.plannedDay,
    } = input;
    const item = await this.wishlistService.updateItem(
      userId,
      current.id,
      await toDto(SaveWishlistItemDto, {
        name: input.name?.trim() ?? current.name,
        wishlistId: wishlist?.id ?? current.wishlistId,
        categoryId:
          input.category === null
            ? null
            : category?.id ?? current.category?.id ?? null,
        plannedMonth,
        plannedDay,
      }),
    );

    return {
      status: 'done',
      message: 'Item corrigido.',
      before: toItemReply(current, names),
      after: toItemReply(item, names),
    };
  }

  private async setStatus(userId: string, input: any): Promise<ToolReply> {
    const isPostpone = input.action === 'postpone';
    if (!isPostpone && (input.planned_month || input.planned_day)) {
      throw new BadRequestException(
        'Nada foi feito. planned_month e planned_day só valem com action=postpone.',
      );
    }

    const names = await this.findNames(userId);
    const { reply, item } = findRecords(
      input,
      {
        item: {
          kind: 'wishlist_item',
          records: onlyWithStatus(
            input.action === 'reactivate' ? 'GAVE_UP' : 'ACTIVE',
            names.items,
          ),
        },
      },
      isPostpone ? ['planned_month'] : [],
    );
    if (reply) return reply;

    return {
      status: 'done',
      message: 'Item atualizado.',
      before: toItemReply(item, names),
      after: toItemReply(
        await this.changeStatus(userId, item.id, input),
        names,
      ),
    };
  }

  private async changeStatus(userId: string, itemId: string, input: any) {
    switch (input.action) {
      case 'give_up':
        return this.wishlistService.giveUp(userId, itemId);
      case 'reactivate':
        return this.wishlistService.reactivate(userId, itemId);
      case 'keep':
        return this.wishlistService.keep(userId, itemId);
      case 'postpone':
        return this.wishlistService.postpone(
          userId,
          itemId,
          await toDto(PostponeWishlistItemDto, {
            plannedMonth: input.planned_month,
            plannedDay: input.planned_day,
          }),
        );
    }
  }

  // Purchase -------------------------------------------------------------------

  private async purchaseItem(userId: string, input: any): Promise<ToolReply> {
    const names = await this.findNames(userId);
    // Alone and first: a bought item is refused before anything else is asked.
    const { reply, item } = findRecords(input, {
      item: {
        kind: 'wishlist_item',
        records: onlyWithStatus('ACTIVE', names.items),
      },
    });
    if (reply) return reply;

    return input.existing_expense !== undefined
      ? this.markWithExpense(userId, input, item, names)
      : this.launchPurchase(userId, input, item, names);
  }

  private async launchPurchase(
    userId: string,
    input: any,
    item: ItemRecord,
    names: Names,
  ): Promise<ToolReply> {
    if (input.account && (input.card || input.installments_count)) {
      throw new BadRequestException(
        'Nada foi feito. Envie account ou card, nunca os dois. Uma compra parcelada só existe no cartão.',
      );
    }

    const [accounts, cards] = await Promise.all([
      this.bankAccountsService.findAllByUserId(userId),
      this.findCards(userId),
    ]);
    const accountRecords = toAccountRecords(accounts);
    const cardRecords = toCardRecords(cards);
    const isOnCard = !!(input.card || input.installments_count);
    const { reply, account, card, category } = findRecords(
      input,
      {
        account: {
          kind: 'account',
          records: accountRecords,
          optional: isOnCard,
          confusedWith: {
            kind: 'card',
            records: cardRecords,
            instead: 'o campo card',
          },
        },
        card: {
          kind: 'card',
          records: cardRecords,
          optional: !isOnCard,
          // An account has no installments, so there is nothing to mix up.
          confusedWith: !input.installments_count && {
            kind: 'account',
            records: accountRecords,
            instead: 'o campo account',
          },
        },
        category: {
          kind: 'category',
          records: names.categories,
          optional: !!item.category,
        },
      },
      ['value'],
    );
    if (reply) return reply;

    const categoryId = category?.id ?? item.category.id;
    const date = input.date ? parseDay('date', input.date) : getTodayForApi();
    // Both writes are checked before the first one.
    const purchase = await this.toPurchase(input.value, date);
    const cardPurchase =
      card &&
      (await toDto(CreateCardPurchaseDto, {
        kind: CardPurchaseKind.PURCHASE,
        description: item.name,
        categoryId,
        value: input.value,
        date,
        installmentsCount: input.installments_count,
      }));
    const transaction =
      account &&
      (await toDto(CreateTransactionDto, {
        type: TransactionType.EXPENSE,
        name: item.name,
        value: input.value,
        bankAccountId: account.id,
        categoryId,
        date,
      }));

    const day = toCalendarDate(new Date(date));
    const invoiceMonth =
      card &&
      getInvoiceMonth(cards.find(({ id }) => id === card.id).cycles, day);
    const expense = {
      name: item.name,
      value: input.value,
      date: formatDay(new Date(date)),
      account: account?.name,
      card: card?.name,
      invoice_month: card && formatMonthKey(invoiceMonth),
      installments_count: input.installments_count,
      category: getCategoryLabel(categoryId, names),
    };
    const ask = askConfirmation({
      userId,
      action: {
        tool: 'purchase_wishlist_item',
        itemId: item.id,
        cardId: card?.id,
        expense: cardPurchase ?? transaction,
      },
      preview: {
        item: toPreviewItem(item, names),
        expense_to_create: expense,
        similar_expenses: await this.findSimilar(userId, cards, {
          name: item.name,
          value: input.value,
          day,
        }),
        effect: PURCHASE_EFFECT,
      },
      code: input.confirmation_code,
    });
    if (ask) return ask;

    // The expense goes first: nothing takes an item out of bought.
    const { id } = card
      ? await this.cardEntriesService.createPurchase(
          userId,
          card.id,
          cardPurchase,
        )
      : await this.transactionsService.create(userId, transaction);
    const saved = {
      ref: toReference(card ? 'card_purchase' : 'transaction', id),
      ...expense,
    };
    const bought = await this.finish(() =>
      this.wishlistService.purchase(userId, item.id, purchase),
    );
    if (!bought) {
      return {
        status: 'done',
        message: `Só a primeira parte foi gravada. A despesa está lançada, mas o item não foi marcado como comprado. Não lance de novo: chame purchase_wishlist_item com item e existing_expense=${saved.ref}.`,
        expense: saved,
        missing: 'Marcar o item como comprado.',
      };
    }

    return {
      status: 'done',
      message: 'Despesa lançada, e item marcado como comprado.',
      expense: saved,
      // An old purchase puts a balance back on an invoice already paid.
      changed_invoices:
        card &&
        toChangedInvoiceReplies(
          card,
          (await this.findCards(userId)).find(({ id }) => id === card.id),
          getToday(),
        ),
      before: toItemReply(item, names),
      after: toItemReply(bought, names),
    };
  }

  private async markWithExpense(
    userId: string,
    input: any,
    item: ItemRecord,
    names: Names,
  ): Promise<ToolReply> {
    const ignored = [
      'value',
      'account',
      'card',
      'installments_count',
      'category',
      'date',
    ].filter((field) => input[field] !== undefined);
    if (ignored.length > 0) {
      throw new BadRequestException(
        `Nada foi feito. Com existing_expense, a despesa já existe e nada dela muda. Tire: ${ignored.join(
          ', ',
        )}.`,
      );
    }

    const expense = await this.findExpense(userId, input.existing_expense);
    const purchase = await this.toPurchase(
      expense.value,
      expense.date.toISOString(),
    );
    const ask = askConfirmation({
      userId,
      action: {
        tool: 'purchase_wishlist_item',
        itemId: item.id,
        existingExpense: expense.ref,
        ...purchase,
      },
      preview: {
        item: toPreviewItem(item, names),
        existing_expense: toExpenseReply(expense),
        effect: PURCHASE_EFFECT,
      },
      code: input.confirmation_code,
    });
    if (ask) return ask;

    const bought = await this.wishlistService.purchase(
      userId,
      item.id,
      purchase,
    );

    return {
      status: 'done',
      message:
        'Item marcado como comprado com a despesa que já existia. Nada novo foi lançado.',
      expense: toExpenseReply(expense),
      before: toItemReply(item, names),
      after: toItemReply(bought, names),
    };
  }

  /** What marks the item as bought, with everything the service refuses checked. */
  private async toPurchase(paidValue: number, paidDate: string) {
    if (!isWithinDateWindow(toCalendarDate(new Date(paidDate)), getToday())) {
      throw new BadRequestException(
        'Nada foi feito. O dia da compra precisa estar a no máximo 10 anos de hoje.',
      );
    }

    return toDto(PurchaseWishlistItemDto, { paidValue, paidDate });
  }

  /** The expense already saved that a reference points to, or the refusal. */
  private async findExpense(userId: string, reference: string) {
    const isOnCard = reference.startsWith('card_purchase:');
    const id = parseReference(
      'existing_expense',
      isOnCard ? 'card_purchase' : 'transaction',
      reference,
    );
    const refuse = (reason: string) => {
      throw new BadRequestException(`Nada foi feito. ${reason}`);
    };
    const missing = new NotFoundException(
      `Nada foi feito. Não existe despesa com a referência "${reference}".`,
    );

    if (isOnCard) {
      const cards = await this.findCards(userId);
      const card = cards.find(({ purchases }) =>
        purchases.some((purchase) => purchase.id === id),
      );
      if (!card) throw missing;

      const purchase = card.purchases.find((record) => record.id === id);
      if (purchase.kind === 'REFUND') {
        refuse('Isso é um estorno, e o item precisa da compra.');
      }

      return toCardExpense(card, purchase);
    }

    const [transaction, accounts] = await Promise.all([
      this.transactionsRepository.findFirst(userId, id),
      this.bankAccountsService.findAllByUserId(userId),
    ]);
    if (!transaction) throw missing;
    if (transaction.type !== 'EXPENSE') {
      refuse('Isso é uma receita, e o item precisa de uma despesa.');
    }
    const link = getLink(transaction);
    if (link) {
      refuse(
        `Esse lançamento está ligado a uma ${link}, então não é a compra do item.`,
      );
    }

    return toAccountExpense({
      ...transaction,
      bankAccount: accounts.find(({ id }) => id === transaction.bankAccountId),
    });
  }

  /** With the subscriptions charged up to today, as every card read counts them. */
  private findCards(userId: string) {
    return this.cardsService.loadCards(userId, getToday());
  }

  /** Expenses that may already be this purchase, from the accounts and the cards. */
  private async findSimilar(
    userId: string,
    cards: CardWithRelations[],
    purchase: { name: string; value: number; day: Date },
  ) {
    const transactions = await this.transactionsRepository.findManyForSummary(
      userId,
      addDays(purchase.day, -SIMILAR_EXPENSE_DAYS),
      // A day in São Paulo ends up to 3 hours into the next one in UTC.
      addDays(purchase.day, SIMILAR_EXPENSE_DAYS + 2),
    );
    const expenses = [
      ...transactions
        .filter(
          (transaction) =>
            transaction.type === 'EXPENSE' && !getLink(transaction),
        )
        .map(toAccountExpense),
      ...cards.flatMap((card) =>
        card.purchases
          .filter(
            ({ kind, recurringChargeId }) =>
              kind === 'PURCHASE' && !recurringChargeId,
          )
          .map((entry) => toCardExpense(card, entry)),
      ),
    ];

    return findSimilarExpenses(expenses, purchase).map(toExpenseReply);
  }

  // Links and prices -----------------------------------------------------------

  private async createLink(userId: string, input: any): Promise<ToolReply> {
    const { items } = await this.findNames(userId);
    const { reply, item } = findRecords(
      input,
      { item: { kind: 'wishlist_item', records: items } },
      ['url'],
    );
    if (reply) return reply;

    const url = input.url.trim();
    const link = await toDto(SaveWishlistLinkDto, {
      url,
      storeName: input.store_name?.trim() ?? getStoreName(url),
    });
    const price = await this.toPrice(input);

    const saved = await this.wishlistService.createLink(userId, item.id, link);
    if (price && !(await this.finishWithPrice(userId, saved.id, price))) {
      return toMissingPriceReply(item, saved, input.price);
    }

    return {
      status: 'done',
      message: price ? 'Link gravado, com o preço de hoje.' : 'Link gravado.',
      link: await this.findLinkReply(userId, saved.id),
    };
  }

  private async editLink(userId: string, input: any): Promise<ToolReply> {
    const { items } = await this.findNames(userId);
    const isReference = input.record_to_edit.startsWith('wishlist_link:');
    // The name of a store only says which link together with the item.
    const { reply: itemReply, item } = findRecords(input, {
      item: { kind: 'wishlist_item', records: items, optional: isReference },
    });
    if (itemReply) return itemReply;

    const { reply, record_to_edit: current } = findRecords(input, {
      record_to_edit: {
        kind: 'wishlist_link',
        records: (item ? [item] : items).flatMap((owner) =>
          owner.links.map((link) => ({
            ...link,
            name: link.storeName,
            detail: `${owner.name}, ${link.url}`,
            item: owner,
          })),
        ),
      },
    });
    if (reply) return reply;

    const hasNewLink = !!(input.url || input.store_name);
    const link = await toDto(SaveWishlistLinkDto, {
      url: input.url?.trim() ?? current.url,
      storeName: input.store_name?.trim() ?? current.storeName,
    });
    const price = await this.toPrice(input);

    if (hasNewLink) {
      const saved = await this.wishlistService.updateLink(
        userId,
        current.id,
        link,
      );
      if (price && !(await this.finishWithPrice(userId, current.id, price))) {
        return toMissingPriceReply(current.item, saved, input.price);
      }
    } else {
      await this.wishlistService.createPrice(userId, current.id, price);
    }

    return {
      status: 'done',
      message: [
        hasNewLink && 'Link corrigido.',
        price && 'Preço de hoje registrado.',
      ]
        .filter(Boolean)
        .join(' '),
      before: { item: current.item.name, ...toLinkReply(current) },
      after: await this.findLinkReply(userId, current.id),
    };
  }

  private async toPrice(input: any) {
    if (input.date && input.price === undefined) {
      throw new BadRequestException(
        'Nada foi feito. date é o dia do preço: envie junto com price.',
      );
    }
    const today = formatDay(new Date());
    if (input.date && input.date !== today) {
      throw new BadRequestException(
        `Nada foi feito. O fintrack só registra o preço de hoje, ${today}. O de outro dia não pode ser gravado.`,
      );
    }

    return input.price === undefined
      ? undefined
      : toDto(CreateWishlistPriceDto, { value: input.price });
  }

  private finishWithPrice(
    userId: string,
    linkId: string,
    price: CreateWishlistPriceDto,
  ) {
    return this.finish(() =>
      this.wishlistService.createPrice(userId, linkId, price),
    );
  }

  private async findLinkReply(userId: string, linkId: string) {
    const items = await this.wishlistService.findItems(userId);
    const item = items.find(({ links }) =>
      links.some(({ id }) => id === linkId),
    );

    return {
      item: item.name,
      ...toLinkReply(item.links.find(({ id }) => id === linkId)),
    };
  }

  // Helpers --------------------------------------------------------------------

  /** The second write of a call, or nothing: the first one stays, and the reply has to say so. */
  private async finish<T>(write: () => Promise<T>): Promise<T | undefined> {
    try {
      return await write();
    } catch (error) {
      this.logger.error('Only the first part was saved', error.stack);
    }
  }

  async findNames(userId: string) {
    const [lists, items, categories] = await Promise.all([
      this.wishlistService.findLists(userId),
      this.wishlistService.findItems(userId),
      this.categoriesService.findAllByUserId(userId),
    ]);

    return {
      lists,
      items: items.map((item) => ({
        ...item,
        detail: `${STATUS_NAMES[item.status]}, lista ${getListName(
          item,
          lists,
        )}`,
      })),
      categories: toCategoryRecords(
        categories.filter(({ type }) => type === 'EXPENSE'),
      ),
    };
  }
}

type ItemView = Awaited<ReturnType<WishlistService['findItems']>>[number];
type LinkView = ItemView['links'][number];
type ItemRecord = ItemView & { detail: string };
type Names = {
  lists: Awaited<ReturnType<WishlistService['findLists']>>;
  categories: NamedRecord[];
};

const PURCHASE_EFFECT =
  'O item sai da lista como comprado e não volta. Ele guarda este valor e este dia, mesmo que a despesa mude depois.';

const onlyWithStatus = (status: WishlistItemStatus, items: ItemRecord[]) =>
  items.map((item) => ({
    ...item,
    unavailable: item.status !== status && WRONG_STATUS[item.status],
  }));

const getListName = (
  { wishlistId }: Pick<ItemView, 'wishlistId'>,
  lists: Names['lists'],
) => lists.find(({ id }) => id === wishlistId).name;

const getCategoryLabel = (categoryId: string, { categories }: Names) =>
  getFullName(categories.find(({ id }) => id === categoryId));

/** The suggestion of the site: the domain, without a leading `www.`. */
const getStoreName = (url: string) =>
  url.replace(/^https?:\/\/(www\.)?/i, '').split(/[/?#:]/)[0];

export const toListReply = ({ id, name }: { id: string; name: string }) => ({
  ref: toReference('wishlist', id),
  name,
});

const toPreviewItem = (item: ItemRecord, { lists }: Names) => ({
  ref: toReference('wishlist_item', item.id),
  name: item.name,
  wishlist: getListName(item, lists),
});

function toItemReply(item: ItemView, names: Names) {
  return {
    ref: toReference('wishlist_item', item.id),
    name: item.name,
    status: item.status,
    wishlist: getListName(item, names.lists),
    category: item.category && getCategoryLabel(item.category.id, names),
    planned_month: item.plannedMonth,
    planned_day: item.plannedDay,
    next_reminder: item.nextReminder && formatDay(item.nextReminder),
    ...(item.status === 'PURCHASED' && {
      paid_value: item.paidValue,
      paid_date: item.paidDate && formatDay(item.paidDate),
    }),
    lowest_price: item.lowestPrice && {
      value: item.lowestPrice.value,
      store_name: item.lowestPrice.storeName,
    },
    links: item.links.map(toLinkReply),
  };
}

/** The item with the whole price history of its links. */
export const toItemDetailReply = (item: ItemView, names: Names) => ({
  ...toItemReply(item, names),
  links: item.links.map(toLinkDetailReply),
});

export const toLinkDetailReply = (link: LinkView) => ({
  ...toLinkReply(link),
  prices: link.prices.map(toPriceReply),
});

const toLinkReply = (link: LinkView) => ({
  ref: toReference('wishlist_link', link.id),
  store_name: link.storeName,
  url: link.url,
  current_price: link.prices.map(toPriceReply).pop() ?? null,
  change_since_first_price: link.variation,
});

export const toPriceReply = (price: LinkView['prices'][number]) => ({
  ref: toReference('wishlist_price', price.id),
  value: price.value,
  date: formatDay(price.recordedOn),
});

const toMissingPriceReply = (
  item: ItemRecord,
  link: LinkView,
  price: number,
): ToolReply => ({
  status: 'done',
  message: `Só a primeira parte foi gravada. O link está salvo, mas o preço não foi registrado. Não crie o link de novo: chame save_wishlist_link com action=edit, record_to_edit=${toReference(
    'wishlist_link',
    link.id,
  )} e price.`,
  link: { item: item.name, ...toLinkReply(link) },
  missing: `Registrar o preço de hoje: ${price}.`,
});

const toAccountExpense = (transaction: {
  id: string;
  name: string;
  value: number;
  date: Date;
  bankAccount: { name: string };
}) => ({
  ref: toReference('transaction', transaction.id),
  name: transaction.name,
  value: transaction.value,
  date: transaction.date,
  account: transaction.bankAccount.name,
});

const toCardExpense = (
  card: CardWithRelations,
  purchase: CardWithRelations['purchases'][number],
) => ({
  ref: toReference('card_purchase', purchase.id),
  name: purchase.description,
  value: purchase.totalValue,
  date: purchase.purchaseDate,
  card: card.name,
});

const toExpenseReply = <Expense extends { date: Date }>(expense: Expense) => ({
  ...expense,
  date: formatDay(expense.date),
});
