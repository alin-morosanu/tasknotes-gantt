import type { Bar, GanttTask, TaskPath } from '../types';
import { addDays, formatEditTime, formatTaskDate, parseTaskDate, startOfDay } from './dates';
import {
  addWork, calendarOf, endOfWorkday, snapBackward, snapForward, startOfWorkday, workLength, workMinutesBetween, workWindows,
  type WorkingCalendar
} from './calendar';
import { dueDay, placeWork } from './placement';
import { isMilestone } from './geometry';
import { minutePlanner, type EditStep } from './minute-move';
import {
  barAfterPatch, calendarNeeded, planCascade, planDrag, reversible,
  type DragMode, type PushContext, type ReversiblePatch, type TaskDatePatch
} from './reschedule';

export interface MoveRequest {
  paths: ReadonlySet<TaskPath>;
  anchor: TaskPath;
  mode: DragMode;
  /** Integer number of increments. Commands and coarser views default to days. */
  delta: number;
  step?: EditStep;
}

export interface MoveContext extends PushContext {
  snapToWorkingDays: boolean;
  workingHoursOnly?: boolean;
  cascadeDependents: boolean;
}

export interface MovePlan {
  primaryCount: number;
  changes: ReversiblePatch[];
  bars: Map<TaskPath, Bar>;
  tasks: Map<TaskPath, GanttTask>;
  problem?: string;
  confirmTimes?: boolean;
}

const MAX_DAYS = 20_000;

/** Translate a calendar-day pointer delta once, at the initiating bar. */
function openDayOffset(cal: WorkingCalendar, anchor: number, days: number): number {
  const direction = Math.sign(days);
  let current = startOfDay(anchor);
  let count = 0;
  for (let i = 1; i <= MAX_DAYS; i++) {
    current = addDays(current, direction);
    if (!workWindows(cal, current).length) continue;
    count += direction;
    if (i >= Math.abs(days)) return count;
  }
  throw new Error('No working date within the supported range.');
}

function shiftDate(cal: WorkingCalendar, ms: number, count: number): number {
  const direction = Math.sign(count);
  let current = startOfDay(ms);
  for (let i = 1; i <= MAX_DAYS; i++) {
    current = addDays(current, direction);
    if (!workWindows(cal, current).length) continue;
    count -= direction;
    if (count === 0) return addDays(ms, direction * i);
  }
  throw new Error('No working date within the supported range.');
}

function anchorTime(task: GanttTask, bar: Bar, mode: DragMode): number {
  if (isMilestone(task)) return task.due?.ms ?? task.scheduled?.ms ?? bar.startMs;
  if (mode === 'resize-end') return task.due?.ms ?? bar.endMs - 1;
  return task.scheduled?.ms ?? bar.startMs;
}

function snappedDay(
  task: GanttTask, bar: Bar, mode: DragMode, count: number, context: MoveContext
): ReversiblePatch | null {
  const cal = calendarOf(task, context.calendar);
  const milestone = isMilestone(task);
  if (milestone && mode !== 'move') return null;
  const shift = (ms: number) => shiftDate(cal, ms, count);
  const value = (key: 'scheduled' | 'due', ms: number) => {
    const date = task[key];
    if (!date || date.dateOnly) return formatTaskDate(ms, true);
    const before = new Date(date.ms);
    const after = new Date(ms);
    // A time that was moved to an opening on purpose is not a skipped one.
    if (ms === shift(date.ms) && (before.getHours() !== after.getHours() || before.getMinutes() !== after.getMinutes())) {
      throw new Error('This local time is skipped during the clock change. Choose another date.');
    }
    return formatEditTime(ms, date);
  };
  const patch: TaskDatePatch = { path: task.path };
  const inclusive = context.dueDateInclusive ?? true;
  // A time that is open on one day can be closed on the next. Use the nearest open time there.
  const land = (key: 'scheduled' | 'due', from: number) => {
    const to = shift(from);
    const finish = key === 'due';
    const nearest = finish ? snapBackward : snapForward;
    if (!cal.hoursByDay || milestone || task[key]?.dateOnly !== false || nearest(cal, from) !== from) return to;
    const open = nearest(cal, to);
    if (startOfDay(finish ? open - 1 : open) === startOfDay(finish ? to - 1 : to)) return open;
    return (finish ? endOfWorkday : startOfWorkday)(cal, to);
  };
  const start = land('scheduled', task.scheduled?.ms ?? bar.startMs);
  if (mode === 'resize-start') {
    patch.scheduled = value('scheduled', start);
  } else if (mode === 'resize-end') {
    patch.due = value('due', land('due', task.due?.ms ?? dueDay(cal, bar.endMs, inclusive)));
  } else {
    // Retain a missing inferred edge. Its estimate continues to define its length.
    if (task.scheduled || !task.due) patch.scheduled = value('scheduled', start);
    if (task.due) {
      let end = land('due', task.due.ms);
      if (task.scheduled && !milestone) {
        const from = task.scheduled.dateOnly ? startOfWorkday(cal, start) : start;
        const length = workLength(cal, bar);
        if (length !== 0 && task.due.dateOnly) {
          // A closed source day contributes no partial shift. Anchor that
          // duration at the target opening so moving left cannot jump right.
          const anchor = workWindows(cal, task.scheduled.ms).length ? from : startOfWorkday(cal, start);
          const span = placeWork(cal, anchor, length, 1, task, inclusive);
          // placeWork already resolved an exclusive finish to the next opening.
          end = inclusive ? span.endMs - 1 : span.endMs;
          if (!task.scheduled.dateOnly && workMinutesBetween(cal, from, span.endMs) !== length) {
            if (startOfDay(span.startMs) !== startOfDay(start)) {
              throw new Error(`Cannot keep the duration of ${task.title} on this day. Choose a different date.`);
            }
            patch.scheduled = formatEditTime(span.startMs, task.scheduled);
          }
        } else if (length !== 0 && workMinutesBetween(cal, from, end) !== length) {
          // A finish on a holiday can collapse onto the same open day as
          // the start. Rebuild it from the original working duration.
          patch.due = formatEditTime(addWork(cal, from, length), task.due);
        }
      }
      patch.due ??= value('due', end);
    }
  }
  return reversible(task, patch);
}

/** All input paths use the same saved fields, rendered positions, inverse and cascade. */
export function planMove(request: MoveRequest, context: MoveContext): MovePlan {
  const { mode, delta, paths, step = 'day' } = request;
  const { tasks, bars } = context;
  const empty: MovePlan = { primaryCount: 0, changes: [], bars: new Map(), tasks: new Map() };
  const anchor = tasks.get(request.anchor);
  const origin = bars.get(request.anchor);
  if (!anchor || !origin || !delta || !Number.isSafeInteger(delta)) return empty;
  try {
    // The geometry sorts inverted ranges for display. Those coordinates must
    // never be used as the source dates of an edit.
    for (const path of paths) {
      if (bars.get(path)?.kind === 'invalid') {
        return { ...empty, problem: `${tasks.get(path)?.title ?? path} finishes before it starts. Correct its dates first.` };
      }
      // Snapping and pushing both ask the calendar where to land, and a fallback must
      // not answer for a task whose own calendar is unsettled.
      const task = tasks.get(path);
      const unsettled = task && calendarNeeded(task);
      if (unsettled && (context.snapToWorkingDays ||
        (context.cascadeDependents && context.adjacency.successors.get(path)?.length))) {
        return { ...empty, problem: unsettled };
      }
    }
    const minuteChange = step === 'day' ? null : minutePlanner(
      anchor, origin, mode, delta, step, context.calendar, context.snapToWorkingDays, context.workingHoursOnly);
    // One working day for the bar in hand is one working day for the rest of the group,
    // wherever their own weeks put it.
    const count = !minuteChange && context.snapToWorkingDays
      ? openDayOffset(calendarOf(anchor, context.calendar), anchorTime(anchor, origin, mode), delta) : delta;
    const primary: ReversiblePatch[] = [];
    for (const path of paths) {
      const task = tasks.get(path);
      const bar = bars.get(path);
      if (!task || !bar) return { ...empty, problem: 'The selected tasks changed. Select them again.' };
      const change = minuteChange ? minuteChange(task, bar)
        : context.snapToWorkingDays ? snappedDay(task, bar, mode, count, context)
          : planDrag(task, bar, mode, count);
      if (change) primary.push(change);
    }
    const changes = context.cascadeDependents ? planCascade(primary,
      minuteChange ? { ...context, precise: true } : context) : primary;
    const result: MovePlan = { primaryCount: primary.length, changes, bars: new Map(), tasks: new Map() };
    for (const { patch } of changes) {
      const task = tasks.get(patch.path)!;
      for (const field of ['scheduled', 'due'] as const) {
        if (patch[field] !== undefined && task.invalidDates?.[field]) {
          return { ...empty, problem: `${task.title} has an unreadable ${field} value. Check the task note first.` };
        }
        if (task[field]?.dateOnly !== false && parseTaskDate(patch[field])?.dateOnly === false) {
          result.confirmTimes = true;
        }
      }
      // A resize only writes the edge that was dragged, so that date is the user's own.
      const unsettled = mode === 'move' ? calendarNeeded(task, patch) : null;
      if (unsettled) return { ...empty, problem: unsettled };
      const next = barAfterPatch(task, patch, context, bars.get(patch.path)!.startMs);
      if (next.kind === 'invalid') {
        return { ...empty, problem: `${task.title} would finish before it starts.` };
      }
      result.bars.set(task.path, next);
      result.tasks.set(task.path, {
        ...task,
        scheduled: patch.scheduled === undefined ? task.scheduled : parseTaskDate(patch.scheduled),
        due: patch.due === undefined ? task.due : parseTaskDate(patch.due)
      });
    }
    return result;
  } catch (error) {
    return { ...empty, problem: error instanceof Error ? error.message : String(error) };
  }
}
