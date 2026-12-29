import { BadRequestException } from '@nestjs/common';
import {
  APP_TIME_ZONE,
  getDayInMonth,
  getMonthKey,
  getMonthStart,
  getToday,
  toCalendarDate,
  toNoonUtc,
} from 'src/shared/calendar';

const weekdayFormatter = new Intl.DateTimeFormat('pt-BR', {
  timeZone: APP_TIME_ZONE,
  weekday: 'long',
});

/** A day the person gave, as the API takes it: noon UTC is the same day in São Paulo. */
export function parseDay(field: string, day: string) {
  const instant = `${day}T12:00:00.000Z`;
  const date = new Date(instant);

  // February 31 becomes March 3 without a warning.
  if (Number.isNaN(date.getTime()) || date.toISOString() !== instant) {
    throw new BadRequestException(
      `Nada foi feito. O campo ${field} precisa de um dia que existe, no formato YYYY-MM-DD.`,
    );
  }

  return instant;
}

/** Today in São Paulo, as the API takes it. Only for creating: an edit keeps the stored date. */
export function getTodayForApi(now = new Date()) {
  return toNoonUtc(getToday(now)).toISOString();
}

/** The day the site shows for an instant. Not for `@db.Date` columns, which already hold a day. */
export function formatDay(instant: Date) {
  return toCalendarDate(instant).toISOString().slice(0, 10);
}

/** The day in a `@db.Date` column or in a calculation: midnight UTC. */
export const formatStoredDay = (day: Date) => formatDay(toNoonUtc(day));

/**
 * The calendar days a read covers: the two sent, or the current month. The
 * reply carries `period`, which also corrects a model that is on another day.
 */
export function readPeriod(
  input: { from?: string; to?: string },
  now = new Date(),
) {
  if (!input.from !== !input.to) {
    throw new BadRequestException(
      'Nada foi feito. Envie from e to juntos, ou nenhum dos dois para o mês atual.',
    );
  }

  const month = getMonthKey(getToday(now));
  const [from, to] = input.from
    ? ['from', 'to'].map((field) =>
        toCalendarDate(new Date(parseDay(field, input[field]))),
      )
    : [getMonthStart(month), getDayInMonth(month, 31)];
  if (from > to) {
    throw new BadRequestException(
      'Nada foi feito. O dia de from precisa vir antes do de to, ou ser o mesmo.',
    );
  }
  // The queries look a little past the end, and Prisma takes no year above 9999.
  if (to.getUTCFullYear() > 9998) {
    throw new BadRequestException(
      `Nada foi feito. O campo to vai até 9998-12-31. Para tudo até hoje, envie ${formatDay(
        now,
      )}.`,
    );
  }

  return {
    from,
    to,
    period: {
      from: formatStoredDay(from),
      to: formatStoredDay(to),
      today: formatDay(now),
      today_weekday: weekdayFormatter.format(now),
    },
  };
}
