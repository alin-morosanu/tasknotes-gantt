import type { Bar, GanttTask } from '../types';
import { addWorkMinutes, snapBackward, snapForward, workMinutesBetween, type WorkingCalendar } from './calendar';
import { formatEditTime, MINUTE_MS } from './dates';
import { isMilestone } from './geometry';
import { reversible, type DragMode, type TaskDatePatch } from './reschedule';

export type MinuteStep = 15 | 30 | 60;
export type EditStep = 'day' | MinuteStep;

/** Round the change in position, never the authored time of day. */
export function dragSteps(pixels: number, pxPerDay: number, step: EditStep): number {
  const width = step === 'day' ? pxPerDay : pxPerDay * step / 1440;
  return Math.sign(pixels) * Math.round(Math.abs(pixels) / width);
}

/** Moving an all-day anchor always means whole days. An inferred edge can be
 * resized independently at Hour, with confirmation before storing a new time. */
export function editStep(task: GanttTask, mode: DragMode, hourly: boolean, increment: MinuteStep): EditStep {
  if (!hourly) return 'day';
  const timed = task.scheduled?.dateOnly === false || task.due?.dateOnly === false;
  const missing = mode === 'resize-start' && !task.scheduled || mode === 'resize-end' && !task.due;
  return timed || missing || (!task.scheduled && !task.due) ? increment : 'day';
}

export function editReference(task: GanttTask, bar: Bar, mode: DragMode) {
  // A task with only a deadline moves by that deadline. Its estimate still owns the start.
  const finish = mode === 'resize-end' ||
    (mode === 'move' && !!task.due && (!task.scheduled || isMilestone(task)));
  const value = finish ? bar.endMs : bar.startMs;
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
 * every selected member by the same elapsed or working-minute offset. */
export function minutePlanner(
  anchor: GanttTask, origin: Bar, mode: DragMode, steps: number, step: MinuteStep,
  calendar: WorkingCalendar, snapping: boolean
) {
  const ref = editReference(anchor, origin, mode);
  const delta = step * steps;
  const proposal = ref.ms + delta * MINUTE_MS;
  const target = snapping ? snap(calendar, proposal, delta, ref.finish, step) : proposal;
  const offset = snapping ? workMinutesBetween(calendar, ref.ms, target) : delta;

  return (task: GanttTask, bar: Bar) => {
    if (isMilestone(task) && mode !== 'move') return null;
    const { ms, finish } = editReference(task, bar, mode);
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
    if (mode === 'resize-start') {
      if (next > bar.endMs) throw new Error(`${task.title} would start after it finishes.`);
      patch.scheduled = start(next);
    } else if (mode === 'resize-end') {
      if (next < bar.startMs) throw new Error(`${task.title} would finish before it starts.`);
      patch.due = end(next);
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
