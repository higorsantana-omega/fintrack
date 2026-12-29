import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { CardWithRelations } from 'src/database/repositories/credit-cards.repositories';
import { TransactionsRepository } from 'src/database/repositories/transactions.repositories';
import {
  formatMonthKey,
  getPeriodEnd,
  getToday,
  toCalendarDate,
} from 'src/shared/calendar';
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
} from '../../cards/dto/create-card-purchase.dto';
import { CreateTransactionDto } from '../../transactions/dto/create-transaction.dto';
import { TransactionType } from '../../transactions/entities/transaction.entity';
import { TransactionsService } from '../../transactions/transactions.service';
import { PurchaseWishlistItemDto } from '../../wishlist/dto/purchase-wishlist-item.dto';
import {
  SIMILAR_EXPENSE_DAYS,
  findSimilarExpenses,
} from '../../wishlist/wishlist-calculations';
import { WishlistService } from '../../wishlist/wishlist.service';
import { askConfirmation } from '../confirmation';
import { formatDay, getTodayForApi, parseDay } from '../days';
import {
  findRecords,
  notFound,
  parseReference,
  toAccountRecords,
  toCardRecords,
  toReference,
} from '../names';
import { toDto } from '../to-dto';
import { ToolReply } from '../tool';
import { findPurchaseOwner } from './card-purchase-rules';
import { toChangedInvoiceReplies } from './cards-replies';
import { getLink } from './transactions.tools';
import {
  ItemRecord,
  Names,
  getCategoryLabel,
  getListName,
  toItemReply,
} from './wishlist-replies';

const PURCHASE_EFFECT =
  'O item sai da lista como comprado e não volta. Ele guarda este valor e este dia, mesmo que a despesa mude depois.';

/** How purchase_wishlist_item buys an item already found. */
@Injectable()
export class WishlistPurchaseService {
  private readonly logger = new Logger(WishlistPurchaseService.name);

  constructor(
    private readonly wishlistService: WishlistService,
    private readonly transactionsService: TransactionsService,
    private readonly cardEntriesService: CardEntriesService,
    private readonly cardsService: CardsService,
    private readonly bankAccountsService: BankAccountsService,
    private readonly transactionsRepository: TransactionsRepository,
  ) {}

  async launchPurchase(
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
    const invoiceMonth = card && getInvoiceMonth(card.cycles, day);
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
    const bought = await this.finish(userId, item.id, purchase);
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

  async markWithExpense(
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
    const missing = notFound('despesa', reference);

    if (isOnCard) {
      const cards = await this.findCards(userId);
      const card = findPurchaseOwner(cards, id);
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
      getPeriodEnd(addDays(purchase.day, SIMILAR_EXPENSE_DAYS)),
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

  /** The second write, or nothing: the expense stays, and the reply has to say so. */
  private async finish(
    userId: string,
    itemId: string,
    purchase: PurchaseWishlistItemDto,
  ) {
    try {
      return await this.wishlistService.purchase(userId, itemId, purchase);
    } catch (error) {
      this.logger.error('Only the first part was saved', error.stack);
    }
  }
}

const toPreviewItem = (item: ItemRecord, { lists }: Names) => ({
  ref: toReference('wishlist_item', item.id),
  name: item.name,
  wishlist: getListName(item, lists),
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
