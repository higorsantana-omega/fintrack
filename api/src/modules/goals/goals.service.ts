import {
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
} from '@nestjs/common';
import { TransactionType } from '@prisma/client';
import {
  GoalData,
  GoalWithRelations,
  GoalsRepository,
} from 'src/database/repositories/goals.repositories';
import { TransactionsRepository } from 'src/database/repositories/transactions.repositories';
import { CategoriesRepository } from 'src/database/repositories/categories.repositories';
import { isPrismaError } from 'src/database/prisma-errors';
import { ValidateBankAccountOwnershipService } from '../bank-accounts/validate-bank-account-ownership.service';
import { ValidateGoalOwnershipService } from './validate-goal-ownership.service';
import { CreateGoalDto } from './dto/create-goal.dto';
import { UpdateGoalDto } from './dto/update-goal.dto';
import { CreateContributionDto } from './dto/create-contribution.dto';
import { ReminderAction, ResolveReminderDto } from './dto/resolve-reminder.dto';
import { ArchiveGoalDto } from './dto/archive-goal.dto';
import {
  CONTRIBUTION_NAME_PREFIX,
  MAX_GOAL_PERIOD_MONTHS,
  WITHDRAWAL_NAME_PREFIX,
} from './goals.constants';
import { GOAL_CATEGORY_KEY } from '../categories/categories.constants';
import {
  getEvolutionSeries,
  getGoalPlanning,
  getGoalStatus,
  getGoalsSummary,
  getPendingMonths,
  getResolvedMonths,
  getSavedByMonthSeries,
  getTotalSaved,
  getWithdrawalsByAccount,
} from './goal-calculations';
import {
  formatMonthKey,
  getDayInMonth,
  getMonthKey,
  getMonthStart,
  getToday,
  parseMonthKey,
  toCalendarDate,
  toNoonUtc,
} from 'src/shared/calendar';

const NOT_PENDING_MESSAGE = 'This month is not pending for this goal.';
const HAS_CONTRIBUTIONS_MESSAGE =
  'A goal with contributions can only be archived.';

@Injectable()
export class GoalsService {
  constructor(
    private readonly goalsRepository: GoalsRepository,
    private readonly transactionsRepository: TransactionsRepository,
    private readonly categoriesRepository: CategoriesRepository,
    private readonly validateGoalOwnershipService: ValidateGoalOwnershipService,
    private readonly validateBankAccountOwnershipService: ValidateBankAccountOwnershipService,
  ) {}

  async create(userId: string, createGoalDto: CreateGoalDto) {
    const data = await this.toGoalData(userId, createGoalDto);

    return this.goalsRepository.create(userId, data);
  }

  async findAllByUserId(userId: string) {
    const today = getToday();
    const goals = await this.goalsRepository.findManyByUserId(userId);

    return goals.map((goal) => this.toGoalView(goal, today));
  }

  async getSummary(userId: string) {
    const today = getToday();
    const goals = await this.goalsRepository.findManyByUserId(userId);

    return {
      ...getGoalsSummary(goals, today),
      savedByMonth: getSavedByMonthSeries(goals, today),
    };
  }

  /** Months without a contribution due up to today, or up to `until`. */
  async findReminders(userId: string, until?: Date) {
    const today = getToday();
    const goals = await this.goalsRepository.findManyByUserId(userId);

    return goals
      .flatMap((goal) =>
        getPendingMonths(goal, today, until).map((monthKey) => ({
          goal,
          monthKey,
        })),
      )
      .sort(
        (a, b) =>
          a.monthKey - b.monthKey ||
          a.goal.createdAt.getTime() - b.goal.createdAt.getTime(),
      )
      .map(({ goal, monthKey }) => ({
        goalId: goal.id,
        goalName: goal.name,
        month: formatMonthKey(monthKey),
        dueDate: getDayInMonth(monthKey, goal.contributionDay),
        monthlyContribution: goal.monthlyContribution,
        bankAccount: goal.bankAccount,
      }));
  }

  async findOne(userId: string, goalId: string) {
    const today = getToday();
    const goal = await this.validateGoalOwnershipService.validate(
      userId,
      goalId,
    );
    const transactions = await this.transactionsRepository.findManyByGoalId(
      goalId,
    );

    const history = [
      ...transactions.map((transaction) => ({
        id: transaction.id,
        kind:
          transaction.type === 'EXPENSE'
            ? ('CONTRIBUTION' as const)
            : ('WITHDRAWAL' as const),
        date: transaction.date,
        value: transaction.value,
        bankAccount: transaction.bankAccount,
      })),
      ...goal.skippedMonths.map((skipped) => ({
        id: skipped.id,
        kind: 'SKIPPED' as const,
        date: skipped.month,
        value: null,
        bankAccount: null,
      })),
    ].sort((a, b) => a.date.getTime() - b.date.getTime());

    return {
      ...this.toGoalView(goal, today),
      evolution: getEvolutionSeries(goal, today),
      planning: getGoalPlanning(goal),
      resolvedMonths: getResolvedMonths(goal).map(formatMonthKey),
      history,
    };
  }

  async update(userId: string, goalId: string, updateGoalDto: UpdateGoalDto) {
    const goal = await this.validateGoalOwnershipService.validate(
      userId,
      goalId,
    );
    this.assertNotArchived(goal);

    const data = await this.toGoalData(userId, updateGoalDto);

    return this.goalsRepository.update(goalId, data);
  }

  /** The goal a removal would delete, or the refusal. Nothing is saved. */
  async planRemoval(userId: string, goalId: string) {
    const goal = await this.validateGoalOwnershipService.validate(
      userId,
      goalId,
    );
    this.assertNotArchived(goal);

    if (goal.transactions.length > 0) {
      throw new ConflictException(HAS_CONTRIBUTIONS_MESSAGE);
    }

    return goal;
  }

  async remove(userId: string, goalId: string) {
    await this.planRemoval(userId, goalId);

    try {
      await this.goalsRepository.delete(goalId);
    } catch (error) {
      if (isPrismaError(error, 'P2003')) {
        throw new ConflictException(HAS_CONTRIBUTIONS_MESSAGE);
      }
      throw error;
    }

    return null;
  }

  async contribute(
    userId: string,
    goalId: string,
    createContributionDto: CreateContributionDto,
  ) {
    const goal = await this.validateGoalOwnershipService.validate(
      userId,
      goalId,
    );

    const { status } = getGoalStatus(goal, getToday());
    if (status !== 'IN_PROGRESS') {
      throw new ConflictException(
        'Contributions are only accepted while the goal is in progress.',
      );
    }

    const date = toNoonUtc(
      toCalendarDate(new Date(createContributionDto.date)),
    );

    return this.createContribution(
      userId,
      goal,
      createContributionDto.value,
      date,
    );
  }

  async resolveReminder(
    userId: string,
    goalId: string,
    month: string,
    resolveReminderDto: ResolveReminderDto,
  ) {
    const goal = await this.validateGoalOwnershipService.validate(
      userId,
      goalId,
    );
    const monthKey = parseMonthKey(month);

    const pendingMonths = getPendingMonths(goal, getToday());
    if (!pendingMonths.includes(monthKey)) {
      throw new ConflictException(NOT_PENDING_MESSAGE);
    }

    if (resolveReminderDto.action === ReminderAction.CONFIRM) {
      const dueDate = toNoonUtc(getDayInMonth(monthKey, goal.contributionDay));

      return this.createContribution(
        userId,
        goal,
        resolveReminderDto.value,
        dueDate,
      );
    }

    try {
      return await this.goalsRepository.createSkippedMonth(
        goalId,
        getMonthStart(monthKey),
      );
    } catch (error) {
      if (isPrismaError(error, 'P2002')) {
        throw new ConflictException(NOT_PENDING_MESSAGE);
      }
      throw error;
    }
  }

  /**
   * What archiving with `returnMoney` would put back in each account, with the
   * refusals of `archive`. Writes nothing.
   */
  async previewArchive(userId: string, goalId: string) {
    const goal = await this.validateGoalOwnershipService.validate(
      userId,
      goalId,
    );
    this.assertNotArchived(goal);

    return getWithdrawalsByAccount(goal).sort((a, b) =>
      a.bankAccountId.localeCompare(b.bankAccountId),
    );
  }

  async archive(
    userId: string,
    goalId: string,
    archiveGoalDto: ArchiveGoalDto,
  ) {
    await this.previewArchive(userId, goalId);

    const withdrawal = archiveGoalDto.returnMoney
      ? {
          userId,
          categoryId: (await this.getGoalCategory(userId, 'INCOME')).id,
          namePrefix: WITHDRAWAL_NAME_PREFIX,
          date: toNoonUtc(getToday()),
        }
      : null;

    const archived = await this.goalsRepository.archive(goalId, withdrawal);
    if (!archived) throw new ConflictException('Goal is already archived.');

    return null;
  }

  private async createContribution(
    userId: string,
    goal: GoalWithRelations,
    value: number,
    date: Date,
  ) {
    if (!goal.bankAccountId) {
      throw new ConflictException('The goal has no source bank account.');
    }

    const category = await this.getGoalCategory(userId, 'EXPENSE');

    return this.transactionsRepository.create({
      userId,
      bankAccountId: goal.bankAccountId,
      categoryId: category.id,
      goalId: goal.id,
      name: `${CONTRIBUTION_NAME_PREFIX}${goal.name}`,
      value,
      date,
      type: 'EXPENSE',
    });
  }

  private async getGoalCategory(userId: string, type: TransactionType) {
    const category = await this.categoriesRepository.findByKey(
      userId,
      GOAL_CATEGORY_KEY,
      type,
    );

    if (!category) {
      throw new InternalServerErrorException('Goal category not found.');
    }

    return category;
  }

  private async toGoalData(
    userId: string,
    goalDto: CreateGoalDto,
  ): Promise<GoalData> {
    await this.validateBankAccountOwnershipService.validate(
      userId,
      goalDto.bankAccountId,
    );

    const startDate = toCalendarDate(new Date(goalDto.startDate));
    const endDate = toCalendarDate(new Date(goalDto.endDate));

    if (endDate < startDate) {
      throw new BadRequestException(
        'The end date must not be before the start date.',
      );
    }

    if (
      getMonthKey(endDate) - getMonthKey(startDate) + 1 >
      MAX_GOAL_PERIOD_MONTHS
    ) {
      throw new BadRequestException(
        `The goal period must not exceed ${MAX_GOAL_PERIOD_MONTHS} months.`,
      );
    }

    return {
      bankAccountId: goalDto.bankAccountId,
      name: goalDto.name,
      targetAmount: goalDto.targetAmount,
      monthlyContribution: goalDto.monthlyContribution,
      initialSaved: goalDto.initialSaved,
      contributionDay: goalDto.contributionDay,
      startDate,
      endDate,
    };
  }

  private assertNotArchived(goal: GoalWithRelations) {
    if (goal.archivedAt) {
      throw new ConflictException('Archived goals are read-only.');
    }
  }

  private toGoalView(goal: GoalWithRelations, today: Date) {
    return {
      id: goal.id,
      name: goal.name,
      targetAmount: goal.targetAmount,
      monthlyContribution: goal.monthlyContribution,
      initialSaved: goal.initialSaved,
      contributionDay: goal.contributionDay,
      startDate: goal.startDate,
      endDate: goal.endDate,
      archivedAt: goal.archivedAt,
      createdAt: goal.createdAt,
      bankAccountId: goal.bankAccountId,
      bankAccount: goal.bankAccount,
      totalSaved: getTotalSaved(goal),
      ...getGoalStatus(goal, today),
    };
  }
}
