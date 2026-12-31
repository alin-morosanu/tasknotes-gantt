import { calendarFrom, mergeSettings } from '../../src/settings/defaults';
import { parseTaskDate } from '../../src/model/dates';
import { makeTask } from './build';
import type { GanttTask } from '../../src/types';

export const workshop = mergeSettings({
  workdays: [false, true, true, true, true, true, true],
  workingHours: [{ start: 480, end: 780 }, { start: 840, end: 1080 }],
  workingDayScheduling: true,
  holidays: ['2027-01-01'],
  holidayNames: { '2027-01-01': 'New Year' }
});
export const calendar = calendarFrom(workshop);
export const at = (date: string) => parseTaskDate(date)!.ms;
export const geometry = {
  calendar, dueDateInclusive: true, defaultDurationMinutes: 540, todayMs: at('2026-12-31T08:00')
};
export const work = (path: string, start: string, end: string | null, over: Partial<GanttTask> = {}) => makeTask({
  path, title: path, scheduled: parseTaskDate(start), due: parseTaskDate(end), timeEstimate: 540, ...over
});
