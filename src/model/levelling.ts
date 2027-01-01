import type { Bar, GanttTask, TaskPath } from '../types';
import { calendarOf, workMinutesBetween } from './calendar';
import { addDays, startOfNextDay } from './dates';
import type { Bound } from './constraints';
import { computeCapacity, planLevelling, type LevellingOptions } from './capacity';
import {
  incomingBounds, planPush, withReason, type PlacementOptions, type PushContext, type ReversiblePatch
} from './reschedule';
import { topologicalOrder, type Adjacency } from './graph';
import { withinBounds } from './placement';

/**
 * Resolve resource overload while keeping the plan the user made.
 *
 * `planLevelling` picks one victim per overloaded day and says how far to push it.
 * Running it once is not enough, and that is the whole reason this exists: pushing a
 * task off an overloaded day moves it past its successors, so a single pass trades an
 * overload for a set of dependency conflicts. The headless scheduler learned this the
 * same way — it loops, pinning what it moved and rescheduling around it.
 *
 * This one is **push-only**. It never pulls a task earlier to close a gap, because a
 * gap is usually deliberate and the problem being solved is that a day is too full.
 * Everything downstream of a moved task is pushed by the least amount that restores
 * its constraint, exactly as `planConflictFixes` does. Where something downstream cannot
 * move, the push that caused it is taken back. A full day is better than a broken link.
 */

export interface LevellingRunOptions extends LevellingOptions, PlacementOptions {
  adjacency: Adjacency;
  /** Tasks inside a dependency cycle, which have no meaningful earliest start. */
  excluded: ReadonlySet<TaskPath>;
  /** Rounds before giving up. Each one levels, then restores dependency order. */
  maxRounds?: number;
}

export interface LevellingRun {
  /** One patch per moved task, built against where it started. */
  patches: ReversiblePatch[];
  rounds: number;
  /** False when it ran out of rounds with work still on an over-capacity day. */
  settled: boolean;
  /** Days a resource is still over its limit, whether or not anything more could move. */
  overloadedDays: number;
  /** Tasks that need a calendar before the work they follow can be levelled. */
  waitingFor: GanttTask[];
  /**
   * Resources with a real capacity limit.
   *
   * Zero means there was nothing to level: every task fell into the unassigned lane,
   * which is deliberately unlimited, so no day can ever be over capacity. Reported
   * rather than returned as success, because "levelled 0 tasks" and "the field you
   * are levelling against is empty" are different answers to the same click.
   */
  lanes: number;
}

/** Default rounds. Matches the headless scheduler; a round is cheap. */
export const DEFAULT_MAX_ROUNDS = 50;

export function planLevellingRun(
  tasks: readonly GanttTask[],
  bars: ReadonlyMap<TaskPath, Bar>,
  options: LevellingRunOptions
): LevellingRun {
  const { adjacency, excluded, calendar } = options;
  const maxRounds = options.maxRounds ?? DEFAULT_MAX_ROUNDS;
  const byPath = new Map(tasks.map((t) => [t.path, t]));

  // Every tentative move is projected through the dates that would be saved. Keep
  // the original task for Undo, even when several rounds move the same task.
  let current = new Map(bars);
  let changes = new Map<TaskPath, ReversiblePatch>();
  const context: PushContext = { ...options, tasks: byPath, bars };
  const push = (path: TaskPath, bounds: Bound[], explain: (change: ReversiblePatch) => ReversiblePatch) => {
    const task = byPath.get(path);
    const bar = bars.get(path);
    const previous = current.get(path);
    if (!task || !bar || !previous || excluded.has(path) || !bounds.length) return;
    const least: Bound[] = [
      ...bounds, { field: 'start', ms: previous.startMs }, { field: 'finish', ms: previous.endMs }
    ];
    const works = (span: Bar) => workMinutesBetween(calendarOf(task, calendar), span.startMs, span.endMs) > 0;
    let result = planPush(task, bar, least, options);
    // A whole-day push can end on a weekend, where the work would only drop out of the count.
    // Hours that never meet the calendar would not find a day at all, so stop looking.
    for (let days = 0; result && works(bar) && !works(result.bar); days += 1) {
      result = days < options.maxPushDays
        ? planPush(task, bar, [...least, { field: 'start', ms: startOfNextDay(result.bar.startMs) }], options)
        : null;
    }
    if (!result) return;
    current.set(path, result.bar);
    changes.set(path, explain(result.change));
  };

  const limited = (spans: ReadonlyMap<TaskPath, Bar>) =>
    [...computeCapacity(tasks, spans, options).resources.values()].filter((lane) => !lane.unlimited);
  const overload = (spans: ReadonlyMap<TaskPath, Bar>) => {
    const loads = limited(spans);
    let minutes = 0;
    for (const lane of loads) for (const day of lane.days.values()) minutes += day.over;
    return { minutes, days: loads.reduce((days, lane) => days + lane.overloadedDays, 0) };
  };
  const lanes = limited(bars).length;
  if (lanes === 0) {
    return { patches: [], rounds: 0, settled: true, overloadedDays: 0, waitingFor: [], lanes: 0 };
  }

  const { order } = topologicalOrder([...bars.keys()], adjacency, new Set(excluded));

  /**
   * Push every task that a levelling move has left starting too early.
   *
   * Only tasks whose predecessors actually moved. A task already in conflict before
   * any of this ran is somebody else's problem — the chart offers a separate
   * "Reschedule" action for that — and quietly fixing it here would mean a
   * click labelled "level resources" rewrote dates that have nothing to do with
   * capacity. On the reference vault that was the difference between moving 45 tasks
   * and moving the handful the overload actually implicates.
   */
  const restoreDependencies = (): void => {
    for (const path of order) {
      const predecessors = adjacency.predecessors.get(path) ?? [];
      if (!predecessors.some(edge => changes.has(edge.from))) continue;
      const bar = bars.get(path);
      const bounds = incomingBounds(path, current, context, (from) => !excluded.has(from));
      if (bar) push(path, bounds, (change) => withReason(change, bar, bounds, context));
    }
  };

  /**
   * Tasks the moves have run into: they should follow, but nothing may move them.
   *
   * A link that was broken before stays somebody else's problem. The exception is a
   * task without a settled calendar, whose bar is only a guess.
   */
  const stuck = (): GanttTask[] => tasks.filter((task) => {
    const before = bars.get(task.path);
    const now = current.get(task.path);
    if (!before || !now || task.completed || task.archived) return false;
    const links = (spans: ReadonlyMap<TaskPath, Bar>) =>
      incomingBounds(task.path, spans, context, (from) => changes.has(from));
    const held = links(bars).map((bound) => !!task.calendar?.problem || withinBounds(before, [bound]));
    return links(current).some((bound, i) => held[i] && !withinBounds(now, [bound]));
  });

  const upstream = (paths: readonly TaskPath[]): Set<TaskPath> => {
    const seen = new Set<TaskPath>();
    const queue = [...paths];
    for (let path = queue.pop(); path !== undefined; path = queue.pop()) {
      for (const edge of adjacency.predecessors.get(path) ?? []) {
        if (seen.has(edge.from)) continue;
        seen.add(edge.from);
        queue.push(edge.from);
      }
    }
    return seen;
  };

  const held = new Set(excluded);
  const waitingFor = new Map<TaskPath, GanttTask>();

  let rounds = 0;
  let settled = false;
  // Linked tasks can chase each other for months without clearing a day. Plans with their
  // own calendars keep the lightest round. Others keep the last one, as they always have.
  const assigned = tasks.some((task) => task.calendar);
  let best = { changes: new Map(changes), ...overload(current) };
  for (; rounds < maxRounds; rounds += 1) {
    const proposals = planLevelling(tasks, current, { ...options, excluded: held });
    if (proposals.length === 0) {
      settled = true;
      break;
    }
    const saved = { current: new Map(current), changes: new Map(changes) };
    for (const proposal of proposals) {
      const bar = current.get(proposal.path);
      if (bar) {
        push(proposal.path, [{ field: 'start', ms: addDays(bar.startMs, proposal.dayDelta) }],
          (change) => ({ ...change, description: `${change.description}. ${proposal.reason}.` }));
      }
    }
    // Levelling moved tasks without regard for what waits on them; put that right
    // before measuring capacity again, or the next round levels a plan that is
    // already self-contradictory.
    restoreDependencies();

    const blocked = stuck();
    if (blocked.length === 0) {
      const now = overload(current);
      if (!assigned || now.minutes < best.minutes - 0.5) {
        best = { changes: new Map(changes), ...now };
      }
      continue;
    }
    // Take the round back and keep whatever led here in place. Each retry holds at
    // least one more task, so this ends even without the limit on rounds.
    for (const task of blocked) if (task.calendar?.problem) waitingFor.set(task.path, task);
    const causes = upstream(blocked.map((task) => task.path));
    for (const proposal of proposals) if (causes.has(proposal.path)) held.add(proposal.path);
    ({ current, changes } = saved);
  }

  const patches = order.flatMap(path => best.changes.get(path) ?? []);

  return { patches, rounds, settled, overloadedDays: best.days, waitingFor: [...waitingFor.values()], lanes };
}
