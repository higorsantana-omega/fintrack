import { BadRequestException, Injectable } from '@nestjs/common';
import {
  formatMonthKey,
  fromCents,
  getMonthKey,
  toCents,
  toNoonUtc,
} from 'src/shared/calendar';
import { BankAccountsService } from '../../bank-accounts/bank-accounts.service';
import { ArchiveGoalDto } from '../../goals/dto/archive-goal.dto';
import { CreateContributionDto } from '../../goals/dto/create-contribution.dto';
import { CreateGoalDto } from '../../goals/dto/create-goal.dto';
import {
  ReminderAction,
  ResolveReminderDto,
} from '../../goals/dto/resolve-reminder.dto';
import { UpdateGoalDto } from '../../goals/dto/update-goal.dto';
import { getMissingAmount } from '../../goals/goal-calculations';
import { GoalsService } from '../../goals/goals.service';
import { askConfirmation, confirmationCodeField } from '../confirmation';
import { formatDay, formatStoredDay, getTodayForApi, parseDay } from '../days';
import {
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
import {
  askIfNameExists,
  findRecords,
  toAccountRecords,
  toReference,
} from '../names';
import { toDto } from '../to-dto';
import { Tool, ToolReply } from '../tool';

const goalField = nameField('A meta, pelo nome ou pela referência.');

@Injectable()
export class GoalsTools {
  constructor(
    private readonly goalsService: GoalsService,
    private readonly bankAccountsService: BankAccountsService,
  ) {}

  readonly tools: Tool[] = [
    {
      name: 'get_goals',
      title: 'Ver metas',
      description: `As metas de guardar dinheiro, com quanto já foi guardado e quanto falta em cada uma, ou uma meta só, com o histórico e a projeção. Use para "quanto falta pra viagem?", "quanto eu já guardei?" e "vou conseguir juntar a tempo?".
Com goal, numa meta em andamento ou agendada, projection diz quanto ela terá no fim se a pessoa aportar o valor mensal em cada mês que falta (projected_total), quanto ainda vai faltar (projected_shortfall) e o aporte mensal que chega ao valor no prazo (suggested_monthly_contribution).
O total guardado de uma meta arquivada não desconta o dinheiro que voltou para as contas.`,
      inputSchema: {
        type: 'object',
        properties: {
          goal: nameField(
            'Só esta meta, pelo nome ou pela referência. Omita para todas.',
          ),
          ...pageFields,
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
      run: (userId, input) => this.getGoals(userId, input),
    },
    {
      name: 'save_goal',
      title: 'Criar ou corrigir meta',
      description: `Cria ou corrige uma meta de guardar dinheiro, com valor, prazo e aporte mensal. Ex.: "quero juntar 10 mil pra viagem até dezembro, 500 por mês", "muda o prazo da viagem pra março".
Não use para:
- dinheiro guardado agora ("guardei 200 pra viagem"): add_goal_contribution
- desistir da meta ou encerrar: archive_goal
- limite de gasto: set_category_budget
Criar uma meta não tira dinheiro da conta. Se a pessoa não disse o prazo, a conta, o aporte mensal ou o dia dele, pergunte.`,
      inputSchema: {
        type: 'object',
        properties: {
          action: actionField,
          record_to_edit: recordToEditField,
          name: nameField(
            'Nome da meta. Obrigatório ao criar. Ao editar, é o nome novo.',
          ),
          target_amount: amountField(
            'Quanto a pessoa quer juntar no total, em reais: 10000.00. Obrigatório ao criar.',
          ),
          monthly_contribution: amountField(
            'Quanto ela pretende guardar por mês, em reais: 500.00. Obrigatório ao criar.',
          ),
          initial_saved: {
            type: 'number',
            minimum: 0,
            multipleOf: 0.01,
            description:
              'Quanto ela já tinha guardado para isso antes de criar a meta, em reais. Não sai de nenhuma conta. Omita ao criar se não tinha nada. Para somar dinheiro guardado depois, use add_goal_contribution.',
          },
          contribution_day: dayOfMonthField(
            'O dia do mês em que ela pretende guardar, de 1 a 31. Obrigatório ao criar.',
          ),
          start_date: dayField(
            'Primeiro dia da meta, YYYY-MM-DD. Omita para hoje ao criar.',
          ),
          end_date: dayField(
            'Último dia da meta, YYYY-MM-DD. Obrigatório ao criar.',
          ),
          account: nameField(
            'A conta de onde sai cada aporte, pelo nome ou pela referência. Obrigatória ao criar.',
          ),
        },
        required: ['action'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: async (userId, input) =>
        isEdit(input)
          ? this.editGoal(userId, input)
          : this.createGoal(userId, input),
    },
    {
      name: 'archive_goal',
      title: 'Arquivar meta',
      description: `Encerra uma meta para sempre: não há como desarquivar. Use para "desisti da viagem", "arquiva a meta" e "já usei o dinheiro da viagem". A primeira chamada só devolve uma pergunta ou uma prévia, e nada muda.
Se a meta tem aportes, a pessoa escolhe se o dinheiro volta para as contas de onde saiu. Volta tudo ou nada: o fintrack não tem resgate parcial. Se ela quer tirar só uma parte do que guardou, diga isso, e não arquive nem lance outra coisa no lugar sem ela concordar.`,
      inputSchema: {
        type: 'object',
        properties: {
          goal: goalField,
          return_money: {
            type: 'boolean',
            description:
              'true devolve todos os aportes, como receita de hoje, a cada conta de onde saíram. false não devolve nada: use quando o dinheiro já foi gasto. Só envie depois que a pessoa escolher.',
          },
          confirmation_code: confirmationCodeField,
        },
        required: ['goal'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
      run: (userId, input) => this.archiveGoal(userId, input),
    },
    {
      name: 'add_goal_contribution',
      title: 'Guardar dinheiro numa meta',
      description: `Registra dinheiro que a pessoa guardou numa meta. Ex.: "guardei 200 pra viagem", "coloquei mais 500 na reserva". O dinheiro sai sempre da conta ligada à meta: se a pessoa disser outra conta, avise e pergunte antes de gravar.
Não use para:
- responder por um mês que passou sem aporte ("não guardei nada em fevereiro"): resolve_goal_reminder
- tirar dinheiro da meta: o fintrack só devolve tudo, ao arquivar (archive_goal)
- mudar o valor do aporte mensal: save_goal
Para corrigir um aporte já lançado, use save_transaction com action=edit e a referência dele. Conte à pessoa o valor, a conta e quanto falta.`,
      inputSchema: {
        type: 'object',
        properties: {
          goal: goalField,
          value: amountField(
            'Quanto foi guardado, em reais: 200.00. Omita se a pessoa não disse: vale o aporte mensal da meta.',
          ),
          date: dayField('O dia do aporte, YYYY-MM-DD. Omita para hoje.'),
        },
        required: ['goal'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: (userId, input) => this.contribute(userId, input),
    },
    {
      name: 'resolve_goal_reminder',
      title: 'Responder a um aporte pendente',
      description: `Responde por um mês em que o aporte de uma meta está pendente: o dia do aporte já chegou e nada foi registrado. CONFIRM registra o aporte com a data do dia do aporte daquele mês, não a de hoje ("guardei sim o de fevereiro"). SKIP marca que a pessoa não guardou naquele mês, sem mover dinheiro ("esse mês não guardei nada pra viagem").
Não use para dinheiro guardado hoje, ou em outro dia que a pessoa disser: add_goal_contribution, que também resolve o mês. A marca de SKIP não sai, mas um aporte naquele mês continua sendo aceito.`,
      inputSchema: {
        type: 'object',
        properties: {
          goal: goalField,
          action: {
            type: 'string',
            enum: Object.values(ReminderAction),
            description: 'CONFIRM se ela guardou, SKIP se não guardou.',
          },
          month: monthField(
            'O mês pendente, YYYY-MM. Omita se a pessoa não disse: se só um estiver pendente, vale ele.',
          ),
          value: amountField(
            'Quanto ela guardou, em reais. Só com CONFIRM. Omita para o aporte mensal da meta.',
          ),
        },
        required: ['goal', 'action'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: (userId, input) => this.resolveReminder(userId, input),
    },
  ];

  private async getGoals(userId: string, input: any): Promise<ToolReply> {
    const goals = await this.findGoals(userId);
    const { reply, goal } = findRecords(input, {
      goal: { kind: 'goal', records: goals, optional: true },
    });
    if (reply) return reply;

    if (!goal) {
      const summary = await this.goalsService.getSummary(userId);

      return {
        status: 'done',
        total_saved: summary.totalSaved,
        monthly_contribution: summary.monthlyContribution,
        ...takePage(goals.map(toGoalReply), input),
      };
    }

    const { planning, history, ...detail } = await this.goalsService.findOne(
      userId,
      goal.id,
    );
    // As on the site, which has nothing to project on a goal that ended.
    const isOngoing = ['SCHEDULED', 'IN_PROGRESS'].includes(detail.status);

    return {
      status: 'done',
      goal: {
        ...toGoalReply(detail),
        projection: isOngoing
          ? {
              months_left: planning.remainingMonths,
              projected_total: planning.projection,
              projected_shortfall: planning.missing,
              suggested_monthly_contribution: planning.suggestion,
            }
          : undefined,
        history: takePage(toHistoryReply(history), input),
      },
    };
  }

  private async createGoal(userId: string, input: any): Promise<ToolReply> {
    const [goals, accounts] = await Promise.all([
      this.findGoals(userId),
      this.findAccounts(userId),
    ]);
    const { reply, account } = findRecords(
      input,
      { account: { kind: 'account', records: accounts } },
      [
        'name',
        'target_amount',
        'monthly_contribution',
        'contribution_day',
        'end_date',
      ],
    );
    if (reply) return reply;

    const ask = askIfNameExists('goal', input.name, goals.map(refuseArchived));
    if (ask) return ask;

    const { id } = await this.goalsService.create(
      userId,
      await toDto(CreateGoalDto, {
        name: input.name.trim(),
        targetAmount: input.target_amount,
        monthlyContribution: input.monthly_contribution,
        initialSaved: input.initial_saved ?? 0,
        contributionDay: input.contribution_day,
        startDate: input.start_date
          ? parseDay('start_date', input.start_date)
          : getTodayForApi(),
        endDate: parseDay('end_date', input.end_date),
        bankAccountId: account.id,
      }),
    );

    return {
      status: 'done',
      message: 'Meta criada.',
      goal: await this.findGoalReply(userId, id),
    };
  }

  private async editGoal(userId: string, input: any): Promise<ToolReply> {
    const [goals, accounts] = await Promise.all([
      this.findGoals(userId),
      this.findAccounts(userId),
    ]);
    const records = goals.map(refuseArchived);
    const {
      reply,
      record_to_edit: current,
      account,
    } = findRecords(input, {
      record_to_edit: { kind: 'goal', records },
      account: { kind: 'account', records: accounts, optional: true },
    });
    if (reply) return reply;

    if (input.name) {
      const others = records.filter(({ id }) => id !== current.id);
      const ask = askIfNameExists('goal', input.name, others);
      if (ask) return ask;
    }

    // The day comes back as midnight UTC, still the day before in São Paulo.
    const toDay = (field: 'start_date' | 'end_date', stored: Date) =>
      input[field]
        ? parseDay(field, input[field])
        : toNoonUtc(stored).toISOString();

    await this.goalsService.update(
      userId,
      current.id,
      await toDto(UpdateGoalDto, {
        name: input.name?.trim() ?? current.name,
        targetAmount: input.target_amount ?? current.targetAmount,
        monthlyContribution:
          input.monthly_contribution ?? current.monthlyContribution,
        initialSaved: input.initial_saved ?? current.initialSaved,
        contributionDay: input.contribution_day ?? current.contributionDay,
        startDate: toDay('start_date', current.startDate),
        endDate: toDay('end_date', current.endDate),
        bankAccountId: account?.id ?? current.bankAccountId,
      }),
    );

    return {
      status: 'done',
      message: 'Meta corrigida.',
      before: toGoalReply(current),
      after: await this.findGoalReply(userId, current.id),
    };
  }

  private async archiveGoal(userId: string, input: any): Promise<ToolReply> {
    const [goals, accounts] = await Promise.all([
      this.findGoals(userId),
      this.findAccounts(userId),
    ]);
    const { reply, goal } = findRecords(input, {
      goal: { kind: 'goal', records: goals.map(refuseArchived) },
    });
    if (reply) return reply;

    const withdrawals = await this.goalsService.previewArchive(userId, goal.id);
    const total = fromCents(
      withdrawals.reduce((cents, { value }) => cents + toCents(value), 0),
    );
    if (withdrawals.length > 0 && input.return_money === undefined) {
      return {
        status: 'needs_choice',
        message:
          'Nada foi feito. A pessoa precisa escolher o que acontece com o dinheiro dos aportes.',
        choices: [
          {
            field: 'return_money',
            candidates: [
              {
                value: true,
                detail: `Devolver R$ ${total.toFixed(
                  2,
                )} às contas de onde saíram.`,
              },
              {
                value: false,
                detail:
                  'Não devolver nada, porque o dinheiro já foi gasto ou não vai voltar para as contas.',
              },
            ],
          },
        ],
      };
    }

    const returnMoney = withdrawals.length > 0 && input.return_money;
    const returned = returnMoney ? withdrawals : [];
    const effects = [
      'A meta arquivada não pode ser desarquivada, corrigida nem excluída.',
      returnMoney &&
        `O dinheiro entra nas contas abaixo como receita de ${formatDay(
          new Date(),
        )}.`,
      returnMoney &&
        goal.initialSaved > 0 &&
        `Os R$ ${goal.initialSaved.toFixed(
          2,
        )} que já estavam guardados antes da meta ficam de fora, porque não saíram de nenhuma conta.`,
      withdrawals.length > 0 &&
        !returnMoney &&
        `Os R$ ${total.toFixed(2)} aportados não voltam para nenhuma conta.`,
    ].filter(Boolean);
    const ask = askConfirmation({
      userId,
      action: {
        tool: 'archive_goal',
        goalId: goal.id,
        returnMoney,
        withdrawals: returned,
      },
      preview: {
        goal: toGoalReply(goal),
        effects,
        total_returned: returnMoney ? total : 0,
        returned_to_accounts: returned.map(({ bankAccountId, value }) => ({
          account: accounts.find(({ id }) => id === bankAccountId).name,
          value,
        })),
      },
      code: input.confirmation_code,
    });
    if (ask) return ask;

    const { history: previous } = await this.goalsService.findOne(
      userId,
      goal.id,
    );
    await this.goalsService.archive(
      userId,
      goal.id,
      await toDto(ArchiveGoalDto, { returnMoney }),
    );
    const { history, ...after } = await this.goalsService.findOne(
      userId,
      goal.id,
    );

    return {
      status: 'done',
      message: 'Meta arquivada.',
      before: toGoalReply(goal),
      after: toGoalReply(after),
      returned_to_accounts: history
        .filter(
          // A contribution corrected to an income is a withdrawal too, from before.
          ({ kind, id }) =>
            kind === 'WITHDRAWAL' && !previous.some((item) => item.id === id),
        )
        .map(toMoneyReply),
    };
  }

  private async contribute(userId: string, input: any): Promise<ToolReply> {
    const goals = await this.findGoals(userId);
    const { reply, goal } = findRecords(input, {
      goal: { kind: 'goal', records: goals.map(refuseClosed) },
    });
    if (reply) return reply;

    const contribution = await this.goalsService.contribute(
      userId,
      goal.id,
      await toDto(CreateContributionDto, {
        value: input.value ?? goal.monthlyContribution,
        date: input.date ? parseDay('date', input.date) : getTodayForApi(),
      }),
    );

    return {
      status: 'done',
      message: 'Aporte gravado.',
      contribution: toMoneyReply({ ...goal, ...contribution }),
      goal: await this.findGoalReply(userId, goal.id),
    };
  }

  private async resolveReminder(
    userId: string,
    input: any,
  ): Promise<ToolReply> {
    if (input.action === ReminderAction.SKIP && input.value !== undefined) {
      throw new BadRequestException(
        'Nada foi feito. SKIP diz que a pessoa não guardou, e não aceita value. Se ela guardou, use CONFIRM.',
      );
    }

    const [goals, reminders] = await Promise.all([
      this.findGoals(userId),
      this.goalsService.findReminders(userId),
    ]);
    const { reply, goal } = findRecords(input, {
      goal: { kind: 'goal', records: goals.map(refuseClosed) },
    });
    if (reply) return reply;

    const pending = reminders.filter(({ goalId }) => goalId === goal.id);
    const isPending = pending.some(({ month }) => month === input.month);
    if (pending.length === 0 || (input.month && !isPending)) {
      throw new BadRequestException(
        `Nada foi feito. ${
          input.month
            ? `O mês ${input.month} não está pendente`
            : 'Nenhum mês está pendente'
        } na meta "${
          goal.name
        }". Um mês fica pendente quando o dia do aporte (${
          goal.contributionDay
        }) chega sem aporte registrado. Pendentes: ${
          pending.map(({ month }) => month).join(', ') || 'nenhum'
        }. Para dinheiro guardado em outro dia, use add_goal_contribution.`,
      );
    }
    if (!input.month && pending.length > 1) {
      return {
        status: 'needs_choice',
        message: `Nada foi feito. Mais de um mês está pendente na meta "${goal.name}". Falta informar month.`,
        choices: [
          {
            field: 'month',
            candidates: pending.map(({ month, dueDate }) => ({
              month,
              due_date: formatStoredDay(dueDate),
            })),
          },
        ],
      };
    }

    const [{ month }] = input.month ? [{ month: input.month }] : pending;
    const isConfirmed = input.action === ReminderAction.CONFIRM;
    const saved = await this.goalsService.resolveReminder(
      userId,
      goal.id,
      month,
      await toDto(ResolveReminderDto, {
        action: input.action,
        value: isConfirmed
          ? input.value ?? goal.monthlyContribution
          : undefined,
      }),
    );

    return {
      status: 'done',
      message: isConfirmed
        ? 'Aporte gravado.'
        : 'Mês marcado como sem aporte. Nenhum dinheiro saiu da conta.',
      month,
      contribution:
        'value' in saved ? toMoneyReply({ ...goal, ...saved }) : undefined,
      goal: await this.findGoalReply(userId, goal.id),
    };
  }

  async findGoals(userId: string) {
    const goals = await this.goalsService.findAllByUserId(userId);

    return goals.map((goal) => ({
      ...goal,
      detail: `R$ ${goal.totalSaved.toFixed(
        2,
      )} guardados de R$ ${goal.targetAmount.toFixed(2)}, ${
        STATUS_LABELS[goal.status]
      }`,
    }));
  }

  private async findAccounts(userId: string) {
    return toAccountRecords(
      await this.bankAccountsService.findAllByUserId(userId),
    );
  }

  /** Reads the goal again: a write does not return the total saved. */
  private async findGoalReply(userId: string, goalId: string) {
    const goals = await this.goalsService.findAllByUserId(userId);

    return toGoalReply(goals.find(({ id }) => id === goalId));
  }
}

type GoalView = Awaited<ReturnType<GoalsService['findAllByUserId']>>[number];
type HistoryItem = Awaited<
  ReturnType<GoalsService['findOne']>
>['history'][number];

const STATUS_LABELS = {
  SCHEDULED: 'agendada',
  IN_PROGRESS: 'em andamento',
  COMPLETED: 'terminada',
  ARCHIVED: 'arquivada',
};

export const refuseArchived = <T extends GoalView>(goal: T) => ({
  ...goal,
  unavailable: goal.archivedAt && 'já está arquivada e não muda mais',
});

/** Only a goal in progress takes money. */
const refuseClosed = <T extends GoalView>(goal: T) => ({
  ...goal,
  unavailable: {
    SCHEDULED: `só começa em ${formatStoredDay(goal.startDate)}`,
    IN_PROGRESS: undefined,
    COMPLETED: goal.targetReached
      ? 'já atingiu o valor e não aceita mais aportes'
      : `terminou em ${formatStoredDay(goal.endDate)}`,
    ARCHIVED: 'está arquivada e não aceita mais aportes',
  }[goal.status],
});

export const toGoalReply = (goal: GoalView) => ({
  ref: toReference('goal', goal.id),
  name: goal.name,
  status: goal.status,
  target_reached: goal.targetReached,
  target_amount: goal.targetAmount,
  total_saved: goal.totalSaved,
  missing_amount: getMissingAmount(goal.targetAmount, goal.totalSaved),
  monthly_contribution: goal.monthlyContribution,
  initial_saved: goal.initialSaved,
  contribution_day: goal.contributionDay,
  start_date: formatStoredDay(goal.startDate),
  end_date: formatStoredDay(goal.endDate),
  // Deleting the account of an archived goal leaves it without one.
  account: goal.bankAccount?.name ?? null,
});

const toMoneyReply = ({
  id,
  value,
  date,
  bankAccount,
}: Pick<HistoryItem, 'id' | 'value' | 'date' | 'bankAccount'>) => ({
  ref: toReference('transaction', id),
  value,
  date: formatDay(date),
  account: bankAccount.name,
});

/** Newest first. The id breaks ties, so that pages never repeat a row. */
const toHistoryReply = (history: HistoryItem[]) =>
  [...history]
    .sort(
      (a, b) => b.date.getTime() - a.date.getTime() || a.id.localeCompare(b.id),
    )
    .map((item) =>
      item.kind === 'SKIPPED'
        ? { kind: item.kind, month: formatMonthKey(getMonthKey(item.date)) }
        : { kind: item.kind, ...toMoneyReply(item) },
    );
