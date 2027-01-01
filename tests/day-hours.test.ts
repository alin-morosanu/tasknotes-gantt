import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readCalendarNote } from '../src/data/calendar-note';
import {
  addWork, addWorkMinutes, calendarKey, DEFAULT_CALENDAR, endOfWorkday, minutesPerDay, oneDay, normalizeCalendar, shifts,
  startOfWorkday, weekMinutes, workDaysBetween, workMinutesBetween, type WorkingCalendar
} from '../src/model/calendar';
import { parseWorkingHours } from '../src/model/calendar-input';
import { formatTaskDate, parseTaskDate } from '../src/model/dates';
import { calendarFrom, localCalendarFrom, mergeSettings } from '../src/settings/defaults';
import { calendarSummary, dayHoursSummary, parseDayHours, weekSummary } from '../src/settings/calendar-editor';
import { parseFrontmatter, splitNote } from '../scripts/cli/vault';
import { CATALOG } from './fixtures/tasks';

const at = (date: string) => parseTaskDate(date)!.ms;
const show = (ms: number) => formatTaskDate(ms, false);
const load = (data: Record<string, unknown>, local: WorkingCalendar = DEFAULT_CALENDAR) =>
  readCalendarNote('Calendars/Side.md', CATALOG.identification, local, () => ({ tngantt: 'calendar', ...data }));
const block = (days: string, ...hours: string[]) => ({ pattern: `FREQ=WEEKLY;BYDAY=${days}`, ...(hours.length ? { hours } : {}) });
const week = (cal: WorkingCalendar) => cal.workdays.map((open, day) => open
  ? shifts(cal, day).map(({ start, end }) => `${start / 60}-${end / 60}`).join(' ') : '');

// The documented example. Monday to Wednesday 3h, Thursday and Friday 6h, Saturday 7h, Sunday 3h.
const source = parseFrontmatter(splitNote(fs.readFileSync(new URL('../docs/examples/Side-projects.md', import.meta.url), 'utf8')).frontmatter);
const side = load(source).calendar;

describe('a calendar note with availability blocks', () => {
  it('gives each weekday its own hours', () => {
    expect(week(side)).toEqual(['6-9', '18-21', '18-21', '18-21', '15-21', '15-21', '6-9 15-19']);
    expect(weekMinutes(side)).toBe(31 * 60);
  });

  it('opens a day that the pattern leaves out, and adds hours to one it includes', () => {
    const { calendar } = load({ pattern: 'FREQ=WEEKLY;BYDAY=MO,TU', working_hours: ['09:00-12:00'],
      availability: [block('TU,SA', '11:00-14:00'), block('SA', '15:00-16:00'), block('SU')] });
    // Tuesday joins both sets. Sunday has no hours of its own, so it uses the usual ones.
    expect(week(calendar)).toEqual(['9-12', '9-12', '9-14', '', '', '', '11-14 15-16']);
  });

  it('inherits local days and hours only where the note is silent', () => {
    const local = { ...DEFAULT_CALENDAR, hoursByDay: [, , , , , parseWorkingHours(['09:00-13:00'])] as WorkingCalendar['hoursByDay'] };
    const usual = ['', '9-17', '9-17', '9-17', '9-17', '9-13'];
    expect(week(load({}, local).calendar)).toEqual([...usual, '']);
    const pattern = 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR';
    const blocks = { pattern, availability: [block('SA', '10:00-12:00')] };
    expect(week(load(blocks, local).calendar)).toEqual([...usual, '10-12']);
    expect(week(load({ ...blocks, working_hours: ['08:00-16:00'] }, local).calendar)).toEqual(['', '8-16', '8-16', '8-16', '8-16', '8-16', '10-12']);
  });

  it('treats blocks without a pattern as the whole week', () => {
    // Otherwise the local 09:00-17:00 would be added to every evening.
    const { calendar } = load({ availability: [block('MO,TU', '18:00-21:00'), block('SA', '06:00-09:00')] });
    expect(week(calendar)).toEqual(['', '18-21', '18-21', '', '', '', '6-9']);
    expect(shifts(calendar)).toEqual(parseWorkingHours(['18:00-21:00']));
  });

  it('becomes an ordinary calendar when every open day has the same hours', () => {
    const plain = load({ pattern: 'FREQ=WEEKLY;BYDAY=MO,SA', working_hours: ['06:00-09:00'] }).calendar;
    expect(load({ availability: [block('MO', '06:00-09:00'), block('SA', '06:00-09:00')] }).calendar).toEqual(plain);
  });

  it('accepts every weekly block that the other plugin accepts', () => {
    const saturday = (over: Record<string, unknown>) => week(load({ pattern: 'FREQ=WEEKLY;BYDAY=MO', working_hours: ['09:00-12:00'],
      availability: [{ ...block('SA', '06:00-09:00'), ...over }] }).calendar)[6];
    for (const pattern of ['freq=weekly;byday=sa', 'BYDAY=SA;FREQ=WEEKLY', 'FREQ=WEEKLY;INTERVAL=1;WKST=MO;BYDAY=SA', 'FREQ=WEEKLY; BYDAY=SA,SA;']) {
      expect(saturday({ pattern })).toBe('6-9');
    }
    expect(saturday({ hours: [] })).toBe('9-12');
    expect(saturday({ hours: ['15:00-19:00', '06:00-09:00', '08:00-10:00'] })).toBe('6-10 15-19');
  });

  it('reads a note without blocks exactly as before', () => {
    for (const availability of [undefined, null, []]) {
      const { calendar, notice } = load({ pattern: 'FREQ=WEEKLY;BYDAY=MO', working_hours: ['09:00-12:00'], ...(availability === undefined ? {} : { availability }) });
      expect(Object.keys(calendar).sort()).toEqual(['dayEndMinutes', 'dayStartMinutes', 'holidayNames', 'holidays', 'intervals', 'workdays']);
      expect(notice).toBeUndefined();
    }
  });

  it.each([
    ['Saturday', 'Expected a list'], [['SA'], 'Block 1'], [[{ hours: ['06:00-09:00'] }], 'Block 1'],
    [[block('SA', '06:00-09:00'), block('XX', '06:00-09:00')], 'Block 2'], [[block('SA', '09:00-06:00')], 'Block 1'],
    [[{ ...block('SA'), hours: '06:00-09:00' }], 'Block 1'], [[{ pattern: 'SA', hours: ['06:00-09:00'] }], 'Block 1']
  ])('explains what is wrong with %j', (availability, message) => {
    expect(() => load({ availability })).toThrow(`Calendars/Side.md (availability): ${message}`);
  });

  it('skips a rule it cannot follow, as 0.3.7 does, and says so', () => {
    const rules = ['FREQ=MONTHLY;BYDAY=1SA', 'FREQ=WEEKLY;INTERVAL=2;BYDAY=SA', 'FREQ=DAILY', 'FREQ=WEEKLY', 'FREQ=WEEKLY;COUNT=3;BYDAY=SA'];
    const skipped = rules.map(pattern => ({ pattern, hours: ['06:00-09:00'] }));
    const note = load({ availability: [...skipped, block('SU', '06:00-09:00')], pattern: 'FREQ=WEEKLY;BYDAY=MO' });
    expect(week(note.calendar)).toEqual(['6-9', '9-17', '', '', '', '', '']);
    expect(calendarSummary(note)).toContain('5 availability blocks are ignored');
    // With nothing left to follow, the local week applies as it did before.
    expect(week(load({ availability: skipped }).calendar)).toEqual(week(DEFAULT_CALENDAR));
  });
});

describe('working through days of different lengths', () => {
  it.each([
    ['2027-01-08T17:00', 10, '2027-01-09T18:00', 1.52], ['2027-01-09T06:00', 7, '2027-01-09T19:00', 1],
    ['2027-01-10T06:00', 5, '2027-01-11T20:00', 1.67], ['2027-01-04T18:00', 31, '2027-01-10T09:00', 7]
  ])('from %s, %i hours end at %s', (from, hours, to, days) => {
    expect(show(addWorkMinutes(side, at(from), hours * 60))).toBe(to);
    expect(show(addWorkMinutes(side, at(to), -hours * 60))).toBe(from);
    expect(workMinutesBetween(side, at(from), at(to))).toBe(hours * 60);
    expect(workDaysBetween(side, at(from), at(to))).toBeCloseTo(days, 2);
    expect(workDaysBetween(side, at(to), at(from))).toBeCloseTo(-days, 2);
  });

  it('counts a whole Saturday and a whole Monday evening as one day each', () => {
    for (const day of ['2027-01-04', '2027-01-07', '2027-01-09', '2027-01-10']) {
      expect(workDaysBetween(side, at(day), at(day) + 864e5)).toBe(1);
    }
  });

  it('opens and closes each day at its own times, even on a holiday', () => {
    const closed = { ...side, holidays: new Set(['2027-01-09']) };
    for (const cal of [side, closed]) {
      expect([startOfWorkday(cal, at('2027-01-09')), endOfWorkday(cal, at('2027-01-09'))].map(show)).toEqual(['2027-01-09T06:00', '2027-01-09T19:00']);
    }
    expect(show(addWorkMinutes(closed, at('2027-01-08T17:00'), 600))).toBe('2027-01-11T21:00');
  });

  it('takes the length of a day from the day it lands on', () => {
    expect(['2027-01-04', '2027-01-08T21:00', '2027-01-09T19:00'].map(from => show(addWork(side, at(from), oneDay(side)))))
      .toEqual(['2027-01-04T21:00', '2027-01-09T19:00', '2027-01-10T09:00']);
    expect(oneDay(DEFAULT_CALENDAR)).toBe(480);
    expect(minutesPerDay(side)).toBeCloseTo(31 * 60 / 7);
  });

  it('works in whole days from an opening to a closing', () => {
    const closed = { ...side, holidays: new Set(['2027-01-09']) };
    const run = (cal: WorkingCalendar, from: string, days: number, direction?: -1) => show(addWork(cal, at(from), { days }, direction));
    expect([run(side, '2027-01-08T15:00', 2), run(side, '2027-01-08T15:01', 2), run(closed, '2027-01-08T15:00', 2)])
      .toEqual(['2027-01-09T19:00', '2027-01-10T09:00', '2027-01-10T09:00']);
    expect([run(side, '2027-01-10T09:00', 2, -1), run(side, '2027-01-10T08:59', 2, -1), run(closed, '2027-01-10T09:00', 2, -1)])
      .toEqual(['2027-01-09T06:00', '2027-01-08T15:00', '2027-01-08T15:00']);
  });
});

describe('calendars that look different but are not', () => {
  const usual = { ...DEFAULT_CALENDAR, intervals: parseWorkingHours(['09:00-17:00']) };
  const all = (hours: string) => Array.from({ length: 7 }, () => parseWorkingHours([hours]));

  it('keeps the fingerprint of every calendar that 0.3.7 could describe', () => {
    // Saved plans carry these. A new value would make a plan checked in 0.3.7 look out of date.
    expect(calendarKey(DEFAULT_CALENDAR)).toBe('37db8dd5');
    expect(calendarKey({ ...usual, holidays: new Set(['2027-01-01']) })).toBe('1ecd0a2e');
    expect(calendarKey({ ...usual, hoursByDay: all('09:00-17:00') })).toBe(calendarKey(usual));
    expect(calendarKey({ ...DEFAULT_CALENDAR, hoursByDay: all('06:00-09:00') })).toBe(calendarKey({ ...DEFAULT_CALENDAR, intervals: parseWorkingHours(['06:00-09:00']) }));
  });

  it('notices a change to one day, and ignores hours on a day that is closed', () => {
    const on = (day: number) => ({ ...usual, hoursByDay: all('09:00-17:00').map((hours, i) => i === day ? parseWorkingHours(['06:00-09:00']) : hours) });
    expect(new Set([usual, on(1), on(5), side].map(calendarKey)).size).toBe(4);
    expect(calendarKey(on(6))).toBe(calendarKey(usual));
  });

  it('drops damaged day hours instead of hanging or closing the day', () => {
    const broken = { ...usual, hoursByDay: [undefined, [{ start: 900, end: 100 }], [], parseWorkingHours(['06:00-09:00'])] };
    expect(week(normalizeCalendar(broken))).toEqual(['', '9-17', '9-17', '6-9', '9-17', '9-17', '']);
    expect(week(normalizeCalendar(side))).toEqual(week(side));
  });
});

describe('day hours in settings', () => {
  const rows = (...pairs: [string, string][]) => parseDayHours(pairs);

  it('starts empty and leaves older settings alone', () => {
    const settings = mergeSettings({ workdays: [false, true, true, true, true, true, false] });
    expect(settings.hoursByDay).toEqual({});
    expect(localCalendarFrom(settings).hoursByDay).toBeUndefined();
  });

  it('replaces the usual hours and survives a reload', () => {
    const settings = mergeSettings({ workdays: Array(7).fill(true), hoursByDay: rows(['sa', '06:00-09:00, 15:00-19:00'], ['Sunday', '06:00-09:00'], ['TH, Fri', '15:00-21:00']) });
    const again = mergeSettings(JSON.parse(JSON.stringify(settings)));
    expect(again).toEqual(settings);
    expect(week(calendarFrom(again))).toEqual(['6-9', '9-17', '9-17', '9-17', '15-21', '15-21', '6-9 15-19']);
  });

  it('keeps only the entries it can use from damaged settings', () => {
    const hoursByDay = { SA: [{ start: 360, end: 540 }], SU: [{ start: 9, end: 1 }], MO: 'late', XX: [{ start: 1, end: 2 }], TU: [] };
    expect(mergeSettings({ hoursByDay }).hoursByDay).toEqual({ SA: [{ start: 360, end: 540 }] });
    for (const bad of [null, [], 'SA', 5]) expect(mergeSettings({ hoursByDay: bad }).hoursByDay).toEqual({});
  });

  it.each([
    [[['', '06:00-09:00']], 'Row 1 needs days'], [[['S', '06:00-09:00']], 'Row 1 needs days'], [[['SA SU', '06:00-09:00']], 'Row 1 needs days'], [[['SA', '']], 'Row 1: '],
    [[['SA', '09:00-06:00']], 'Row 1: '], [[['SA', '06:00-09:00'], ['SU,SA', '06:00-09:00']], 'Row 2: Saturday already has hours'],
    [[['SA,SA', '06:00-09:00']], 'Row 1: Saturday already has hours']
  ] as [[string, string][], string][])('explains %j', (pairs, message) => {
    expect(() => rows(...pairs)).toThrow(message);
  });

  it('says when hours have no effect because their day is off', () => {
    const summary = (...pairs: [string, string][]) => dayHoursSummary(rows(...pairs), DEFAULT_CALENDAR.workdays);
    expect(summary()).toBe('Every working day uses the hours above');
    expect(summary(['FR', '06:00-09:00'])).toBe('1 day has its own hours');
    expect(summary(['FR, SA', '06:00-09:00'])).toBe('2 days have their own hours. Not used while off under Working days: Saturday');
    expect(localCalendarFrom(mergeSettings({ hoursByDay: rows(['SA', '06:00-09:00']) }))).toEqual(localCalendarFrom(mergeSettings({})));
  });
});

it('gives hours per day only when every day is as long', () => {
  expect(weekSummary(DEFAULT_CALENDAR)).toBe('5 working days · 8h per day · 40h per week');
  expect(weekSummary(side)).toBe('7 working days · hours vary by day · 31h per week');
  const shifted = { ...DEFAULT_CALENDAR, hoursByDay: [, , , , , parseWorkingHours(['06:00-14:00'])] as WorkingCalendar['hoursByDay'] };
  expect(weekSummary(shifted)).toBe('5 working days · 8h per day · 40h per week');
});
