import { BadRequestException } from '@nestjs/common';
import { formatDay, getTodayForApi, parseDay, readPeriod } from './days';

// 22h on December 31 in São Paulo, already January 1 in UTC.
const NEW_YEARS_EVE = new Date('2027-01-01T01:00:00.000Z');

describe('getTodayForApi', () => {
  it('is still the 31st at 22h of the 31st in São Paulo', () => {
    expect(getTodayForApi(NEW_YEARS_EVE)).toBe('2026-12-31T12:00:00.000Z');
  });
});

describe('formatDay', () => {
  it('gives the day the site shows', () => {
    expect(formatDay(NEW_YEARS_EVE)).toBe('2026-12-31');
  });

  it.each([['2026-12-31'], ['2027-01-01'], ['2028-02-29']])(
    'returns %s as it came in',
    (day) => {
      expect(formatDay(new Date(parseDay('date', day)))).toBe(day);
    },
  );
});

describe('parseDay', () => {
  it('turns a day into noon UTC, the same day in São Paulo', () => {
    expect(parseDay('date', '2026-12-31')).toBe('2026-12-31T12:00:00.000Z');
  });

  it.each([
    ['2026-02-31'],
    ['2027-02-29'],
    ['2026-13-01'],
    ['2026-1-5'],
    ['31/12/2026'],
    ['2026-12-31T22:00:00Z'],
    ['hoje'],
    [''],
    [undefined],
  ])('refuses %p and names the field', (day) => {
    expect(() => parseDay('start_date', day)).toThrow(BadRequestException);
    expect(() => parseDay('start_date', day)).toThrow(/start_date/);
  });
});

describe('readPeriod', () => {
  const midnight = (day: string) => new Date(`${day}T00:00:00.000Z`);

  it('covers both days sent', () => {
    expect(
      readPeriod({ from: '2026-12-20', to: '2026-12-26' }, NEW_YEARS_EVE),
    ).toEqual({
      from: midnight('2026-12-20'),
      to: midnight('2026-12-26'),
      period: {
        from: '2026-12-20',
        to: '2026-12-26',
        today: '2026-12-31',
        today_weekday: 'quinta-feira',
      },
    });
  });

  it('is the current month in São Paulo when no day is sent', () => {
    expect(readPeriod({}, NEW_YEARS_EVE).period).toMatchObject({
      from: '2026-12-01',
      to: '2026-12-31',
    });
  });

  it.each([
    [{ from: '2026-12-01' }],
    [{ to: '2026-12-01' }],
    [{ from: '2026-12-02', to: '2026-12-01' }],
    [{ from: '2026-02-30', to: '2026-12-01' }],
    // The queries look two days ahead, and Prisma takes no year above 9999.
    [{ from: '2026-12-01', to: '9999-12-30' }],
  ])('refuses %p', (input) => {
    expect(() => readPeriod(input)).toThrow(BadRequestException);
  });
});
