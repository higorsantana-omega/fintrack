import { BadRequestException, NotFoundException } from '@nestjs/common';
import { TransactionType } from '@prisma/client';
import { isUUID } from 'class-validator';
import { fromCents, toCents } from 'src/shared/calendar';
import { isSameName, plain } from 'src/shared/text';
import {
  CARD_PAYMENT_CATEGORY_KEY,
  DEBT_CATEGORY_KEY,
  GOAL_CATEGORY_KEY,
  LOAN_CATEGORY_KEY,
  PRE_FINTRACK_CATEGORY_KEY,
} from '../categories/categories.constants';
import { getCategoryName } from '../categories/category-labels';
import { ToolReply } from './tool';

export const MAX_CANDIDATES = 20;

// What a reference can point to, and the tool that creates and edits it.
const KINDS = {
  account: { label: 'conta', tool: 'save_bank_account' },
  transaction: { label: 'transação', tool: 'save_transaction' },
  category: { label: 'categoria', tool: 'save_category' },
  card: { label: 'cartão', tool: 'save_card' },
  card_purchase: { label: 'compra no cartão', tool: 'save_card_purchase' },
  recurring_charge: { label: 'assinatura', tool: 'save_recurring_charge' },
  goal: { label: 'meta', tool: 'save_goal' },
  debt: { label: 'dívida', tool: 'save_debt' },
  borrower: { label: 'pessoa', tool: 'save_borrower' },
  wishlist: { label: 'lista', tool: 'save_wishlist' },
  wishlist_item: { label: 'item', tool: 'save_wishlist_item' },
  wishlist_link: { label: 'link', tool: 'save_wishlist_link' },
  wishlist_price: { label: 'preço', tool: 'save_wishlist_link' },
};

// The site hides these categories: each one belongs to the records of a tool.
const SYSTEM_CATEGORY_TOOLS: Record<TransactionType, Record<string, string>> = {
  EXPENSE: {
    [CARD_PAYMENT_CATEGORY_KEY]: 'pay_card_invoice',
    [GOAL_CATEGORY_KEY]: 'add_goal_contribution',
    [DEBT_CATEGORY_KEY]: 'pay_debt',
    [LOAN_CATEGORY_KEY]: 'add_borrower_movement',
    [PRE_FINTRACK_CATEGORY_KEY]: 'set_invoice_opening_adjustment',
  },
  INCOME: {
    [GOAL_CATEGORY_KEY]: 'archive_goal',
    [DEBT_CATEGORY_KEY]: 'save_debt',
    [LOAN_CATEGORY_KEY]: 'add_borrower_movement',
  },
};

const ACCOUNT_TYPES = {
  CHECKING: 'conta corrente',
  INVESTMENT: 'investimentos',
  CASH: 'dinheiro físico',
};

const REFERENCE = new RegExp(`^(${Object.keys(KINDS).join('|')}):(.*)$`);

export type Kind = keyof typeof KINDS;

export type NamedRecord = {
  id: string;
  name: string;
  /** The group of a subcategory. The complete name is then `group > name`. */
  group?: string;
  /** What tells it apart from a similar one: the balance, the due day, the card. */
  detail?: string;
  /** Why this action does not take the record, as in "está arquivada". */
  unavailable?: string;
};

type Lookup = {
  kind: Kind;
  /** Everything of this kind that belongs to the person calling, and to nobody else. */
  records: NamedRecord[];
  /** For an edit: a field that was not sent gives no record and no complaint. */
  optional?: boolean;
  /** The kind people mix this one up with. A similar name there asks which one it is. */
  confusedWith?: {
    kind: Kind;
    records: NamedRecord[];
    /** What to use for that kind, as in "save_card_purchase". */
    instead: string;
  };
};

type Mixable = Pick<Lookup, 'kind' | 'confusedWith'>;
type Option = { kind: Kind; record: NamedRecord };
type Answer = { record?: NamedRecord; problem?: string; candidates?: Option[] };

export const toReference = (kind: Kind, id: string) => `${kind}:${id}`;

/**
 * The id in a reference, for records that have no name of their own. Refuses a
 * missing or malformed one: Prisma drops an undefined filter, and the query
 * would reach the rows of everyone.
 */
export function parseReference(field: string, kind: Kind, value: unknown) {
  const { id, problem } = readReference(field, value, { kind });
  if (problem) throw new BadRequestException(`Nada foi feito. ${problem}`);

  return id;
}

/**
 * The record each field names, taken from the lists given. When any field is
 * missing or wrong, only `reply` comes back, about all of them at once.
 */
export function findRecords<Lookups extends Record<string, Lookup>>(
  input: Record<string, any>,
  lookups: Lookups,
  requiredFields: string[] = [],
): { reply?: ToolReply } & {
  [Field in keyof Lookups]?: Lookups[Field]['records'][number];
} {
  const found: Record<string, NamedRecord> = {};
  const problems: string[] = [];
  const choices: object[] = [];

  const missing = requiredFields.filter((field) => input[field] == null);
  if (missing.length) {
    problems.push(`Campos que faltam: ${missing.join(', ')}.`);
  }

  for (const [field, lookup] of Object.entries(lookups)) {
    if (lookup.optional && input[field] == null) continue;

    const { record, problem, candidates } = find(field, input[field], lookup);
    if (record) found[field] = record;
    else problems.push(problem);
    if (candidates) choices.push({ field, ...toCandidates(candidates) });
  }

  if (problems.length === 0) return found as any;

  return {
    reply: {
      // Without candidates there is nothing to ask the person.
      status: choices.length > 0 ? 'needs_choice' : 'refused',
      message: ['Nada foi feito.', ...problems].join(' '),
      ...(choices.length > 0 && { choices }),
    },
  } as any;
}

/**
 * Nothing when a new record can take the name, or the reply to return. For a
 * category, send only the records of the same group and type.
 */
export function askIfNameExists(
  kind: Kind,
  name: string,
  records: NamedRecord[],
): ToolReply | undefined {
  const sameName = records
    .map((record) => ({ kind, record }))
    .filter(
      (option) => isUsable(option) && isSameName(option.record.name, name),
    );
  if (sameName.length === 0) return;

  return {
    status: 'needs_choice',
    message: `Nada foi feito. Já existe registro de ${KINDS[kind].label} com esse nome. Edite o que existe ou escolha outro nome.`,
    // A reference in `name` would become the name of the new record.
    choices: [{ field: 'record_to_edit', ...toCandidates(sameName) }],
  };
}

/** The accounts of `BankAccountsService.findAllByUserId`, by name, ready for `findRecords`. */
export function toAccountRecords<
  T extends {
    id: string;
    name: string;
    type: keyof typeof ACCOUNT_TYPES;
    currentBalance: number;
  },
>(accounts: T[]) {
  return accounts
    .map((account) => {
      // The service adds up floats: 0.1 + 0.2 is not 0.3.
      const currentBalance = fromCents(toCents(account.currentBalance));

      return {
        ...account,
        currentBalance,
        detail: `${
          ACCOUNT_TYPES[account.type]
        }, saldo de R$ ${currentBalance.toFixed(2)}`,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
}

/** Cards by name, ready for `findRecords`. An archived one takes no write. */
export function toCardRecords<
  T extends {
    id: string;
    name: string;
    archivedAt: Date | null;
    cycles: { dueDay: number }[];
  },
>(cards: T[]) {
  return cards
    .map((card) => ({
      ...card,
      detail: `vence dia ${card.cycles[card.cycles.length - 1].dueDay}${
        card.archivedAt ? ', arquivado' : ''
      }`,
      unavailable: card.archivedAt ? 'está arquivado' : undefined,
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
}

/**
 * Categories under the names the site shows, in the order of the complete
 * names, ready for `findRecords`. System ones are refused with the tool that
 * writes in them, except `keptId`: the one the record being edited already has.
 */
export function toCategoryRecords<
  T extends {
    id: string;
    key: string | null;
    name: string;
    parentId: string | null;
    type: TransactionType;
  },
>(categories: T[], keptId?: string) {
  const names = new Map(
    categories.map((category) => [category.id, getCategoryName(category)]),
  );

  return categories
    .map((category) => {
      const tool =
        category.id !== keptId &&
        SYSTEM_CATEGORY_TOOLS[category.type][category.key];

      return {
        ...category,
        name: names.get(category.id),
        group: names.get(category.parentId),
        detail: category.type === 'EXPENSE' ? 'despesa' : 'receita',
        unavailable: tool
          ? `é do sistema: quem lança nela é ${tool}`
          : undefined,
      };
    })
    .sort((a, b) => getFullName(a).localeCompare(getFullName(b), 'pt-BR'));
}

function find(
  field: string,
  value: string | null | undefined,
  lookup: Lookup,
): Answer {
  const { kind, records, confusedWith } = lookup;
  const { label, tool } = KINDS[kind];
  const own = records.map((record) => ({ kind, record }));
  const other = (confusedWith?.records ?? []).map((record) => ({
    kind: confusedWith.kind,
    record,
  }));
  const usable = [...own, ...other].filter(isUsable);

  const ask = (problem: string, candidates: Option[]): Answer => ({
    problem: candidates.some((option) => option.kind !== kind)
      ? `${problem} ${redirect(confusedWith)}`
      : problem,
    candidates,
  });
  const askAmongAll = (problem: string) =>
    ask(
      own.some(isUsable)
        ? problem
        : `Não há registro de ${label} em uso no fintrack. Cadastre com ${tool}.`,
      usable,
    );

  const typed = plain(value ?? '');
  if (!typed) return askAmongAll(`Falta informar ${field} (${label}).`);

  if (REFERENCE.test(typed)) {
    const { id, problem } = readReference(field, value, lookup);
    if (problem) return { problem };

    const option = own.find(({ record }) => record.id === id);
    if (!option) {
      return askAmongAll(`Não existe ${label} com a referência "${value}".`);
    }

    return isUsable(option)
      ? { record: option.record }
      : { problem: explainUnavailable([option]) };
  }

  const getNames = ({ record }: Option) => [record.name, getFullName(record)];
  const isComplete = (option: Option) =>
    getNames(option).some((name) => isSameName(name, value));
  const hasOtherAccent = (option: Option) =>
    getNames(option).some((name) => plain(name) === typed);
  // A complete name leaves out the longer ones that contain it.
  const match = (options: Option[]) => {
    const complete = options.filter(isComplete);

    return complete.length > 0
      ? complete
      : options.filter(({ record }) =>
          plain(getFullName(record)).includes(typed),
        );
  };

  const mine = match(own.filter(isUsable));
  const theirs = match(other.filter(isUsable));
  const matches = [...mine, ...theirs];

  if (matches.length === 1 && mine.some(isComplete)) {
    return { record: mine[0].record };
  }

  const isUnavailable = (option: Option) => !isUsable(option);
  const meant = own.filter(isUnavailable).filter(isComplete);
  if (mine.length === 0 && theirs.some(isComplete)) {
    return {
      problem:
        meant.length > 0
          ? explainUnavailable(meant)
          : explainWrongKind(field, value, confusedWith.kind, lookup),
    };
  }

  if (matches.length > 0) {
    if (matches.some(isComplete)) {
      return ask(`"${value}" serve para mais de um registro.`, matches);
    }

    if (meant.length > 0 && theirs.length === 0) {
      return ask(explainUnavailable(meant), matches);
    }

    return ask(
      mine.some(hasOtherAccent)
        ? `Não existe ${label} com o nome "${value}", só com outro acento. Pergunte à pessoa se é o mesmo registro.`
        : `"${value}" não é um nome completo.`,
      matches,
    );
  }

  const unavailable = match([...own, ...other].filter(isUnavailable));
  if (unavailable.length > 0) {
    return { problem: explainUnavailable(unavailable) };
  }

  return askAmongAll(`Não existe ${label} com o nome "${value}".`);
}

function readReference(
  field: string,
  value: unknown,
  lookup: Mixable,
): { id?: string; problem?: string } {
  const [, valueKind, id] = REFERENCE.exec(plain(String(value))) ?? [];

  if (valueKind && valueKind !== lookup.kind) {
    return {
      problem: explainWrongKind(
        field,
        String(value),
        valueKind as Kind,
        lookup,
      ),
    };
  }
  if (!isUUID(id)) {
    return {
      problem: `O campo ${field} precisa de uma referência como ${lookup.kind}:<uuid>, devolvida por outra tool.`,
    };
  }

  return { id };
}

function explainWrongKind(
  field: string,
  value: string,
  valueKind: Kind,
  { kind, confusedWith }: Mixable,
) {
  const { label, tool } = KINDS[valueKind];
  const nextStep =
    confusedWith?.kind === valueKind
      ? redirect(confusedWith)
      : `A tool de ${label} é ${tool}.`;

  return `"${value}" é de ${label}, e o campo ${field} espera ${KINDS[kind].label}. ${nextStep}`;
}

function explainUnavailable(options: Option[]) {
  const reasons = options.map(
    ({ kind, record }) =>
      `"${record.name}" (${KINDS[kind].label}) ${record.unavailable}.`,
  );

  // "Dívidas" exists as an expense and as an income.
  return [...new Set(reasons)].join(' ');
}

const redirect = ({ kind, instead }: Lookup['confusedWith']) =>
  `Para ${KINDS[kind].label}, use ${instead}.`;

const isUsable = ({ record }: Option) => !record.unavailable;

/** The name that tells a subcategory apart: `group > name`. */
export const getFullName = ({
  name,
  group,
}: Pick<NamedRecord, 'name' | 'group'>) =>
  group ? `${group} > ${name}` : name;

/** Whether a text contains what the person typed, whatever the accents and case. */
export const includesText = (text: string, typed: string) =>
  plain(text).includes(plain(typed));

export const notFound = (label: string, reference: string) =>
  new NotFoundException(
    `Nada foi feito. Não existe ${label} com a referência "${reference}".`,
  );

function toCandidates(options: Option[]) {
  // Cutting the categories would hide the right one: they are about 80.
  const shown =
    options[0]?.kind === 'category'
      ? options
      : options.slice(0, MAX_CANDIDATES);

  return {
    candidates: shown.map(({ kind, record }) => ({
      ref: toReference(kind, record.id),
      name: getFullName(record),
      detail: record.detail,
    })),
    ...(shown.length < options.length && { total: options.length }),
  };
}
