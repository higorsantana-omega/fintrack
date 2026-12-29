import { BadRequestException, Injectable } from '@nestjs/common';
import {
  formatMonthKey,
  getMonthKey,
  getToday,
  parseMonthKey,
} from 'src/shared/calendar';
import { getInvoiceMonth } from '../../cards/card-calculations';
import { CardEntriesService } from '../../cards/card-entries.service';
import {
  CreateCardPurchaseDto,
  MAX_INSTALLMENTS,
} from '../../cards/dto/create-card-purchase.dto';
import { UpdateCardPurchaseDto } from '../../cards/dto/update-card-purchase.dto';
import { askConfirmation, confirmationCodeField } from '../confirmation';
import { formatDay, getTodayForApi, parseDay } from '../days';
import {
  actionField,
  amountField,
  dayField,
  expenseCategoryField,
  isEdit,
  monthField,
  nameField,
} from '../fields';
import { findRecords, notFound, parseReference } from '../names';
import { toDto } from '../to-dto';
import { Tool, ToolReply } from '../tool';
import {
  findPurchaseOwner,
  getNumberMonth,
  getTotalValue,
  planNewPurchase,
  reachesClosedInvoice,
  refuseMixedFields,
} from './card-purchase-rules';
import { CardsTools } from './cards.tools';
import {
  getInstallmentValue,
  toChangedInvoiceReplies,
  toPurchaseReply,
} from './cards-replies';

@Injectable()
export class CardPurchasesTools {
  constructor(
    private readonly cardsTools: CardsTools,
    private readonly cardEntriesService: CardEntriesService,
  ) {}

  readonly tools: Tool[] = [
    {
      name: 'save_card_purchase',
      title: 'Lançar ou corrigir compra no cartão',
      description: `Lança ou corrige uma compra no cartão de crédito, à vista ou parcelada, ou um estorno. Ex.: "comprei um tênis de 300 em 3x no Nubank", "10x de 89,90 no Inter", "já paguei 3 de 10 do celular".
Não use para:
- assinatura que se repete todo mês: save_recurring_charge
- pagar a fatura: pay_card_invoice
- débito, Pix ou dinheiro: save_transaction
- comprar um item da lista de desejos: purchase_wishlist_item
Para corrigir, use action=edit com a referência. Só mudam os campos enviados, e a correção vale para a compra inteira, nunca para uma parcela só. Se ela mexer em fatura fechada ou paga, volta uma prévia e nada muda até a pessoa confirmar.
O cartão, o tipo e ser à vista ou parcelada nunca mudam: a tool recusa e devolve em record_again os campos para gravar de novo. Grave a certa primeiro e só depois exclua a errada, com delete_record. Sem record_again, não faça isso: siga a mensagem.
Se a pessoa não disse o cartão, pergunte. Conte a ela o que foi gravado: o cartão, a categoria, o valor da parcela e o total.`,
      inputSchema: {
        type: 'object',
        properties: {
          action: actionField,
          record_to_edit: {
            type: 'string',
            description:
              'Qual compra corrigir: só a referência, como card_purchase:<uuid>, devolvida ao gravar, por get_cards ou por get_spending. Só com action=edit.',
          },
          kind: {
            type: 'string',
            enum: ['PURCHASE', 'REFUND'],
            description:
              'PURCHASE é compra, REFUND é estorno, dinheiro que voltou para o cartão. Obrigatório ao criar.',
          },
          card: nameField(
            'Cartão, pelo nome ou pela referência. Obrigatório ao criar. Se o nome servir para mais de um registro, nada é gravado e voltam os candidatos: pergunte qual, a menos que a pessoa já tenha dito "conta" ou "cartão".',
          ),
          description: nameField(
            'O que foi, em poucas palavras: Tênis. Obrigatório ao criar. Ao editar, é o texto novo.',
          ),
          total_value: amountField(
            'Valor total em reais, positivo, com ponto: "300 em 3x" é 300.00. Envie este ou installment_value, nunca os dois.',
          ),
          installment_value: amountField(
            'Valor de cada parcela, quando a pessoa disse o da parcela: "10x de 89,90" é 89.90. Junto com installments_count.',
          ),
          installments_count: {
            type: 'integer',
            minimum: 1,
            maximum: MAX_INSTALLMENTS,
            description: `Em quantas parcelas, até ${MAX_INSTALLMENTS}. 1 é à vista, e ao criar também pode omitir.`,
          },
          current_installment: {
            type: 'integer',
            minimum: 1,
            description:
              'Só para uma compra que já estava sendo paga antes de entrar no fintrack: o número da próxima parcela a pagar. "Já paguei 3 de 10" é 4. Pede installment_value, installments_count e o dia original em date.',
          },
          invoice_month: monthField(
            'Só junto com current_installment: a fatura em que essa parcela cai, YYYY-MM do vencimento. Omita para a fatura aberta. Também aceita a última fechada.',
          ),
          category: {
            ...expenseCategoryField(
              'Obrigatória ao criar uma compra, opcional em um estorno. null tira a de um estorno.',
            ),
            type: ['string', 'null'],
          },
          date: dayField(
            'O dia da compra, YYYY-MM-DD, que decide a fatura. Omita para hoje ao criar.',
          ),
          confirmation_code: confirmationCodeField,
        },
        required: ['action'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: async (userId, input) =>
        isEdit(input)
          ? this.editPurchase(userId, input)
          : this.createPurchase(userId, input),
    },
  ];

  private async createPurchase(userId: string, input: any): Promise<ToolReply> {
    const isRefund = input.kind === 'REFUND';
    const isInProgress = input.current_installment !== undefined;
    const count = input.installments_count;
    refuseMixedFields(input, { isRefund, isInProgress, count });

    const [cards, accounts, categories] = await Promise.all([
      this.cardsTools.findCards(userId),
      this.cardsTools.findAccounts(userId),
      this.cardsTools.findCategories(userId),
    ]);
    const isInstallments =
      isInProgress || count > 1 || input.installment_value !== undefined;
    const { reply, card, category } = findRecords(
      input,
      {
        card: {
          kind: 'card',
          records: cards,
          // Only a purchase in one payment could have left an account.
          confusedWith: input.kind === 'PURCHASE' &&
            !isInstallments && {
              kind: 'account',
              records: accounts,
              instead: 'save_transaction',
            },
        },
        category: {
          kind: 'category',
          records: categories,
          optional: isRefund,
        },
      },
      [
        'kind',
        'description',
        ...(isInProgress
          ? ['installment_value', 'installments_count', 'date']
          : input.installment_value === undefined
          ? ['total_value']
          : ['installments_count']),
      ],
    );
    if (reply) return reply;

    const today = getToday();
    const { id } = await this.cardEntriesService.createPurchase(
      userId,
      card.id,
      await toDto(CreateCardPurchaseDto, {
        kind: input.kind,
        description: input.description.trim(),
        categoryId: category?.id,
        value: isInProgress
          ? input.installment_value
          : getTotalValue(input, count),
        date: input.date ? parseDay('date', input.date) : getTodayForApi(),
        installmentsCount: count > 1 ? count : undefined,
        currentInstallment: input.current_installment,
        anchorInvoiceMonth: isInProgress
          ? input.invoice_month ??
            formatMonthKey(getInvoiceMonth(card.cycles, today))
          : undefined,
      }),
    );
    const saved = await this.cardsTools.findCard(userId, card.id);

    return {
      status: 'done',
      message: isRefund ? 'Estorno gravado.' : 'Compra gravada.',
      purchase: toPurchaseReply(
        saved,
        saved.purchases.find((purchase) => purchase.id === id),
        categories,
      ),
      changed_invoices: toChangedInvoiceReplies(card, saved, today),
    };
  }

  private async editPurchase(userId: string, input: any): Promise<ToolReply> {
    const today = getToday();
    const id = parseReference(
      'record_to_edit',
      'card_purchase',
      input.record_to_edit,
    );
    const cards = await this.cardsTools.findCards(userId);
    const owner = findPurchaseOwner(cards, id);
    const purchase = owner?.purchases.find((item) => item.id === id);
    if (!purchase) throw notFound('compra no cartão', input.record_to_edit);
    if (owner.archivedAt) {
      throw new BadRequestException(
        `Nada mudou. O cartão ${owner.name} está arquivado, e as compras dele não mudam.`,
      );
    }

    const isRefund = (input.kind ?? purchase.kind) === 'REFUND';
    const isAnchored = !!purchase.anchorInvoiceMonth;
    const count = input.installments_count ?? purchase.installmentsCount;
    const isInProgress =
      input.current_installment !== undefined || (isAnchored && count > 1);
    refuseMixedFields(input, { isRefund, isInProgress, count });

    const categories = await this.cardsTools.findCategories(
      userId,
      purchase.category?.id,
    );
    const { reply, card, category } = findRecords(input, {
      card: { kind: 'card', records: cards, optional: true },
      category: {
        kind: 'category',
        records: categories,
        optional: isRefund || (input.category !== null && !!purchase.category),
      },
    });
    if (reply) return reply;

    const openMonth = getInvoiceMonth((card ?? owner).cycles, today);
    if (input.invoice_month && parseMonthKey(input.invoice_month) > openMonth) {
      throw new BadRequestException(
        `Nada mudou. A fatura de ${
          input.invoice_month
        } ainda não abriu. Envie em current_installment o número da parcela que cai na fatura aberta, a de ${formatMonthKey(
          openMonth,
        )}.`,
      );
    }
    // The stored number is the one of the invoice the purchase was recorded in.
    const monthsLater = isAnchored
      ? getNumberMonth(input, purchase, openMonth) -
        getMonthKey(purchase.anchorInvoiceMonth)
      : 0;
    const hasNumber = input.current_installment !== undefined;
    const currentInstallment = hasNumber
      ? input.current_installment - monthsLater
      : purchase.currentInstallment;
    const categoryId =
      input.category === null
        ? undefined
        : category?.id ?? purchase.category?.id;
    const fixed = [
      card && card.id !== owner.id && 'o cartão',
      input.kind && input.kind !== purchase.kind && 'o tipo',
      count > 1 && purchase.installmentsCount === 1 && 'ser à vista',
      count === 1 && purchase.installmentsCount > 1 && 'ser parcelada',
      isInProgress && !isAnchored && 'ter começado no fintrack',
      // No installment falls before the invoice the purchase was recorded in.
      isAnchored &&
        (hasNumber
          ? monthsLater < 0 || currentInstallment < 1
          : monthsLater !== 0) &&
        'a fatura da parcela atual',
    ].filter(Boolean);
    if (fixed.length > 0) {
      const { record_again, nextStep } = planNewPurchase(input, purchase, {
        from: owner,
        to: card ?? owner,
        categoryId,
        today,
      });

      return {
        status: 'refused',
        message: `Nada mudou. Em uma compra já gravada não muda: ${fixed.join(
          ', ',
        )}. ${nextStep}`,
        purchase: toPurchaseReply(owner, purchase, categories),
        record_again,
      };
    }

    const fields = await toDto(UpdateCardPurchaseDto, {
      description: input.description?.trim() ?? purchase.description,
      categoryId,
      // In progress, the API takes one installment and multiplies it again.
      value: isAnchored
        ? input.installment_value ?? getInstallmentValue(purchase)
        : getTotalValue(input, count) ?? purchase.totalValue,
      date:
        !input.date || input.date === formatDay(purchase.purchaseDate)
          ? purchase.purchaseDate.toISOString()
          : parseDay('date', input.date),
      installmentsCount: count > 1 ? count : undefined,
      currentInstallment: isAnchored ? currentInstallment : undefined,
    });
    const plan = await this.cardEntriesService.planPurchaseUpdate(
      userId,
      owner.id,
      id,
      fields,
    );
    const after = {
      ...plan.purchase,
      ...plan.data,
      category: categories.find((item) => item.id === categoryId) ?? null,
      installments: plan.installments ?? plan.purchase.installments,
    };
    const cardAfter = {
      ...plan.card,
      purchases: plan.card.purchases.map((item) =>
        item.id === id ? after : item,
      ),
    };
    const changes = {
      before: toPurchaseReply(plan.card, plan.purchase, categories),
      after: toPurchaseReply(cardAfter, after, categories),
      changed_invoices: toChangedInvoiceReplies(plan.card, cardAfter, today),
    };

    if (
      plan.installments &&
      reachesClosedInvoice(
        plan.card,
        [...plan.purchase.installments, ...plan.installments],
        today,
      )
    ) {
      const ask = askConfirmation({
        userId,
        action: {
          tool: 'save_card_purchase',
          card_id: owner.id,
          purchase_id: id,
          ...fields,
        },
        preview: changes,
        code: input.confirmation_code,
      });
      if (ask) return ask;
    }

    await this.cardEntriesService.updatePurchase(userId, owner.id, id, fields);

    return {
      status: 'done',
      message: 'Compra corrigida.',
      ...changes,
    };
  }
}
