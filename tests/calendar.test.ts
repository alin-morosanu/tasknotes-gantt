import { describe, expect, it } from 'vitest';
import {
  addWorkMinutes,
  DEFAULT_CALENDAR,
  isWorkday,
  minutesPerDay,
  normalizeCalendar,
  snapBackward,
  snapForward,
  startOfWorkday,
  endOfWorkday,
  workWindows,
  subWorkMinutes,
  workDaysBetween,
  workMinutesBetween,
  type WorkingCalendar
} from '../src/model/calendar';
import { parseTaskDate, startOfNextDay } from '../src/model/dates';
import { parseHolidays, parseWorkingHours, validateWeek } from '../src/model/calendar-input';

const cal = DEFAULT_CALENDAR;
const at = (s: string) => parseTaskDate(s)!.ms;
const show = (ms: number) => {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

describe('split shifts and named holidays', () => {
  const workshop: WorkingCalendar = {
    workdays: [false, true, true, true, true, true, true],
    dayStartMinutes: 480, dayEndMinutes: 1080,
    intervals: parseWorkingHours(['08:00-13:00', '14:00-18:00']),
    holidays: new Set(['2027-01-01']),
    holidayNames: new Map([['2027-01-01', 'New Year']])
  };
  const thursday = (time: string) => at('2026-12-31T' + time);

  it('counts only open intervals in either direction', () => {
    expect(minutesPerDay(workshop)).toBe(540);
    expect(addWorkMinutes(workshop, thursday('12:00'), 120)).toBe(thursday('15:00'));
    expect(subWorkMinutes(workshop, thursday('15:00'), 120)).toBe(thursday('12:00'));
    expect(workMinutesBetween(workshop, thursday('13:00'), thursday('14:00'))).toBe(0);
    expect(workMinutesBetween(workshop, thursday('15:00'), thursday('12:00'))).toBe(-120);
    expect(addWorkMinutes(workshop, thursday('13:30'), 0)).toBe(thursday('13:30'));
  });

  it('keeps exact end boundaries, skips lunch and skips the closed Friday', () => {
    expect(addWorkMinutes(workshop, thursday('12:00'), 60)).toBe(thursday('13:00'));
    expect(snapForward(workshop, thursday('13:00'))).toBe(thursday('14:00'));
    expect(snapBackward(workshop, thursday('14:00'))).toBe(thursday('13:00'));
    expect(workWindows(workshop, at('2027-01-01'))).toEqual([]);
    expect(show(addWorkMinutes(workshop, thursday('17:00'), 120))).toBe('2027-01-02 09:00');
    for (const minutes of [1, 60, 115, 540, 541, 10000]) {
      const start = thursday('12:00');
      const end = addWorkMinutes(workshop, start, minutes);
      expect(workMinutesBetween(workshop, start, end)).toBe(minutes);
      expect(subWorkMinutes(workshop, end, minutes)).toBe(start);
    }
  });

  it.each([
    '2027-03-28', '2027-10-31', '2027-09-05', '2027-03-14', '2027-04-30'
  ])('preserves local boundaries and elapsed work on %s', (date) => {
    const allWeek = { ...workshop, workdays: Array<boolean>(7).fill(true) };
    const start = at(date);
    expect(startOfWorkday(allWeek, start)).toBe(at(date + 'T08:00'));
    expect(endOfWorkday(allWeek, start)).toBe(at(date + 'T18:00'));
    const full = { ...allWeek, intervals: parseWorkingHours(['00:00-24:00']) };
    const end = endOfWorkday(full, start);
    const d = new Date(start);
    expect(end).toBe(new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime());
    expect(startOfNextDay(start)).toBe(end);
    const elapsed = (end - start) / 60_000;
    expect(workMinutesBetween(full, start, end)).toBe(elapsed);
    expect(subWorkMinutes(full, end, elapsed)).toBe(start);
    expect(addWorkMinutes(full, start, elapsed)).toBe(end);
    expect(subWorkMinutes(full, end, elapsed + 30)).toBe(start - 30 * 60_000);
    const repeated = { ...full, intervals: parseWorkingHours(['01:15-01:45']) };
    let open = 0;
    for (let t = start; t < end; t += 60_000) {
      const clock = new Date(t);
      if (clock.getHours() === 1 && clock.getMinutes() >= 15 && clock.getMinutes() < 45) open++;
    }
    expect(workMinutesBetween(repeated, start, end)).toBe(open);
  });

  it.each([
    ['2027-03-28', '01:30-02:15'], ['2027-10-31', '01:15-01:45'],
    ['2027-04-04', '01:30-01:45'], ['2027-10-03', '02:15-03:45']
  ])('uses actual shift boundaries for date-only tasks on %s (%s)', (date, hours) => {
    const day = at(date);
    const cal = { ...workshop, workdays: Array<boolean>(7).fill(true), intervals: parseWorkingHours([hours]) };
    const spans = workWindows(cal, day);
    expect(spans.length).toBeGreaterThan(0);
    expect(startOfWorkday(cal, day)).toBe(spans[0]!.startMs);
    expect(endOfWorkday(cal, day)).toBe(spans[spans.length - 1]!.endMs);
  });

  it('checks calendar input before it is saved', () => {
    expect(parseHolidays(['2028-02-29', { date: '2027-01-01', name: 'New Year' }])).toEqual({
      holidays: ['2028-02-29', '2027-01-01'], holidayNames: { '2027-01-01': 'New Year' }
    });
    expect(() => parseHolidays(['2027-02-29'])).toThrow('valid');
    expect(() => parseHolidays(['2027-01-01', { date: '2027-01-01' }])).toThrow('more than once');
    expect(() => validateWeek(Array<boolean>(7).fill(false))).toThrow('working day');
    for (const ranges of [[], ['24:00-24:00'], ['09:00-09:00'], ['22:00-02:00'],
      ['09:00-12:01', '12:00-17:00'], ['13:00-18:00', '09:00-11:00'], ['09:60-17:10']]) {
      expect(() => parseWorkingHours(ranges)).toThrow();
    }
  });
});

// 2026-04-13 is a Monday; 2026-04-18/19 is the following weekend.
describe('isWorkday', () => {
  it('excludes weekends', () => {
    expect(isWorkday(cal, at('2026-04-13'))).toBe(true);
    expect(isWorkday(cal, at('2026-04-18'))).toBe(false);
    expect(isWorkday(cal, at('2026-04-19'))).toBe(false);
  });

  it('excludes configured holidays', () => {
    const withHoliday: WorkingCalendar = { ...cal, holidays: new Set(['2026-04-15']) };
    expect(isWorkday(withHoliday, at('2026-04-15'))).toBe(false);
    expect(isWorkday(withHoliday, at('2026-04-16'))).toBe(true);
  });
});

describe('snapping', () => {
  it('moves an instant before the working day to its start', () => {
    expect(show(snapForward(cal, at('2026-04-13T06:00')))).toBe('2026-04-13 09:00');
  });

  it('moves an instant after the working day to the next working morning', () => {
    expect(show(snapForward(cal, at('2026-04-13T20:00')))).toBe('2026-04-14 09:00');
  });

  it('skips the weekend when moving forward', () => {
    expect(show(snapForward(cal, at('2026-04-18T10:00')))).toBe('2026-04-20 09:00');
  });

  it('leaves an instant already inside the working window alone', () => {
    expect(show(snapForward(cal, at('2026-04-13T11:30')))).toBe('2026-04-13 11:30');
    expect(show(snapBackward(cal, at('2026-04-13T11:30')))).toBe('2026-04-13 11:30');
  });

  it('moves backward to the previous working day end', () => {
    expect(show(snapBackward(cal, at('2026-04-20T06:00')))).toBe('2026-04-17 17:00');
  });
});

describe('addWorkMinutes', () => {
  it('stays inside one day when the work fits', () => {
    expect(show(addWorkMinutes(cal, at('2026-04-13T09:00'), 120))).toBe('2026-04-13 11:00');
  });

  it('rolls over into the next working day', () => {
    // 8h/day, so 10h from Monday 09:00 lands 2h into Tuesday.
    expect(show(addWorkMinutes(cal, at('2026-04-13T09:00'), 600))).toBe('2026-04-14 11:00');
  });

  it('skips the weekend', () => {
    // Friday 09:00 + 16h of work: 8h fills Friday, the next 8h fills Monday, because
    // Saturday and Sunday carry no working hours at all.
    expect(show(addWorkMinutes(cal, at('2026-04-17T09:00'), 960))).toBe('2026-04-20 17:00');
  });

  it('lands exactly on the day end without spilling into the next day', () => {
    expect(show(addWorkMinutes(cal, at('2026-04-13T09:00'), 480))).toBe('2026-04-13 17:00');
  });

  it('leaves a zero duration exactly where it is, even outside working hours', () => {
    const midnightSunday = at('2026-04-19');
    expect(addWorkMinutes(cal, midnightSunday, 0)).toBe(midnightSunday);
  });

  it('treats a negative duration as a rewind', () => {
    expect(show(addWorkMinutes(cal, at('2026-04-14T11:00'), -600))).toBe('2026-04-13 09:00');
  });
});

describe('subWorkMinutes', () => {
  it('is the inverse of addWorkMinutes across a weekend', () => {
    const start = at('2026-04-17T09:00');
    for (const minutes of [30, 480, 960, 2400]) {
      const end = addWorkMinutes(cal, start, minutes);
      expect(show(subWorkMinutes(cal, end, minutes))).toBe(show(start));
    }
  });

  it('infers a start for a due-only task', () => {
    // Due Friday end of day, 2 working days of effort, so it starts Thursday morning.
    expect(show(subWorkMinutes(cal, at('2026-04-17T17:00'), 960))).toBe('2026-04-16 09:00');
  });
});

describe('workMinutesBetween', () => {
  it('counts only working time across a weekend', () => {
    expect(workMinutesBetween(cal, at('2026-04-17T09:00'), at('2026-04-20T17:00'))).toBe(960);
  });

  it('returns zero for a span entirely outside working hours', () => {
    expect(workMinutesBetween(cal, at('2026-04-18T01:00'), at('2026-04-19T23:00'))).toBe(0);
  });

  it('is signed, so it inverts cleanly', () => {
    const a = at('2026-04-13T09:00');
    const b = at('2026-04-15T09:00');
    expect(workMinutesBetween(cal, a, b)).toBe(960);
    expect(workMinutesBetween(cal, b, a)).toBe(-960);
  });

  it('agrees with addWorkMinutes for a range of durations', () => {
    const start = at('2026-04-13T09:00');
    for (const minutes of [0, 30, 480, 481, 960, 2400, 10_000]) {
      const end = addWorkMinutes(cal, start, minutes);
      expect(workMinutesBetween(cal, start, end)).toBeCloseTo(minutes, 6);
    }
  });

  it('reports whole working days for display', () => {
    expect(workDaysBetween(cal, at('2026-04-13T09:00'), at('2026-04-15T17:00'))).toBe(3);
  });
});

describe('normalizeCalendar', () => {
  it('repairs a calendar with no working days rather than looping forever', () => {
    const broken: WorkingCalendar = { ...cal, workdays: [false, false, false, false, false, false, false] };
    expect(normalizeCalendar(broken).workdays.every(Boolean)).toBe(true);
    // The real guarantee: these must terminate.
    expect(Number.isFinite(addWorkMinutes(broken, at('2026-04-13'), 480))).toBe(true);
    expect(Number.isFinite(workMinutesBetween(broken, at('2026-04-13'), at('2026-04-20')))).toBe(true);
  });

  it('repairs an inverted working window', () => {
    const broken: WorkingCalendar = { ...cal, dayStartMinutes: 17 * 60, dayEndMinutes: 9 * 60 };
    expect(minutesPerDay(normalizeCalendar(broken))).toBe(480);
  });

  it('supports a 24/7 calendar', () => {
    const always: WorkingCalendar = {
      workdays: [true, true, true, true, true, true, true],
      dayStartMinutes: 0,
      dayEndMinutes: 24 * 60,
      holidays: new Set()
    };
    expect(show(addWorkMinutes(always, at('2026-04-17T00:00'), 1440 * 3))).toBe('2026-04-20 00:00');
  });
});
