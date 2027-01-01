import type { Bar, Edge, ScheduleNode, ScheduleResult, TaskPath } from '../types';
import {
  addWork,
  firstOpening,
  lastClosing,
  minutesPerDay,
  normalizeCalendar,
  snapForward,
  snapBackward,
  workDaysBetween,
  workLength,
  workMinutesBetween,
  type WorkingCalendar,
  type WorkLength
} from './calendar';
import { MINUTE_MS } from './dates';
import {
  backwardBound,
  checkEdge,
  forwardBound,
  latestBound,
  resolveEarlyStart,
  resolveLateFinish,
  type Bound,
  type Violation
} from './constraints';
import { withinBounds } from './placement';
import {
  buildAdjacency,
  connectedComponents,
  detectCycles,
  topologicalOrder,
  type Adjacency
} from './graph';

/**
 * Critical path analysis over the dependency network.
 *
 * Two questions are answered separately, because they are different questions:
 *
 *   - The forward and backward passes answer "what does the network imply" — the
 *     earliest and latest each task could run, and therefore which chain determines
 *     the end of the project.
 *   - The violation check answers "does the plan as written contradict its own
 *     dependencies" — a task scheduled before the thing that blocks it.
 *
 * Conflating them would produce a critical path that silently ignores the dates in
 * the user's notes, or violations that disappear because the maths moved the task.
 */

export interface ScheduleInput {
  bars: ReadonlyMap<TaskPath, Bar>;
  edges: readonly Edge[];
  calendar: WorkingCalendar;
  /** The calendar of one task, when tasks can differ. Defaults to `calendar`. */
  calendarFor?: (path: TaskPath) => WorkingCalendar;
  workingDayScheduling?: boolean;
  /** Total float at or below which a task counts as critical, in working minutes. */
  criticalThresholdMinutes?: number;
  /** Resolve a path to a display name, for violation messages. */
  labelFor?: (path: TaskPath) => string;
}

export interface FullScheduleResult extends ScheduleResult {
  violations: Violation[];
  /** Paths on the critical path, for quick lookup during rendering. */
  critical: Set<TaskPath>;
}

const EMPTY: FullScheduleResult = {
  nodes: new Map(),
  cycles: [],
  droppedEdges: [],
  projectStartMs: 0,
  projectEndMs: 0,
  violations: [],
  critical: new Set()
};

function defaultLabel(path: TaskPath): string {
  const file = path.slice(path.lastIndexOf('/') + 1);
  return file.endsWith('.md') ? file.slice(0, -3) : file;
}

/**
 * Run the critical path analysis.
 *
 * Tasks inside a dependency cycle are excluded from both passes rather than iterated
 * on — a cycle has no earliest start, and the reference vault contains a real one, so
 * this is a normal case rather than a defensive afterthought.
 *
 * Each task's length and float are counted on its own calendar, and a link's lead or lag
 * on the calendar of the task that waits. Moments that are equal on one calendar, such as
 * Monday's close and Tuesday's opening, are hours of work apart on another. So in a plan
 * that mixes calendars, starts and finishes sit inside the task's own hours and every
 * result is checked against its links. A plan on one calendar needs neither.
 */
/** Total float in working days. Where days differ in length it depends on which ones it spans. */
export function floatDays(calendar: WorkingCalendar, node: ScheduleNode): number {
  const cal = normalizeCalendar(calendar);
  return cal.hoursByDay ? workDaysBetween(cal, node.es, node.ls) : node.totalFloat / minutesPerDay(cal);
}

export function computeSchedule(input: ScheduleInput): FullScheduleResult {
  const { bars, edges } = input;
  const calendarFor = input.calendarFor ?? (() => input.calendar);
  const threshold = input.criticalThresholdMinutes ?? 0;
  const labelFor = input.labelFor ?? defaultLabel;

  const paths = [...bars.keys()];
  if (paths.length === 0) return EMPTY;

  const adjacency = buildAdjacency(paths, edges);
  const cycles = detectCycles(paths, adjacency);
  const inCycle = new Set<TaskPath>();
  for (const cycle of cycles) for (const member of cycle.members) inCycle.add(member);

  const droppedEdges = edges.filter((e) => inCycle.has(e.from) || inCycle.has(e.to));
  const { order } = topologicalOrder(paths, adjacency, inCycle);

  const components = connectedComponents(order, adjacency);
  const mixed = new Set<TaskPath>();
  for (const component of components) {
    if (new Set(component.map(calendarFor)).size > 1) for (const path of component) mixed.add(path);
  }

  const duration = new Map<TaskPath, WorkLength>();
  for (const path of order) {
    const bar = bars.get(path);
    duration.set(path, bar ? workLength(calendarFor(path), bar) : 0);
  }

  const es = new Map<TaskPath, number>();
  const ef = new Map<TaskPath, number>();

  // Forward pass. A task with no predecessors is anchored at its own planned start:
  // the network cannot say when work with nothing before it should begin, so the
  // user's date is the only meaningful answer. In a mixed plan that is the first moment
  // it can be worked on, because a linked task may be open during the wait.
  for (const path of order) {
    const bar = bars.get(path);
    if (!bar) continue;
    const cal = calendarFor(path);
    const work = duration.get(path) ?? 0;
    const preds = (adjacency.predecessors.get(path) ?? []).filter((e) => !inCycle.has(e.from));
    const bounds: Bound[] = [];

    let start: number;
    if (preds.length === 0) {
      start = bar.startMs;
    } else {
      for (const edge of preds) {
        const predStart = es.get(edge.from);
        const predFinish = ef.get(edge.from);
        if (predStart === undefined || predFinish === undefined) continue;
        bounds.push(forwardBound(edge, predStart, predFinish, cal));
      }
      start = resolveEarlyStart(bounds, work, cal) ?? bar.startMs;
    }

    // Whole days always begin at an opening, and can miss a finish in the middle of a day.
    const whole = typeof work !== 'number';
    const open = whole ? firstOpening : snapForward;
    if (work && (whole || mixed.has(path) || (input.workingDayScheduling && preds.length))) start = open(cal, start);
    let finish = addWork(cal, start, work);
    if (work && (whole || mixed.has(path)) && !withinBounds({ startMs: start, endMs: finish }, bounds)) {
      // The finish it waits for falls in this task's closed time. Work on past reopening.
      start = open(cal, start + MINUTE_MS);
      finish = addWork(cal, start, work);
    }
    es.set(path, start);
    ef.set(path, finish);
  }

  const projectStartMs = order.length > 0 ? Math.min(...order.map((p) => es.get(p) ?? 0)) : 0;
  const projectEndMs = order.length > 0 ? Math.max(...order.map((p) => ef.get(p) ?? 0)) : 0;

  // Each connected component is its own plan, with its own end date. See
  // `connectedComponents` for why a single global end date is the wrong answer here.
  const componentEnd = new Map<TaskPath, number>();
  const componentSize = new Map<TaskPath, number>();
  for (const component of components) {
    let end = Number.NEGATIVE_INFINITY;
    for (const path of component) end = Math.max(end, ef.get(path) ?? Number.NEGATIVE_INFINITY);
    if (!Number.isFinite(end)) end = projectEndMs;
    for (const path of component) {
      componentEnd.set(path, end);
      componentSize.set(path, component.length);
    }
  }

  const ls = new Map<TaskPath, number>();
  const lf = new Map<TaskPath, number>();

  /** The latest `path` can run if its successors must hold the given dates. */
  const latest = (
    path: TaskPath, starts: ReadonlyMap<TaskPath, number>, finishes: ReadonlyMap<TaskPath, number>
  ): { startMs: number; endMs: number } => {
    const cal = calendarFor(path);
    const work = duration.get(path) ?? 0;
    const whole = typeof work !== 'number';
    const bounds: Bound[] = [];
    for (const edge of adjacency.successors.get(path) ?? []) {
      const succStart = starts.get(edge.to);
      const succFinish = finishes.get(edge.to);
      if (inCycle.has(edge.to) || succStart === undefined || succFinish === undefined) continue;
      const bound = (mixed.has(path) ? latestBound : backwardBound)(edge, succStart, succFinish, calendarFor(edge.to));
      // On one calendar a closing time and the next opening are the same moment of work.
      // Whole days can only start at the opening.
      bounds.push(whole && !mixed.has(path) && bound.field === 'start' ? { ...bound, ms: snapForward(cal, bound.ms) } : bound);
    }
    // A link from this task's start says nothing about its finish, so the plan's end must.
    const planEnd = componentEnd.get(path) ?? projectEndMs;
    let endMs = Math.min(resolveLateFinish(bounds, work, cal) ?? planEnd, planEnd);
    const close = whole ? lastClosing : snapBackward;
    if (work && (whole || input.workingDayScheduling || mixed.has(path))) endMs = close(cal, endMs);
    let startMs = addWork(cal, endMs, work, -1);
    if (work && (whole || mixed.has(path)) && !withinBounds({ startMs, endMs }, bounds, -1)) {
      // The start it must not pass falls in this task's closed time. Begin before closing.
      endMs = close(cal, endMs - MINUTE_MS);
      startMs = addWork(cal, endMs, work, -1);
    }
    return { startMs, endMs };
  };

  // Backward pass, in reverse topological order. No task may finish after the end of ITS
  // OWN component, so float measures slack against the plan the task actually belongs to.
  for (let i = order.length - 1; i >= 0; i -= 1) {
    const path = order[i];
    if (path === undefined) continue;
    const { startMs, endMs } = latest(path, ls, lf);
    ls.set(path, startMs);
    lf.set(path, endMs);
  }

  const nodes = new Map<TaskPath, ScheduleNode>();
  const critical = new Set<TaskPath>();

  for (const path of order) {
    const nodeEs = es.get(path);
    const nodeEf = ef.get(path);
    const nodeLs = ls.get(path);
    const nodeLf = lf.get(path);
    if (
      nodeEs === undefined ||
      nodeEf === undefined ||
      nodeLs === undefined ||
      nodeLf === undefined
    ) {
      continue;
    }

    const cal = calendarFor(path);
    const totalFloat = workMinutesBetween(cal, nodeEs, nodeLs);

    // Free float: how far this task can slip before any successor leaves its early dates.
    const succs = (adjacency.successors.get(path) ?? []).filter((e) => !inCycle.has(e.to));
    const freeFloat = succs.length
      ? Math.min(totalFloat, workMinutesBetween(cal, nodeEs, latest(path, es, ef).startMs))
      : totalFloat;

    // A task with no dependencies at all is trivially "critical" in its own
    // one-task component, which is noise rather than information.
    const isCritical = totalFloat <= threshold && (componentSize.get(path) ?? 1) > 1;
    if (isCritical) critical.add(path);

    nodes.set(path, {
      path,
      es: nodeEs,
      ef: nodeEf,
      ls: nodeLs,
      lf: nodeLf,
      totalFloat,
      freeFloat: Math.max(0, freeFloat),
      critical: isCritical
    });
  }

  // Violations are checked against the PLANNED bars, not the computed early dates,
  // so they report what the user actually wrote.
  const violations: Violation[] = [];
  for (const edge of edges) {
    if (inCycle.has(edge.from) || inCycle.has(edge.to)) continue;
    const pred = bars.get(edge.from);
    const succ = bars.get(edge.to);
    if (!pred || !succ) continue;
    const violation = checkEdge(
      edge,
      pred.startMs,
      pred.endMs,
      succ.startMs,
      succ.endMs,
      calendarFor(edge.to),
      labelFor
    );
    if (violation) violations.push(violation);
  }

  return {
    nodes,
    cycles,
    droppedEdges,
    projectStartMs,
    projectEndMs,
    violations,
    critical
  };
}

/** Tasks whose plan contradicts a dependency, keyed by path, for badge rendering. */
export function violationsByTask(violations: readonly Violation[]): Map<TaskPath, Violation[]> {
  const map = new Map<TaskPath, Violation[]>();
  for (const violation of violations) {
    const list = map.get(violation.edge.to);
    if (list) list.push(violation);
    else map.set(violation.edge.to, [violation]);
  }
  return map;
}

/** Edges on the critical path, for drawing them differently. */
export function criticalEdges(
  edges: readonly Edge[],
  critical: ReadonlySet<TaskPath>
): Set<Edge> {
  const result = new Set<Edge>();
  for (const edge of edges) {
    if (critical.has(edge.from) && critical.has(edge.to)) result.add(edge);
  }
  return result;
}

export type { Adjacency, Violation };
