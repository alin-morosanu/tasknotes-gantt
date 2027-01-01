import type { Bar, GanttTask } from '../types';
import {
  addWorkMinutes, calendarOf, snapBackward, snapForward, workMinutesBetween, type WorkingCalendar
} from './calendar';
import { formatEditTime, MINUTE_MS } from './dates';
import { isMilestone, usesExactTime } from './geometry';
import { reversible, type DragMode, type TaskDatePatch } from './reschedule';

export type MinuteStep = 15 | 30 | 60;
export type EditStep = 'day' | MinuteStep;

function stepPixels(pxPerDay: number, step: EditStep): number {
  return step === 'day' ? pxPerDay : pxPerDay * step / 1440;
}

/** A single step can be under four pixels during a pinch or at Quarter. */
export function dragThreshold(pxPerDay: number, step: EditStep): number {
  return Math.min(4, Math.max(2, stepPixels(pxPerDay, step)));
}

/** Round the change in position, never the authored time of day. */
export function dragSteps(pixels: number, pxPerDay: number, step: EditStep): number {
  return Math.sign(pixels) * Math.round(Math.abs(pixels) / stepPixels(pxPerDay, step));
}

/** All-day bodies move in days. At Hour every edge follows the hourly grid,
 * with confirmation before a resize adds a clock time. */
export function editStep(task: GanttTask, mode: DragMode, hourly: boolean, increment: MinuteStep): EditStep {
  if (!hourly) return 'day';
  if (mode !== 'move') return increment;
  const timed = task.scheduled?.dateOnly === false || task.due?.dateOnly === false;
  return timed || (!task.scheduled && !task.due) ? increment : 'day';
}

export function editReference(task: GanttTask, bar: Bar, mode: DragMode, workingHoursOnly = false) {
  // A task with only a deadline moves by that deadline. Its estimate still owns the start.
  const finish = mode === 'resize-end' ||
    (mode === 'move' && !!task.due && (!task.scheduled || isMilestone(task)));
  // On the full timeline a date-only edge is drawn at midnight. On the
  // compact axis the same pixel represents the opening or closing of work.
  const date = finish ? task.due : task.scheduled;
  const painted = mode !== 'move' && !workingHoursOnly && date?.dateOnly !== false;
  const value = painted ? (finish ? bar.displayEndMs : bar.displayStartMs)
    : (finish ? bar.endMs : bar.startMs);
  // An unplanned task may have been computed from Date.now(), including seconds.
  const ms = task.scheduled || task.due ? value : Math.floor(value / MINUTE_MS) * MINUTE_MS;
  return { finish, ms };
}

/** A closing instant is a valid finish. An opening is a valid start. When moving
 * backwards out of lunch, the first available start is one increment before lunch. */
function snap(
  cal: WorkingCalendar, target: number, direction: number, finish: boolean, step: MinuteStep
): number {
  if (finish) {
    const earlier = snapBackward(cal, target);
    if (direction < 0 || earlier === target) return earlier;
    return addWorkMinutes(cal, target, step);
  }
  const later = snapForward(cal, target);
  if (direction > 0 || later === target) return later;
  return addWorkMinutes(cal, target, -step);
}

/** Resolve the pointer's elapsed movement once at the anchor, then translate
 * every selected member by the same elapsed or working-minute offset. Working minutes
 * are measured on the anchor's calendar and spent on each member's own. */
export function minutePlanner(
  anchor: GanttTask, origin: Bar, mode: DragMode, steps: number, step: MinuteStep,
  standard: WorkingCalendar, snapping: boolean, workingHoursOnly = false
) {
  const held = calendarOf(anchor, standard);
  const ref = editReference(anchor, origin, mode, workingHoursOnly);
  const delta = step * steps;
  const proposal = ref.ms + delta * MINUTE_MS;
  const target = snapping ? snap(held, proposal, delta, ref.finish, step) : proposal;
  const offset = snapping ? workMinutesBetween(held, ref.ms, target) : delta;

  return (task: GanttTask, bar: Bar) => {
    if (isMilestone(task) && mode !== 'move') return null;
    const calendar = calendarOf(task, standard);
    const { ms, finish } = editReference(task, bar, mode, workingHoursOnly);
    let next = target;
    if (task.path !== anchor.path) {
      if (!snapping) next = ms + offset * MINUTE_MS;
      else {
        const proposed = addWorkMinutes(calendar, ms, offset);
        next = finish ? snapBackward(calendar, proposed) : snapForward(calendar, proposed);
      }
    }
    const patch: TaskDatePatch = { path: task.path };
    const start = (value: number) => formatEditTime(value, task.scheduled);
    const end = (value: number) => formatEditTime(value, task.due);
    // An estimate follows its anchor. Fix the opposite edge when resizing so
    // it neither follows the drag nor widens to midnight on becoming planned.
    if (mode === 'resize-start') {
      const limit = task.due ? bar.endMs : editReference(task, bar, 'resize-end', workingHoursOnly).ms;
      if (next > limit) throw new Error(`${task.title} would start after it finishes.`);
      patch.scheduled = start(next);
      if (!task.due || (task.due.dateOnly && !task.scheduled && usesExactTime(task))) patch.due = end(limit);
    } else if (mode === 'resize-end') {
      const limit = task.scheduled ? bar.startMs : editReference(task, bar, 'resize-start', workingHoursOnly).ms;
      if (next < limit) throw new Error(`${task.title} would finish before it starts.`);
      patch.due = end(next);
      if (!task.scheduled || (task.scheduled.dateOnly && !task.due && usesExactTime(task))) patch.scheduled = start(limit);
    } else if (finish) {
      patch.due = end(next);
      if (task.scheduled) patch.scheduled = start(task.scheduled.ms + next - ms);
    } else {
      patch.scheduled = start(next);
      if (task.due) {
        const duration = bar.endMs - bar.startMs;
        const minutes = snapping ? workMinutesBetween(calendar, bar.startMs, bar.endMs) : 0;
        // A wholly off-hours task has no working minutes. Keep its elapsed length.
        patch.due = end(snapping ? addWorkMinutes(calendar, next, minutes || duration / MINUTE_MS)
          : next + duration);
      }
    }
    return reversible(task, patch);
  };
}
