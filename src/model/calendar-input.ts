import { validIntervals, type WorkInterval } from './calendar';
import { DAY_MS, formatTaskDate, parseTaskDate } from './dates';

/** Weekdays as calendar notes write them, indexed like `Date.getDay()`. */
export const WEEK = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
export const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Shared validation for the settings editor and calendar notes. */
export function validateWeek(workdays: readonly boolean[]): void {
  if (workdays.length !== 7 || !workdays.every(day => typeof day === 'boolean') || !workdays.some(Boolean)) {
    throw new Error('Choose at least one working day.');
  }
}

export function clockLabel(minute: number): string {
  return [Math.floor(minute / 60), minute % 60].map(n => String(n).padStart(2, '0')).join(':');
}

function clockMinute(value: string, end: boolean): number {
  if (end && value === '24:00') return 1440;
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!match) throw new Error('Use HH:MM for working hours. Only an end time can be 24:00.');
  return Number(match[1]) * 60 + Number(match[2]);
}

export function parseWorkingHours(lines: readonly unknown[]): WorkInterval[] {
  if (!lines.length) throw new Error('Add at least one working interval.');
  const hours = lines.map((line, i) => {
    const parts = typeof line === 'string' ? line.split('-').map(t => t.trim()) : [];
    if (parts.length !== 2) throw new Error(`Interval ${i + 1} must be a time range such as 08:00-13:00.`);
    const start = clockMinute(parts[0]!, false);
    const end = clockMinute(parts[1]!, true);
    if (end <= start) throw new Error(`Interval ${i + 1} must end later on the same day.`);
    return { start, end };
  });
  if (!validIntervals(hours)) throw new Error('Put intervals in time order and remove overlaps.');
  return hours;
}

/** Join hours from several sources. Ranges that meet or overlap become one. */
export function joinHours(hours: readonly WorkInterval[]): WorkInterval[] {
  const joined: WorkInterval[] = [];
  for (const { start, end } of [...hours].sort((a, b) => a.start - b.start)) {
    const last = joined[joined.length - 1];
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else joined.push({ start, end });
  }
  return joined;
}

/** Support both unnamed days off and { date, name } entries without normalizing invalid dates. */
export function parseHolidays(entries: readonly unknown[]): { holidays: string[]; holidayNames: Record<string, string> } {
  const dates = new Set<string>();
  const holidayNames: Record<string, string> = {};
  for (const [i, entry] of entries.entries()) {
    const record = entry && typeof entry === 'object' && !(entry instanceof Date)
      ? entry as Record<string, unknown> : null;
    const raw = record ? record['date'] : entry;
    const date = raw instanceof Date && Number.isFinite(raw.getTime()) && raw.getTime() % DAY_MS === 0
      ? raw.toISOString().slice(0, 10) : raw;
    const parsed = parseTaskDate(date);
    if (typeof date !== 'string' || !parsed?.dateOnly || formatTaskDate(parsed.ms, true) !== date) {
      throw new Error(`Holiday ${i + 1} needs a valid YYYY-MM-DD date.`);
    }
    if (dates.has(date)) throw new Error(`Holiday ${date} appears more than once.`);
    dates.add(date);
    if (!record) continue;
    const name = record['name'];
    if (name != null && typeof name !== 'string') throw new Error(`Holiday ${date} needs a text name.`);
    if (name?.trim()) holidayNames[date] = name.trim();
  }
  return { holidays: [...dates], holidayNames };
}
