import { BadRequestException } from '@nestjs/common';
import { CardWithRelations } from 'src/database/repositories/credit-cards.repositories';
import {
  formatMonthKey,
  fromCents,
  getMonthKey,
  parseMonthKey,
  toCents,
} from 'src/shared/calendar';
import { addDays, getInvoiceMonth } from '../../cards/card-calculations';
import { formatDay, parseDay } from '../days';
import { toReference } from '../names';
import { getInstallmentValue, toMonth } from './cards-replies';

type Card = CardWithRelations;
type Purchase = Card['purchases'][number];

export const findPurchaseOwner = <T extends { purchases: { id: string }[] }>(
  cards: T[],
  purchaseId: string,
) =>
  cards.find(({ purchases }) => purchases.some(({ id }) => id === purchaseId));

/** Changing a closed invoice, paid or not, needs a confirmation. An open one never does. */
export function reachesClosedInvoice(
  { cycles }: Card,
  installments: { invoiceMonth: Date }[],
  today: Date,
) {
  const openMonth = getInvoiceMonth(cycles, today);

  return installments.some(
    ({ invoiceMonth }) => getMonthKey(invoiceMonth) < openMonth,
  );
}

/** Refuses the fields of save_card_purchase that do not go together. */
export function refuseMixedFields(
  input: {
    total_value?: number;
    installment_value?: number;
    installments_count?: number;
    current_installment?: number;
    invoice_month?: string;
  },
  {
    isRefund,
    isInProgress,
    count,
  }: { isRefund: boolean; isInProgress: boolean; count?: number },
) {
  const refuse = (reason: string) => {
    throw new BadRequestException(`Nada foi feito. ${reason}`);
  };

  if (isRefund) {
    const installmentFields = [
      input.installment_value,
      input.installments_count,
      input.current_installment,
      input.invoice_month,
    ];
    if (installmentFields.some((value) => value !== undefined)) {
      refuse('Um estorno não tem parcelas: envie só total_value.');
    }
    return;
  }

  if (input.invoice_month && !isInProgress) {
    refuse(
      'A fatura de uma compra segue o dia dela: mude date. O campo invoice_month só vale junto com current_installment.',
    );
  }
  if (count === 1 && input.current_installment !== undefined) {
    refuse(
      'Uma compra em andamento é parcelada: envie installments_count com o total de parcelas.',
    );
  }
  if (input.current_installment > count) {
    refuse(
      'O número em current_installment não pode passar do total em installments_count.',
    );
  }
  if (count === 1 && input.installment_value !== undefined) {
    refuse('Uma compra à vista não tem valor de parcela: envie total_value.');
  }
  if (input.total_value === undefined) return;
  if (isInProgress) {
    refuse(
      'Uma compra já em andamento é gravada pelo valor da parcela: envie installment_value no lugar de total_value.',
    );
  }
  if (input.installment_value !== undefined) {
    refuse('Envie total_value ou installment_value, nunca os dois.');
  }
}

/** The total the person gave, in one of the two ways, or nothing. */
export const getTotalValue = (
  input: { total_value?: number; installment_value?: number },
  installmentsCount: number,
) =>
  input.installment_value === undefined
    ? input.total_value
    : fromCents(toCents(input.installment_value) * installmentsCount);

/** The invoice of the current installment: a number sent alone is the one of the open invoice. */
export const getNumberMonth = (
  input: { invoice_month?: string; current_installment?: number },
  { anchorInvoiceMonth }: Purchase,
  openMonth: number,
) => {
  if (input.invoice_month) return parseMonthKey(input.invoice_month);

  return input.current_installment === undefined && anchorInvoiceMonth
    ? getMonthKey(anchorInvoiceMonth)
    : openMonth;
};

type NewPurchase = {
  date: string;
  installment_value?: number;
  current_installment?: number;
  /** Only in a purchase in progress. */
  invoice_month?: string;
  [field: string]: unknown;
};

/**
 * What to send to save_card_purchase to record a purchase again, with what
 * changed. Nothing for a purchase in progress whose installments have ended.
 */
function toNewPurchase(
  input: any,
  purchase: Purchase,
  { card, categoryId, today }: { card: Card; categoryId?: string; today: Date },
): NewPurchase | undefined {
  const kind = input.kind ?? purchase.kind;
  const installmentsCount =
    input.installments_count ?? purchase.installmentsCount;
  const isInProgress =
    kind !== 'REFUND' &&
    installmentsCount > 1 &&
    (input.current_installment !== undefined || !!purchase.anchorInvoiceMonth);
  const date = input.date ?? formatDay(purchase.purchaseDate);
  const purchaseDay = new Date(parseDay('date', date));
  const base = {
    action: 'create',
    kind,
    card: toReference('card', card.id),
    description: input.description?.trim() ?? purchase.description,
    category: categoryId && toReference('category', categoryId),
    date,
  };

  if (!isInProgress) {
    return {
      ...base,
      total_value:
        getTotalValue(input, installmentsCount) ?? purchase.totalValue,
      installments_count:
        kind !== 'REFUND' && installmentsCount > 1
          ? installmentsCount
          : undefined,
    };
  }

  const openMonth = getInvoiceMonth(card.cycles, today);
  const lastClosed = openMonth - 1;
  // The API takes no invoice that closed before the purchase. One that closes
  // on the day of the purchase is fine.
  const firstMonth = getInvoiceMonth(card.cycles, addDays(purchaseDay, -1));
  // Another card can still have open an invoice that this one has closed.
  const month = Math.min(
    openMonth,
    Math.max(getNumberMonth(input, purchase, openMonth), firstMonth),
  );
  const number = input.current_installment ?? purchase.currentInstallment;
  const isInLastClosed = purchase.installments.some(
    ({ invoiceMonth }) => getMonthKey(invoiceMonth) === lastClosed,
  );
  // Only the open and the last closed invoices take a purchase in progress. It
  // starts at the last closed one when it comes from before, or is already there.
  const start =
    month < lastClosed || (isInLastClosed && number > 1)
      ? Math.max(firstMonth, lastClosed)
      : month;
  const currentInstallment = number + start - month;
  if (currentInstallment > installmentsCount) return;

  return {
    ...base,
    installment_value:
      input.installment_value ??
      getInstallmentValue(
        purchase.installmentsCount > 1
          ? purchase
          : { totalValue: purchase.totalValue, installmentsCount },
      ),
    installments_count: installmentsCount,
    current_installment: currentInstallment,
    invoice_month: formatMonthKey(start),
  };
}

/** How to correct what an edit cannot change, and what the person has to know first. */
export function planNewPurchase(
  input: any,
  purchase: Purchase,
  {
    from,
    to,
    categoryId,
    today,
  }: { from: Card; to: Card; categoryId?: string; today: Date },
) {
  const isSameCard = from.id === to.id;
  const record_again = toNewPurchase(input, purchase, {
    card: to,
    categoryId,
    today,
  });
  const removed = record_again
    ? getRemovedInstallments(input, purchase, record_again, { from, to, today })
    : [];
  const removedValue = `${removed
    .map(({ invoiceMonth }) => toMonth(invoiceMonth))
    .join(', ')}, ${toReais(
    removed.reduce((sum, { value }) => sum + toCents(value), 0),
  )} no total`;

  // On the same card, what was paid would become credit, and what is overdue
  // would be gone.
  if (record_again && !(isSameCard && removed.length > 0)) {
    const { invoice_month, current_installment, installment_value } =
      record_again;
    const asked = input.current_installment ?? purchase.currentInstallment;
    const skipped = invoice_month ? current_installment - asked : 0;
    const leftOut =
      skipped > 0 && skipped >= removed.length
        ? `Fica de fora: ${
            skipped > 1
              ? `parcelas ${asked} a ${current_installment - 1}`
              : `parcela ${asked}`
          }, ${toReais(
            toCents(installment_value) * skipped,
          )} no total, porque o fintrack só aceita a partir da última fatura fechada.`
        : removed.length > 0 &&
          `Com a exclusão, sai do cartão ${from.name} o que esta compra tem nas faturas já fechadas de ${removedValue}.`;

    const isOtherMonth =
      input.invoice_month && input.invoice_month !== invoice_month;
    const hasToAsk = leftOut || isOtherMonth;

    return {
      record_again,
      nextStep: [
        'Para corrigir, grave outra com os campos de record_again e depois exclua esta com delete_record.',
        hasToAsk &&
          invoice_month &&
          `A nova começa na parcela ${current_installment}, na fatura de ${invoice_month}.`,
        leftOut,
        hasToAsk && 'Pergunte à pessoa se é isso.',
      ]
        .filter(Boolean)
        .join(' '),
    };
  }

  if (!record_again && isSameCard && purchase.anchorInvoiceMonth) {
    return {
      nextStep:
        'Por esses dados, a última parcela caiu antes da última fatura fechada. Pergunte à pessoa se a compra já terminou: se for isso, exclua esta com delete_record.',
    };
  }

  const isAboutNumber = input.current_installment || input.invoice_month;

  return {
    nextStep: [
      record_again
        ? `Não corrija gravando outra: com a exclusão desta, sairia do cartão o que ela tem nas faturas já fechadas de ${removedValue}. Só faça isso se a pessoa disser que essas cobranças não existiram.`
        : `Também não dá para gravar outra: no cartão ${to.name}, a última parcela cairia antes da última fatura fechada.`,
      isSameCard &&
        isAboutNumber &&
        explainNumber(purchase, getInvoiceMonth(from.cycles, today)),
    ]
      .filter(Boolean)
      .join(' '),
  };
}

/** The installments in closed invoices that the purchase, recorded again, would not reach. */
function getRemovedInstallments(
  input: any,
  { anchorInvoiceMonth, installments }: Purchase,
  { date, invoice_month, current_installment }: NewPurchase,
  { from, to, today }: { from: Card; to: Card; today: Date },
) {
  // Without a current installment, the whole purchase goes along with its day.
  if (!invoice_month && !anchorInvoiceMonth) return [];

  const newMonth = getInvoiceMonth(to.cycles, new Date(date));
  // An installment keeps its number on another card, but can change month.
  const keepsNumbers =
    from.id !== to.id && !input.current_installment && !input.invoice_month;
  const isLeftOut = ({ number, invoiceMonth }: Purchase['installments'][0]) => {
    const month = getMonthKey(invoiceMonth);
    if (!invoice_month) return month !== newMonth;

    return keepsNumbers
      ? number < current_installment
      : month < parseMonthKey(invoice_month);
  };

  return installments.filter(
    (installment) =>
      reachesClosedInvoice(from, [installment], today) &&
      isLeftOut(installment),
  );
}

/** How to correct the number of an installment without recording the purchase again. */
function explainNumber(
  { anchorInvoiceMonth, installments }: Purchase,
  openMonth: number,
) {
  if (!anchorInvoiceMonth) {
    return installments.length === 1
      ? 'Para dividir esta compra em parcelas, envie de novo sem current_installment e sem invoice_month, com o dia da compra em date.'
      : 'Esta compra começou no fintrack, e as faturas seguem o dia dela: para mudar as parcelas de mês, corrija só date.';
  }

  const anchorMonth = getMonthKey(anchorInvoiceMonth);
  const current = installments.find(
    ({ invoiceMonth }) => getMonthKey(invoiceMonth) === openMonth,
  );

  return current
    ? `Na fatura aberta, a de ${formatMonthKey(openMonth)}, cai a parcela ${
        current.number
      }. Para corrigir o número, envie só current_installment, com o dessa fatura, a partir de ${
        openMonth - anchorMonth + 1
      }.`
    : `Nenhuma parcela cai na fatura aberta. Para corrigir o número, envie current_installment com o da parcela de ${formatMonthKey(
        anchorMonth,
      )}, e esse mês em invoice_month.`;
}

const toReais = (cents: number) => `R$ ${fromCents(cents).toFixed(2)}`;
