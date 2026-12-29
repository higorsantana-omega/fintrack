import { CardWithRelations } from 'src/database/repositories/credit-cards.repositories';
import { formatMonthKey, getMonthKey } from 'src/shared/calendar';
import {
  CardSnapshot,
  Invoice,
  getChangedInvoices,
  getInvoiceDates,
  getInvoiceMonth,
  getInvoices,
  getLimit,
  getNextChargeDate,
  hasBalanceToPay,
  splitInstallmentValues,
} from '../../cards/card-calculations';
import { formatDay, formatStoredDay } from '../days';
import { NamedRecord, getFullName, toReference } from '../names';

type Card = CardWithRelations;
type Purchase = Card['purchases'][number];
type Charge = Card['recurringCharges'][number];

/** The leftover cents of a split are in the first installment. */
export const getInstallmentValue = ({
  totalValue,
  installmentsCount,
}: Pick<Purchase, 'totalValue' | 'installmentsCount'>) =>
  splitInstallmentValues(totalValue, installmentsCount)[installmentsCount - 1];

export const toMonth = (monthStart: Date) =>
  formatMonthKey(getMonthKey(monthStart));

const toCategoryName = (
  category: { id: string } | null,
  categories: NamedRecord[],
) => {
  const record = categories.find(({ id }) => id === category?.id);

  return record ? getFullName(record) : null;
};

/** What save_card takes. */
export function toCardSettings(card: Card) {
  const { closingDay, dueDay } = card.cycles[card.cycles.length - 1];

  return {
    name: card.name,
    limit: card.limit,
    closing_day: closingDay,
    due_day: dueDay,
    color: card.color,
  };
}

export function toCardReply(card: Card, today: Date) {
  const limit = getLimit(card);
  const invoices = getInvoices(card, today, {
    fromMonth: Number.NEGATIVE_INFINITY,
    toMonth: getInvoiceMonth(card.cycles, today),
  });
  const openInvoice = invoices.pop();

  return {
    ref: toReference('card', card.id),
    ...toCardSettings(card),
    archived: card.archivedAt ? true : undefined,
    limit_used: limit.used,
    limit_available: limit.available,
    open_invoice: toInvoiceReply(openInvoice),
    unpaid_invoices: invoices.filter(hasBalanceToPay).map(toInvoiceReply),
  };
}

export function toInvoiceDates(cycles: Card['cycles'], month: number) {
  const { closingDate, dueDate } = getInvoiceDates(cycles, month);

  return {
    closing_date: formatStoredDay(closingDate),
    due_date: formatStoredDay(dueDate),
  };
}

/** A negative balance is credit, which the next invoice takes. */
export const toOwed = ({ balance, creditOut }: Invoice) => ({
  amount_still_owed: Math.max(0, balance),
  credit_to_next_invoice: creditOut || undefined,
});

export const toInvoiceReply = (invoice: Invoice) => ({
  month: formatMonthKey(invoice.month),
  status: invoice.status,
  closing_date: formatStoredDay(invoice.closingDate),
  due_date: formatStoredDay(invoice.dueDate),
  total: invoice.total,
  ...toOwed(invoice),
  forecast: invoice.forecast || undefined,
});

export const toChangedInvoiceReplies = (
  before: CardSnapshot,
  after: CardSnapshot,
  today: Date,
) =>
  getChangedInvoices(before, after, today).map((pair) => ({
    month: formatMonthKey(pair.before.month),
    before: { status: pair.before.status, ...toOwed(pair.before) },
    after: { status: pair.after.status, ...toOwed(pair.after) },
  }));

export const toPurchaseReply = (
  card: Card,
  purchase: Purchase,
  categories: NamedRecord[],
) => ({
  ref: toReference('card_purchase', purchase.id),
  kind: purchase.kind,
  card: card.name,
  description: purchase.description,
  category: toCategoryName(purchase.category, categories),
  date: formatDay(purchase.purchaseDate),
  total_value: purchase.totalValue,
  ...(purchase.installmentsCount > 1 && {
    installments_count: purchase.installmentsCount,
    installment_value: getInstallmentValue(purchase),
  }),
  ...(purchase.anchorInvoiceMonth && {
    current_installment: purchase.currentInstallment,
    invoice_month: toMonth(purchase.anchorInvoiceMonth),
  }),
});

/** The part of each purchase that falls in one invoice, the newest first. */
export const toEntryReplies = (
  card: Card,
  month: number,
  categories: NamedRecord[],
) =>
  card.purchases
    .flatMap((purchase) =>
      purchase.installments
        .filter(({ invoiceMonth }) => getMonthKey(invoiceMonth) === month)
        .map((installment) => ({ purchase, installment })),
    )
    .sort(
      (a, b) =>
        b.purchase.purchaseDate.getTime() - a.purchase.purchaseDate.getTime() ||
        b.purchase.createdAt.getTime() - a.purchase.createdAt.getTime() ||
        a.purchase.id.localeCompare(b.purchase.id),
    )
    .map(({ purchase, installment }) => ({
      ref: toReference('card_purchase', purchase.id),
      invoice_month: formatMonthKey(month),
      kind: purchase.kind,
      date: formatDay(purchase.purchaseDate),
      description: purchase.description,
      category: toCategoryName(purchase.category, categories),
      value: installment.value,
      ...(purchase.installmentsCount > 1 && {
        installment_number: installment.number,
        installments_count: purchase.installmentsCount,
        total_value: purchase.totalValue,
      }),
      from_recurring_charge: purchase.recurringChargeId ? true : undefined,
    }));

/** The subscriptions of every card, by name, ready for `findRecords`. */
export const toChargeRecords = (cards: Card[]) =>
  cards
    .flatMap((card) =>
      card.recurringCharges.map((charge) => ({
        ...charge,
        card,
        name: charge.description,
        detail: `R$ ${charge.value.toFixed(2)} por mês, cartão ${card.name}`,
        unavailable: charge.cancelledAt ? 'está cancelada' : undefined,
      })),
    )
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name, 'pt-BR') || a.id.localeCompare(b.id),
    );

export const toActiveChargeReplies = (
  cards: Card[],
  categories: NamedRecord[],
  today: Date,
) =>
  toChargeRecords(cards)
    .filter(({ unavailable }) => !unavailable)
    .map((charge) => toChargeReply(charge.card, charge, categories, today));

export const toChargeReply = (
  card: Card,
  charge: Charge,
  categories: NamedRecord[],
  today: Date,
) => ({
  ref: toReference('recurring_charge', charge.id),
  card: card.name,
  description: charge.description,
  value: charge.value,
  category: toCategoryName(charge.category, categories),
  first_charge_date: formatStoredDay(charge.firstChargeDate),
  next_charge_date: formatStoredDay(getNextChargeDate(charge, today)),
});
