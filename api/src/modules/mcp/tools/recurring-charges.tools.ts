import { BadRequestException, Injectable } from '@nestjs/common';
import {
  formatMonthKey,
  getDayInMonth,
  getMonthKey,
  getToday,
  toCalendarDate,
} from 'src/shared/calendar';
import {
  getInvoiceDates,
  getInvoiceMonth,
  getNextChargeDate,
} from '../../cards/card-calculations';
import { CardEntriesService } from '../../cards/card-entries.service';
import { CreateRecurringChargeDto } from '../../cards/dto/create-recurring-charge.dto';
import { UpdateRecurringChargeDto } from '../../cards/dto/update-recurring-charge.dto';
import { askConfirmation, confirmationCodeField } from '../confirmation';
import { formatStoredDay, getTodayForApi, parseDay } from '../days';
import {
  actionField,
  amountField,
  dayField,
  expenseCategoryField,
  isEdit,
  nameField,
  recordToEditField,
} from '../fields';
import { findRecords, toReference } from '../names';
import { toDto } from '../to-dto';
import { Tool, ToolReply } from '../tool';
import { CardsTools } from './cards.tools';
import {
  toChangedInvoiceReplies,
  toChargeRecords,
  toChargeReply,
  toPurchaseReply,
} from './cards-replies';

@Injectable()
export class RecurringChargesTools {
  constructor(
    private readonly cardsTools: CardsTools,
    private readonly cardEntriesService: CardEntriesService,
  ) {}

  readonly tools: Tool[] = [
    {
      name: 'save_recurring_charge',
      title: 'Criar ou corrigir assinatura no cartão',
      description: `Cria ou corrige uma assinatura: um valor que o cartão cobra todo mês, no mesmo dia. Ex.: "assinei a Netflix por 39,90 no Nubank", "o Spotify subiu para 23,90".
O fintrack lança a compra sozinho a cada mês: não chame também save_card_purchase.
Não use para compra parcelada (save_card_purchase), nem para conta fixa fora do cartão, que o fintrack não repete.
Uma correção vale para as próximas cobranças, e as já feitas ficam como estão. O cartão e a primeira cobrança nunca mudam: a tool recusa e devolve em record_again os campos para gravar de novo. Grave a certa primeiro e só depois cancele a errada.
Se a pessoa não disse o cartão, pergunte. Conte a ela quando vem a próxima cobrança.`,
      inputSchema: {
        type: 'object',
        properties: {
          action: actionField,
          record_to_edit: {
            ...recordToEditField,
            description: `${recordToEditField.description} Não precisa dizer o cartão.`,
          },
          card: nameField(
            'Cartão que é cobrado, pelo nome ou pela referência. Obrigatório ao criar.',
          ),
          description: nameField(
            'Nome da assinatura: Netflix. Obrigatório ao criar. Ao editar, é o nome novo.',
          ),
          value: amountField(
            'Valor de cada mês em reais, positivo, com ponto: 39.90. Obrigatório ao criar.',
          ),
          category: expenseCategoryField('Obrigatória ao criar.'),
          first_charge_date: dayField(
            'O dia da primeira cobrança no fintrack, YYYY-MM-DD. As outras vêm nesse mesmo dia do mês. Se a pessoa disse "todo dia 10", envie o próximo dia 10. Omita para hoje ao criar.',
          ),
        },
        required: ['action'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: async (userId, input) =>
        isEdit(input)
          ? this.editCharge(userId, input)
          : this.createCharge(userId, input),
    },
    {
      name: 'cancel_recurring_charge',
      title: 'Cancelar assinatura no cartão',
      description: `Cancela uma assinatura a partir de hoje, no fintrack: "cancela a Netflix". Não precisa dizer o cartão. As cobranças já feitas ficam, e não há como retomar a assinatura. Não cancela no site do serviço: lembre a pessoa.
A primeira chamada só devolve uma prévia, e nada muda até a pessoa confirmar.`,
      inputSchema: {
        type: 'object',
        properties: {
          recurring_charge: nameField(
            'A assinatura, pelo nome ou pela referência.',
          ),
          confirmation_code: confirmationCodeField,
        },
        required: ['recurring_charge'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
      run: (userId, input) => this.cancelCharge(userId, input),
    },
  ];

  private async createCharge(userId: string, input: any): Promise<ToolReply> {
    const today = getToday();
    const [cards, categories] = await Promise.all([
      this.cardsTools.findCards(userId),
      this.cardsTools.findCategories(userId),
    ]);
    const { reply, card, category } = findRecords(
      input,
      {
        card: { kind: 'card', records: cards },
        category: { kind: 'category', records: categories },
      },
      ['description', 'value'],
    );
    if (reply) return reply;

    const { id } = await this.cardEntriesService.createRecurringCharge(
      userId,
      card.id,
      await toDto(CreateRecurringChargeDto, {
        description: input.description.trim(),
        value: input.value,
        categoryId: category.id,
        firstChargeDate: input.first_charge_date
          ? parseDay('first_charge_date', input.first_charge_date)
          : getTodayForApi(),
      }),
    );
    // Reading the card again records the charges due up to today.
    const saved = await this.cardsTools.findCard(userId, card.id);

    return {
      status: 'done',
      message: 'Assinatura gravada.',
      recurring_charge: toChargeReply(
        saved,
        saved.recurringCharges.find((charge) => charge.id === id),
        categories,
        today,
      ),
      purchases_already_recorded: saved.purchases
        .filter(({ recurringChargeId }) => recurringChargeId === id)
        .map((purchase) => toPurchaseReply(saved, purchase, categories)),
      changed_invoices: toChangedInvoiceReplies(card, saved, today),
    };
  }

  private async editCharge(userId: string, input: any): Promise<ToolReply> {
    const today = getToday();
    const [cards, categories] = await Promise.all([
      this.cardsTools.findCards(userId),
      this.cardsTools.findCategories(userId),
    ]);
    const { reply: notFound, record_to_edit: current } = findRecords(input, {
      record_to_edit: {
        kind: 'recurring_charge',
        records: toChargeRecords(cards),
      },
    });
    if (notFound) return notFound;

    const { reply, card, category } = findRecords(input, {
      card: { kind: 'card', records: cards, optional: true },
      category: {
        kind: 'category',
        records: categories,
        optional: !!current.category,
      },
    });
    if (reply) return reply;

    const owner = current.card;
    const before = toChargeReply(owner, current, categories, today);
    const categoryId = category?.id ?? current.category.id;
    const fixed = [
      card && card.id !== owner.id && 'o cartão',
      input.first_charge_date &&
        input.first_charge_date !== before.first_charge_date &&
        'a primeira cobrança',
    ].filter(Boolean);
    if (fixed.length > 0) {
      const { cycles, id: cardId } = card ?? owner;
      const next = getNextChargeDate(current, today);
      const asked =
        input.first_charge_date &&
        toCalendarDate(
          new Date(parseDay('first_charge_date', input.first_charge_date)),
        );
      const hasCharges = owner.purchases.some(
        ({ recurringChargeId }) => recurringChargeId === current.id,
      );
      const { periodStart } = getInvoiceDates(
        cycles,
        getInvoiceMonth(cycles, today) - 1,
      );
      if (!hasCharges && asked < periodStart) {
        throw new BadRequestException(
          `Nada mudou. O fintrack só aceita a primeira cobrança a partir de ${formatStoredDay(
            periodStart,
          )}, o começo da última fatura fechada.`,
        );
      }
      const isPastChange = hasCharges && asked <= today;
      let first = asked || next;
      if (isPastChange) {
        // The charges already made stay on this one, so the new one starts in
        // the first month without a charge.
        first = getDayInMonth(getMonthKey(next), asked.getUTCDate());
        // The API takes no first charge before the last closed invoice.
        if (first < periodStart) first = next;
      }
      const firstDate = formatStoredDay(first);
      const day = (asked || current.firstChargeDate).getUTCDate();
      const newDay = first.getUTCDate();
      // A short month brings the charge forward, and the new one would keep that day.
      const dayChange =
        newDay !== day
          ? ` A próxima cobrança cai em ${firstDate}, então a nova seria cobrada todo dia ${newDay}, e não mais no dia ${day}. Pergunte à pessoa se serve. Para manter o dia ${day}, envie em first_charge_date o primeiro dia ${day} depois de ${firstDate}: a cobrança de ${firstDate} fica de fora.`
          : '';
      const month = getMonthKey(first);
      const nextMonth = getMonthKey(next);
      // After a first correction, the charges are on the cancelled subscription.
      const isChargedTwice = owner.purchases.some(
        ({ recurringChargeId, description, purchaseDate }) =>
          recurringChargeId &&
          (recurringChargeId === current.id ||
            description === current.description) &&
          getMonthKey(purchaseDate) === month,
      );
      let monthChange = '';
      if (!hasCharges && asked <= today) {
        monthChange = ` A nova grava de uma vez as cobranças desde ${firstDate}: veja antes com get_cards se elas já não estão no cartão.`;
      } else if (isChargedTwice) {
        monthChange = ` Já há uma cobrança em ${formatMonthKey(
          month,
        )}, e a nova faria outra no mesmo mês. Pergunte à pessoa se é isso. Para uma só por mês, a primeira cobrança precisa cair em um mês sem cobrança.`;
      } else if (hasCharges && month > nextMonth) {
        monthChange = ` As cobranças de ${formatStoredDay(
          next,
        )} até antes de ${firstDate} ficam de fora. Pergunte à pessoa se é isso.`;
      }

      return {
        status: 'refused',
        message: `Nada mudou. Em uma assinatura já gravada não muda: ${fixed.join(
          ', ',
        )}. Para corrigir, grave outra com os campos de record_again e depois cancele esta com cancel_recurring_charge. As cobranças já feitas ficam nesta${
          isPastChange
            ? ', no dia que têm hoje. Para corrigir o dia de uma delas, use save_card_purchase'
            : ''
        }.${dayChange}${monthChange}`,
        recurring_charge: before,
        record_again: {
          action: 'create',
          card: toReference('card', cardId),
          description: input.description?.trim() ?? current.description,
          value: input.value ?? current.value,
          category: toReference('category', categoryId),
          first_charge_date: firstDate,
        },
      };
    }

    await this.cardEntriesService.updateRecurringCharge(
      userId,
      owner.id,
      current.id,
      await toDto(UpdateRecurringChargeDto, {
        description: input.description?.trim() ?? current.description,
        value: input.value ?? current.value,
        categoryId,
      }),
    );
    const saved = await this.cardsTools.findCard(userId, owner.id);

    return {
      status: 'done',
      message:
        'Assinatura corrigida. Vale para as próximas cobranças, e as já feitas ficam como estão.',
      before,
      after: toChargeReply(
        saved,
        saved.recurringCharges.find(({ id }) => id === current.id),
        categories,
        today,
      ),
    };
  }

  private async cancelCharge(userId: string, input: any): Promise<ToolReply> {
    const [cards, categories] = await Promise.all([
      this.cardsTools.findCards(userId),
      this.cardsTools.findCategories(userId),
    ]);
    const { reply, recurring_charge: charge } = findRecords(input, {
      recurring_charge: {
        kind: 'recurring_charge',
        records: toChargeRecords(cards),
      },
    });
    if (reply) return reply;

    const cancelled = toChargeReply(
      charge.card,
      charge,
      categories,
      getToday(),
    );
    const ask = askConfirmation({
      userId,
      action: {
        tool: 'cancel_recurring_charge',
        recurring_charge_id: charge.id,
      },
      preview: {
        recurring_charge: cancelled,
        effect:
          'Para de ser cobrada a partir de hoje. As cobranças já feitas ficam no cartão. Não há como retomar.',
      },
      code: input.confirmation_code,
    });
    if (ask) return ask;

    await this.cardEntriesService.cancelRecurringCharge(
      userId,
      charge.card.id,
      charge.id,
    );

    return {
      status: 'done',
      message: 'Assinatura cancelada. As cobranças já feitas ficam no cartão.',
      recurring_charge: { ...cancelled, next_charge_date: null },
    };
  }
}
