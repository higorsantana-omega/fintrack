import { BadRequestException, Injectable } from '@nestjs/common';
import { Category } from '@prisma/client';
import { CategoriesRepository } from 'src/database/repositories/categories.repositories';
import { MONTH_PATTERN } from 'src/pipes/ParseMonthPipe';
import {
  formatMonthKey,
  getMonthKey,
  getMonthStart,
  getToday,
  parseMonthKey,
} from 'src/shared/calendar';
import { CategoriesService } from '../../categories/categories.service';
import {
  DEBT_CATEGORY_KEY,
  SYSTEM_CATEGORY_KEYS,
} from '../../categories/categories.constants';
import { CategoryBudgetDto } from '../../categories/dto/category-budget.dto';
import { CreateCategoryDto } from '../../categories/dto/create-category.dto';
import { CATEGORY_ICON_PATTERN } from '../../categories/dto/patterns';
import { UpdateCategoryDto } from '../../categories/dto/update-category.dto';
import { formatDay, readPeriod } from '../days';
import {
  DEFAULT_COLOR,
  actionField,
  amountField,
  colorField,
  isEdit,
  nameField,
  pageFields,
  periodFields,
  recordToEditField,
  takePage,
} from '../fields';
import {
  askIfNameExists,
  findRecords,
  getFullName,
  toCategoryRecords,
  toReference,
} from '../names';
import { toDto } from '../to-dto';
import { Tool, ToolReply } from '../tool';

const DEFAULT_ICON = 'ellipsis';

const typeField = (description: string) => ({
  type: 'string',
  enum: ['EXPENSE', 'INCOME'],
  description,
});

const monthField = (description: string) => ({
  type: 'string',
  pattern: MONTH_PATTERN.source,
  description,
});

@Injectable()
export class CategoriesTools {
  constructor(
    private readonly categoriesService: CategoriesService,
    private readonly categoriesRepository: CategoriesRepository,
  ) {}

  readonly tools: Tool[] = [
    {
      name: 'list_categories',
      title: 'Ver categorias',
      description:
        'Os grupos de categorias de despesa e de receita, cada um com suas subcategorias. Só as que a pessoa criou têm ref, porque as outras são padrão e não mudam. Para lançar um gasto não é preciso chamar antes: as categorias padrão já estão na descrição do campo category.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
      run: (userId) => this.listCategories(userId),
    },
    {
      name: 'save_category',
      title: 'Criar ou corrigir categoria',
      description: `Cria ou corrige um grupo de categorias, ou uma subcategoria dentro de um grupo. Ex.: "cria a categoria Feira dentro de Alimentação", "muda o nome de Feira para Sacolão".
Só as categorias que a pessoa criou podem mudar. O tipo e o grupo nunca mudam depois de criados.
Não use para o limite de gasto (set_category_budget), nem para trocar a categoria de um lançamento (save_transaction ou save_card_purchase).`,
      inputSchema: {
        type: 'object',
        properties: {
          action: actionField,
          record_to_edit: recordToEditField,
          name: {
            ...nameField(
              'Nome da categoria, até 60 letras. Obrigatório ao criar. Ao editar, é o nome novo.',
            ),
            maxLength: 60,
          },
          parent: nameField(
            'O grupo onde a subcategoria fica, pelo nome ou pela referência. Omita para criar um grupo. Só ao criar.',
          ),
          type: typeField(
            'EXPENSE é despesa, INCOME é receita. Obrigatório para criar um grupo. A subcategoria segue o grupo. Só ao criar.',
          ),
          icon: {
            type: 'string',
            pattern: CATEGORY_ICON_PATTERN.source,
            description:
              'Ícone de um grupo, pelo nome no lucide.dev: shopping-bag. Envie só se a pessoa pedir um ícone.',
          },
          color: {
            ...colorField,
            description:
              'Cor de um grupo no site. Envie só se a pessoa pedir uma cor.',
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: async (userId, input) =>
        isEdit(input)
          ? this.editCategory(userId, input)
          : this.createCategory(userId, input),
    },
    {
      name: 'set_category_budget',
      title: 'Definir limite de gasto',
      description: `Define quanto a pessoa quer gastar no máximo em uma categoria: todo mês, ou só em um mês. Ex.: "quero gastar até 600 com alimentação", "muda o limite de lazer pra 400 só em janeiro".
O limite de um mês só existe em uma categoria que já tem limite geral, e vale no lugar dele. Mudar o limite geral não muda os meses que têm limite próprio.
Não use para guardar dinheiro (save_goal), nem para o limite de um cartão (save_card).`,
      inputSchema: {
        type: 'object',
        properties: {
          category: nameField(
            'Categoria de despesa, grupo ou subcategoria, pelo nome ou pela referência. O limite de um grupo conta as subcategorias dele.',
          ),
          amount: amountField(
            'O limite em reais, positivo, com ponto: 600.00.',
          ),
          month: monthField(
            'YYYY-MM, para um limite que vale só nesse mês. Omita para o limite geral, de todos os meses.',
          ),
        },
        required: ['category', 'amount'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: (userId, input) => this.setBudget(userId, input),
    },
    {
      name: 'get_category_summary',
      title: 'Ver limites do mês',
      description:
        'Os limites de gasto por categoria em um mês e quanto resta de cada um. Use para "quanto ainda posso gastar em lazer?" e "estourei o limite?". Conta o cartão pelo mês da fatura, parcela por parcela, então o total é diferente do de get_spending. Para "quanto gastei", use get_spending.',
      inputSchema: {
        type: 'object',
        properties: {
          month: monthField('YYYY-MM. Omita para o mês atual.'),
          type: typeField(
            'Omita para despesas. INCOME traz as receitas por categoria, que não têm limite.',
          ),
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
      run: (userId, input) => this.getSummary(userId, input),
    },
    {
      name: 'get_spending',
      title: 'Ver quanto gastei',
      description: `Quanto a pessoa gastou entre dois dias, no total, por categoria e item por item. Use para toda pergunta "quanto gastei": na semana, no mês, em uma categoria. A semana começa no domingo: "na semana" vai do último domingo até hoje. Sem from e to, vale o mês atual.
Soma as despesas das contas e as compras no cartão pelo dia da compra. A compra parcelada entra pelo valor total, e o estorno no cartão abate. Não conta pagamento de fatura, aporte em meta nem empréstimo a pessoas.
Não use para "quanto entrou" (list_transactions), nem para "quanto ainda posso gastar" (get_category_summary).
O total de um grupo já inclui as subcategorias dele. Conte à pessoa o período usado.`,
      inputSchema: {
        type: 'object',
        properties: { ...periodFields, ...pageFields },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
      run: (userId, input) => this.getSpending(userId, input),
    },
  ];

  private async listCategories(userId: string): Promise<ToolReply> {
    const categories = (await this.findCategories(userId)).filter(
      ({ unavailable }) => !unavailable,
    );
    const toRow = ({ id, key, name }: (typeof categories)[number]) => ({
      ref: key ? undefined : toReference('category', id),
      name,
      note:
        key === DEBT_CATEGORY_KEY
          ? 'Só aceita limite de gasto. Quem lança nela é pay_debt.'
          : undefined,
    });
    const getGroups = (type: Category['type']) =>
      categories
        .filter((group) => group.type === type && !group.parentId)
        .map((group) => ({
          ...toRow(group),
          subcategories: categories
            .filter(({ parentId }) => parentId === group.id)
            .map(toRow),
        }));

    return {
      status: 'done',
      expense_categories: getGroups('EXPENSE'),
      income_categories: getGroups('INCOME'),
    };
  }

  private async createCategory(userId: string, input: any): Promise<ToolReply> {
    const categories = await this.findCategories(userId);
    const { reply, parent } = findRecords(
      input,
      {
        parent: {
          kind: 'category',
          records: categories
            .filter(
              ({ parentId, type }) =>
                !parentId && (!input.type || type === input.type),
            )
            .map((category) => ({
              ...category,
              unavailable:
                SYSTEM_CATEGORY_KEYS.includes(category.key) &&
                'é do sistema e não aceita subcategorias',
            })),
          optional: true,
        },
      },
      input.parent ? ['name'] : ['name', 'type'],
    );
    if (reply) return reply;
    if (parent) refuseStyle(input);

    const type = parent?.type ?? input.type;
    const ask = askIfNameExists(
      'category',
      input.name,
      getSiblings(categories, { type, parentId: parent?.id ?? null }),
    );
    if (ask) return ask;

    const name = input.name.trim();
    const { id } = await this.categoriesService.create(
      userId,
      await toDto(
        CreateCategoryDto,
        parent
          ? { name, parentId: parent.id }
          : {
              name,
              type,
              icon: input.icon ?? DEFAULT_ICON,
              color: input.color ?? DEFAULT_COLOR,
            },
      ),
    );

    return {
      status: 'done',
      message: 'Categoria criada.',
      category: await this.findCategoryReply(userId, id),
    };
  }

  private async editCategory(userId: string, input: any): Promise<ToolReply> {
    if (input.type || input.parent) {
      throw new BadRequestException(
        'Nada foi feito. O tipo e o grupo de uma categoria não mudam. O caminho é criar outra categoria.',
      );
    }

    const categories = await this.findCategories(userId);
    const { reply, record_to_edit: current } = findRecords(input, {
      record_to_edit: {
        kind: 'category',
        records: categories.map((category) => ({
          ...category,
          unavailable:
            category.key && 'é uma categoria padrão do fintrack, que não muda',
        })),
      },
    });
    if (reply) return reply;
    if (current.parentId) refuseStyle(input);

    if (input.name) {
      const siblings = getSiblings(categories, current).filter(
        ({ id }) => id !== current.id,
      );
      const ask = askIfNameExists('category', input.name, siblings);
      if (ask) return ask;
    }

    await this.categoriesService.update(
      userId,
      current.id,
      await toDto(UpdateCategoryDto, {
        name: input.name?.trim() ?? current.name,
        icon: input.icon,
        color: input.color,
      }),
    );

    return {
      status: 'done',
      message: 'Categoria corrigida.',
      before: toCategoryReply(current),
      after: await this.findCategoryReply(userId, current.id),
    };
  }

  private async setBudget(userId: string, input: any): Promise<ToolReply> {
    const categories = await this.findCategories(userId);
    const { reply, category } = findRecords(input, {
      category: {
        kind: 'category',
        records: categories.filter(({ type }) => type === 'EXPENSE'),
      },
    });
    if (reply) return reply;

    const { amount } = await toDto(CategoryBudgetDto, { amount: input.amount });
    const month: string | null = input.month ?? null;
    const budgets = await this.categoriesRepository.findBudgets(
      userId,
      getMonthStart(parseMonthKey(month ?? getCurrentMonth())),
    );
    const budget = budgets.find(({ categoryId }) => categoryId === category.id);
    const name = getFullName(category);

    if (month) {
      if (!budget) {
        throw new BadRequestException(
          `Nada foi feito. ${name} não tem limite geral, e o limite de um mês só existe sobre ele. Defina antes o limite geral, sem month.`,
        );
      }
      await this.categoriesService.setMonthBudget(
        userId,
        category.id,
        month,
        amount,
      );
    } else {
      await this.categoriesService.setBudget(userId, category.id, amount);
    }

    const before = month ? budget.months[0] : budget;

    return {
      status: 'done',
      message: 'Limite gravado.',
      before: { category: name, month, amount: before?.amount ?? null },
      after: { category: name, month, amount },
    };
  }

  private async getSummary(userId: string, input: any): Promise<ToolReply> {
    const { month = getCurrentMonth(), type = 'EXPENSE' } = input;
    const [summary, categories] = await Promise.all([
      this.categoriesService.getSummary(userId, month, type),
      this.findCategories(userId),
    ]);

    return {
      status: 'done',
      month,
      type,
      rule: 'As contas entram pelo mês do lançamento, e o cartão pelo mês da fatura, com as parcelas e as assinaturas previstas dela.',
      total: summary.net,
      remaining_in_limits: summary.balance,
      categories: toCategoryTotals(
        summary.categories,
        summary.noCategory.total,
        categories,
      ),
    };
  }

  private async getSpending(userId: string, input: any): Promise<ToolReply> {
    const { from, to, period } = readPeriod(input);
    const [spending, categories] = await Promise.all([
      this.categoriesService.getSpending(userId, from, to),
      this.findCategories(userId),
    ]);
    const expenseCategories = categories.filter(
      ({ type }) => type === 'EXPENSE',
    );

    return {
      status: 'done',
      period,
      rule: 'Entram as despesas das contas pelo dia da despesa e as compras no cartão pelo dia da compra, a parcelada pelo valor total. Estorno no cartão abate. Ficam fora pagamento de fatura, aporte em meta, empréstimo a pessoas, "Compras antes do fintrack" e assinaturas que ainda vão ser cobradas.',
      total: spending.total,
      categories: toCategoryTotals(
        spending.categories,
        spending.noCategory,
        expenseCategories,
      ),
      ...takePage(
        spending.items.map((item) => {
          const isCard = item.source.type === 'CARD';
          const category = expenseCategories.find(
            ({ id }) => id === item.categoryId,
          );

          return {
            ref: toReference(isCard ? 'card_purchase' : 'transaction', item.id),
            date: formatDay(item.date),
            description: item.description,
            value: item.value,
            [isCard ? 'card' : 'account']: item.source.name,
            installments_count:
              item.installmentsCount > 1 ? item.installmentsCount : undefined,
            category: category ? getFullName(category) : null,
          };
        }),
        input,
      ),
    };
  }

  /** "Dívidas" stays available: it is the only system category that takes a limit. */
  private async findCategories(userId: string) {
    const categories = await this.categoriesService.findAllByUserId(userId);
    const debts = categories.find(
      ({ key, type }) => key === DEBT_CATEGORY_KEY && type === 'EXPENSE',
    );

    return toCategoryRecords(categories, debts?.id);
  }

  private async findCategoryReply(userId: string, categoryId: string) {
    const categories = await this.findCategories(userId);

    return toCategoryReply(categories.find(({ id }) => id === categoryId));
  }
}

type CategoryRecord = Category & { group?: string };

type CategoryTotal = {
  id: string;
  parentId: string | null;
  total: number;
  budget?: {
    limit: number;
    isAdjusted: boolean;
    remaining: number;
    status: string;
  } | null;
};

const getCurrentMonth = () => formatMonthKey(getMonthKey(getToday()));

function refuseStyle({ icon, color }: { icon?: string; color?: string }) {
  if (icon || color) {
    throw new BadRequestException(
      'Nada foi feito. Uma subcategoria usa o ícone e a cor do grupo dela.',
    );
  }
}

/** The names a new category cannot repeat, system ones included, as on the site. */
const getSiblings = (
  categories: CategoryRecord[],
  { type, parentId }: { type: Category['type']; parentId: string | null },
) =>
  categories
    .filter(
      (category) => category.type === type && category.parentId === parentId,
    )
    .map((category) => ({ ...category, unavailable: undefined }));

const toCategoryReply = (category: CategoryRecord) => ({
  ref: toReference('category', category.id),
  name: category.name,
  type: category.type,
  ...(category.group
    ? { parent: category.group }
    : { icon: category.icon, color: category.color }),
});

/**
 * The categories with a total or a limit, the biggest first. Subcategories go
 * inside the group, whose total already has them, so that nobody adds both.
 */
function toCategoryTotals(
  rows: CategoryTotal[],
  noCategory: number,
  categories: CategoryRecord[],
) {
  const names = new Map(categories.map(({ id, name }) => [id, name]));
  const getLevel = (level: string | null): object[] =>
    rows
      .filter(({ parentId }) => parentId === level)
      .sort(
        (a, b) =>
          b.total - a.total ||
          names.get(a.id).localeCompare(names.get(b.id), 'pt-BR'),
      )
      .flatMap(({ id, total, budget }) => {
        const subcategories = getLevel(id);
        if (!total && !budget && subcategories.length === 0) return [];

        return [
          {
            category: names.get(id),
            total,
            ...(budget && {
              limit: budget.limit,
              limit_only_for_this_month: budget.isAdjusted,
              remaining: budget.remaining,
              limit_status: budget.status,
            }),
            ...(subcategories.length > 0 && { subcategories }),
          },
        ];
      });

  return [
    ...getLevel(null),
    ...(noCategory ? [{ category: 'Sem categoria', total: noCategory }] : []),
  ];
}
