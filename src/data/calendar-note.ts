import type { TaskIdentification } from '../types';
import { shifts, type WorkingCalendar } from '../model/calendar';
import { parseHolidays, parseWorkingHours } from '../model/calendar-input';
import { isExcludedPath } from './identify';

const WEEK = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

function weeklyPattern(pattern: unknown): boolean[] {
  const parts = typeof pattern === 'string' ? pattern.trim().toUpperCase().split(';') : [];
  const byDay = parts.find(part => part.startsWith('BYDAY='))?.slice(6).split(',') ?? [];
  if (parts.length !== 2 || !parts.includes('FREQ=WEEKLY') || !byDay.length ||
    byDay.some(day => !WEEK.includes(day)) || new Set(byDay).size !== byDay.length) {
    throw new Error('Use a weekly rule such as FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR.');
  }
  return WEEK.map(day => byDay.includes(day));
}

export interface CalendarNote {
  calendar: WorkingCalendar;
  description?: string;
}

/** Resolve exactly one Markdown path, with the same exclusions and validation in both readers. */
export function readCalendarNote(
  path: string, ident: TaskIdentification, local: WorkingCalendar,
  read: (path: string) => Record<string, unknown> | null
): CalendarNote {
  let field = 'calendar note';
  try {
    if (!path.endsWith('.md') || path.trim() !== path || /[\\:]|\p{Cc}/u.test(path) ||
      path.split('/').some(part => !part || part.startsWith('.'))) {
      throw new Error('Enter a full vault-relative Markdown path such as Calendars/Team.md.');
    }
    if (isExcludedPath(path, ident)) throw new Error('This folder is excluded in TaskNotes.');
    const data = read(path);
    if (!data) throw new Error('File not found or unavailable. Check its path.');
    field = 'tngantt';
    if (data[field] !== 'calendar') throw new Error('Check the YAML frontmatter and set tngantt to calendar.');
    field = 'description';
    const description = data[field];
    if (description != null && typeof description !== 'string') throw new Error('Expected text.');
    field = 'pattern';
    const workdays = field in data ? weeklyPattern(data[field]) : local.workdays;
    field = 'working_hours';
    const hours = data[field];
    if (field in data && !Array.isArray(hours)) throw new Error('Expected a list of time ranges.');
    const intervals = Array.isArray(hours) ? parseWorkingHours(hours) : shifts(local);
    field = 'non_working';
    const closed = field in data ? data[field] : [];
    if (!Array.isArray(closed)) throw new Error('Expected a list of dates or date and name pairs.');
    const { holidays, holidayNames } = parseHolidays(closed);
    return {
      description: description?.trim(),
      calendar: {
        workdays, intervals, dayStartMinutes: intervals[0]!.start,
        dayEndMinutes: intervals[intervals.length - 1]!.end,
        holidays: new Set(holidays), holidayNames: new Map(Object.entries(holidayNames))
      }
    };
  } catch (error) {
    throw new Error(`${path || 'Calendar'} (${field}): ${error instanceof Error ? error.message : String(error)}`);
  }
}
