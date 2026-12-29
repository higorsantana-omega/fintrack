import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { BankAccountsRepository } from 'src/database/repositories/bank-accounts.repositories';
import { CardPurchasesRepository } from 'src/database/repositories/card-purchases.repositories';
import { CategoriesRepository } from 'src/database/repositories/categories.repositories';
import { CreditCardsRepository } from 'src/database/repositories/credit-cards.repositories';
import { TransactionsRepository } from 'src/database/repositories/transactions.repositories';
import { formatMonthKey, getMonthKey, getToday } from 'src/shared/calendar';
import { BankAccountsService } from '../../bank-accounts/bank-accounts.service';
import { CardEntriesService } from '../../cards/card-entries.service';
import { CardsService } from '../../cards/cards.service';
import { SYSTEM_CATEGORY_KEYS } from '../../categories/categories.constants';
import { CategoriesService } from '../../categories/categories.service';
import { DeleteCategoryDto } from '../../categories/dto/delete-category.dto';
import { BorrowersService } from '../../debts/borrowers.service';
import { DebtsService } from '../../debts/debts.service';
import { GoalsService } from '../../goals/goals.service';
import { TransactionsService } from '../../transactions/transactions.service';
import { GENERAL_WISHLIST_KEY } from '../../wishlist/wishlist.constants';
import { WishlistService } from '../../wishlist/wishlist.service';
import { askConfirmation, confirmationCodeField } from '../confirmation';
import { monthField, nameField } from '../fields';
import { LinkedTransactionService } from '../linked-transaction';
import {
  findRecords,
  getFullName,
  notFound,
  parseReference,
  toCardRecords,
  toReference,
} from '../names';
import { toDto } from '../to-dto';
import { Tool, ToolReply } from '../tool';
import { AccountsTools, toAccountReply } from './accounts.tools';
import { BorrowersTools, toBorrowerDetailReply } from './borrowers.tools';
import { findPurchaseOwner, reachesClosedInvoice } from './card-purchase-rules';
import { CardsTools } from './cards.tools';
import {
  toActiveChargeReplies,
  toCardSettings,
  toChangedInvoiceReplies,
  toPurchaseReply,
} from './cards-replies';
import { CategoriesTools, toCategoryReply } from './categories.tools';
import { DebtsTools, toDebtDetailReply } from './debts.tools';
import { GoalsTools, refuseArchived, toGoalReply } from './goals.tools';
import {
  TransactionsTools,
  getLink,
  toTransactionReply,
} from './transactions.tools';
import { WishlistTools } from './wishlist.tools';
import {
  toItemDetailReply,
  toLinkDetailReply,
  toListReply,
  toPriceReply,
} from './wishlist-replies';

type Removal = {
  /** What tells the record apart, with the final values the removal takes. */
  ids: Record<string, string>;
  /** The record as it is before the removal. */
  record: object;
  /** What else changes. */
  changes?: object;
  note?: string;
  needsConfirmation: boolean;
  remove: () => Promise<unknown>;
};

/** What each `plan` method gives: the removal, or the reply to return. None of them deletes. */
type Plan = Removal | { reply: ToolReply };

@Injectable()
export class DeleteRecordTools {
  constructor(
    private readonly accountsTools: AccountsTools,
    private readonly transactionsTools: TransactionsTools,
    private readonly categoriesTools: CategoriesTools,
    private readonly cardsTools: CardsTools,
    private readonly goalsTools: GoalsTools,
    private readonly debtsTools: DebtsTools,
    private readonly borrowersTools: BorrowersTools,
    private readonly wishlistTools: WishlistTools,
    private readonly bankAccountsService: BankAccountsService,
    private readonly transactionsService: TransactionsService,
    private readonly categoriesService: CategoriesService,
    private readonly cardsService: CardsService,
    private readonly cardEntriesService: CardEntriesService,
    private readonly goalsService: GoalsService,
    private readonly debtsService: DebtsService,
    private readonly borrowersService: BorrowersService,
    private readonly wishlistService: WishlistService,
    private readonly linkedTransactionService: LinkedTransactionService,
    private readonly bankAccountsRepository: BankAccountsRepository,
    private readonly transactionsRepository: TransactionsRepository,
    private readonly categoriesRepository: CategoriesRepository,
    private readonly creditCardsRepository: CreditCardsRepository,
    private readonly cardPurchasesRepository: CardPurchasesRepository,
  ) {}

  private readonly planners: Record<
    string,
    (userId: string, input: any) => Promise<Plan>
  > = {
    account: (userId, input) => this.planAccount(userId, input),
    transaction: (userId, input) => this.planTransaction(userId, input),
    category: (userId, input) => this.planCategory(userId, input),
    category_budget: (userId, input) => this.planBudget(userId, input),
    category_month_budget: (userId, input) =>
      this.planMonthBudget(userId, input),
    card: (userId, input) => this.planCard(userId, input),
    card_purchase: (userId, input) => this.planPurchase(userId, input),
    goal: (userId, input) => this.planGoal(userId, input),
    debt: (userId, input) => this.planDebt(userId, input),
    borrower: (userId, input) => this.planBorrower(userId, input),
    wishlist: (userId, input) => this.planWishlist(userId, input),
    wishlist_item: (userId, input) => this.planItem(userId, input),
    wishlist_link: (userId, input) => this.planLink(userId, input),
    wishlist_price: (userId, input) => this.planPrice(userId, input),
  };

  readonly tools: Tool[] = [
    {
      name: 'delete_record',
      title: 'Excluir um registro',
      description: `Exclui um registro do fintrack, de qualquer tipo. Ex.: "apaga esse gasto", "exclui a categoria Pets", "tira o limite de Lazer". Não tem como desfazer.

Exclua só o que a pessoa pediu para excluir. Para "foi 54, não 45", corrija com action=edit na tool que gravou.

"Apaga o último": o fintrack não sabe o que foi lançado por último. Se foi gravado nesta conversa, use a referência que a gravação devolveu. Se não, mostre os lançamentos mais novos de list_transactions e de get_spending e pergunte qual.

Pagamento de fatura, pagamento de parcela, aporte, empréstimo e devolução são record_type=transaction: a referência está em list_transactions ou no detalhe do cartão, da meta, da dívida ou da pessoa. Assinatura não é excluída: use cancel_recurring_charge.

Cartão com compras e meta com aportes não são excluídos, só arquivados. Diga isso e pergunte antes de usar archive_card ou archive_goal: não tem volta. Dívida com pagamento e pessoa com movimentos também não: antes é preciso excluir cada lançamento, se a pessoa quiser.

Quando a exclusão mexe em mais coisas, volta uma prévia e nada muda. Conte tudo o que ela diz e espere a pessoa responder, mesmo que ela já tenha dito que confirma.`,
      annotations: { readOnlyHint: false, destructiveHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          record_type: {
            type: 'string',
            enum: Object.keys(this.planners),
            description:
              'O que excluir. transaction é receita ou despesa em conta. category_budget é o limite geral de uma categoria, com os ajustes de todos os meses. category_month_budget é só o ajuste de um mês. borrower é uma pessoa que deve.',
          },
          record: nameField(
            'A referência devolvida por outra tool, ou o nome. Nos limites, a categoria. transaction, card_purchase, wishlist_link e wishlist_price só aceitam a referência.',
          ),
          month: monthField(
            'O mês do limite, YYYY-MM. Obrigatório em category_month_budget, e só nele.',
          ),
          destination_category: nameField(
            'Para onde vão os lançamentos da categoria excluída. Obrigatório ao excluir um grupo, e só em category. Pergunte à pessoa. Os de uma subcategoria vão sempre para o grupo dela.',
          ),
          confirmation_code: confirmationCodeField,
        },
        required: ['record_type', 'record'],
        additionalProperties: false,
      },
      run: (userId, input) => this.deleteRecord(userId, input),
    },
  ];

  private async deleteRecord(userId: string, input: any): Promise<ToolReply> {
    refuseMisplacedFields(input);

    const plan = await this.planners[input.record_type](userId, input);
    if ('reply' in plan) return plan.reply;

    const { ids, record, changes, note, needsConfirmation, remove } = plan;
    if (needsConfirmation) {
      const ask = askConfirmation({
        userId,
        action: {
          tool: 'delete_record',
          record_type: input.record_type,
          ...ids,
        },
        preview: { record, ...changes, note },
        code: input.confirmation_code,
      });
      if (ask) return ask;
    }

    await remove();

    return {
      status: 'done',
      message: ['Registro excluído.', note].filter(Boolean).join(' '),
      deleted: record,
      ...changes,
    };
  }

  // Accounts and transactions --------------------------------------------------

  private async planAccount(userId: string, input: any): Promise<Plan> {
    const { reply, record: account } = findRecords(input, {
      record: {
        kind: 'account',
        records: await this.accountsTools.findAccounts(userId),
      },
    });
    if (reply) return { reply };

    await this.bankAccountsService.planRemoval(userId, account.id);
    const [accounts, linkedRecords] = await Promise.all([
      this.bankAccountsRepository.findAllByUserId(userId),
      this.linkedTransactionService.previewAccountRemoval(userId, account.id),
    ]);

    return {
      ids: { account_id: account.id },
      record: toAccountReply(account),
      changes: {
        deleted_transactions: accounts.find(({ id }) => id === account.id)
          .transactions.length,
        ...linkedRecords,
      },
      needsConfirmation: true,
      remove: () => this.bankAccountsService.remove(userId, account.id, true),
    };
  }

  private async planTransaction(userId: string, input: any): Promise<Plan> {
    const id = parseReference('record', 'transaction', input.record);
    const transaction = await this.transactionsRepository.findFirst(userId, id);
    if (!transaction) throw notFound('lançamento em conta', input.record);

    const isLinked = !!getLink(transaction);
    const [names, changes] = await Promise.all([
      this.transactionsTools.findNames(userId, transaction.categoryId),
      isLinked
        ? this.linkedTransactionService.previewChange(userId, transaction)
        : undefined,
    ]);

    return {
      ids: { transaction_id: id },
      record: toTransactionReply(transaction, names),
      changes,
      needsConfirmation: isLinked,
      remove: () => this.transactionsService.remove(userId, id),
    };
  }

  // Categories and limits ------------------------------------------------------

  private async planCategory(userId: string, input: any): Promise<Plan> {
    const categories = await this.categoriesTools.findCategories(userId);
    const { reply, record: category } = findRecords(input, {
      record: {
        kind: 'category',
        records: categories.map((record) => ({
          ...record,
          unavailable:
            record.key &&
            'é uma categoria padrão do fintrack, que não pode ser excluída',
        })),
      },
    });
    if (reply) return { reply };

    const isGroup = !category.parentId;
    if (!isGroup && input.destination_category) {
      throw new BadRequestException(
        'Nada foi feito. Os lançamentos de uma subcategoria vão sempre para o grupo dela. Tire destination_category.',
      );
    }
    const { reply: destinationReply, destination_category: destination } =
      findRecords(input, {
        destination_category: {
          kind: 'category',
          records: categories
            .filter(({ type }) => type === category.type)
            .map((record) => ({
              ...record,
              unavailable: getDestinationObstacle(record, category.id),
            })),
          optional: !isGroup,
        },
      });
    if (destinationReply) return { reply: destinationReply };

    const fields = await toDto(DeleteCategoryDto, {
      destinationCategoryId: destination?.id,
    });
    const { categoryIds, destinationId } =
      await this.categoriesService.planRemoval(userId, category.id, fields);
    // A charge that fell due since the last read is only a purchase after this.
    await this.cardPurchasesRepository.materializeRecurringCharges(
      userId,
      getToday(),
    );
    const [limits, items] = await Promise.all([
      this.categoriesRepository.findBudgetsWithMonths(categoryIds),
      this.categoriesRepository.countItems(categoryIds),
    ]);
    const removed = categories.filter(({ id }) => categoryIds.includes(id));

    return {
      ids: { category_id: category.id, destination_id: destinationId },
      record: toCategoryReply(category),
      changes: {
        items_move_to: getFullName(
          categories.find(({ id }) => id === destinationId),
        ),
        moved_items: {
          transactions: items.transactions,
          card_purchases: items.cardPurchases,
          recurring_charges: items.recurringCharges,
          wishlist_items: items.wishlistItems,
        },
        deleted_subcategories: removed
          .filter(({ id }) => id !== category.id)
          .map(({ name }) => name),
        deleted_limits: removed.flatMap((record) =>
          limits
            .filter(({ categoryId }) => categoryId === record.id)
            .map(({ amount, months }) => ({
              category: getFullName(record),
              amount,
              months: months.map(toMonthLimit),
            })),
        ),
      },
      needsConfirmation: true,
      remove: () => this.categoriesService.remove(userId, category.id, fields),
    };
  }

  private async planBudget(userId: string, input: any): Promise<Plan> {
    const { reply, category, limit } = await this.findLimit(userId, input);
    if (reply) return { reply };

    return {
      ids: { category_id: category.id },
      record: { category: getFullName(category), amount: limit.amount },
      changes: { deleted_month_limits: limit.months.map(toMonthLimit) },
      needsConfirmation: true,
      remove: () => this.categoriesService.removeBudget(userId, category.id),
    };
  }

  private async planMonthBudget(userId: string, input: any): Promise<Plan> {
    const { reply, category, limit } = await this.findLimit(userId, input);
    if (reply) return { reply };

    const name = getFullName(category);
    const monthLimit = limit.months
      .map(toMonthLimit)
      .find(({ month }) => month === input.month);
    if (!monthLimit) {
      throw new NotFoundException(
        `Nada foi feito. ${name} não tem um limite só para ${input.month}: nesse mês vale o limite geral.`,
      );
    }

    return {
      ids: { category_id: category.id, month: input.month },
      record: { category: name, ...monthLimit },
      needsConfirmation: false,
      remove: () =>
        this.categoriesService.removeMonthBudget(
          userId,
          category.id,
          input.month,
        ),
    };
  }

  private async findLimit(userId: string, input: any) {
    const categories = await this.categoriesTools.findCategories(userId);
    const { reply, record: category } = findRecords(input, {
      record: {
        kind: 'category',
        records: categories.filter(({ type }) => type === 'EXPENSE'),
      },
    });
    if (reply) return { reply };

    const [limit] = await this.categoriesRepository.findBudgetsWithMonths([
      category.id,
    ]);
    if (!limit) {
      throw new NotFoundException(
        `Nada foi feito. ${getFullName(category)} não tem limite.`,
      );
    }

    return { category, limit };
  }

  // Cards ----------------------------------------------------------------------

  private async planCard(userId: string, input: any): Promise<Plan> {
    // Not `findCards`: it records the charges due, and the card would no longer be empty.
    const cards = await this.creditCardsRepository.findManyByUserId(userId);
    const { reply, record: card } = findRecords(input, {
      record: {
        kind: 'card',
        records: toCardRecords(cards).map((record) => ({
          ...record,
          unavailable: undefined,
        })),
      },
    });
    if (reply) return { reply };

    const [planned, categories] = await Promise.all([
      this.cardsService.planRemoval(userId, card.id),
      this.cardsTools.findCategories(userId),
    ]);

    return {
      ids: { card_id: card.id },
      record: { ref: toReference('card', card.id), ...toCardSettings(planned) },
      changes: {
        deleted_recurring_charges: toActiveChargeReplies(
          [planned],
          categories,
          getToday(),
        ),
      },
      needsConfirmation: true,
      remove: () => this.cardsService.remove(userId, card.id),
    };
  }

  private async planPurchase(userId: string, input: any): Promise<Plan> {
    const today = getToday();
    const id = parseReference('record', 'card_purchase', input.record);
    const cards = await this.cardsTools.findCards(userId);
    const owner = findPurchaseOwner(cards, id);
    if (!owner) throw notFound('compra no cartão', input.record);

    const [{ card, purchase }, categories] = await Promise.all([
      this.cardEntriesService.planPurchaseRemoval(userId, owner.id, id),
      this.cardsTools.findCategories(userId),
    ]);
    const cardAfter = {
      ...card,
      purchases: card.purchases.filter((item) => item.id !== id),
    };
    const isStillCharged = card.recurringCharges.some(
      (charge) =>
        charge.id === purchase.recurringChargeId && !charge.cancelledAt,
    );

    return {
      ids: { purchase_id: id },
      record: toPurchaseReply(card, purchase, categories),
      changes: {
        changed_invoices: toChangedInvoiceReplies(card, cardAfter, today),
      },
      note: isStillCharged
        ? 'A assinatura continua e será cobrada nos próximos meses. Para parar, use cancel_recurring_charge.'
        : undefined,
      needsConfirmation: reachesClosedInvoice(
        card,
        purchase.installments,
        today,
      ),
      remove: () =>
        this.cardEntriesService.removePurchase(userId, owner.id, id),
    };
  }

  // Goals, debts and people ----------------------------------------------------

  private async planGoal(userId: string, input: any): Promise<Plan> {
    const goals = await this.goalsTools.findGoals(userId);
    const { reply, record: goal } = findRecords(input, {
      record: { kind: 'goal', records: goals.map(refuseArchived) },
    });
    if (reply) return { reply };

    const { skippedMonths } = await this.goalsService.planRemoval(
      userId,
      goal.id,
    );

    return {
      ids: { goal_id: goal.id },
      record: toGoalReply(goal),
      changes: {
        deleted_skipped_months: skippedMonths
          .map(({ month }) => formatMonthKey(getMonthKey(month)))
          .sort(),
      },
      needsConfirmation: true,
      remove: () => this.goalsService.remove(userId, goal.id),
    };
  }

  private async planDebt(userId: string, input: any): Promise<Plan> {
    const { reply, record: debt } = findRecords(input, {
      record: {
        kind: 'debt',
        records: await this.debtsTools.findDebts(userId),
      },
    });
    if (reply) return { reply };

    await this.debtsService.planRemoval(userId, debt.id);

    return {
      ids: { debt_id: debt.id },
      record: toDebtDetailReply(
        await this.debtsService.findOne(userId, debt.id),
      ),
      needsConfirmation: true,
      remove: () => this.debtsService.remove(userId, debt.id),
    };
  }

  private async planBorrower(userId: string, input: any): Promise<Plan> {
    const { reply, record: borrower } = findRecords(input, {
      record: {
        kind: 'borrower',
        records: await this.borrowersTools.findBorrowers(userId),
      },
    });
    if (reply) return { reply };

    await this.borrowersService.planRemoval(userId, borrower.id);

    return {
      ids: { borrower_id: borrower.id },
      record: toBorrowerDetailReply(
        await this.borrowersService.findOne(userId, borrower.id),
      ),
      needsConfirmation: true,
      remove: () => this.borrowersService.remove(userId, borrower.id),
    };
  }

  // Wishlist -------------------------------------------------------------------

  private async planWishlist(userId: string, input: any): Promise<Plan> {
    const { lists, items } = await this.wishlistTools.findNames(userId);
    const { reply, record: list } = findRecords(input, {
      record: {
        kind: 'wishlist',
        records: lists.map((record) => ({
          ...record,
          unavailable:
            record.key === GENERAL_WISHLIST_KEY
              ? 'é a lista padrão do fintrack e não pode ser excluída'
              : undefined,
        })),
      },
    });
    if (reply) return { reply };

    const moved = items
      .filter(({ wishlistId }) => wishlistId === list.id)
      .sort(
        (a, b) =>
          a.name.localeCompare(b.name, 'pt-BR') || a.id.localeCompare(b.id),
      );

    return {
      ids: { wishlist_id: list.id },
      record: toListReply(list),
      changes: {
        items_that_move_to_geral: moved.map(({ id, name, status }) => ({
          ref: toReference('wishlist_item', id),
          name,
          status,
        })),
      },
      needsConfirmation: moved.length > 0,
      remove: () => this.wishlistService.removeList(userId, list.id),
    };
  }

  private async planItem(userId: string, input: any): Promise<Plan> {
    const names = await this.wishlistTools.findNames(userId);
    const { reply, record: item } = findRecords(input, {
      record: { kind: 'wishlist_item', records: names.items },
    });
    if (reply) return { reply };

    return {
      ids: { item_id: item.id },
      record: toItemDetailReply(item, names),
      note:
        item.status === 'PURCHASED'
          ? 'Excluir o item não apaga a despesa desta compra.'
          : undefined,
      needsConfirmation: item.links.some(({ prices }) => prices.length > 0),
      remove: () => this.wishlistService.removeItem(userId, item.id),
    };
  }

  private async planLink(userId: string, input: any): Promise<Plan> {
    const id = parseReference('record', 'wishlist_link', input.record);
    const items = await this.wishlistService.findItems(userId);
    const [found] = items.flatMap((item) =>
      item.links
        .filter((link) => link.id === id)
        .map((link) => ({ item, link })),
    );
    if (!found) throw notFound('link', input.record);

    return {
      ids: { link_id: id },
      record: { item: found.item.name, ...toLinkDetailReply(found.link) },
      needsConfirmation: found.link.prices.length > 0,
      remove: () => this.wishlistService.removeLink(userId, id),
    };
  }

  private async planPrice(userId: string, input: any): Promise<Plan> {
    const id = parseReference('record', 'wishlist_price', input.record);
    const items = await this.wishlistService.findItems(userId);
    const [found] = items.flatMap((item) =>
      item.links.flatMap((link) =>
        link.prices
          .filter((price) => price.id === id)
          .map((price) => ({ item, link, price })),
      ),
    );
    if (!found) throw notFound('preço', input.record);

    return {
      ids: { price_id: id },
      record: {
        item: found.item.name,
        store_name: found.link.storeName,
        ...toPriceReply(found.price),
      },
      needsConfirmation: false,
      remove: () => this.wishlistService.removePrice(userId, id),
    };
  }
}

/** A field of another type of record means the wrong one was about to be deleted. */
function refuseMisplacedFields({
  record_type,
  month,
  destination_category,
}: Record<string, string>) {
  const refuse = (reason: string) => {
    throw new BadRequestException(`Nada foi feito. ${reason}`);
  };

  if (month && record_type !== 'category_month_budget') {
    refuse(
      'month só vale com record_type=category_month_budget, que exclui o limite de um mês só.',
    );
  }
  if (!month && record_type === 'category_month_budget') {
    refuse('Diga em month de qual mês é o limite, YYYY-MM.');
  }
  if (destination_category && record_type !== 'category') {
    refuse('destination_category só vale com record_type=category.');
  }
}

/** Why the items of a deleted group cannot move to this category. */
function getDestinationObstacle(
  { id, parentId, key }: { id: string; parentId: string; key: string },
  deletedId: string,
) {
  if ([id, parentId].includes(deletedId)) {
    return 'faz parte do que vai ser excluído';
  }
  if (SYSTEM_CATEGORY_KEYS.includes(key)) {
    return 'é do sistema e não recebe itens de outra categoria';
  }
}

const toMonthLimit = ({ month, amount }: { month: Date; amount: number }) => ({
  month: formatMonthKey(getMonthKey(month)),
  amount,
});
