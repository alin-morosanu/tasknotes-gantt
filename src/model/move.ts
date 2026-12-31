import type { Bar, GanttTask, TaskPath } from '../types';
import { addDays, formatEditTime, formatTaskDate, parseTaskDate, startOfDay } from './dates';
import { addWorkMinutes, workMinutesBetween, workWindows, type WorkingCalendar } from './calendar';
import { dueDay } from './placement';
import { isMilestone } from './geometry';
import { minutePlanner, type EditStep } from './minute-move';
import {
  barAfterPatch, planCascade, planDrag, reversible,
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
  const cal = context.calendar;
  const milestone = isMilestone(task);
  if (milestone && mode !== 'move') return null;
  const shift = (ms: number) => shiftDate(cal, ms, count);
  const value = (key: 'scheduled' | 'due', ms: number) => {
    const date = task[key];
    if (!date || date.dateOnly) return formatTaskDate(ms, true);
    const before = new Date(date.ms);
    const after = new Date(ms);
    if (before.getHours() !== after.getHours() || before.getMinutes() !== after.getMinutes()) {
      throw new Error('This local time is skipped during the clock change. Choose another date.');
    }
    return formatEditTime(ms, date);
  };
  const patch: TaskDatePatch = { path: task.path };
  const inclusive = context.dueDateInclusive ?? true;
  const start = shift(task.scheduled?.ms ?? bar.startMs);
  if (mode === 'resize-start') {
    patch.scheduled = value('scheduled', start);
  } else if (mode === 'resize-end') {
    patch.due = value('due', shift(task.due?.ms ?? dueDay(cal, bar.endMs, inclusive)));
  } else {
    // Retain a missing inferred edge. Its estimate continues to define its length.
    if (task.scheduled || !task.due) patch.scheduled = value('scheduled', start);
    if (task.due) {
      let end = shift(task.due.ms);
      if (task.scheduled && task.due.dateOnly && !milestone) {
        const length = workMinutesBetween(cal, bar.startMs, bar.endMs);
        if (length > 0) end = dueDay(cal, addWorkMinutes(cal, start, length), inclusive);
      }
      patch.due = value('due', end);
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
    const minuteChange = step === 'day' ? null : minutePlanner(
      anchor, origin, mode, delta, step, context.calendar, context.snapToWorkingDays);
    const count = !minuteChange && context.snapToWorkingDays
      ? openDayOffset(context.calendar, anchorTime(anchor, origin, mode), delta) : delta;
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
        if (task[field]?.dateOnly !== false && parseTaskDate(patch[field])?.dateOnly === false) {
          result.confirmTimes = true;
        }
      }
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
