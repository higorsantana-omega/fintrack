import { BadRequestException, Injectable } from '@nestjs/common';
import {
  fromCents,
  getToday,
  toCalendarDate,
  toCents,
} from 'src/shared/calendar';
import {
  REMINDER_DAYS_BEFORE_DUE,
  daysBetween,
  isWithinDateWindow,
} from '../../cards/card-calculations';
import { CardsService } from '../../cards/cards.service';
import { DebtsService } from '../../debts/debts.service';
import { GoalsService } from '../../goals/goals.service';
import { WishlistService } from '../../wishlist/wishlist.service';
import { formatDay, parseDay } from '../days';
import { dayField, pageFields, takePage } from '../fields';
import { toReference } from '../names';
import { Tool, ToolReply } from '../tool';

@Injectable()
export class RemindersTools {
  constructor(
    private readonly cardsService: CardsService,
    private readonly debtsService: DebtsService,
    private readonly goalsService: GoalsService,
    private readonly wishlistService: WishlistService,
  ) {}

  readonly tools: Tool[] = [
    {
      name: 'get_reminders',
      title: 'Ver o que está para vencer',
      description: `O que a pessoa tem atrasado ou para pagar: faturas de cartão, parcelas de dívida, aportes de meta e assinaturas, e os itens da lista de desejos para rever. Use para "o que tenho pra pagar até dia 10?", com until, e para "tem algo vencendo?", sem until.
Cada grupo traz o seu total, e reach diz até onde ele alcança. Nunca some os grupos: a assinatura é paga dentro da fatura do cartão dela. days_until_due abaixo de zero é atraso. Um aporte com days_until_due acima de zero ainda não venceu, e resolve_goal_reminder não aceita.
O fintrack não tem lembrete livre, como "me lembra de ligar pro banco amanhã". Diga isso e não grave nada no lugar.`,
      inputSchema: {
        type: 'object',
        properties: {
          until: dayField(
            'Último dia, YYYY-MM-DD, também incluído: "até dia 10" é o próximo dia 10. De hoje até 10 anos. O que está atrasado entra sempre. Omita para os lembretes que o site mostra.',
          ),
          ...pageFields,
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
      run: (userId, input) => this.getReminders(userId, input),
    },
  ];

  private async getReminders(userId: string, input: any): Promise<ToolReply> {
    const until = readUntil(input.until);
    const [cards, debts, goals, items] = await Promise.all([
      this.findCardReminders(userId, until),
      this.debtsService.findReminders(userId, until),
      this.goalsService.findReminders(userId, until),
      this.wishlistService.findReminders(userId),
    ]);
    const toGroup = (reach: string, rows: DueRow[]) => ({
      reach,
      total: fromCents(rows.reduce((sum, row) => sum + toCents(row.value), 0)),
      ...takePage(
        rows.sort((a, b) => a.days_until_due - b.days_until_due),
        input,
      ),
    });

    return {
      status: 'done',
      today: formatDay(new Date()),
      until: input.until ?? null,
      rule: 'Cada grupo tem o seu total, e eles não se somam: a assinatura é paga dentro da fatura do cartão dela.',
      invoices: toGroup(
        until
          ? 'Faturas com valor a pagar que vencem até until, e as atrasadas. A aberta e a futura ainda podem crescer, e value já conta a previsão de assinaturas.'
          : `Faturas fechadas que vencem em até ${REMINDER_DAYS_BEFORE_DUE} dias, e as atrasadas.`,
        cards.invoices.map(({ forecast, ...invoice }) => ({
          ref: toReference('card', invoice.cardId),
          card: invoice.cardName,
          month: invoice.month,
          invoice_status: invoice.status,
          value: fromCents(toCents(invoice.balance) + toCents(forecast)),
          subscriptions_forecast: forecast || undefined,
          ...toDue(invoice.dueDate),
        })),
      ),
      debt_installments: toGroup(
        until
          ? 'Parcelas que vencem até until, e as atrasadas.'
          : `Parcelas que vencem em até ${REMINDER_DAYS_BEFORE_DUE} dias, e as atrasadas.`,
        debts.flatMap(({ debtId, debtName, installments }) =>
          installments.map(({ number, dueDate, expectedValue }) => ({
            ref: toReference('debt', debtId),
            debt: debtName,
            installment: number,
            value: expectedValue,
            ...toDue(dueDate),
          })),
        ),
      ),
      goal_contributions: toGroup(
        until
          ? 'Aportes atrasados, e os que vencem até until enquanto faltar para a meta.'
          : 'Aportes não feitos dos meses cujo dia já chegou.',
        goals.map((goal) => ({
          ref: toReference('goal', goal.goalId),
          goal: goal.goalName,
          month: goal.month,
          value: goal.monthlyContribution,
          account: goal.bankAccount?.name,
          ...toDue(goal.dueDate),
        })),
      ),
      recurring_charges: until
        ? toGroup(
            'Assinaturas que ainda vão ser cobradas no cartão até until.',
            cards.charges.map((charge) => ({
              ref: toReference('recurring_charge', charge.recurringChargeId),
              description: charge.description,
              card: charge.cardName,
              value: charge.value,
              ...toDue(charge.date),
            })),
          )
        : {
            reach:
              'Não entram sem until, porque o site não lembra assinaturas.',
          },
      wishlist_items: {
        reach:
          'Itens da lista de desejos cujo dia de rever já chegou. Não seguem until.',
        ...takePage(
          items.map((item) => ({
            ref: toReference('wishlist_item', item.id),
            name: item.name,
            wishlist: item.wishlistName,
            planned_month: item.plannedMonth,
            planned_day: item.plannedDay,
            lowest_price: item.lowestPrice?.value,
          })),
          input,
        ),
      },
    };
  }

  /** The reminders of the site, or everything up to the day. */
  private async findCardReminders(userId: string, until?: Date) {
    if (until) return this.cardsService.findDueUntil(userId, until);

    const invoices = await this.cardsService.findReminders(userId);

    return {
      invoices: invoices.map((invoice) => ({ ...invoice, forecast: 0 })),
      charges: [],
    };
  }
}

type DueRow = { value: number; days_until_due: number };

/** Refused before any card is loaded: its invoices are walked month by month. */
function readUntil(until?: string) {
  if (!until) return undefined;

  const today = getToday();
  const day = toCalendarDate(new Date(parseDay('until', until)));
  if (day < today) {
    throw new BadRequestException(
      `Nada foi feito. O dia de until já passou: hoje é ${formatDay(
        new Date(),
      )}. O que está atrasado aparece sempre.`,
    );
  }
  if (!isWithinDateWindow(day, today)) {
    throw new BadRequestException(
      'Nada foi feito. O dia de until pode ir até 10 anos a partir de hoje.',
    );
  }

  return day;
}

/** Some due dates are UTC midnight, which `formatDay` would move a day back. */
function toDue(dueDate: Date) {
  const day = dueDate.toISOString().slice(0, 10);

  return {
    due_date: day,
    days_until_due: daysBetween(getToday(), new Date(day)),
  };
}
