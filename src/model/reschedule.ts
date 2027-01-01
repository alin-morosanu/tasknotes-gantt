import type { Bar, Edge, GanttTask, RelType, TaskPath } from '../types';
import { addDays, daysBetween, formatEditTime, formatTaskDate, parseTaskDate, startOfDay, startOfNextDay } from './dates';
import { forwardBound, linkRule, resolveEarlyStart, type Bound } from './constraints';
import { topologicalOrder, type Adjacency } from './graph';
import { calendarOf, minutesPerDay, workMinutesBetween, type WorkingCalendar, type WorkWindow } from './calendar';
import { computeBar, isMilestone } from './geometry';
import { datesForPlacement, placeWork, timedEdge, withinBounds } from './placement';

/**
 * Turns a drag gesture into the frontmatter changes it implies.
 *
 * Pure, and deliberately separate from anything that writes: a drag can be previewed,
 * validated and undone entirely in terms of these patches before a file is touched.
 */

export type DragMode = 'move' | 'resize-start' | 'resize-end';

/**
 * A change to one task's dates.
 *
 * `undefined` leaves a field alone; `null` clears it. Values are already formatted the
 * way TaskNotes stores them, so the writer never has to guess at date formatting.
 */
export interface TaskDatePatch {
  path: TaskPath;
  scheduled?: string | null;
  due?: string | null;
  /** Inverse patches retain explicit blanks when clearing a date. */
  blankDates?: GanttTask['blankDates'];
}

/** A patch plus the values it replaces, which is what makes undo possible. */
export interface ReversiblePatch {
  patch: TaskDatePatch;
  inverse: TaskDatePatch;
  /** Human summary for the confirmation dialog and the undo notice. */
  description: string;
}

/**
 * Whether a task's dates should be written back as all-day values.
 *
 * Every date in the reference vault is all-day, and a drag measured in whole days has
 * no time information to add, so a task that had no date at all gets an all-day one.
 * A task that carried a time keeps its time.
 */
function isDateOnly(task: GanttTask, field: 'scheduled' | 'due'): boolean {
  const value = task[field];
  return value === null ? true : value.dateOnly;
}

/**
 * The instant a drag should treat as the task's current start.
 *
 * For a task with no `scheduled`, this is the inferred bar start — which is how
 * dragging an inferred bar commits it: the guess becomes the starting point, and the
 * drag writes a real date relative to it.
 */
function currentStart(task: GanttTask, bar: Bar): number {
  return task.scheduled?.ms ?? bar.startMs;
}

function currentEnd(task: GanttTask, bar: Bar): number {
  return task.due?.ms ?? bar.endMs;
}

function formatFor(task: GanttTask, field: 'scheduled' | 'due', ms: number): string {
  const dateOnly = isDateOnly(task, field);
  // An all-day value is anchored to its date; the time of day carries no meaning.
  return dateOnly ? formatTaskDate(ms, true) : formatEditTime(ms, task[field]);
}

function describe(task: GanttTask, patch: TaskDatePatch): string {
  const parts: string[] = [];
  if (patch.scheduled !== undefined) {
    parts.push(`start ${task.scheduled?.raw ?? '(none)'} to ${patch.scheduled ?? '(none)'}`);
  }
  if (patch.due !== undefined) {
    parts.push(`due ${task.due?.raw ?? '(none)'} to ${patch.due ?? '(none)'}`);
  }
  return `${task.title}: ${parts.join(', ')}`;
}

/**
 * Build the inverse of a patch from the task's present values.
 *
 * A field the task did not have inverts to `null` — a clear — so undoing a drag that
 * materialized an inferred date removes it again rather than leaving the guess behind
 * as though the user had entered it.
 */
function inverseOf(task: GanttTask, patch: TaskDatePatch): TaskDatePatch {
  const inverse: TaskDatePatch = { path: task.path };
  if (task.blankDates) inverse.blankDates = task.blankDates;
  if (patch.scheduled !== undefined) inverse.scheduled = task.scheduled?.raw ?? null;
  if (patch.due !== undefined) inverse.due = task.due?.raw ?? null;
  return inverse;
}

/**
 * Plan a drag of one task by a whole number of days.
 *
 * Returns null when the gesture changes nothing, so a click that happens to wobble a
 * pixel never writes to a file.
 */
export function planDrag(
  task: GanttTask,
  bar: Bar,
  mode: DragMode,
  dayDelta: number
): ReversiblePatch | null {
  if (dayDelta === 0 || (mode !== 'move' && isMilestone(task))) return null;

  const startMs = currentStart(task, bar);
  const endMs = currentEnd(task, bar);
  const patch: TaskDatePatch = { path: task.path };

  if (mode === 'move') {
    // A timed task with one date gets its other edge from the estimate.
    // Materializing it at day precision could put the finish before the start.
    if (task.scheduled || !timedEdge(task, 'scheduled')) {
      patch.scheduled = formatFor(task, 'scheduled', addDays(startMs, dayDelta));
    }
    if (task.due || !timedEdge(task, 'due')) {
      patch.due = formatFor(task, 'due', addDays(endMs, dayDelta));
    }
  } else if (mode === 'resize-start') {
    // Dragging the start past the end would invert the task; clamp to a same-day span
    // instead, which is a shape the rest of the model already handles.
    const proposed = addDays(startMs, dayDelta);
    const clamped = Math.min(proposed, isDateOnly(task, 'scheduled') ? startOfDay(endMs) : bar.endMs);
    patch.scheduled = formatFor(task, 'scheduled', clamped);
  } else {
    const proposed = addDays(endMs, dayDelta);
    const clamped = Math.max(proposed, isDateOnly(task, 'due') ? startOfDay(startMs) : bar.startMs);
    patch.due = formatFor(task, 'due', clamped);
  }

  return reversible(task, patch);
}

export function reversible(task: GanttTask, patch: TaskDatePatch): ReversiblePatch | null {
  // Clamping can leave the patch identical to what is already stored.
  const unchanged =
    (patch.scheduled === undefined || patch.scheduled === task.scheduled?.raw) &&
    (patch.due === undefined || patch.due === task.due?.raw);
  if (unchanged) return null;

  return { patch, inverse: inverseOf(task, patch), description: describe(task, patch) };
}

/** Which relation type a link drag implies, from where it started and ended. */
export function relTypeFor(fromEnd: 'start' | 'finish', toEnd: 'start' | 'finish'): RelType {
  if (fromEnd === 'finish' && toEnd === 'start') return 'FINISHTOSTART';
  if (fromEnd === 'finish' && toEnd === 'finish') return 'FINISHTOFINISH';
  if (fromEnd === 'start' && toEnd === 'start') return 'STARTTOSTART';
  return 'STARTTOFINISH';
}

/** Reverse a set of patches, for undo. Order is preserved. */
export function invert(patches: readonly ReversiblePatch[]): TaskDatePatch[] {
  return patches.map((p) => p.inverse);
}

/** Move every selected path once, even when it appears in several groups. */
export function planSelection(
  paths: ReadonlySet<TaskPath>,
  tasks: ReadonlyMap<TaskPath, GanttTask>,
  bars: ReadonlyMap<TaskPath, Bar>,
  mode: DragMode,
  days: number
): ReversiblePatch[] {
  const patches: ReversiblePatch[] = [];
  for (const path of paths) {
    const task = tasks.get(path);
    const bar = bars.get(path);
    if (!task || !bar) continue;
    const planned = planDrag(task, bar, mode, days);
    if (planned) patches.push(planned);
  }
  return patches;
}

export interface PlacementOptions {
  /** The vault default. A task with its own calendar is always placed on that one. */
  calendar: WorkingCalendar;
  workingDayScheduling?: boolean;
  dueDateInclusive?: boolean;
  defaultDurationMinutes?: number;
  precise?: boolean;
  hourly?: boolean;
}

/** Reproject the exact stored fields, including inferred dates and inclusive due days. */
export function barAfterPatch(
  task: GanttTask, patch: TaskDatePatch, options: PlacementOptions, todayMs: number
): Bar {
  return computeBar({
    ...task,
    scheduled: patch.scheduled === undefined ? task.scheduled : parseTaskDate(patch.scheduled),
    due: patch.due === undefined ? task.due : parseTaskDate(patch.due)
  }, {
    calendar: options.calendar, hourly: options.hourly, dueDateInclusive: options.dueDateInclusive ?? true,
    defaultDurationMinutes: options.defaultDurationMinutes ?? 480, todayMs
  });
}

/** A closure can outlast a weekend. Stop after a year rather than search forever. */
const MAX_CLOSED_DAYS = 400;

/** Shared by automatic moves. Check the actual round trip before moving another task. */
export function planPush(
  task: GanttTask, bar: Bar, bounds: readonly Bound[], options: PlacementOptions
): { change: ReversiblePatch; bar: Bar } | null {
  if (withinBounds(bar, bounds) || task.completed || bar.kind === 'invalid' ||
      (isMilestone(task) && (task.scheduled || task.due))) return null;
  const cal = calendarOf(task, options.calendar);
  const inclusive = options.dueDateInclusive ?? true;
  const hasTime = task.scheduled?.dateOnly === false || task.due?.dateOnly === false;
  // Minute offsets vanish when serialized to an all-day field. Advance the
  // whole range by calendar days if a violated constraint targets that edge.
  const dayBound = bounds.some(bound => bound.field === 'start'
    ? task.scheduled?.dateOnly && bar.startMs < bound.ms
    : task.due?.dateOnly && bar.endMs < bound.ms);
  const precise = options.precise && hasTime && !dayBound;
  // Moving the stored deadline into a weekend may leave its inferred start
  // unmoved. Compute the opposite edge using the same estimate as computeBar.
  const inferredBound = bounds.some(bound => bound.field === 'start'
    ? !task.scheduled && bar.startMs < bound.ms
    : !task.due && bar.endMs < bound.ms);
  // The setting only covers the vault default. A task given its own calendar keeps its hours.
  const scheduled = options.workingDayScheduling || !!task.calendar || (precise && inferredBound);
  const minutes = isMilestone(task) ? 0 : inferredBound
    ? task.timeEstimate ?? options.defaultDurationMinutes ?? 480
    : workMinutesBetween(cal, bar.startMs, bar.endMs) || task.timeEstimate || minutesPerDay(cal);
  let anchor = Math.max(bar.startMs, resolveEarlyStart(bounds, minutes, cal) ?? bar.startMs);
  let days = 0;
  let elapsed = 0;
  for (const bound of bounds) {
    const actual = bound.field === 'start' ? bar.startMs : bar.endMs;
    days = Math.max(days, daysBetween(actual, bound.ms));
    elapsed = Math.max(elapsed, bound.ms - actual);
  }
  // If a finish bound falls in closed time, walking backward and forward can land
  // at the preceding close. Advance once more and check the serialized span again.
  const attempts = scheduled || precise ? 4 : MAX_CLOSED_DAYS;
  for (let attempt = 0; attempt < attempts; attempt++) {
    let change: ReversiblePatch | null;
    if (scheduled || precise) {
      const proposed = scheduled
        ? placeWork(cal, anchor, minutes, 1, task, inclusive)
        : { startMs: bar.startMs + elapsed, endMs: bar.endMs + elapsed };
      change = reversible(task, { path: task.path, ...datesForPlacement(task, proposed, inclusive) });
      anchor = timedEdge(task, 'scheduled') ? proposed.startMs + 60_000 : startOfNextDay(proposed.startMs);
    } else {
      change = planDrag(task, bar, 'move', days++);
    }
    if (!change) continue;
    const next = barAfterPatch(task, change.patch, options, bar.startMs);
    if (next.kind !== 'invalid' && next.startMs >= bar.startMs && next.endMs >= bar.endMs && withinBounds(next, bounds)) {
      return { change, bar: next };
    }
    elapsed += Math.max(60_000, ...bounds.map(b => b.ms - (b.field === 'start' ? next.startMs : next.endMs)));
  }
  return null;
}

/**
 * Tasks that automatic planning has to leave where they are.
 *
 * A task in a loop has no earliest start. A task without a settled calendar is drawn
 * with a fallback, and pushing it into those hours would write dates nobody chose.
 */
export function automaticExclusions(
  cycles: readonly (readonly TaskPath[])[], tasks: readonly GanttTask[]
): Set<TaskPath> {
  const excluded = new Set(cycles.flat());
  for (const task of tasks) if (task.calendar?.problem) excluded.add(task.path);
  return excluded;
}

/**
 * Why a move cannot be saved until the task has a calendar, or null when it can.
 *
 * Moving a task with one saved date also saves the other, worked out from its estimate
 * and its calendar. With a fallback calendar that second date would be a guess.
 */
export function calendarNeeded(task: GanttTask, patch?: TaskDatePatch): string | null {
  if (!task.calendar?.problem) return null;
  if (patch && !(['scheduled', 'due'] as const).some(field => patch[field] && !task[field])) return null;
  return `Choose a calendar for ${task.title} first. ${task.calendar.problem}`;
}

export interface PushContext extends PlacementOptions {
  tasks: ReadonlyMap<TaskPath, GanttTask>;
  bars: ReadonlyMap<TaskPath, Bar>;
  adjacency: Adjacency;
  /** Tasks no automatic change may move. See `automaticExclusions`. */
  excluded: ReadonlySet<TaskPath>;
}

/** What one link asks of the task that waits, kept with the link that asks it. */
export type LinkBound = Bound & { edge: Edge };

/** A task's incoming links as bounds, with any delay counted on that task's calendar. */
export function incomingBounds(
  path: TaskPath, spans: ReadonlyMap<TaskPath, WorkWindow>, context: PushContext,
  follows: (from: TaskPath) => boolean
): LinkBound[] {
  const cal = calendarOf(context.tasks.get(path), context.calendar);
  const bounds: LinkBound[] = [];
  for (const edge of context.adjacency.predecessors.get(path) ?? []) {
    const pred = follows(edge.from) ? spans.get(edge.from) : undefined;
    if (pred) bounds.push({ ...forwardBound(edge, pred.startMs, pred.endMs, cal), edge });
  }
  return bounds;
}

/** Say which link moved a task, and whose hours it follows. The furthest bound decides. */
export function withReason(
  change: ReversiblePatch, bar: Bar, bounds: readonly LinkBound[], context: PushContext
): ReversiblePatch {
  const short = (bound: Bound) => bound.ms - (bound.field === 'start' ? bar.startMs : bar.endMs);
  const [cause] = [...bounds].sort((a, b) => short(b) - short(a));
  if (!cause) return change;
  const rule = linkRule(cause.edge, path => context.tasks.get(path)?.title ?? path);
  const calendar = context.tasks.get(change.patch.path)?.calendar?.name;
  return { ...change, description: `${change.description}. It ${rule}.${calendar ? ` Its calendar is ${calendar}.` : ''}` };
}

/**
 * Tasks these moves would have to push, if only they had a settled calendar.
 *
 * Nothing may place them on a fallback, so moving the work before them would only pass
 * the conflict on.
 */
export function strandedTasks(
  moved: ReadonlySet<TaskPath>, spans: ReadonlyMap<TaskPath, WorkWindow>, context: PushContext
): GanttTask[] {
  return [...context.excluded].flatMap(path => {
    const task = context.tasks.get(path);
    const bar = context.bars.get(path);
    if (!task?.calendar?.problem || !bar || task.completed || task.archived) return [];
    return withinBounds(bar, incomingBounds(path, spans, context, from => moved.has(from))) ? [] : [task];
  });
}

/** Plan a drag that also pushes everything downstream.
 *
 * Moving one bar in a dependency chain normally leaves the plan self-contradictory:
 * the successors now start before the thing that blocks them. Cascade resolves that by
 * shifting each affected successor by the least amount that restores its constraint.
 *
 * Successors are only ever pushed LATER. Pulling them earlier would silently rewrite
 * dates the user chose for reasons the dependency graph does not know about, and a
 * gap between two tasks is usually deliberate.
 */
export function planCascade(
  primary: ReversiblePatch | readonly ReversiblePatch[],
  context: PushContext
): ReversiblePatch[] {
  const { tasks, bars, adjacency, excluded } = context;
  const patches = 'patch' in primary ? [primary] : [...primary];

  // Working copy of each task's span, updated as the cascade propagates so that a
  // task with two shifted predecessors is pushed by the larger of the two.
  const spans = new Map<TaskPath, { startMs: number; endMs: number }>();
  for (const [path, bar] of bars) spans.set(path, { startMs: bar.startMs, endMs: bar.endMs });

  // Seed all explicit moves before visiting dependents. Never push a selected
  // successor again, even when two selected tasks are indirectly connected.
  const moved = new Set<TaskPath>();
  for (const change of patches) {
    const path = change.patch.path;
    const task = tasks.get(path);
    const bar = bars.get(path);
    if (task && bar) spans.set(path, barAfterPatch(task, change.patch, context, bar.startMs));
    moved.add(path);
  }
  const selected = new Set(moved);

  const { order } = topologicalOrder([...tasks.keys()], adjacency, new Set(excluded));
  for (const path of order) {
    if (moved.has(path)) continue;
    const task = tasks.get(path);
    const bar = bars.get(path);
    if (!task || !bar) continue;
    let bounds = incomingBounds(path, spans, context, from => moved.has(from));
    if (withinBounds(bar, bounds)) continue;
    let next = planPush(task, bar, bounds, context);
    // It has to move, so do not stop where another task it waits for is still unfinished.
    const all = incomingBounds(path, spans, context, from => moved.has(from) || !excluded.has(from));
    const further = next && !withinBounds(next.bar, all) ? planPush(task, bar, all, context) : null;
    if (further) {
      bounds = all;
      next = further;
    }
    if (!next) {
      if (context.precise && !task.completed &&
          !(isMilestone(task) && (task.scheduled || task.due))) {
        throw new Error(`Could not move ${task.title} to satisfy its dependencies. Check the task dates.`);
      }
      continue;
    }
    spans.set(path, next.bar);
    patches.push(withReason(next.change, bar, bounds, context));
    moved.add(path);
  }

  const stranded = strandedTasks(moved, spans, context).find(task => !selected.has(task.path));
  if (stranded) throw new Error(calendarNeeded(stranded) ?? undefined);
  return patches;
}
