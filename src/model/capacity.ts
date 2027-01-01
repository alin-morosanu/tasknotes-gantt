import type { Bar, GanttTask, TaskPath } from '../types';
import { resourceValuesOf } from './resource';
import { addDays, formatTaskDate, startOfDay, startOfNextDay } from './dates';
import {
  calendarOf,
  normalizeCalendar,
  workMinutesOnDay,
  type WorkingCalendar
} from './calendar';

/**
 * How much work each resource is carrying, day by day.
 *
 * A task's estimate is spread across the working days its bar covers, in proportion to
 * the working minutes its own calendar has on each. That is the only defensible reading
 * of a `timeEstimate` with no per-day breakdown behind it. The daily limit belongs to the
 * person, so it applies once however many calendars their tasks follow.
 */

/** The bucket for tasks with no value in the resource field. */
export const UNASSIGNED = '';

/** Estimated work that the dates of its tasks cannot hold. */
export interface Misfit {
  /** No working time between the dates at all, so no day can count it. */
  unallocatedMinutes: number;
  /** More than the working time between the dates. The days still count all of it. */
  excessMinutes: number;
}

export interface CapacityOptions {
  /** The vault default. A task with its own calendar is always spread over that one. */
  calendar: WorkingCalendar;
  /** Frontmatter property naming the resource, e.g. `assignee`. */
  resourceField: string;
  /** Working minutes a resource can absorb per day. */
  defaultCapacityMinutes: number;
  /** Per-resource overrides, keyed by resource name. */
  capacityOverrides: Readonly<Record<string, number>>;
  /** Completed work is history; including it would misreport what is still to do. */
  includeCompleted: boolean;
}

export interface DayLoad {
  /** Local midnight of the day. */
  dayMs: number;
  /** Working minutes allocated to this resource on this day. */
  minutes: number;
  capacity: number;
  /** Minutes above capacity. Zero when within it. */
  over: number;
}

export interface ResourceLoad extends Misfit {
  key: string;
  label: string;
  capacity: number;
  /**
   * True for a lane that is not a real resource, so overload means nothing.
   *
   * "Unassigned" holds every task nobody owns — 141 of them in the reference vault.
   * Measuring that pile against one person's working day reports a 38-hour day, which
   * is arithmetic, not information.
   */
  unlimited: boolean;
  days: Map<number, DayLoad>;
  totalMinutes: number;
  /** Days where allocation exceeds capacity. */
  overloadedDays: number;
  peakMinutes: number;
  /** Tasks contributing to this lane. */
  taskCount: number;
  /**
   * Tasks in this lane with no `timeEstimate`.
   *
   * They contribute nothing to the load, so the totals understate reality whenever
   * this is non-zero. Reported rather than guessed at: inventing an estimate would
   * make the histogram look authoritative while being fiction.
   */
  unestimatedCount: number;
}

/** The misfit here counts a shared task once, whoever works on it. */
export interface CapacityResult extends Misfit {
  resources: Map<string, ResourceLoad>;
  /** Every day any resource is loaded on, sorted ascending. */
  dayRange: number[];
  /** Total tasks with no estimate anywhere in the data set. */
  unestimatedTotal: number;
  /** Tasks that landed in a real lane rather than the Unassigned bucket. */
  assignedTasks: number;
  /** Tasks considered at all, so a view can report the coverage honestly. */
  consideredTasks: number;
}

/** Shares of an estimate rarely add up to a whole minute. Half of one is not an overload. */
export function isOver(minutes: number, capacity: number): boolean {
  return minutes - capacity > 0.5;
}

/**
 * The resource lanes a task belongs to, with the unassigned bucket for none.
 *
 * A task naming two people belongs to both lanes: each of them owes that work. Naming
 * one of them twice does not double it.
 */
export function resourceValues(task: GanttTask, field: string): string[] {
  const values = new Set(resourceValuesOf(task, field));
  return values.size > 0 ? [...values] : [UNASSIGNED];
}

/**
 * The working minutes a bar occupies on each day it touches.
 *
 * Returns an empty map for a bar that covers no working time at all — a milestone, or
 * a span that falls entirely across a weekend.
 */
export function spanByDay(
  bar: Bar,
  cal: WorkingCalendar,
  maxDays = 3650
): Map<number, number> {
  const result = new Map<number, number>();
  if (bar.endMs <= bar.startMs) return result;

  let cursor = startOfDay(bar.startMs);
  const last = startOfDay(bar.endMs);
  let guard = 0;

  while (cursor <= last && guard < maxDays) {
    guard += 1;
    const minutes = workMinutesOnDay(cal, cursor, bar.startMs, bar.endMs);
    if (minutes > 0) result.set(cursor, minutes);
    cursor = startOfNextDay(cursor);
  }

  return result;
}

/**
 * Spread a task's estimate over the days its own calendar is open between its dates.
 *
 * What does not fit is only reported once the task has been given a calendar, so a
 * vault that never assigned one sees exactly what it saw before.
 */
export function allocate(
  task: GanttTask, bar: Bar, standard: WorkingCalendar
): Misfit & { days: Map<number, number> } {
  const estimate = Math.max(0, task.timeEstimate ?? 0);
  const days = spanByDay(bar, normalizeCalendar(calendarOf(task, standard)));
  let open = 0;
  for (const minutes of days.values()) open += minutes;
  // spanByDay only returns positive overlaps. Partial days get a smaller share.
  for (const [day, minutes] of days) days.set(day, estimate * (minutes / open));
  const unallocatedMinutes = task.calendar && !open ? estimate : 0;
  const excessMinutes = task.calendar && open ? Math.max(0, estimate - open) : 0;
  return { days, unallocatedMinutes, excessMinutes };
}

export interface DailyLoad extends Misfit {
  /** Local midnight to allocated working minutes. */
  days: ReadonlyMap<number, number>;
  capacity: number;
  peakMinutes: number;
}

/** A single workload for a group or the whole chart, independent of assignees. */
export function computeDailyLoad(
  tasks: readonly GanttTask[],
  bars: ReadonlyMap<TaskPath, Bar>,
  calendar: WorkingCalendar,
  capacity: number
): DailyLoad {
  const days = new Map<number, number>();
  let peakMinutes = 0;
  let unallocatedMinutes = 0;
  let excessMinutes = 0;
  // A note that links the same project twice is still one task.
  for (const task of new Set(tasks)) {
    if (task.archived || task.completed || task.timeEstimate === null || task.timeEstimate <= 0) continue;
    const bar = bars.get(task.path);
    if (!bar) continue;
    const work = allocate(task, bar, calendar);
    unallocatedMinutes += work.unallocatedMinutes;
    excessMinutes += work.excessMinutes;
    for (const [day, share] of work.days) {
      const minutes = (days.get(day) ?? 0) + share;
      days.set(day, minutes);
      peakMinutes = Math.max(peakMinutes, minutes);
    }
  }
  return { days, capacity, peakMinutes, unallocatedMinutes, excessMinutes };
}

/**
 * Build the per-resource daily load.
 *
 * Note what is deliberately NOT counted: tasks with no estimate contribute nothing,
 * and the count of those is reported so a lane can say how much of its picture is
 * missing rather than quietly showing a low number as though it were the whole truth.
 */
export function computeCapacity(
  tasks: readonly GanttTask[],
  bars: ReadonlyMap<TaskPath, Bar>,
  options: CapacityOptions
): CapacityResult {
  const resources = new Map<string, ResourceLoad>();
  const allDays = new Set<number>();
  let unestimatedTotal = 0;
  let assignedTasks = 0;
  let consideredTasks = 0;
  let unallocatedMinutes = 0;
  let excessMinutes = 0;

  const laneFor = (key: string): ResourceLoad => {
    let lane = resources.get(key);
    if (!lane) {
      const override = options.capacityOverrides[key];
      // Unassigned is capacity-checked only if the user explicitly gives it a number.
      const unlimited = key === UNASSIGNED && override === undefined;
      lane = {
        key,
        label: key === UNASSIGNED ? 'Unassigned' : key,
        capacity: unlimited
          ? Number.POSITIVE_INFINITY
          : (override ?? options.defaultCapacityMinutes),
        unlimited,
        days: new Map(),
        totalMinutes: 0,
        overloadedDays: 0,
        peakMinutes: 0,
        taskCount: 0,
        unestimatedCount: 0,
        unallocatedMinutes: 0,
        excessMinutes: 0
      };
      resources.set(key, lane);
    }
    return lane;
  };

  for (const task of tasks) {
    if (task.archived) continue;
    if (!options.includeCompleted && task.completed) continue;

    const bar = bars.get(task.path);
    if (!bar) continue;

    const keys = resourceValues(task, options.resourceField);
    const estimate = task.timeEstimate ?? 0;
    const work = estimate > 0 ? allocate(task, bar, options.calendar) : null;
    consideredTasks += 1;
    if (!work) unestimatedTotal += 1;
    unallocatedMinutes += work?.unallocatedMinutes ?? 0;
    excessMinutes += work?.excessMinutes ?? 0;
    if (keys.some((k) => k !== UNASSIGNED)) assignedTasks += 1;

    for (const key of keys) {
      const lane = laneFor(key);
      lane.taskCount += 1;
      if (!work) {
        lane.unestimatedCount += 1;
        continue;
      }

      lane.unallocatedMinutes += work.unallocatedMinutes;
      lane.excessMinutes += work.excessMinutes;
      if (work.days.size === 0) continue;
      for (const [dayMs, share] of work.days) {
        const existing = lane.days.get(dayMs);
        const next = (existing?.minutes ?? 0) + share;
        lane.days.set(dayMs, {
          dayMs,
          minutes: next,
          capacity: lane.capacity,
          over: Math.max(0, next - lane.capacity)
        });
        allDays.add(dayMs);
      }
      lane.totalMinutes += estimate;
    }
  }

  for (const lane of resources.values()) {
    let overloaded = 0;
    let peak = 0;
    for (const day of lane.days.values()) {
      if (!lane.unlimited && isOver(day.minutes, lane.capacity)) overloaded += 1;
      if (day.minutes > peak) peak = day.minutes;
    }
    lane.overloadedDays = overloaded;
    lane.peakMinutes = peak;
  }

  return {
    resources,
    dayRange: [...allDays].sort((a, b) => a - b),
    unestimatedTotal,
    assignedTasks,
    consideredTasks,
    unallocatedMinutes,
    excessMinutes
  };
}

/** A proposed move to bring a resource back within capacity. */
export interface LevellingProposal {
  path: TaskPath;
  /** Whole days to push the task later. Always positive. */
  dayDelta: number;
  reason: string;
}

export interface LevellingOptions extends CapacityOptions {
  /** Fixed or cyclic tasks still consume capacity but cannot be moved. */
  excluded?: ReadonlySet<TaskPath>;
  /** Rank tasks; higher goes first and is left in place. */
  priorityWeight: (task: GanttTask) => number;
  /** Total float in working minutes, so tasks with slack are moved before others. */
  floatMinutes: (path: TaskPath) => number | null;
  /** Never push a task more than this many days. */
  maxPushDays: number;
}

/**
 * Propose pushes that would bring overloaded days within capacity.
 *
 * A greedy serial scheduler: on each overloaded day, the least important task with the
 * most slack is pushed just past the overload. It is intentionally simple and always
 * preview-only — resource levelling reorders someone's work, and a plugin should not
 * do that to a vault unasked.
 */
export function planLevelling(
  tasks: readonly GanttTask[],
  bars: ReadonlyMap<TaskPath, Bar>,
  options: LevellingOptions
): LevellingProposal[] {
  const proposals = new Map<TaskPath, LevellingProposal>();

  const capacity = computeCapacity(tasks, bars, options);

  for (const lane of capacity.resources.values()) {
    const overloaded = [...lane.days.values()]
      .filter((d) => isOver(d.minutes, d.capacity))
      .sort((a, b) => a.dayMs - b.dayMs);

    for (const day of overloaded) {
      // Candidates: tasks in this lane whose bar covers the overloaded day and which
      // have not already been proposed for a move.
      const candidates = tasks.filter((task) => {
        if (task.completed || proposals.has(task.path)) return false;
        if (!resourceValues(task, options.resourceField).includes(lane.key)) return false;
        if (task.timeEstimate === null || task.timeEstimate <= 0) return false;
        const bar = bars.get(task.path);
        if (!bar) return false;
        return spanByDay(bar, calendarOf(task, options.calendar)).has(day.dayMs);
      });

      if (candidates.length <= 1) continue;

      // Move the least important task with the most slack: the one whose delay costs
      // least. Ties break on title so the proposal is deterministic.
      candidates.sort((a, b) => {
        const byPriority = options.priorityWeight(a) - options.priorityWeight(b);
        if (byPriority !== 0) return byPriority;
        const floatA = options.floatMinutes(a.path) ?? Number.MAX_SAFE_INTEGER;
        const floatB = options.floatMinutes(b.path) ?? Number.MAX_SAFE_INTEGER;
        if (floatA !== floatB) return floatB - floatA;
        return a.title.localeCompare(b.title);
      });

      const victim = candidates.find(task => !options.excluded?.has(task.path) && task.extra['ganttMilestone'] !== true);
      if (!victim) continue;
      const bar = bars.get(victim.path);
      if (!bar) continue;

      // Push just past the end of the contiguous overload on this lane. A day this lane
      // has free is no use if the task's own team is closed on it.
      const cal = victim.calendar && normalizeCalendar(victim.calendar.calendar);
      const opens = (from: number) => !cal || workMinutesOnDay(cal, from, from, startOfNextDay(from)) > 0;
      let cursor = day.dayMs;
      let pushDays = 0;
      while (pushDays < options.maxPushDays) {
        cursor = startOfNextDay(cursor);
        pushDays += 1;
        const next = lane.days.get(cursor);
        if ((!next || !isOver(next.minutes, next.capacity)) && opens(addDays(startOfDay(bar.startMs), pushDays))) break;
      }

      if (pushDays <= 0 || pushDays > options.maxPushDays) continue;
      proposals.set(victim.path, {
        path: victim.path,
        dayDelta: pushDays,
        reason: `${lane.label} is over the daily limit on ${formatTaskDate(day.dayMs, true)}`
      });
    }
  }

  return [...proposals.values()];
}
