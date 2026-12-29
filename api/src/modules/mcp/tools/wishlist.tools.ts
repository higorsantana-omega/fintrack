import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { WishlistItemStatus } from '@prisma/client';
import {
  MAX_INSTALLMENTS,
  MIN_INSTALLMENTS,
} from '../../cards/dto/create-card-purchase.dto';
import { CategoriesService } from '../../categories/categories.service';
import { CreateWishlistPriceDto } from '../../wishlist/dto/create-wishlist-price.dto';
import { PostponeWishlistItemDto } from '../../wishlist/dto/postpone-wishlist-item.dto';
import { SaveWishlistItemDto } from '../../wishlist/dto/save-wishlist-item.dto';
import { SaveWishlistLinkDto } from '../../wishlist/dto/save-wishlist-link.dto';
import { SaveWishlistListDto } from '../../wishlist/dto/save-wishlist-list.dto';
import { WishlistService } from '../../wishlist/wishlist.service';
import { confirmationCodeField } from '../confirmation';
import { formatDay } from '../days';
import {
  EXPENSE_CATEGORY_NAMES,
  actionField,
  amountField,
  dayField,
  dayOfMonthField,
  isEdit,
  monthField,
  nameField,
  pageFields,
  recordToEditField,
  takePage,
} from '../fields';
import { askIfNameExists, findRecords, toCategoryRecords } from '../names';
import { toDto } from '../to-dto';
import { Tool, ToolReply } from '../tool';
import { WishlistPurchaseService } from './wishlist-purchase';
import {
  ItemRecord,
  getListName,
  toItemDetailReply,
  toItemReply,
  toLinkReply,
  toListReply,
  toMissingPriceReply,
} from './wishlist-replies';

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

@Injectable()
export class WishlistTools {
  private readonly logger = new Logger(WishlistTools.name);

  constructor(
    private readonly wishlistService: WishlistService,
    private readonly wishlistPurchaseService: WishlistPurchaseService,
    private readonly categoriesService: CategoriesService,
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
            dayOfMonthField(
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
          planned_day: dayOfMonthField(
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
      ? this.wishlistPurchaseService.markWithExpense(userId, input, item, names)
      : this.wishlistPurchaseService.launchPurchase(userId, input, item, names);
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

  /** The second write, or nothing: the link stays, and the reply has to say so. */
  private async finishWithPrice(
    userId: string,
    linkId: string,
    price: CreateWishlistPriceDto,
  ) {
    try {
      return await this.wishlistService.createPrice(userId, linkId, price);
    } catch (error) {
      this.logger.error('Only the first part was saved', error.stack);
    }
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

const onlyWithStatus = (status: WishlistItemStatus, items: ItemRecord[]) =>
  items.map((item) => ({
    ...item,
    unavailable: item.status !== status && WRONG_STATUS[item.status],
  }));

/** The suggestion of the site: the domain, without a leading `www.`. */
const getStoreName = (url: string) =>
  url.replace(/^https?:\/\/(www\.)?/i, '').split(/[/?#:]/)[0];
