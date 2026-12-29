import { BadRequestException } from '@nestjs/common';
import { MONTH_PATTERN } from 'src/pipes/ParseMonthPipe';
import {
  CategoryGroupSeed,
  EXPENSE_CATEGORY_TREE,
  INCOME_CATEGORY_TREE,
} from '../categories/categories.constants';
import { getCategoryName } from '../categories/category-labels';

/** What the server uses when the person asks for no color. */
export const DEFAULT_COLOR = '#868E96';

// Fields of the save_* tools ---------------------------------------------------

export const actionField = {
  type: 'string',
  enum: ['create', 'edit'],
  description:
    'create grava um registro novo. edit corrige um que já existe. Correção do que acabou de ser lançado ("na verdade foi 54") é edit.',
};

/** For the records that have a name. */
export const recordToEditField = {
  type: 'string',
  description:
    'Qual registro corrigir: a referência devolvida por outra tool, ou o nome atual. Só com action=edit.',
};

export const nameField = (description: string) => ({
  type: 'string',
  pattern: '\\S',
  description,
});

/** Money above zero. */
export const amountField = (description: string) => ({
  type: 'number',
  exclusiveMinimum: 0,
  multipleOf: 0.01,
  description,
});

export const dayField = (description: string) => ({
  type: 'string',
  pattern: '^\\d{4}-\\d{2}-\\d{2}$',
  description,
});

export const dayOfMonthField = (description: string) => ({
  type: 'integer',
  minimum: 1,
  maximum: 31,
  description,
});

export const monthField = (description: string) => ({
  type: 'string',
  pattern: MONTH_PATTERN.source,
  description,
});

export const colorField = {
  type: 'string',
  // The palette of the site, which shows any other color as gray.
  enum: [
    DEFAULT_COLOR,
    '#FA5252',
    '#E64980',
    '#BE4BDB',
    '#7950F2',
    '#4C6EF5',
    '#228BE6',
    '#15AABF',
    '#12B886',
    '#40C057',
    '#82C91E',
    '#FAB005',
    '#FD7E14',
    '#212529',
  ],
  description: 'Cor no site. Envie só se a pessoa pedir uma cor.',
};

/** Whether a save_* call is an edit. Refuses it when `action` and `record_to_edit` disagree. */
export function isEdit({
  action,
  record_to_edit,
  ...fields
}: Record<string, any>) {
  if (action === 'create') {
    if (record_to_edit === undefined) return false;

    throw new BadRequestException(
      'Nada foi feito. create grava um registro novo e não aceita record_to_edit. Para corrigir um que existe, use action=edit.',
    );
  }
  if (!record_to_edit?.trim()) {
    throw new BadRequestException(
      'Nada foi feito. Com action=edit, diga em record_to_edit qual registro corrigir.',
    );
  }
  if (Object.keys(fields).length === 0) {
    throw new BadRequestException(
      'Nada foi feito. Não há nada para mudar: envie os campos com os valores novos.',
    );
  }

  return true;
}

// Categories -------------------------------------------------------------------

// No parentheses: a model copies "Alimentação (Supermercado)" as if it were a name.
const describeTree = (tree: CategoryGroupSeed[]) =>
  tree
    .map(({ subcategories, ...group }) =>
      [getCategoryName(group), subcategories.map(getCategoryName).join(', ')]
        .filter(Boolean)
        .join(': '),
    )
    .join('; ');

/** The default categories, for the description of a field that takes one. */
export const EXPENSE_CATEGORY_NAMES = describeTree(EXPENSE_CATEGORY_TREE);
export const INCOME_CATEGORY_NAMES = describeTree(INCOME_CATEGORY_TREE);

// Fields of the reads ----------------------------------------------------------

/** Read them with `readPeriod`. */
export const periodFields = {
  from: dayField(
    'Primeiro dia, YYYY-MM-DD. Envie junto com to, ou nenhum dos dois para o mês atual.',
  ),
  to: dayField('Último dia, YYYY-MM-DD, também incluído.'),
};

export const expenseCategoryField = (rule: string) =>
  nameField(
    `Categoria de despesa, pela referência ou só pelo nome: Roupas. ${rule} Escolha a que mais combina, de preferência uma subcategoria. Estas são as padrão, em grupo: subcategorias. ${EXPENSE_CATEGORY_NAMES}. As que a pessoa criou também valem.`,
  );

/** Read them with `takePage`. */
export const pageFields = {
  limit: {
    type: 'integer',
    minimum: 1,
    maximum: 200,
    description:
      'Quantos itens devolver, até 200. Sem ele, 50. Os totais sempre cobrem o período inteiro.',
  },
  offset: {
    type: 'integer',
    minimum: 0,
    description:
      'Quantos itens pular, para continuar uma lista cortada: use o next_offset da resposta.',
  },
};

export function takePage<Item>(
  items: Item[],
  { limit = 50, offset = 0 }: { limit?: number; offset?: number },
) {
  const end = offset + limit;

  return {
    total_items: items.length,
    items: items.slice(offset, end),
    ...(end < items.length && { next_offset: end }),
  };
}
