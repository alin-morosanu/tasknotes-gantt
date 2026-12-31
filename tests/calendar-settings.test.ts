import { describe, expect, it } from 'vitest';
import { addWorkMinutes, minutesPerDay, shifts } from '../src/model/calendar';
import { parseWorkingHours, parseHolidays } from '../src/model/calendar-input';
import { parseTaskDate, formatTaskDate } from '../src/model/dates';
import { applyWorkingHours, calendarFrom, mergeSettings } from '../src/settings/defaults';
import { weekSummary } from '../src/settings/calendar-editor';

describe('calendar settings upgrades', () => {
  const legacy = {
    dayStartMinutes: 510, dayEndMinutes: 990,
    holidays: ['2027-01-01'], workdays: [false, true, true, true, true, true, false],
    capacityOverrides: { QA: 180 }, defaultCapacityMinutesPerDay: 360
  };

  it('honours existing hours, days off and capacity without enabling new scheduling rules', () => {
    const settings = mergeSettings(legacy);
    expect(settings.workingDayScheduling).toBe(false);
    expect(settings.snapToWorkingDays).toBe(false);
    expect(settings.hourStepMinutes).toBe(15);
    const cal = calendarFrom(settings);
    expect(shifts(cal)).toEqual([{ start: 510, end: 990 }]);
    const end = addWorkMinutes(cal, parseTaskDate('2026-12-31T16:00')!.ms, 60);
    expect(formatTaskDate(end, false)).toBe('2027-01-04T09:00');
    expect(mergeSettings(JSON.parse(JSON.stringify(settings)))).toEqual(settings);
  });

  it('round-trips the workshop without changing the independent resource limit', () => {
    const draft = mergeSettings(legacy);
    applyWorkingHours(draft, parseWorkingHours(['08:00-13:00', '14:00-18:00']));
    Object.assign(draft, parseHolidays([{ date: '2027-01-01', name: 'New Year' }]));
    draft.workdays = [false, true, true, true, true, true, true];
    draft.hourStepMinutes = 30;
    draft.snapToWorkingDays = true;
    const settings = mergeSettings(JSON.parse(JSON.stringify(draft)));
    expect(settings).toEqual(draft);
    expect(settings).toMatchObject({
      dayStartMinutes: 480, dayEndMinutes: 1080, defaultCapacityMinutesPerDay: 360,
      capacityOverrides: { QA: 180 }, workingDayScheduling: false
    });
    const cal = calendarFrom(settings);
    expect(weekSummary(cal)).toBe('6 working days · 9h per day · 54h per week');
    expect(cal.holidayNames?.get('2027-01-01')).toBe('New Year');
  });

  it('falls back to the previous window when saved intervals are malformed', () => {
    for (const workingHours of [[null], [{ start: 900, end: 100 }], { start: 1 }]) {
      const settings = mergeSettings({ ...legacy, workingHours, hourStepMinutes: -1, zoom: 'invalid' });
      expect(minutesPerDay(calendarFrom(settings))).toBe(480);
      expect(settings.hourStepMinutes).toBe(15);
      expect(settings.zoom).toBe('week');
    }
  });
});
