import type { TaskIdentification } from '../types';
import { settleHours, shifts, type WorkInterval, type WorkingCalendar } from '../model/calendar';
import { joinHours, parseHolidays, parseWorkingHours, WEEK } from '../model/calendar-input';
import { isExcludedPath } from './identify';

function weeklyPattern(pattern: unknown): boolean[] {
  const parts = typeof pattern === 'string' ? pattern.trim().toUpperCase().split(';') : [];
  const byDay = parts.find(part => part.startsWith('BYDAY='))?.slice(6).split(',') ?? [];
  if (parts.length !== 2 || !parts.includes('FREQ=WEEKLY') || !byDay.length ||
    byDay.some(day => !WEEK.includes(day)) || new Set(byDay).size !== byDay.length) {
    throw new Error('Use a weekly rule such as FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR.');
  }
  return WEEK.map(day => byDay.includes(day));
}

interface Availability {
  days: boolean[];
  /** Null when the block names no hours, so its days use the usual ones. */
  hours: WorkInterval[] | null;
}

/** The days of a block, or null for a valid rule that is not a plain weekly list. */
function blockDays(pattern: unknown): boolean[] | null {
  const parts = typeof pattern === 'string' ? pattern.toUpperCase().split(';').map(part => part.trim()).filter(Boolean) : [];
  if (!parts.some(part => /^FREQ=\w/.test(part))) return weeklyPattern(pattern);
  // Neither of these changes which days a weekly rule covers.
  const rule = parts.filter(part => part !== 'INTERVAL=1' && !part.startsWith('WKST='));
  const byDay = rule.find(part => part.startsWith('BYDAY='));
  if (rule.length !== 2 || !rule.includes('FREQ=WEEKLY') || !byDay) return null;
  return weeklyPattern(`FREQ=WEEKLY;BYDAY=${[...new Set(byDay.slice(6).split(','))].join()}`);
}

/**
 * Extra days and hours. The format is shared with another plugin, so a block that is valid
 * there must never make the calendar fail here. Rules this planner cannot follow are
 * skipped and counted, as they were before blocks were read at all.
 */
function readAvailability(value: unknown): { blocks: Availability[]; ignored: number } {
  if (value == null) return { blocks: [], ignored: 0 };
  if (!Array.isArray(value)) throw new Error('Expected a list of blocks, each with a pattern and hours.');
  const blocks: Availability[] = [];
  let ignored = 0;
  for (const [i, entry] of (value as unknown[]).entries()) {
    try {
      const { pattern, hours } = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
      if (hours != null && !Array.isArray(hours)) throw new Error('Write hours as a list of time ranges.');
      const days = blockDays(pattern);
      if (!days) {
        ignored++;
        continue;
      }
      const ranges = (hours ?? []).flatMap((line: unknown) => parseWorkingHours([line]));
      blocks.push({ days, hours: ranges.length ? ranges : null });
    } catch (error) {
      throw new Error(`Block ${i + 1}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { blocks, ignored };
}

export interface CalendarNote {
  calendar: WorkingCalendar;
  description?: string;
  /** Something in the note that the calendar leaves out. */
  notice?: string;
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
    field = 'availability';
    const { blocks, ignored } = readAvailability(data[field]);
    field = 'pattern';
    // Blocks without a pattern are the whole week. Without either, the local days apply.
    const pattern = field in data ? weeklyPattern(data[field])
      : blocks.length ? WEEK.map(() => false) : local.workdays;
    field = 'working_hours';
    const hours = data[field];
    if (field in data && !Array.isArray(hours)) throw new Error('Expected a list of time ranges.');
    const intervals = Array.isArray(hours) ? parseWorkingHours(hours) : shifts(local);
    const inherited = 'working_hours' in data ? undefined : local.hoursByDay;
    const workdays = pattern.map((open, day) => open || blocks.some(block => block.days[day]));
    // A day in the pattern and in a block has both sets of hours, as the format defines it.
    const hoursByDay = blocks.length ? pattern.map((open, day) => {
      const own = blocks.filter(block => block.days[day]);
      const usual = inherited?.[day] ?? intervals;
      return own.length ? joinHours([...(open ? usual : []), ...own.flatMap(block => block.hours ?? usual)]) : inherited?.[day];
    }) : inherited;
    field = 'non_working';
    const closed = field in data ? data[field] : [];
    if (!Array.isArray(closed)) throw new Error('Expected a list of dates or date and name pairs.');
    const { holidays, holidayNames } = parseHolidays(closed);
    return {
      description: description?.trim(),
      ...(ignored ? { notice: `${ignored} availability ${ignored === 1 ? 'block is' : 'blocks are'} ignored. Only weekly rules with a list of days are supported.` } : {}),
      calendar: settleHours({
        workdays, intervals, dayStartMinutes: intervals[0]!.start,
        dayEndMinutes: intervals[intervals.length - 1]!.end,
        ...(hoursByDay ? { hoursByDay } : {}),
        holidays: new Set(holidays), holidayNames: new Map(Object.entries(holidayNames))
      })
    };
  } catch (error) {
    throw new Error(`${path || 'Calendar'} (${field}): ${error instanceof Error ? error.message : String(error)}`);
  }
}
