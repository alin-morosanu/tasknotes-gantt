import { MINUTE_MS, addDays, startOfDay, startOfNextDay, formatTaskDate } from './dates';

/**
 * A working calendar: which days count as work, and which part of each day.
 *
 * All duration arithmetic in the Gantt runs through here rather than over wall-clock
 * time, so a 480-minute estimate spans one working day rather than eight hours that
 * might land on a Sunday night.
 */
export interface WorkInterval {
  /** Local minutes after midnight, start inclusive and end exclusive. */
  start: number;
  end: number;
}

export interface WorkWindow {
  startMs: number;
  endMs: number;
}

export interface WorkingCalendar {
  /** When omitted, the legacy start and end describe a single shift. */
  intervals?: readonly WorkInterval[];
  holidayNames?: ReadonlyMap<string, string>;
  /** Indexed by `Date.getDay()`, 0 = Sunday. */
  workdays: readonly boolean[];
  /** Minutes past local midnight when the working day starts. */
  dayStartMinutes: number;
  /** Minutes past local midnight when the working day ends. */
  dayEndMinutes: number;
  /** Non-working dates as `YYYY-MM-DD`, on top of the weekly pattern. */
  holidays: ReadonlySet<string>;
}

/** The calendar one task follows, where it came from and whether it can be relied on. */
export interface TaskCalendar {
  calendar: WorkingCalendar;
  source: 'task' | 'project' | 'default';
  /** Path of the calendar note. Null for the local settings. */
  note: string | null;
  name: string;
  /** The project notes an inherited calendar came from, in path order. */
  projects: readonly string[];
  /**
   * Why the links did not settle on one usable calendar, and what to do about it.
   * `calendar` is then only a fallback to draw with. Automatic edits must not use it.
   */
  problem?: string;
}

/** What a task's hours are measured on. The vault default until assignments are on. */
export function calendarOf(task: { calendar?: TaskCalendar } | undefined, standard: WorkingCalendar): WorkingCalendar {
  return task?.calendar?.calendar ?? standard;
}

/** Each calendar these tasks follow, once, by name. Empty while assignments are off. */
export function calendarsUsed(tasks: Iterable<{ calendar?: TaskCalendar }>): TaskCalendar[] {
  const found = new Map<string | null, TaskCalendar>();
  for (const { calendar } of tasks) if (calendar && !found.has(calendar.note)) found.set(calendar.note, calendar);
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name) || (a.note ?? '').localeCompare(b.note ?? ''));
}

export const DEFAULT_CALENDAR: WorkingCalendar = {
  workdays: [false, true, true, true, true, true, false],
  dayStartMinutes: 9 * 60,
  dayEndMinutes: 17 * 60,
  holidays: new Set()
};

/**
 * Cap on how many days the walkers will step through.
 *
 * A calendar with no working days would otherwise loop forever. `normalize` already
 * guards against that, but a misconfigured holiday set could still starve a long span,
 * and a Gantt must never hang the Obsidian UI thread.
 */
const MAX_DAY_STEPS = 20_000;

export function validIntervals(intervals: readonly WorkInterval[]): boolean {
  let previousEnd = 0;
  if (!intervals.length) return false;
  for (const interval of intervals) {
    if (!interval || !Number.isInteger(interval.start) || !Number.isInteger(interval.end) ||
      interval.start < previousEnd || interval.start >= interval.end || interval.end > 1440) return false;
    previousEnd = interval.end;
  }
  return true;
}

export function shifts(cal: WorkingCalendar): readonly WorkInterval[] {
  return cal.intervals ?? [{ start: cal.dayStartMinutes, end: cal.dayEndMinutes }];
}

/** Damaged saved data still needs a bounded, usable calendar. Editors validate before saving. */
export function normalizeCalendar(cal: WorkingCalendar): WorkingCalendar {
  const validWeek = cal.workdays.length === 7 && cal.workdays.some(Boolean);
  const valid = validIntervals(shifts(cal));
  if (valid && validWeek) return cal;
  const legacy = [{ start: cal.dayStartMinutes, end: cal.dayEndMinutes }];
  const intervals = valid ? shifts(cal) : validIntervals(legacy) ? legacy : shifts(DEFAULT_CALENDAR);
  return {
    ...cal, intervals,
    workdays: validWeek ? cal.workdays : [true, true, true, true, true, true, true],
    dayStartMinutes: intervals[0]!.start,
    dayEndMinutes: intervals[intervals.length - 1]!.end
  };
}

/** Nominal size of a workday, used for duration labels and float. */
/** Equal for calendars with the same hours and days off, whatever they are called. */
export function calendarKey(cal: WorkingCalendar): string {
  const { workdays, holidays } = normalizeCalendar(cal);
  const text = JSON.stringify([workdays, shifts(cal).map(({ start, end }) => [start, end]), [...holidays].sort()]);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function minutesPerDay(cal: WorkingCalendar): number {
  return shifts(cal).reduce((total, shift) => total + shift.end - shift.start, 0);
}

export function isWorkday(cal: WorkingCalendar, ms: number): boolean {
  return cal.workdays[new Date(ms).getDay()] === true &&
    (!cal.holidays.size || !cal.holidays.has(formatTaskDate(ms, true)));
}

/** Construct local wall time, including midnight at the end of the day. */
export function localMinute(ms: number, minutes: number): number {
  const date = new Date(ms);
  date.setHours(0, minutes, 0, 0);
  return date.getTime();
}

/** Use the first real opening and last real close on a clock-change day.
 * A local time alone can skip an opening or select the first of two closes.
 * A closed date still keeps its authored day, with the nominal endpoints. */
export function startOfWorkday(cal: WorkingCalendar, ms: number): number {
  return workWindows(cal, ms)[0]?.startMs ??
    localMinute(ms, cal.intervals?.[0]?.start ?? cal.dayStartMinutes);
}

export function endOfWorkday(cal: WorkingCalendar, ms: number): number {
  const windows = workWindows(cal, ms);
  const hours = cal.intervals;
  return windows[windows.length - 1]?.endMs ??
    localMinute(ms, hours?.[hours.length - 1]?.end ?? cal.dayEndMinutes);
}

/**
 * Actual open spans on one local day. Split at a clock change before clipping
 * shifts, so a missing hour contributes nothing and a repeated hour counts twice.
 */
export function workWindows(cal: WorkingCalendar, ms: number): WorkWindow[] {
  if (!isWorkday(cal, ms)) return [];
  const day = startOfDay(ms);
  const end = startOfNextDay(day);
  const windows: WorkWindow[] = [];
  const hours = shifts(cal);
  const append = (from: number, to: number) => {
    const clock = new Date(from);
    const zero = from - (clock.getHours() * 60 + clock.getMinutes()) * MINUTE_MS;
    for (const shift of hours) {
      const startMs = Math.max(from, zero + shift.start * MINUTE_MS);
      const endMs = Math.min(to, zero + shift.end * MINUTE_MS);
      if (startMs >= endMs) continue;
      const last = windows[windows.length - 1];
      if (last?.endMs === startMs) last.endMs = endMs;
      else windows.push({ startMs, endMs });
    }
  };
  const offset = new Date(day).getTimezoneOffset();
  if (offset === new Date(end - 1).getTimezoneOffset()) {
    append(day, end);
  } else {
    let low = day;
    let high = end;
    while (high - low > MINUTE_MS) {
      const mid = low + Math.floor((high - low) / (2 * MINUTE_MS)) * MINUTE_MS;
      if (new Date(mid).getTimezoneOffset() === offset) low = mid;
      else high = mid;
    }
    append(day, high);
    append(high, end);
  }
  return windows;
}

/** Time open on at least one calendar. Several calendars can share one timeline this way. */
export function openWindows(calendars: readonly WorkingCalendar[], ms: number): WorkWindow[] {
  const windows = calendars.flatMap(cal => workWindows(cal, ms)).sort((a, b) => a.startMs - b.startMs);
  const open: WorkWindow[] = [];
  for (const { startMs, endMs } of windows) {
    const last = open[open.length - 1];
    if (last && startMs <= last.endMs) last.endMs = Math.max(last.endMs, endMs);
    else open.push({ startMs, endMs });
  }
  return open;
}

/** A name only when every calendar agrees on it. One team's holiday is not everyone's. */
export function dayOffName(calendars: readonly WorkingCalendar[], date: string): string {
  const names = new Set(calendars.map(cal => cal.holidayNames?.get(date) || 'Day off'));
  return names.size === 1 ? [...names][0]! : 'Day off';
}

/** Walk in either direction. The day cursor is separate from the instant:
 * the end of a 24-hour shift is the next day's midnight. */
function walk(calendar: WorkingCalendar, ms: number, minutes: number, direction: 1 | -1): number {
  const cal = normalizeCalendar(calendar);
  let remaining = minutes * MINUTE_MS;
  let day = startOfDay(direction > 0 ? ms : ms - 1);
  for (let count = 0; count < MAX_DAY_STEPS; count++) {
    const windows = workWindows(cal, day);
    if (direction < 0) windows.reverse();
    for (const { startMs, endMs } of windows) {
      const cursor = direction > 0 ? Math.max(ms, startMs) : Math.min(ms, endMs);
      const available = direction > 0 ? endMs - cursor : cursor - startMs;
      if (available <= 0) continue;
      if (remaining <= available) return cursor + direction * remaining;
      remaining -= available;
    }
    day = startOfDay(addDays(day, direction));
  }
  return day;
}

export function snapForward(cal: WorkingCalendar, ms: number): number {
  return walk(cal, ms, 0, 1);
}

export function snapBackward(cal: WorkingCalendar, ms: number): number {
  return walk(cal, ms, 0, -1);
}

export function addWorkMinutes(cal: WorkingCalendar, fromMs: number, minutes: number): number {
  // A milestone at midnight on Sunday stays exactly where it is.
  return minutes === 0 ? fromMs : walk(cal, fromMs, Math.abs(minutes), minutes > 0 ? 1 : -1);
}

export function subWorkMinutes(cal: WorkingCalendar, fromMs: number, minutes: number): number {
  return addWorkMinutes(cal, fromMs, -minutes);
}

/** Clip a task to the open parts of one day. Shared by load and scheduling. */
export function workMinutesOnDay(cal: WorkingCalendar, day: number, from: number, to: number): number {
  let total = 0;
  for (const { startMs, endMs } of workWindows(cal, day)) {
    total += Math.max(0, Math.min(endMs, to) - Math.max(startMs, from));
  }
  return total / MINUTE_MS;
}

export function workMinutesBetween(cal: WorkingCalendar, fromMs: number, toMs: number): number {
  if (toMs < fromMs) return -workMinutesBetween(cal, toMs, fromMs);
  const c = normalizeCalendar(cal);
  let total = 0;
  let day = startOfDay(fromMs);
  for (let i = 0; i < MAX_DAY_STEPS && day < toMs; i++) {
    total += workMinutesOnDay(c, day, fromMs, toMs);
    day = startOfNextDay(day);
  }
  return total;
}

/** Whole working days spanned, for display as "3d" rather than "1440m". */
export function workDaysBetween(cal: WorkingCalendar, fromMs: number, toMs: number): number {
  return workMinutesBetween(cal, fromMs, toMs) / minutesPerDay(normalizeCalendar(cal));
}
