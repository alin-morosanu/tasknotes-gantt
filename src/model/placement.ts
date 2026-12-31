import { addWorkMinutes, endOfWorkday, snapBackward, snapForward, startOfWorkday,
  subWorkMinutes, type WorkingCalendar, type WorkWindow } from './calendar';
import { startOfDay, startOfNextDay } from './dates';
import type { Bound } from './constraints';

/** Round in the direction of the constraint. A date-only start cannot mean after lunch. */
export function firstOpening(cal: WorkingCalendar, ms: number): number {
  const open = snapForward(cal, ms);
  const start = startOfWorkday(cal, open);
  return start >= ms ? start : snapForward(cal, startOfNextDay(open));
}

export function lastClosing(cal: WorkingCalendar, ms: number): number {
  const close = snapBackward(cal, ms);
  const end = endOfWorkday(cal, close - 1);
  return end <= ms ? end : snapBackward(cal, startOfDay(close - 1));
}

/** Use the day just finished for a 24:00 close. An exclusive due names the next opening. */
export function dueDay(cal: WorkingCalendar, endMs: number, inclusive: boolean): number {
  const day = startOfDay(endMs - 1);
  return inclusive ? day : startOfDay(snapForward(cal, startOfNextDay(day)));
}

export function withinBounds(span: WorkWindow, bounds: readonly Bound[], direction: 1 | -1 = 1): boolean {
  return bounds.every(bound =>
    direction * ((bound.field === 'start' ? span.startMs : span.endMs) - bound.ms) >= 0);
}

/** Return the span as it will be read back from the actual fields, including all-day rounding. */
export function placeWork(
  cal: WorkingCalendar, anchor: number, minutes: number, direction: 1 | -1,
  timedStart: boolean, timedEnd: boolean, inclusive: boolean
): WorkWindow {
  let startMs: number;
  let endMs: number;
  if (direction > 0) {
    startMs = timedStart ? snapForward(cal, anchor) : firstOpening(cal, anchor);
    endMs = addWorkMinutes(cal, startMs, minutes);
    if (!timedEnd && minutes > 0) {
      endMs = inclusive ? endOfWorkday(cal, endMs - 1) : startOfWorkday(cal, dueDay(cal, endMs, false));
    }
  } else {
    endMs = timedEnd ? snapBackward(cal, anchor)
      : inclusive ? lastClosing(cal, anchor) : startOfWorkday(cal, snapBackward(cal, anchor + 1));
    startMs = subWorkMinutes(cal, endMs, minutes);
    if (!timedStart && minutes > 0) startMs = startOfWorkday(cal, startMs);
  }
  return { startMs, endMs };
}
