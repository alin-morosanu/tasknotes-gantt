import { addWorkMinutes, endOfWorkday, snapBackward, snapForward, startOfWorkday,
  subWorkMinutes, type WorkingCalendar, type WorkWindow } from './calendar';
import type { GanttTask } from '../types';
import { formatEditTime, formatTaskDate, startOfDay, startOfNextDay } from './dates';
import type { Bound } from './constraints';
import { isMilestone } from './geometry';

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

/** An inferred edge on a timed task has the precision of the other edge.
 * It must stay inferred so an estimate never expands to a full day on readback. */
export function timedEdge(task: GanttTask, field: 'scheduled' | 'due'): boolean {
  return (task[field] ?? task[field === 'scheduled' ? 'due' : 'scheduled'])?.dateOnly === false;
}

/** Shared by chart pushes and generated working-time proposals. */
export function datesForPlacement(
  task: GanttTask, span: WorkWindow, inclusive: boolean
): { scheduled?: string; due?: string } {
  const fields: { scheduled?: string; due?: string } = {};
  const timedStart = timedEdge(task, 'scheduled');
  const timedEnd = timedEdge(task, 'due');
  if (isMilestone(task) && !timedStart && !timedEnd) {
    // An all-day milestone always names the day that just closed, even at 24:00.
    const date = formatTaskDate(span.endMs - 1, true);
    return { scheduled: date, due: date };
  }
  if (task.scheduled || !timedStart) {
    fields.scheduled = timedStart ? formatEditTime(span.startMs, task.scheduled) : formatTaskDate(span.startMs, true);
  }
  if (task.due || !timedEnd) {
    const end = inclusive && span.endMs > span.startMs ? span.endMs - 1 : span.endMs;
    fields.due = timedEnd ? formatEditTime(span.endMs, task.due) : formatTaskDate(end, true);
  }
  return fields;
}

/** Return the span as it will be read back from the actual fields, including all-day rounding. */
export function placeWork(
  cal: WorkingCalendar, anchor: number, minutes: number, direction: 1 | -1,
  task: GanttTask, inclusive: boolean
): WorkWindow {
  const timedStart = timedEdge(task, 'scheduled');
  const timedEnd = timedEdge(task, 'due');
  if (isMilestone(task) && !timedStart && !timedEnd) {
    // Use the same point as computeBar before scheduling any successor.
    const previous = lastClosing(cal, anchor);
    const point = direction < 0 || previous === anchor ? previous : endOfWorkday(cal, snapForward(cal, anchor));
    return { startMs: point, endMs: point };
  }
  let startMs: number;
  let endMs: number;
  if (direction > 0) {
    startMs = timedStart ? snapForward(cal, anchor) : firstOpening(cal, anchor);
    endMs = addWorkMinutes(cal, startMs, minutes);
    if (!timedEnd && minutes > 0) {
      endMs = inclusive ? endOfWorkday(cal, endMs - 1) : startOfWorkday(cal, dueDay(cal, endMs, false));
      // The all-day edge is fixed by its stored date. Absorb the rounding
      // at the precise edge so a partial day keeps its original duration.
      if (timedStart) startMs = subWorkMinutes(cal, endMs, minutes);
    }
  } else {
    endMs = timedEnd ? snapBackward(cal, anchor)
      : inclusive ? lastClosing(cal, anchor) : startOfWorkday(cal, snapBackward(cal, anchor + 1));
    startMs = subWorkMinutes(cal, endMs, minutes);
    if (!timedStart && minutes > 0) {
      startMs = startOfWorkday(cal, startMs);
      if (timedEnd) endMs = addWorkMinutes(cal, startMs, minutes);
    }
  }
  return { startMs, endMs };
}
