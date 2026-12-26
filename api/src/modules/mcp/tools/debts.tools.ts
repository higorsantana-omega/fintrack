import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { fromCents, toCents } from 'src/shared/calendar';
import { BankAccountsService } from '../../bank-accounts/bank-accounts.service';
import { MAX_DEBT_INSTALLMENTS } from '../../debts/debts.constants';
import { DebtsService } from '../../debts/debts.service';
import { CreateDebtPaymentDto } from '../../debts/dto/create-debt-payment.dto';
import { CreateDebtDto } from '../../debts/dto/create-debt.dto';
import { UpdateDebtDto } from '../../debts/dto/update-debt.dto';
import { UpdateExpectedValueDto } from '../../debts/dto/update-expected-value.dto';
import { askConfirmation, confirmationCodeField } from '../confirmation';
import { formatDay, getTodayForApi, parseDay } from '../days';
import {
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
  askIfNameExists,
  findRecords,
  toAccountRecords,
  toReference,
} from '../names';
import { toDto } from '../to-dto';
import { Tool, ToolReply } from '../tool';

const MAX_CANDIDATES = 20;

const installmentNumberField = (description: string) => ({
  type: 'integer',
  minimum: 1,
  maximum: MAX_DEBT_INSTALLMENTS,
  description,
});

const logger = new Logger('DebtsTools');

@Injectable()
export class DebtsTools {
  constructor(
    private readonly debtsService: DebtsService,
    private readonly bankAccountsService: BankAccountsService,
  ) {}

  readonly tools: Tool[] = [
    {
      name: 'get_debts',
      title: 'Ver dívidas e parcelas',
      description: `O que a pessoa deve em parcelas: financiamento, empréstimo que ela pegou, carnê. Traz todas as dívidas com o total, ou uma dívida com as parcelas em aberto e os pagamentos. Use para "quanto eu devo?", "quanto falta pra quitar o carro?" e "quantas parcelas faltam?".
Não use para:
- quem deve à pessoa ("quanto o João me deve?"): get_borrowers
- fatura ou compra parcelada no cartão: get_cards
remaining_value é a soma das parcelas em aberto. O fintrack não sabe o desconto que o credor dá para quitar antes.`,
      inputSchema: {
        type: 'object',
        properties: {
          debt: nameField(
            'Só esta dívida, pelo nome ou pela referência. Omita para todas.',
          ),
          ...pageFields,
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
      run: (userId, input) => this.getDebts(userId, input),
    },
    {
      name: 'save_debt',
      title: 'Cadastrar ou corrigir dívida',
      description: `Cadastra ou corrige uma dívida em que quem deve é a pessoa. Ex.: "financiei um carro em 48x de 1.200", "peguei 500 emprestado com o João", "a parcela do carro subiu pra 1.300". Um empréstimo para devolver de uma vez é uma dívida de 1 parcela.
Não use para:
- alguém que deve à pessoa ("emprestei 100 pro João", "o João me deve 50"): add_borrower_movement ou save_borrower
- pagar uma parcela: pay_debt
- compra parcelada no cartão: save_card_purchase
Se o dinheiro do empréstimo entrou numa conta, envie entry_account e entry_value, e não lance a receita com save_transaction.
Diminuir a quantidade de parcelas, ou trocar o valor de parcelas que eram diferentes entre si, devolve uma prévia e nada muda. Depois do primeiro pagamento, a quantidade, a próxima parcela e o mês dela não mudam mais.`,
      inputSchema: {
        type: 'object',
        properties: {
          action: actionField,
          record_to_edit: recordToEditField,
          name: nameField(
            'Nome da dívida: Carro. Obrigatório ao criar. Ao editar, é o nome novo.',
          ),
          installment_value: amountField(
            'Valor de cada parcela, em reais: 1200.00. Obrigatório ao criar. Ao editar, é o valor novo, de from_installment até a última.',
          ),
          from_installment: installmentNumberField(
            'Só ao editar installment_value: a partir de qual parcela vale o valor novo. Omita para começar na próxima que ainda não venceu.',
          ),
          installments_count: installmentNumberField(
            'Quantas parcelas a dívida tem no total, contando as já pagas. Obrigatório ao criar.',
          ),
          due_day: {
            type: 'integer',
            minimum: 1,
            maximum: 31,
            description:
              'O dia do mês em que a parcela vence, de 1 a 31. Obrigatório ao criar.',
          },
          next_installment: installmentNumberField(
            'O número da próxima parcela a pagar: 19 se 18 já foram pagas. Omita ao criar se nenhuma foi paga. Ao editar, envie junto next_installment_month.',
          ),
          next_installment_month: monthField(
            'O mês em que vence a próxima parcela a pagar, YYYY-MM. Obrigatório ao criar: se a pessoa não disse, pergunte. As outras seguem mês a mês a partir dela.',
          ),
          entry_account: nameField(
            'Só ao criar, se o dinheiro do empréstimo entrou numa conta: a conta, pelo nome ou pela referência. Vai junto com entry_value.',
          ),
          entry_value: amountField(
            'Só ao criar: quanto entrou na conta, em reais. É gravado como receita de hoje. Vai junto com entry_account.',
          ),
          confirmation_code: confirmationCodeField,
        },
        required: ['action'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: async (userId, input) =>
        isEdit(input)
          ? this.editDebt(userId, input)
          : this.createDebt(userId, input),
    },
    {
      name: 'pay_debt',
      title: 'Pagar parcela de dívida',
      description: `Paga uma ou mais parcelas de uma dívida com dinheiro de uma conta. Ex.: "paguei a parcela do carro", "paguei as parcelas 3 e 4 do carro", "quitei a moto".
Cada parcela escolhida fica quitada por inteiro, seja qual for o valor pago: o fintrack não registra o pagamento de um pedaço da parcela.
Sem installments, paga a mais antiga em aberto, e só se o valor não veio ou é igual ao dela. Se a pessoa disser outro valor, envie o valor e não escolha as parcelas por ela: nada é gravado, e voltam as parcelas em aberto para ela dizer quais foram.
Não use para fatura de cartão (pay_card_invoice), nem para o que devolveram à pessoa (add_borrower_movement).
Se a pessoa não disse a conta, pergunte. Conte qual parcela foi paga, o valor, a conta e quantas seguem atrasadas.`,
      inputSchema: {
        type: 'object',
        properties: {
          debt: nameField(
            'Obrigatória. A dívida, pelo nome ou pela referência.',
          ),
          installments: {
            type: 'array',
            items: { type: 'integer', minimum: 1 },
            minItems: 1,
            uniqueItems: true,
            description:
              'Os números das parcelas pagas: [3, 4]. Só envie se a pessoa disse quais ou quantas foram. Para quitar tudo, todas as que estão em aberto, com os números de get_debts.',
          },
          value: amountField(
            'Quanto saiu da conta no total, em reais. Omita se a pessoa não disse: vale a soma das parcelas pagas.',
          ),
          account: nameField(
            'Obrigatória. A conta de onde saiu o dinheiro, pelo nome ou pela referência.',
          ),
          date: dayField('O dia do pagamento, YYYY-MM-DD. Omita para hoje.'),
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: (userId, input) => this.payDebt(userId, input),
    },
  ];

  private async getDebts(userId: string, input: any): Promise<ToolReply> {
    const debts = await this.findDebts(userId);
    const { reply, debt } = findRecords(input, {
      debt: { kind: 'debt', records: debts, optional: true },
    });
    if (reply) return reply;

    if (!debt) {
      const summary = await this.debtsService.getSummary(userId);

      return {
        status: 'done',
        rule: 'total_owed é o que a pessoa deve. people_owe_to_user é o contrário: o que outras pessoas devem a ela.',
        total_owed: summary.totalOwed,
        due_until_end_of_month: summary.dueThisMonth,
        ends_in: summary.endsIn,
        people_owe_to_user: summary.owedByPeople,
        ...takePage(debts.map(toDebtReply), input),
      };
    }

    const detail = await this.debtsService.findOne(userId, debt.id);

    return {
      status: 'done',
      debt: {
        ...toDebtDetailReply(detail),
        open_installments: takePage(
          detail.installments.filter(isOpen).map(toInstallmentReply),
          input,
        ),
        payments: takePage(toPaymentsReply(detail), input),
      },
    };
  }

  private async createDebt(userId: string, input: any): Promise<ToolReply> {
    if (input.from_installment) {
      throw new BadRequestException(
        'Nada foi feito. from_installment só vale ao editar. Numa dívida nova, todas as parcelas têm o mesmo valor.',
      );
    }

    const [debts, accounts] = await Promise.all([
      this.findDebts(userId),
      this.findAccounts(userId),
    ]);
    const { reply, entry_account: entryAccount } = findRecords(
      input,
      {
        entry_account: {
          kind: 'account',
          records: accounts,
          optional: !input.entry_value,
        },
      },
      [
        'name',
        'installment_value',
        'installments_count',
        'due_day',
        'next_installment_month',
        ...(input.entry_account ? ['entry_value'] : []),
      ],
    );
    if (reply) return reply;

    const ask = askIfNameExists('debt', input.name, debts.map(refusePaid));
    if (ask) return ask;

    const { id } = await this.debtsService.create(
      userId,
      await toDto(CreateDebtDto, {
        name: input.name.trim(),
        installmentValue: input.installment_value,
        installmentsCount: input.installments_count,
        dueDay: input.due_day,
        nextInstallment: input.next_installment ?? 1,
        nextInstallmentMonth: input.next_installment_month,
        entryBankAccountId: entryAccount?.id,
        entryValue: input.entry_value,
      }),
    );

    return {
      status: 'done',
      message: 'Dívida cadastrada.',
      debt: await this.findDebtReply(userId, id),
    };
  }

  private async editDebt(userId: string, input: any): Promise<ToolReply> {
    const debts = await this.findDebts(userId);
    const { reply, record_to_edit: record } = findRecords(input, {
      record_to_edit: { kind: 'debt', records: debts },
    });
    if (reply) return reply;

    const current = await this.debtsService.findOne(userId, record.id);
    refuseWrongEdit(input, current);
    if (input.name) {
      const others = debts.filter(({ id }) => id !== current.id);
      const ask = askIfNameExists('debt', input.name, others.map(refusePaid));
      if (ask) return ask;
    }

    // Both parts are checked before the first write: they are two transactions.
    const { registration } = current;
    const fields = await toDto(UpdateDebtDto, {
      name: input.name?.trim() ?? current.name,
      dueDay: input.due_day ?? current.dueDay,
      installmentsCount:
        input.installments_count ?? registration.installmentsCount,
      nextInstallment: input.next_installment ?? registration.nextInstallment,
      nextInstallmentMonth:
        input.next_installment_month ?? registration.nextInstallmentMonth,
    });
    const installments = await this.debtsService.previewUpdate(
      userId,
      current.id,
      fields,
    );
    const newValue =
      input.installment_value &&
      (await toDto(UpdateExpectedValueDto, {
        fromInstallment: getFirstToChange(input, installments),
        value: input.installment_value,
      }));

    const removed = current.installments.filter(
      ({ number }) => number > installments.length,
    );
    const changed = installments.filter(
      (installment) =>
        newValue &&
        isOpen(installment) &&
        installment.number >= newValue.fromInstallment &&
        // The ones this edit adds have no value to lose.
        installment.number <= registration.installmentsCount,
    );
    const isMixed =
      new Set(changed.map(({ expectedValue }) => toCents(expectedValue))).size >
      1;

    if (removed.length > 0 || isMixed) {
      const ask = askConfirmation({
        userId,
        action: {
          tool: 'save_debt',
          debtId: current.id,
          fields,
          newValue: newValue ?? null,
        },
        preview: {
          before: toFieldsReply({
            name: current.name,
            dueDay: current.dueDay,
            ...registration,
          }),
          after: toFieldsReply(fields),
          removed_installments: removed.map(toInstallmentReply),
          overwritten_installments: changed.map(toInstallmentReply),
          new_installment_value: newValue?.value,
          from_installment: newValue?.fromInstallment,
        },
        code: input.confirmation_code,
      });
      if (ask) return ask;
    }

    const hasFields = [
      'name',
      'due_day',
      'installments_count',
      'next_installment',
      'next_installment_month',
    ].some((field) => input[field] !== undefined);
    if (hasFields) await this.debtsService.update(userId, current.id, fields);

    if (newValue) {
      try {
        await this.debtsService.updateExpectedValue(
          userId,
          current.id,
          newValue,
        );
      } catch (error) {
        if (!hasFields) throw error;

        logger.error('The second part of save_debt failed', error.stack);
        return {
          status: 'done',
          message:
            'Só uma parte foi gravada. Os outros campos já mudaram, como mostra after, mas o valor novo das parcelas não. Para terminar, repita só o que está em missing.',
          before: toDebtDetailReply(current),
          after: await this.findDebtReply(userId, current.id),
          missing: {
            installment_value: newValue.value,
            from_installment: newValue.fromInstallment,
          },
        };
      }
    }

    return {
      status: 'done',
      message: newValue
        ? `Dívida corrigida. A partir da parcela ${
            newValue.fromInstallment
          }, cada parcela em aberto vale R$ ${newValue.value.toFixed(2)}.`
        : 'Dívida corrigida.',
      before: toDebtDetailReply(current),
      after: await this.findDebtReply(userId, current.id),
    };
  }

  private async payDebt(userId: string, input: any): Promise<ToolReply> {
    const [debts, accounts] = await Promise.all([
      this.findDebts(userId),
      this.findAccounts(userId),
    ]);
    const debtLookup = {
      kind: 'debt' as const,
      records: debts.map(refusePaid),
    };
    const { reply, account } = findRecords(input, {
      debt: debtLookup,
      account: { kind: 'account', records: accounts },
    });
    // On its own, so that a missing account and a missing installment come back together.
    const { debt } = findRecords(input, { debt: debtLookup });
    const detail = debt && (await this.debtsService.findOne(userId, debt.id));
    const { paid, question }: ReturnType<typeof chooseInstallments> = detail
      ? chooseInstallments(detail, input)
      : {};
    if (question) {
      return {
        status: 'needs_choice',
        message: `${reply?.message ?? 'Nada foi feito.'} ${question.message}`,
        choices: [...((reply?.choices as object[]) ?? []), question.choice],
      };
    }
    if (reply) return reply;

    const expected = fromCents(
      paid.reduce(
        (cents, { expectedValue }) => cents + toCents(expectedValue),
        0,
      ),
    );
    const numbers = paid.map(({ number }) => number);
    const payment = await this.debtsService.pay(
      userId,
      debt.id,
      await toDto(CreateDebtPaymentDto, {
        installmentNumbers: numbers,
        bankAccountId: account.id,
        value: input.value ?? expected,
        date: input.date ? parseDay('date', input.date) : getTodayForApi(),
      }),
    );
    const after = await this.findDebtReply(userId, debt.id);

    return {
      status: 'done',
      message: `Pagamento gravado. ${
        {
          0: 'Nenhuma parcela segue atrasada.',
          1: 'Segue 1 parcela atrasada.',
        }[after.overdue_count] ??
        `Seguem ${after.overdue_count} parcelas atrasadas.`
      }`,
      payment: {
        ref: toReference('transaction', payment.id),
        installments: numbers,
        value: payment.value,
        expected_value: expected,
        date: formatDay(payment.date),
        account: account.name,
      },
      debt: after,
    };
  }

  private async findDebts(userId: string) {
    const debts = await this.debtsService.findAllByUserId(userId);

    return debts.map((debt) => ({
      ...debt,
      detail:
        debt.status === 'PAID'
          ? 'quitada'
          : `faltam R$ ${debt.remaining.toFixed(2)} em ${
              debt.installmentsCount - debt.paidCount
            } de ${debt.installmentsCount} parcelas`,
    }));
  }

  private async findDebtReply(userId: string, debtId: string) {
    return toDebtDetailReply(await this.debtsService.findOne(userId, debtId));
  }

  private async findAccounts(userId: string) {
    return toAccountRecords(
      await this.bankAccountsService.findAllByUserId(userId),
    );
  }
}

type DebtView = Awaited<ReturnType<DebtsService['findAllByUserId']>>[number];
type DebtDetail = Awaited<ReturnType<DebtsService['findOne']>>;
type Installment = Omit<DebtDetail['installments'][number], 'payment'>;

const isOpen = ({ state }: Pick<Installment, 'state'>) =>
  state === 'OPEN' || state === 'OVERDUE';

const refusePaid = <T extends DebtView>(debt: T) => ({
  ...debt,
  unavailable:
    debt.status === 'PAID'
      ? 'já está quitada, sem parcela em aberto'
      : undefined,
});

/** The edits that would do something other than what the person asked. */
function refuseWrongEdit(input: any, { registration, entry }: DebtDetail) {
  if (input.entry_account || input.entry_value) {
    throw new BadRequestException(
      `Nada foi feito. O dinheiro que entrou não muda aqui. ${
        entry
          ? `Corrija com save_transaction, action=edit, a receita ${toReference(
              'transaction',
              entry.transactionId,
            )}.`
          : 'Esta dívida foi cadastrada sem entrada, e ela só existe ao criar.'
      }`,
    );
  }
  if (input.from_installment && !input.installment_value) {
    throw new BadRequestException(
      'Nada foi feito. from_installment diz onde começa o valor novo: envie junto installment_value.',
    );
  }
  if (
    input.next_installment &&
    input.next_installment !== registration.nextInstallment &&
    !input.next_installment_month
  ) {
    throw new BadRequestException(
      'Nada foi feito. Para mudar a próxima parcela, envie também next_installment_month, o mês em que ela vence. Sem ele, todas as outras parcelas mudariam de mês.',
    );
  }
}

/** The installment a new value starts at, among the ones the edit leaves. */
function getFirstToChange(input: any, installments: Installment[]): number {
  const open = installments.filter(isOpen);
  const first =
    input.from_installment ??
    // An overdue one was due with the value it has.
    open.find(({ state }) => state === 'OPEN')?.number;
  if (open.some(({ number }) => number === first)) return first;

  throw new BadRequestException(
    `Nada foi feito. ${
      first
        ? `A parcela ${first} não está em aberto.`
        : 'Não há parcela a vencer. Para mudar uma atrasada, diga em from_installment a partir de qual.'
    } Em aberto: ${open.map(({ number }) => number).join(', ') || 'nenhuma'}.`,
  );
}

/** The installments a payment covers, or what to ask the person. */
function chooseInstallments(
  { installments }: DebtDetail,
  { installments: numbers, value }: { installments?: number[]; value?: number },
): { paid?: Installment[]; question?: { message: string; choice: object } } {
  const open = installments.filter(isOpen);
  const ask = (problem: string) => ({
    question: {
      message: `${problem} O pagamento quita por inteiro cada parcela escolhida, mesmo que o valor pago seja diferente.`,
      choice: {
        field: 'installments',
        candidates: open.slice(0, MAX_CANDIDATES).map(toInstallmentReply),
        ...(open.length > MAX_CANDIDATES && { total: open.length }),
      },
    },
  });

  if (numbers) {
    const paid = open.filter(({ number }) => numbers.includes(number));
    if (paid.length === numbers.length) return { paid };

    const closed = numbers.filter(
      (number) => !open.some((installment) => installment.number === number),
    );
    return ask(`Não estão em aberto: parcelas ${closed.join(', ')}.`);
  }

  const [next] = open;
  if (value === undefined || toCents(value) === toCents(next.expectedValue)) {
    return { paid: [next] };
  }

  return ask(
    `R$ ${value.toFixed(2)} não é o valor da próxima parcela em aberto, a ${
      next.number
    }, de R$ ${next.expectedValue.toFixed(
      2,
    )}. Falta a pessoa dizer em installments quais parcelas ela pagou.`,
  );
}

const toDebtReply = (debt: DebtView) => ({
  ref: toReference('debt', debt.id),
  name: debt.name,
  status: debt.status,
  due_day: debt.dueDay,
  installments_count: debt.installmentsCount,
  paid_count: debt.paidCount,
  remaining_value: debt.remaining,
  ends_in: debt.endsIn,
  // Undefined keys stay out of the JSON: a debt paid off has no next one.
  next_installment: debt.nextInstallment?.number,
  next_installment_month: debt.nextInstallment?.month,
  next_due_date:
    debt.nextInstallment && formatDay(debt.nextInstallment.dueDate),
  installment_value: debt.nextInstallment?.expectedValue,
});

const toDebtDetailReply = (debt: DebtDetail) => ({
  ...toDebtReply(debt),
  overdue_count: debt.installments.filter(({ state }) => state === 'OVERDUE')
    .length,
  entry: debt.entry ? toMoneyReply(debt.entry) : undefined,
});

const toInstallmentReply = (installment: Installment) => ({
  number: installment.number,
  due_date: formatDay(installment.dueDate),
  value: installment.expectedValue,
  state: installment.state,
});

const toFieldsReply = (fields: UpdateDebtDto) => ({
  name: fields.name,
  due_day: fields.dueDay,
  installments_count: fields.installmentsCount,
  next_installment: fields.nextInstallment,
  next_installment_month: fields.nextInstallmentMonth,
});

const toMoneyReply = (transaction: DebtDetail['entry']) => ({
  ref: toReference('transaction', transaction.transactionId),
  value: transaction.value,
  date: formatDay(transaction.date),
  account: transaction.bankAccount.name,
});

/** One row per payment, the newest first: one can cover many installments. */
function toPaymentsReply({ installments }: DebtDetail) {
  const paid = installments.filter(({ payment }) => payment);
  const payments = new Map(
    paid.map(({ payment }) => [payment.transactionId, payment]),
  );

  return [...payments.values()]
    .sort(
      (a, b) =>
        b.date.getTime() - a.date.getTime() ||
        a.transactionId.localeCompare(b.transactionId),
    )
    .map((payment) => ({
      ...toMoneyReply(payment),
      installments: paid
        .filter((row) => row.payment.transactionId === payment.transactionId)
        .map(({ number }) => number),
    }));
}
