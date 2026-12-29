import { Injectable } from '@nestjs/common';
import { Prisma, TransactionType } from '@prisma/client';
import { PrismaService } from '../prisma.service';

@Injectable()
export class CategoriesRepository {
  constructor(private readonly prismaService: PrismaService) {}

  async findMany(userId: string) {
    return this.prismaService.category.findMany({
      where: { userId },
    });
  }

  async findByKey(userId: string, key: string, type: TransactionType) {
    return this.prismaService.category.findFirst({
      where: { userId, key, type },
    });
  }

  async findFirst(userId: string, categoryId: string) {
    return this.prismaService.category.findFirst({
      where: { userId, id: categoryId },
    });
  }

  /** The groups of a type when `parentId` is null, else the group's subcategories. */
  async findSiblings(
    userId: string,
    type: TransactionType,
    parentId: string | null,
  ) {
    return this.prismaService.category.findMany({
      where: { userId, type, parentId },
    });
  }

  async create(data: Prisma.CategoryUncheckedCreateInput) {
    return this.prismaService.category.create({ data });
  }

  async update(categoryId: string, data: Prisma.CategoryUncheckedUpdateInput) {
    return this.prismaService.category.update({
      where: { id: categoryId },
      data,
    });
  }

  /** How many items `moveItemsAndDelete` would move, by kind. */
  async countItems(categoryIds: string[]) {
    const where = { categoryId: { in: categoryIds } };

    const [transactions, cardPurchases, recurringCharges, wishlistItems] =
      await Promise.all([
        this.prismaService.transaction.count({ where }),
        this.prismaService.cardPurchase.count({ where }),
        this.prismaService.recurringCharge.count({ where }),
        this.prismaService.wishlistItem.count({ where }),
      ]);

    return { transactions, cardPurchases, recurringCharges, wishlistItems };
  }

  /**
   * Moves every item of the categories to `destinationId` and deletes them,
   * all or nothing. Archived cards' items are reached too, since nothing here
   * goes through the cards service.
   */
  async moveItemsAndDelete(categoryIds: string[], destinationId: string) {
    const where = { categoryId: { in: categoryIds } };
    const data = { categoryId: destinationId };

    await this.prismaService.$transaction([
      this.prismaService.transaction.updateMany({ where, data }),
      this.prismaService.cardPurchase.updateMany({ where, data }),
      this.prismaService.recurringCharge.updateMany({ where, data }),
      this.prismaService.wishlistItem.updateMany({ where, data }),
      this.prismaService.category.deleteMany({
        where: { id: { in: categoryIds } },
      }),
    ]);
  }

  /** The user's limits, each with its override of `month` only (0 or 1). */
  async findBudgets(userId: string, month: Date) {
    return this.prismaService.categoryBudget.findMany({
      where: { category: { userId } },
      include: { months: { where: { month } } },
    });
  }

  /** The limits of the categories, each with all its month overrides. */
  async findBudgetsWithMonths(categoryIds: string[]) {
    return this.prismaService.categoryBudget.findMany({
      where: { categoryId: { in: categoryIds } },
      include: { months: { orderBy: { month: 'asc' } } },
    });
  }

  async findBudget(categoryId: string) {
    return this.prismaService.categoryBudget.findUnique({
      where: { categoryId },
    });
  }

  async upsertBudget(categoryId: string, amount: number) {
    return this.prismaService.categoryBudget.upsert({
      where: { categoryId },
      create: { categoryId, amount },
      update: { amount },
    });
  }

  /** The database cascade removes the limit's month overrides with it. */
  async deleteBudget(categoryId: string) {
    await this.prismaService.categoryBudget.deleteMany({
      where: { categoryId },
    });
  }

  async upsertBudgetMonth(budgetId: string, month: Date, amount: number) {
    return this.prismaService.categoryBudgetMonth.upsert({
      where: { budgetId_month: { budgetId, month } },
      create: { budgetId, month, amount },
      update: { amount },
    });
  }

  async deleteBudgetMonth(categoryId: string, month: Date) {
    await this.prismaService.categoryBudgetMonth.deleteMany({
      where: { month, budget: { categoryId } },
    });
  }
}
