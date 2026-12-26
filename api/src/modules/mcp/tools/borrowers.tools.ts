import { BadRequestException, Injectable } from '@nestjs/common';
import { Transaction } from '@prisma/client';
import { fromCents, toCents } from 'src/shared/calendar';
import { BankAccountsService } from '../../bank-accounts/bank-accounts.service';
import { BorrowersService } from '../../debts/borrowers.service';
import {
  BorrowerMovementKind,
  CreateBorrowerMovementDto,
} from '../../debts/dto/create-borrower-movement.dto';
import { CreateBorrowerDto } from '../../debts/dto/create-borrower.dto';
import { UpdateBorrowerDto } from '../../debts/dto/update-borrower.dto';
import { formatDay, getTodayForApi, parseDay } from '../days';
import {
  actionField,
  amountField,
  dayField,
  isEdit,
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

@Injectable()
export class BorrowersTools {
  constructor(
    private readonly borrowersService: BorrowersService,
    private readonly bankAccountsService: BankAccountsService,
  ) {}

  readonly tools: Tool[] = [
    {
      name: 'get_borrowers',
      title: 'Ver quem me deve',
      description: `Quem deve dinheiro à pessoa e quanto, ou uma pessoa só, com os empréstimos e as devoluções. Use para "quem me deve?" e "quanto o João me deve?".
Não use para o que a própria pessoa deve ("quanto eu devo?", "quanto eu devo pro João?"): get_debts.
owes é quanto falta devolver. overpaid aparece quando devolveram mais do que deviam.`,
      inputSchema: {
        type: 'object',
        properties: {
          borrower: nameField(
            'Só esta pessoa, pelo nome ou pela referência. Omita para todas.',
          ),
          ...pageFields,
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
      run: (userId, input) => this.getBorrowers(userId, input),
    },
    {
      name: 'save_borrower',
      title: 'Cadastrar ou corrigir quem me deve',
      description: `Cadastra ou corrige alguém para quem a pessoa empresta dinheiro. Não move dinheiro de nenhuma conta. Ex.: "cadastra o João", "o João já me devia 200 antes".
Não use para:
- registrar o empréstimo ou a devolução: add_borrower_movement
- alguém a quem a pessoa deve ("peguei 500 emprestado com o João"): save_debt`,
      inputSchema: {
        type: 'object',
        properties: {
          action: actionField,
          record_to_edit: recordToEditField,
          name: nameField(
            'Nome da pessoa. Obrigatório ao criar. Ao editar, é o nome novo.',
          ),
          opening_balance: {
            type: 'number',
            minimum: 0,
            multipleOf: 0.01,
            description:
              'Só o que ela já devia antes de a pessoa usar o fintrack, em reais. Omita se não devia nada. Um empréstimo de agora não entra aqui: use add_borrower_movement depois de cadastrar.',
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: async (userId, input) =>
        isEdit(input)
          ? this.editBorrower(userId, input)
          : this.createBorrower(userId, input),
    },
    {
      name: 'add_borrower_movement',
      title: 'Registrar empréstimo ou devolução',
      description: `Registra dinheiro entre a pessoa e alguém que deve a ela.
- LEND, ela emprestou, e o dinheiro sai da conta: "emprestei 100 pro João", "paguei o almoço do João e ele me deve 30".
- RETURN, devolveram a ela, e o dinheiro entra na conta: "o João me devolveu 50", "a Bia me pagou o que devia".
Não use quando quem deve é a própria pessoa: "peguei 500 emprestado com o João" é save_debt, e "devolvi 100 pro João" é pay_debt.
Uma devolução acima do que a pessoa deve é recusada, com o máximo aceito.
Se quem recebeu o empréstimo não está cadastrado, nada é gravado. Confirme o nome com a pessoa, cadastre com save_borrower e chame de novo. Se ela não disse a conta, pergunte. Conte quanto ficou devendo.`,
      inputSchema: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            enum: Object.values(BorrowerMovementKind),
            description:
              'Obrigatório. LEND se a pessoa emprestou, RETURN se devolveram a ela.',
          },
          borrower: nameField(
            'Obrigatório. Quem recebeu ou devolveu o dinheiro, pelo nome ou pela referência.',
          ),
          value: amountField('Obrigatório. Quanto, em reais: 100.00.'),
          account: nameField(
            'Obrigatória. A conta de onde o dinheiro saiu, ou onde ele entrou, pelo nome ou pela referência.',
          ),
          date: dayField('O dia, YYYY-MM-DD. Omita para hoje.'),
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: (userId, input) => this.addMovement(userId, input),
    },
  ];

  private async getBorrowers(userId: string, input: any): Promise<ToolReply> {
    const borrowers = await this.findBorrowers(userId);
    const { reply, borrower } = findRecords(input, {
      borrower: { kind: 'borrower', records: borrowers, optional: true },
    });
    if (reply) return reply;

    if (!borrower) {
      return {
        status: 'done',
        total_owed_to_user: fromCents(
          borrowers.reduce(
            (cents, { maxReturn }) => cents + toCents(maxReturn),
            0,
          ),
        ),
        ...takePage(borrowers.map(toBorrowerReply), input),
      };
    }

    const detail = await this.borrowersService.findOne(userId, borrower.id);

    return {
      status: 'done',
      borrower: {
        ...toBorrowerDetailReply(detail),
        movements: takePage(detail.movements.map(toMovementReply), input),
      },
    };
  }

  private async createBorrower(userId: string, input: any): Promise<ToolReply> {
    const { reply } = findRecords(input, {}, ['name']);
    if (reply) return reply;

    const ask = askIfNameExists(
      'borrower',
      input.name,
      await this.findBorrowers(userId),
    );
    if (ask) return ask;

    const { id } = await this.borrowersService.create(
      userId,
      await toDto(CreateBorrowerDto, {
        name: input.name.trim(),
        openingBalance: input.opening_balance,
      }),
    );

    return {
      status: 'done',
      message: 'Pessoa cadastrada.',
      borrower: toBorrowerDetailReply(
        await this.borrowersService.findOne(userId, id),
      ),
    };
  }

  private async editBorrower(userId: string, input: any): Promise<ToolReply> {
    const borrowers = await this.findBorrowers(userId);
    const { reply, record_to_edit: record } = findRecords(input, {
      record_to_edit: { kind: 'borrower', records: borrowers },
    });
    if (reply) return reply;

    if (input.name) {
      const others = borrowers.filter(({ id }) => id !== record.id);
      const ask = askIfNameExists('borrower', input.name, others);
      if (ask) return ask;
    }

    const before = await this.borrowersService.findOne(userId, record.id);
    await this.borrowersService.update(
      userId,
      record.id,
      await toDto(UpdateBorrowerDto, {
        name: input.name?.trim() ?? before.name,
        openingBalance: input.opening_balance ?? before.openingBalance,
      }),
    );

    return {
      status: 'done',
      message: 'Pessoa corrigida.',
      before: toBorrowerDetailReply(before),
      after: toBorrowerDetailReply(
        await this.borrowersService.findOne(userId, record.id),
      ),
    };
  }

  private async addMovement(userId: string, input: any): Promise<ToolReply> {
    const [borrowers, accounts] = await Promise.all([
      this.findBorrowers(userId),
      this.bankAccountsService.findAllByUserId(userId),
    ]);
    const { reply, borrower, account } = findRecords(
      input,
      {
        borrower: { kind: 'borrower', records: borrowers },
        account: { kind: 'account', records: toAccountRecords(accounts) },
      },
      ['kind', 'value'],
    );
    if (reply) return reply;

    // The service refuses it too, but without telling what to do.
    if (
      input.kind === BorrowerMovementKind.RETURN &&
      toCents(input.value) > toCents(borrower.maxReturn)
    ) {
      throw new BadRequestException(
        `Nada foi feito. "${borrower.name}" ${borrower.detail}, e uma devolução não pode passar disso. O que ela já devia antes do fintrack fica em opening_balance, com save_borrower, e só quem emprestou sabe quanto era.`,
      );
    }

    const movement = await this.borrowersService.createMovement(
      userId,
      borrower.id,
      await toDto(CreateBorrowerMovementDto, {
        kind: input.kind,
        bankAccountId: account.id,
        value: input.value,
        date: input.date ? parseDay('date', input.date) : getTodayForApi(),
      }),
    );

    return {
      status: 'done',
      message:
        input.kind === BorrowerMovementKind.RETURN
          ? 'Devolução gravada. O dinheiro entrou na conta.'
          : 'Empréstimo gravado. O dinheiro saiu da conta.',
      movement: toMovementReply({ ...movement, bankAccount: account }),
      borrower: toBorrowerDetailReply(
        await this.borrowersService.findOne(userId, borrower.id),
      ),
    };
  }

  async findBorrowers(userId: string) {
    const borrowers = await this.borrowersService.findAllByUserId(userId);

    return borrowers.map((borrower) => ({
      ...borrower,
      detail:
        borrower.maxReturn > 0
          ? `deve R$ ${borrower.maxReturn.toFixed(2)}`
          : 'não deve nada',
    }));
  }
}

type BorrowerView = Awaited<
  ReturnType<BorrowersService['findAllByUserId']>
>[number];

const toBorrowerReply = (borrower: BorrowerView) => ({
  ref: toReference('borrower', borrower.id),
  name: borrower.name,
  owes: borrower.maxReturn,
  overpaid: borrower.overpaid || undefined,
});

export const toBorrowerDetailReply = (
  borrower: Awaited<ReturnType<BorrowersService['findOne']>>,
) => ({
  ...toBorrowerReply(borrower),
  opening_balance: borrower.openingBalance,
});

const toMovementReply = ({
  id,
  type,
  value,
  date,
  bankAccount,
}: Pick<Transaction, 'id' | 'type' | 'value' | 'date'> & {
  bankAccount: { name: string };
}) => ({
  ref: toReference('transaction', id),
  // The site stores a loan as an expense and a return as an income.
  kind:
    type === 'INCOME' ? BorrowerMovementKind.RETURN : BorrowerMovementKind.LEND,
  value,
  date: formatDay(date),
  account: bankAccount.name,
});
