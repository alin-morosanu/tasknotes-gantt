import type { Bar, Cycle, Edge, GanttTask, TaskPath } from '../types';
import {
  incomingBounds, planPush, strandedTasks, withReason, type PushContext, type ReversiblePatch
} from './reschedule';
import { connectedComponents, topologicalOrder } from './graph';

/**
 * Proposals for the two problems the chart reports but cannot resolve on its own.
 *
 * Both are preview-first and go through the ordinary write gates. Neither runs
 * automatically: a plan that silently rearranged itself would be worse than one that
 * points at its own contradictions.
 */

export type AutofixContext = PushContext;

export interface ConflictRepair {
  changes: ReversiblePatch[];
  /** Tasks that need a calendar before the work they follow can be repaired. */
  waitingFor: GanttTask[];
}

/**
 * Push every task that starts before a dependency allows, until none do.
 *
 * Walks in topological order, so each task is moved once against predecessors that are
 * already final — one pass, no iteration to a fixed point.
 *
 * Tasks only ever move LATER. Pulling one earlier to close a gap would rewrite a date
 * chosen for reasons the dependency graph cannot see, and the conflict being reported
 * is that a task starts too EARLY.
 *
 * Linked work that would run into a task without a settled calendar waits as a whole.
 * Nothing may push that task, so a partial repair would only pass the conflict on.
 */
export function planConflictFixes(context: AutofixContext): ConflictRepair {
  const { tasks, bars, adjacency, excluded } = context;

  const spans = new Map<TaskPath, { startMs: number; endMs: number }>();
  for (const [path, bar] of bars) spans.set(path, { startMs: bar.startMs, endMs: bar.endMs });

  const { order } = topologicalOrder([...bars.keys()], adjacency, new Set(excluded));
  const patches: ReversiblePatch[] = [];

  for (const path of order) {
    const task = tasks.get(path);
    const bar = bars.get(path);
    const span = spans.get(path);
    // Archived tasks stay fixed. An inferred bar cannot restore an unparseable date on Undo.
    if (!task || !bar || !span || task.archived || task.invalidDates) continue;

    const bounds = incomingBounds(path, spans, context, from => !excluded.has(from));
    const next = planPush(task, bar, bounds, context);
    if (!next) continue;
    patches.push(withReason(next.change, bar, bounds, context));
    spans.set(path, next.bar);
  }

  const waitingFor = strandedTasks(new Set(patches.map(({ patch }) => patch.path)), spans, context);
  if (!waitingFor.length) return { changes: patches, waitingFor };
  const stranded = new Set(waitingFor.map(task => task.path));
  const held = new Set(connectedComponents([...bars.keys()], adjacency)
    .filter(component => component.some(path => stranded.has(path))).flat());
  return { changes: patches.filter(({ patch }) => !held.has(patch.path)), waitingFor };
}

/** A dependency proposed for removal, to break a cycle. */
export interface CycleBreak {
  /** The task whose `blockedBy` entry would be removed. */
  successor: TaskPath;
  predecessor: TaskPath;
  /** The authored uid of the entry, which is what TaskNotes matches on. */
  uid: string;
  /** Which cycle this break resolves, for grouping in the dialog. */
  members: TaskPath[];
  description: string;
}

/**
 * Choose one dependency to remove from each cycle.
 *
 * Any single edge breaks a cycle, so the question is which one is most likely to be
 * the mistake. The edge picked is the one the dates contradict most: where the
 * predecessor finishes furthest after the successor starts. In a two-task deadlock,
 * the task scheduled first is almost never the one that genuinely waits for the other,
 * so the entry claiming it does is the error.
 *
 * Nothing is removed without confirmation. A dependency is a statement about the work,
 * and deleting one on a heuristic is not a decision a plugin should take alone.
 */
export function planCycleBreaks(
  cycles: readonly Cycle[],
  edges: readonly Edge[],
  bars: ReadonlyMap<TaskPath, Bar>,
  labelFor: (path: TaskPath) => string
): CycleBreak[] {
  const breaks: CycleBreak[] = [];

  for (const cycle of cycles) {
    const members = new Set(cycle.members);
    const internal = edges.filter((e) => members.has(e.from) && members.has(e.to));
    if (internal.length === 0) continue;

    let worst: Edge | null = null;
    let worstScore = Number.NEGATIVE_INFINITY;

    for (const edge of internal) {
      const pred = bars.get(edge.from);
      const succ = bars.get(edge.to);
      // Without dates on both ends there is nothing to judge by; such an edge is only
      // chosen if no better candidate exists.
      const score = pred && succ ? pred.endMs - succ.startMs : Number.NEGATIVE_INFINITY / 2;
      if (score > worstScore) {
        worstScore = score;
        worst = edge;
      }
    }

    if (!worst) continue;
    breaks.push({
      successor: worst.to,
      predecessor: worst.from,
      uid: worst.uid,
      members: cycle.members,
      description: `${labelFor(worst.to)}: stop waiting for ${labelFor(worst.from)}`
    });
  }

  return breaks;
}
