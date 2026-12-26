import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import { TransactionType } from '@prisma/client';
import { CategoriesRepository } from 'src/database/repositories/categories.repositories';
import { CardPurchasesRepository } from 'src/database/repositories/card-purchases.repositories';
import { CreditCardsRepository } from 'src/database/repositories/credit-cards.repositories';
import { TransactionsRepository } from 'src/database/repositories/transactions.repositories';
import {
  fromCents,
  getMonthKey,
  getMonthStart,
  getToday,
  isInPeriod,
  parseMonthKey,
  toCents,
  toNoonUtc,
} from 'src/shared/calendar';
import { MAX_DATE_DISTANCE_MONTHS, addDays } from '../cards/card-calculations';
import {
  SYSTEM_KEYS_OUT_OF_TOTALS,
  countsInTab,
  getCategoryMonthTotals,
  getMonthBudgets,
  getMonthCardItems,
  getPeriodPurchaseItems,
} from './categories-calculations';
import { SYSTEM_CATEGORY_KEYS } from './categories.constants';
import { CreateCategoryDto } from './dto/create-category.dto';
import { DeleteCategoryDto } from './dto/delete-category.dto';
import { UpdateCategoryDto } from './dto/update-category.dto';
import { ValidateCategoryOwnershipService } from './validate-category-ownership.service';

export const EMPTY_NAME_MESSAGE = 'The category name cannot be blank.';
export const NAME_TAKEN_MESSAGE = 'A category with this name already exists.';
export const FIXED_CATEGORY_MESSAGE =
  'Default and system categories cannot be changed.';
export const INVALID_PARENT_MESSAGE =
  'A subcategory goes inside a group that is not a system category.';
export const SUBCATEGORY_STYLE_MESSAGE =
  'A subcategory takes the icon and color of its group.';
export const DESTINATION_REQUIRED_MESSAGE =
  'Deleting a group requires a destination category.';
export const INVALID_DESTINATION_MESSAGE =
  'The destination must be a category of the same type, outside the deleted group and the system categories.';

export const MONTH_OUT_OF_RANGE_MESSAGE =
  'The month is too far from the current one.';
export const BUDGET_CATEGORY_MESSAGE =
  'Only expense categories that count in the totals can have a limit.';
export const BUDGET_REQUIRED_MESSAGE =
  'A month can only be adjusted on a category that has a limit.';

type SummaryTransaction = Awaited<
  ReturnType<TransactionsRepository['findManyForSummary']>
>[number];

const normalize = (name: string) => name.trim().toLowerCase();

@Injectable()
export class CategoriesService {
  constructor(
    private readonly categoriesRepository: CategoriesRepository,
    private readonly transactionsRepository: TransactionsRepository,
    private readonly creditCardsRepository: CreditCardsRepository,
    private readonly cardPurchasesRepository: CardPurchasesRepository,
    private readonly validateCategoryOwnershipService: ValidateCategoryOwnershipService,
  ) {}

  findAllByUserId(userId: string) {
    return this.categoriesRepository.findMany(userId);
  }

  /**
   * The month's totals and items for the Categories page. Account
   * transactions count by their date and card items by their invoice month,
   * forecasts included (R31 to R35); links and system keys keep card
   * payments, goals and loans out (R9).
   */
  async getSummary(userId: string, month: string, type: TransactionType) {
    const today = getToday();
    const monthKey = this.parseMonthInRange(month, today);

    // A charge that fell due since the last read is only a purchase after this.
    await this.cardPurchasesRepository.materializeRecurringCharges(
      userId,
      today,
    );
    const [categories, cards, transactions, budgets] = await Promise.all([
      this.categoriesRepository.findMany(userId),
      this.creditCardsRepository.findManyByUserId(userId),
      this.transactionsRepository.findManyForSummary(
        userId,
        getMonthStart(monthKey),
        getMonthStart(monthKey + 1),
      ),
      this.categoriesRepository.findBudgets(userId, getMonthStart(monthKey)),
    ]);

    const treeIds = new Set(
      categories
        .filter((category) => category.type === type)
        .map(({ id }) => id),
    );
    const inTree = (categoryId: string | null) =>
      treeIds.has(categoryId) ? categoryId : null;

    const accountItems = this.getAccountItems(transactions, type).map(
      (item) => ({
        ...item,
        categoryId: inTree(item.categoryId),
        installmentNumber: null as number | null,
        installmentsCount: null as number | null,
        isForecast: false,
        isRefund: false,
      }),
    );

    // Card entries are expenses only.
    const cardItems =
      type === TransactionType.EXPENSE
        ? getMonthCardItems(cards, today, monthKey).map((item) => ({
            id: item.id,
            date: item.isForecast ? toNoonUtc(item.date) : item.date,
            description: item.description,
            cents: item.cents,
            categoryId: inTree(item.categoryId),
            source: {
              type: 'CARD' as const,
              id: item.cardId,
              name: cards.find(({ id }) => id === item.cardId).name,
            },
            installmentNumber: item.installmentNumber,
            installmentsCount: item.installmentsCount,
            isForecast: item.isForecast,
            isRefund: item.isRefund,
          }))
        : [];

    const items = [...accountItems, ...cardItems];
    const totals = getCategoryMonthTotals(categories, items, type);
    const monthBudgets = getMonthBudgets(
      totals.categories,
      budgets.map(({ categoryId, amount, months }) => ({
        categoryId,
        amount,
        monthAmount: months[0]?.amount ?? null,
      })),
    );

    return {
      month,
      type,
      net: fromCents(totals.net),
      balance:
        monthBudgets.balance === null ? null : fromCents(monthBudgets.balance),
      categories: totals.categories.map(({ direct, total, ...rest }) => {
        const budget = monthBudgets.byCategory.get(rest.id);

        return {
          ...rest,
          direct: fromCents(direct),
          total: fromCents(total),
          budget: budget
            ? {
                ...budget,
                limit: fromCents(budget.limit),
                remaining: fromCents(budget.remaining),
              }
            : null,
        };
      }),
      noCategory: {
        total: fromCents(totals.noCategory.total),
        share: totals.noCategory.share,
      },
      items: this.toSortedValues(items),
    };
  }

  /**
   * What the user bought between two calendar days, both included: account
   * expenses on their day, and card purchases whole on the day of the purchase.
   */
  async getSpending(userId: string, from: Date, to: Date) {
    const type = TransactionType.EXPENSE;

    // A charge that fell due since the last read is only a purchase after this.
    await this.cardPurchasesRepository.materializeRecurringCharges(
      userId,
      getToday(),
    );
    const [categories, cards, transactions] = await Promise.all([
      this.categoriesRepository.findMany(userId),
      this.creditCardsRepository.findManyByUserId(userId),
      // A day in São Paulo ends up to 3 hours into the next one in UTC.
      this.transactionsRepository.findManyForSummary(
        userId,
        from,
        addDays(to, 2),
      ),
    ]);

    const items = [
      ...this.getAccountItems(transactions, type)
        .filter(({ date }) => isInPeriod(date, from, to))
        .map((item) => ({ ...item, installmentsCount: 1 })),
      ...getPeriodPurchaseItems(cards, from, to),
    ];
    const totals = getCategoryMonthTotals(categories, items, type);

    return {
      total: fromCents(totals.net),
      categories: totals.categories.map(({ id, parentId, total }) => ({
        id,
        parentId,
        total: fromCents(total),
      })),
      noCategory: fromCents(totals.noCategory.total),
      items: this.toSortedValues(items),
    };
  }

  /** Replaces the general limit; the month overrides stay (R2, R3). */
  async setBudget(userId: string, categoryId: string, amount: number) {
    const category = await this.validateCategoryOwnershipService.validate(
      userId,
      categoryId,
    );
    const countsInTotals =
      category.type === TransactionType.EXPENSE &&
      !SYSTEM_KEYS_OUT_OF_TOTALS.includes(category.key);
    if (!countsInTotals) throw new BadRequestException(BUDGET_CATEGORY_MESSAGE);

    return this.categoriesRepository.upsertBudget(categoryId, amount);
  }

  /** The database cascade takes the month overrides along (R4). */
  async removeBudget(userId: string, categoryId: string) {
    await this.validateCategoryOwnershipService.validate(userId, categoryId);
    await this.categoriesRepository.deleteBudget(categoryId);
  }

  async setMonthBudget(
    userId: string,
    categoryId: string,
    month: string,
    amount: number,
  ) {
    await this.validateCategoryOwnershipService.validate(userId, categoryId);
    const monthKey = this.parseMonthInRange(month, getToday());
    const budget = await this.categoriesRepository.findBudget(categoryId);
    if (!budget) throw new BadRequestException(BUDGET_REQUIRED_MESSAGE);

    return this.categoriesRepository.upsertBudgetMonth(
      budget.id,
      getMonthStart(monthKey),
      amount,
    );
  }

  async removeMonthBudget(userId: string, categoryId: string, month: string) {
    await this.validateCategoryOwnershipService.validate(userId, categoryId);
    await this.categoriesRepository.deleteBudgetMonth(
      categoryId,
      getMonthStart(parseMonthKey(month)),
    );
  }

  async create(userId: string, createCategoryDto: CreateCategoryDto) {
    const name = this.getTrimmedName(createCategoryDto.name);

    if (!createCategoryDto.parentId) {
      await this.assertNameFree(userId, createCategoryDto.type, null, name);

      return this.categoriesRepository.create({
        userId,
        name,
        type: createCategoryDto.type,
        icon: createCategoryDto.icon,
        color: createCategoryDto.color,
      });
    }

    const parent = await this.validateCategoryOwnershipService.validate(
      userId,
      createCategoryDto.parentId,
    );
    if (parent.parentId || this.isSystem(parent)) {
      throw new BadRequestException(INVALID_PARENT_MESSAGE);
    }
    await this.assertNameFree(userId, parent.type, parent.id, name);

    return this.categoriesRepository.create({
      userId,
      name,
      type: parent.type,
      parentId: parent.id,
    });
  }

  async update(
    userId: string,
    categoryId: string,
    updateCategoryDto: UpdateCategoryDto,
  ) {
    const category = await this.getOwnCategory(userId, categoryId);
    const { icon, color } = updateCategoryDto;
    const name = this.getTrimmedName(updateCategoryDto.name);

    if (category.parentId && (icon || color)) {
      throw new BadRequestException(SUBCATEGORY_STYLE_MESSAGE);
    }
    await this.assertNameFree(
      userId,
      category.type,
      category.parentId,
      name,
      category.id,
    );

    return this.categoriesRepository.update(categoryId, { name, icon, color });
  }

  /** What a removal would delete and where the items would go, or the refusal. Nothing is saved. */
  async planRemoval(
    userId: string,
    categoryId: string,
    deleteCategoryDto: DeleteCategoryDto,
  ) {
    const category = await this.getOwnCategory(userId, categoryId);

    if (category.parentId) {
      return { categoryIds: [category.id], destinationId: category.parentId };
    }

    const { destinationCategoryId } = deleteCategoryDto;
    if (!destinationCategoryId) {
      throw new BadRequestException(DESTINATION_REQUIRED_MESSAGE);
    }
    const destination = await this.validateCategoryOwnershipService.validate(
      userId,
      destinationCategoryId,
    );
    const all = await this.categoriesRepository.findMany(userId);
    const categoryIds = [
      category.id,
      ...all
        .filter(({ parentId }) => parentId === category.id)
        .map(({ id }) => id),
    ];
    if (
      destination.type !== category.type ||
      this.isSystem(destination) ||
      categoryIds.includes(destination.id)
    ) {
      throw new BadRequestException(INVALID_DESTINATION_MESSAGE);
    }

    return { categoryIds, destinationId: destination.id };
  }

  async remove(
    userId: string,
    categoryId: string,
    deleteCategoryDto: DeleteCategoryDto,
  ) {
    const { categoryIds, destinationId } = await this.planRemoval(
      userId,
      categoryId,
      deleteCategoryDto,
    );
    await this.categoriesRepository.moveItemsAndDelete(
      categoryIds,
      destinationId,
    );

    return null;
  }

  /** The account transactions that count in the tab. */
  private getAccountItems(
    transactions: SummaryTransaction[],
    type: TransactionType,
  ) {
    return transactions
      .filter((transaction) =>
        countsInTab(
          { ...transaction, categoryKey: transaction.category?.key ?? null },
          type,
        ),
      )
      .map((transaction) => ({
        id: transaction.id,
        date: transaction.date,
        description: transaction.name,
        cents: toCents(transaction.value),
        categoryId: transaction.categoryId,
        source: {
          type: 'ACCOUNT' as const,
          id: transaction.bankAccount.id,
          name: transaction.bankAccount.name,
        },
      }));
  }

  /** Newest first, in reais. */
  private toSortedValues<
    Item extends { id: string; date: Date; cents: number },
  >(items: Item[]) {
    return items
      .sort(
        (a, b) =>
          b.date.getTime() - a.date.getTime() || a.id.localeCompare(b.id),
      )
      .map(({ cents, ...item }) => ({ ...item, value: fromCents(cents) }));
  }

  private parseMonthInRange(month: string, today: Date) {
    const monthKey = parseMonthKey(month);
    if (Math.abs(monthKey - getMonthKey(today)) > MAX_DATE_DISTANCE_MONTHS) {
      throw new BadRequestException(MONTH_OUT_OF_RANGE_MESSAGE);
    }

    return monthKey;
  }

  private getTrimmedName(name: string) {
    const trimmed = name.trim();
    if (!trimmed) throw new BadRequestException(EMPTY_NAME_MESSAGE);

    return trimmed;
  }

  private isSystem(category: { key: string | null }) {
    return !!category.key && SYSTEM_CATEGORY_KEYS.includes(category.key);
  }

  /** Only the user's own categories, the ones without a key, can be changed. */
  private async getOwnCategory(userId: string, categoryId: string) {
    const category = await this.validateCategoryOwnershipService.validate(
      userId,
      categoryId,
    );
    if (category.key) throw new ConflictException(FIXED_CATEGORY_MESSAGE);

    return category;
  }

  /** Names are unique among siblings, ignoring case and edge spaces (R40). */
  private async assertNameFree(
    userId: string,
    type: 'INCOME' | 'EXPENSE',
    parentId: string | null,
    name: string,
    ignoreId?: string,
  ) {
    const siblings = await this.categoriesRepository.findSiblings(
      userId,
      type,
      parentId,
    );

    if (
      siblings.some(
        (sibling) =>
          sibling.id !== ignoreId &&
          normalize(sibling.name) === normalize(name),
      )
    ) {
      throw new ConflictException(NAME_TAKEN_MESSAGE);
    }
  }
}
