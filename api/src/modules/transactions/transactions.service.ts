import { Injectable, NotFoundException } from '@nestjs/common';
import { CreateTransactionDto } from './dto/create-transaction.dto';
import { UpdateTransactionDto } from './dto/update-transaction.dto';
import { TransactionsRepository } from 'src/database/repositories/transactions.repositories';
import { getPeriodEnd, isInPeriod, sortNewest } from 'src/shared/calendar';
import { ValidateBankAccountOwnershipService } from '../bank-accounts/validate-bank-account-ownership.service';
import { ValidateCategoryOwnershipService } from '../categories/validate-category-ownership.service';
import { TransactionType } from './entities/transaction.entity';

export type FindAllFilters = {
  month: number;
  year: number;
  bankAccountId?: string;
  type?: TransactionType;
};

export type PeriodFilters = {
  from: Date;
  to: Date;
  bankAccountId?: string;
  type?: TransactionType;
};

@Injectable()
export class TransactionsService {
  constructor(
    private readonly transactionsRepository: TransactionsRepository,
    private readonly validateBankAccountOwnershipService: ValidateBankAccountOwnershipService,
    private readonly validateCategoryOwnershipService: ValidateCategoryOwnershipService,
  ) {}

  async create(userId: string, createTransactionDto: CreateTransactionDto) {
    await this.validateEntitiesOwnership(userId, createTransactionDto);

    return this.transactionsRepository.create({
      userId,
      bankAccountId: createTransactionDto.bankAccountId,
      categoryId: createTransactionDto.categoryId,
      name: createTransactionDto.name,
      value: createTransactionDto.value,
      date: createTransactionDto.date,
      type: createTransactionDto.type,
    });
  }

  /** The transactions of a month, by the days of São Paulo. */
  async findAllByUserId(userId: string, filters: FindAllFilters) {
    const { month, year, bankAccountId, type } = filters;
    const from = new Date(Date.UTC(year, month));
    const to = new Date(Date.UTC(year, month + 1, 0));
    const transactions = await this.transactionsRepository.findMany(userId, {
      from,
      to: getPeriodEnd(to),
      bankAccountId,
      type,
    });

    return transactions.filter(({ date }) => isInPeriod(date, from, to));
  }

  /** The transactions between two calendar days, both included, newest first. */
  async findAllByPeriod(userId: string, filters: PeriodFilters) {
    const { from, to } = filters;
    const transactions = await this.transactionsRepository.findManyByPeriod(
      userId,
      { ...filters, to: getPeriodEnd(to) },
    );

    return sortNewest(
      transactions.filter(({ date }) => isInPeriod(date, from, to)),
    );
  }

  findOne(id: number) {
    return `This action returns a #${id} transaction`;
  }

  async update(
    userId: string,
    transactionId: string,
    updateTransactionDto: UpdateTransactionDto,
  ) {
    await this.validateEntitiesOwnership(userId, {
      ...updateTransactionDto,
      transactionId,
    });

    return this.transactionsRepository.update(transactionId, {
      bankAccountId: updateTransactionDto.bankAccountId,
      categoryId: updateTransactionDto.categoryId,
      name: updateTransactionDto.name,
      value: updateTransactionDto.value,
      date: updateTransactionDto.date,
      type: updateTransactionDto.type,
    });
  }

  async remove(userId: string, transactionId: string) {
    await this.validateEntitiesOwnership(userId, { transactionId });

    await this.transactionsRepository.delete(transactionId);
  }

  private async validateEntitiesOwnership(
    userId: string,
    transaction: Partial<CreateTransactionDto> & { transactionId?: string },
  ) {
    const { bankAccountId, transactionId, categoryId } = transaction;

    if (bankAccountId) {
      await this.validateBankAccountOwnershipService.validate(
        userId,
        transaction.bankAccountId,
      );
    }

    if (categoryId) {
      await this.validateCategoryOwnershipService.validate(
        userId,
        transaction.categoryId,
      );
    }

    if (transactionId) {
      const isOwner = await this.transactionsRepository.findFirst(
        userId,
        transaction.transactionId,
      );
      if (!isOwner) throw new NotFoundException('Transaction not found.');
    }
  }
}
