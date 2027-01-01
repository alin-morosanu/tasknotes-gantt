import { dayOffName, openWindows, type WorkingCalendar } from '../model/calendar';
import { DAY_MS, formatTaskDate, startOfNextDay } from '../model/dates';

/** A closed interval occupies a single shared coordinate. Spans ending at
 * that point use the prior close. Starts use the following opening. */
export interface TimeBreak {
  startMs: number;
  endMs: number;
  elapsed: number;
  holidays: string[];
}

function lastAt(breaks: readonly TimeBreak[], field: 'elapsed' | 'startMs', value: number): number {
  let lo = 0;
  let hi = breaks.length;
  while (lo < hi) {
    const middle = Math.floor((lo + hi) / 2);
    if (breaks[middle]![field] <= value) lo = middle + 1;
    else hi = middle;
  }
  return lo - 1;
}

/** Prefix sums of real working milliseconds, including days with clock changes.
 * Only time closed on every calendar is removed, so each row keeps its own hours.
 * The index is built once per set of calendars and range, whatever the pixel density. */
export class WorkingAxis {
  private constructor(readonly originMs: number, private breaks: readonly TimeBreak[]) {}

  static build(calendars: readonly WorkingCalendar[], origin: number, end: number): WorkingAxis | null {
    if (!Number.isFinite(end - origin) || end <= origin || end - origin > 20_001 * DAY_MS) return null;
    const breaks: TimeBreak[] = [];
    let elapsed = 0;
    let cursor = origin;
    let holidays: string[] = [];
    const closeUntil = (ms: number) => {
      if (cursor < ms) breaks.push({ startMs: cursor, endMs: ms, elapsed, holidays });
      holidays = [];
    };
    let day = origin;
    for (let i = 0; day < end; day = startOfNextDay(day), i++) {
      if (i >= 20_000) return null;
      const date = formatTaskDate(day, true);
      if (calendars.every(cal => cal.holidays.has(date))) holidays.push(dayOffName(calendars, date));
      for (const window of openWindows(calendars, day)) {
        if (window.endMs <= cursor || window.startMs >= end) continue;
        const start = Math.max(cursor, window.startMs);
        closeUntil(start);
        cursor = Math.min(end, window.endMs);
        elapsed += cursor - start;
      }
    }
    if (elapsed <= 0) return null;
    closeUntil(end);
    return new WorkingAxis(origin, breaks);
  }

  elapsed(ms: number): number {
    const gap = this.breaks[lastAt(this.breaks, 'startMs', ms)];
    return gap ? gap.elapsed + Math.max(0, ms - gap.endMs) : ms - this.originMs;
  }

  instant(elapsed: number, edge: 'start' | 'end' = 'start'): number {
    // Round off the floating-point error of x -> duration, especially at a seam.
    const time = Math.round(elapsed);
    const gap = this.breaks[lastAt(this.breaks, 'elapsed', time)];
    if (!gap) return this.originMs + time;
    if (time === gap.elapsed && edge === 'end') return gap.startMs;
    return gap.endMs + (time - gap.elapsed);
  }

  closedAt(ms: number): TimeBreak | undefined {
    const gap = this.breaks[lastAt(this.breaks, 'startMs', ms)];
    return gap && ms < gap.endMs ? gap : undefined;
  }

  between(from: number, to: number): readonly TimeBreak[] {
    const start = lastAt(this.breaks, 'elapsed', Math.ceil(from) - 1) + 1;
    return this.breaks.slice(start, lastAt(this.breaks, 'elapsed', Math.floor(to)) + 1);
  }
}
