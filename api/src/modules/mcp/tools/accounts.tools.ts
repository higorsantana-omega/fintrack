import { Injectable } from '@nestjs/common';
import { fromCents, toCents } from 'src/shared/calendar';
import { BankAccountsService } from '../../bank-accounts/bank-accounts.service';
import { CreateBankAccountDto } from '../../bank-accounts/dto/create-bank-account.dto';
import { UpdateBankAccountDto } from '../../bank-accounts/dto/update-bank-account.dto';
import {
  DEFAULT_COLOR,
  actionField,
  colorField,
  isEdit,
  nameField,
  recordToEditField,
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
export class AccountsTools {
  constructor(private readonly bankAccountsService: BankAccountsService) {}

  readonly tools: Tool[] = [
    {
      name: 'list_bank_accounts',
      title: 'Ver contas e saldos',
      description:
        'As contas da pessoa com o saldo atual de cada uma e o saldo total. Use para "quanto eu tenho?" e "qual o saldo do Nubank?". Cartões de crédito não entram: veja get_cards.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
      run: (userId) => this.listAccounts(userId),
    },
    {
      name: 'save_bank_account',
      title: 'Criar ou corrigir conta',
      description: `Cria ou corrige uma conta: conta corrente, investimentos ou dinheiro físico. Ex.: "cria a conta Inter com 200 reais", "muda o nome da conta Itaú".
Não use para:
- cartão de crédito: save_card
- dinheiro que entrou ou saiu: save_transaction
O saldo de hoje não é um campo: saldo atual = saldo inicial + receitas - despesas. Se a pessoa disser "meu saldo é 1.500" e a conta já existir, não troque o saldo inicial por 1.500. Mostre o saldo atual, explique a conta e pergunte se falta lançar algo ou se ela quer ajustar o saldo inicial pela diferença.
Devolve a conta com os dois saldos.`,
      inputSchema: {
        type: 'object',
        properties: {
          action: actionField,
          record_to_edit: recordToEditField,
          name: nameField(
            'Nome da conta. Obrigatório ao criar. Ao editar, é o nome novo.',
          ),
          type: {
            type: 'string',
            enum: ['CHECKING', 'INVESTMENT', 'CASH'],
            description:
              'CHECKING é conta corrente, INVESTMENT é investimentos, CASH é dinheiro físico. Obrigatório ao criar.',
          },
          initial_balance: {
            type: 'number',
            multipleOf: 0.01,
            description:
              'Quanto havia na conta antes do primeiro lançamento no fintrack, em reais: 1500.50. Negativo se devia. Obrigatório ao criar: numa conta nova, é o saldo de hoje.',
          },
          color: colorField,
        },
        required: ['action'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: async (userId, input) =>
        isEdit(input)
          ? this.editAccount(userId, input)
          : this.createAccount(userId, input),
    },
  ];

  private async listAccounts(userId: string): Promise<ToolReply> {
    const accounts = await this.findAccounts(userId);
    const totalCents = accounts.reduce(
      (cents, { currentBalance }) => cents + toCents(currentBalance),
      0,
    );

    return {
      status: 'done',
      total_balance: fromCents(totalCents),
      accounts: accounts.map(toAccountReply),
    };
  }

  private async createAccount(userId: string, input: any): Promise<ToolReply> {
    const { reply } = findRecords(input, {}, [
      'name',
      'type',
      'initial_balance',
    ]);
    if (reply) return reply;

    const accounts = await this.findAccounts(userId);
    const ask = askIfNameExists('account', input.name, accounts);
    if (ask) return ask;

    const { id } = await this.bankAccountsService.create(
      userId,
      await toDto(CreateBankAccountDto, {
        name: input.name.trim(),
        type: input.type,
        initialBalance: input.initial_balance,
        color: input.color ?? DEFAULT_COLOR,
      }),
    );

    return {
      status: 'done',
      message: 'Conta criada.',
      account: await this.findAccountReply(userId, id),
    };
  }

  private async editAccount(userId: string, input: any): Promise<ToolReply> {
    const accounts = await this.findAccounts(userId);
    const { reply, record_to_edit: current } = findRecords(input, {
      record_to_edit: { kind: 'account', records: accounts },
    });
    if (reply) return reply;

    if (input.name) {
      const others = accounts.filter(({ id }) => id !== current.id);
      const ask = askIfNameExists('account', input.name, others);
      if (ask) return ask;
    }

    await this.bankAccountsService.update(
      userId,
      current.id,
      await toDto(UpdateBankAccountDto, {
        name: input.name?.trim() ?? current.name,
        type: input.type ?? current.type,
        initialBalance: input.initial_balance ?? current.initialBalance,
        color: input.color ?? current.color,
      }),
    );

    return {
      status: 'done',
      message: 'Conta corrigida.',
      before: toAccountReply(current),
      after: await this.findAccountReply(userId, current.id),
    };
  }

  private async findAccounts(userId: string) {
    return toAccountRecords(
      await this.bankAccountsService.findAllByUserId(userId),
    );
  }

  /** Reads the account again: a write does not return the current balance. */
  private async findAccountReply(userId: string, accountId: string) {
    const accounts = await this.findAccounts(userId);

    return toAccountReply(accounts.find(({ id }) => id === accountId));
  }
}

type AccountRecord = Awaited<
  ReturnType<BankAccountsService['findAllByUserId']>
>[number];

const toAccountReply = (account: AccountRecord) => ({
  ref: toReference('account', account.id),
  name: account.name,
  type: account.type,
  color: account.color,
  initial_balance: account.initialBalance,
  current_balance: account.currentBalance,
});
