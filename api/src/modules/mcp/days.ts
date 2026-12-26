import { BadRequestException } from '@nestjs/common';
import { getToday, toCalendarDate, toNoonUtc } from 'src/shared/calendar';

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
