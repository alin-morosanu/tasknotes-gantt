import type { Bar, GanttTask, TaskPath } from '../types';
import { calendarOf } from './calendar';
import { addDays } from './dates';
import { forwardBound, type Bound } from './constraints';
import { computeCapacity, planLevelling, type LevellingOptions } from './capacity';
import { planPush, type PlacementOptions, type ReversiblePatch } from './reschedule';
import { topologicalOrder, type Adjacency } from './graph';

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
 * its constraint, exactly as `planConflictFixes` does.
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
  /** Tasks still sitting on an over-capacity day when it stopped. */
  remaining: number;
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
  const { adjacency, excluded, calendar: cal } = options;
  const maxRounds = options.maxRounds ?? DEFAULT_MAX_ROUNDS;
  const byPath = new Map(tasks.map((t) => [t.path, t]));

  // Every tentative move is projected through the dates that would be saved. Keep
  // the original task for Undo, even when several rounds move the same task.
  const current = new Map(bars);
  const changes = new Map<TaskPath, ReversiblePatch>();
  const push = (path: TaskPath, bounds: Bound[]) => {
    const task = byPath.get(path);
    const bar = bars.get(path);
    const previous = current.get(path);
    if (!task || !bar || !previous || excluded.has(path) || !bounds.length) return;
    const result = planPush(task, bar, [
      ...bounds, { field: 'start', ms: previous.startMs }, { field: 'finish', ms: previous.endMs }
    ], options);
    if (!result) return;
    current.set(path, result.bar);
    changes.set(path, result.change);
  };

  const lanes = [...computeCapacity(tasks, bars, options).resources.values()].filter(
    (lane) => !lane.unlimited
  ).length;
  if (lanes === 0) {
    return { patches: [], rounds: 0, settled: true, remaining: 0, lanes: 0 };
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
      const bounds: Bound[] = [];
      for (const edge of predecessors) {
        if (excluded.has(edge.from)) continue;
        const pred = current.get(edge.from);
        if (pred) bounds.push(forwardBound(edge, pred.startMs, pred.endMs, calendarOf(byPath.get(path), cal)));
      }
      push(path, bounds);
    }
  };

  let rounds = 0;
  let settled = false;
  for (; rounds < maxRounds; rounds += 1) {
    const proposals = planLevelling(tasks, current, options);
    if (proposals.length === 0) {
      settled = true;
      break;
    }
    for (const proposal of proposals) {
      const bar = current.get(proposal.path);
      if (bar) push(proposal.path, [{ field: 'start', ms: addDays(bar.startMs, proposal.dayDelta) }]);
    }
    // Levelling moved tasks without regard for what waits on them; put that right
    // before measuring capacity again, or the next round levels a plan that is
    // already self-contradictory.
    restoreDependencies();
  }

  const remaining = settled ? 0 : planLevelling(tasks, current, options).length;
  const patches = order.flatMap(path => changes.get(path) ?? []);

  return { patches, rounds, settled, remaining, lanes };
}
