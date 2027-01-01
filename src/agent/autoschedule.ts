import type { Bar, Edge, GanttTask, TaskNotesCatalog, TaskPath } from '../types';
import { calendarFrom, type GanttSettings } from '../settings/defaults';
import { addDays, formatTaskDate, MINUTE_MS, parseTaskDate, startOfDay, startOfNextDay } from '../model/dates';
import {
  addWorkMinutes,
  calendarOf,
  endOfWorkday,
  normalizeCalendar,
  snapBackward,
  snapForward,
  startOfWorkday,
  subWorkMinutes,
  workDaysBetween,
  workMinutesBetween,
  type WorkingCalendar
} from '../model/calendar';
import { datesForPlacement, placeWork, timedEdge, withinBounds } from '../model/placement';
import {
  backwardBound, forwardBound, latestBound, resolveEarlyStart, resolveLateFinish, type Bound
} from '../model/constraints';
import { buildAdjacency, buildEdges, detectCycles, topologicalOrder } from '../model/graph';
import { computeBar, computeBars, invertedDates, isMilestone, type GeometryOptions } from '../model/geometry';
import { computeSchedule } from '../model/schedule';
import { computeCapacity, isOver, planLevelling } from '../model/capacity';
import type { Operation } from './proposal';
import { idFor, type IdMap } from './ids';

/**
 * Lay a schedule out from scratch: forward from a start date, or back from a deadline.
 *
 * Everything here reuses the passes the chart already runs — `constraints.ts` for all
 * four relation types and their lag, `calendar.ts` for working-time arithmetic,
 * `capacity.ts` for levelling. What is new is only the direction of the question: the
 * chart asks "what do these dates imply", and this asks "what dates would satisfy the
 * network".
 *
 * It emits a proposal and writes nothing, so its output goes through `validate` and
 * `apply` like any other change.
 */

/**
 * Legacy mode rounds to whole working days. Working-time scheduling uses
 * placeWork to respect the precision each task can actually store.
 *
 * An all-day `scheduled` reads back as the
 * start of that working day while an inclusive `due` reads back as the end of one. A
 * schedule computed to the minute would therefore contradict itself the moment it was
 * written and read again: a task finishing Tuesday 13:00 is stored as "due Tuesday",
 * comes back as Tuesday 17:00, and its successor — placed at 13:00 — is now too early.
 * Round date-only endpoints before computing the successor's bound.
 */
function dayStart(cal: WorkingCalendar, ms: number): number {
  return startOfWorkday(cal, snapForward(cal, ms));
}

function dayEnd(cal: WorkingCalendar, ms: number): number {
  return endOfWorkday(cal, snapBackward(cal, ms) - 1);
}

export interface AutoscheduleInput {
  tasks: readonly GanttTask[];
  settings: GanttSettings;
  catalog: TaskNotesCatalog;
  now: number;
  /** Lay the work out forward from here. */
  startMs?: number;
  /** Or backward from here, so nothing finishes later than it must. */
  deadlineMs?: number;
  /** Also push work off days a resource is over capacity. */
  level?: boolean;
  /** Which field names the resource. Defaults to the chart's configured one. */
  resourceField?: string;
  /**
   * Rounds of levelling before giving up. Each round reschedules the whole network.
   *
   * Generous by default: the greedy pass moves one task per overloaded day per round,
   * so a hundred tasks sharing one lane genuinely need dozens. A real 108-task
   * initiative settles in 18 rounds and 0.1s, and a round is cheap — stopping early
   * would report failure on a plan that was about to converge.
   */
  levellingRounds?: number;
}

export interface ScheduledSpan {
  startMs: number;
  endMs: number;
  /** The dates to save, already read back as this span. Absent for work left in place. */
  dates?: { scheduled?: string; due?: string };
}

export interface AutoscheduleResult {
  /** Where each task would run. Includes tasks left where they are. */
  spans: Map<TaskPath, ScheduledSpan>;
  /** Tasks deliberately not moved, and why. */
  skipped: { path: TaskPath; reason: string }[];
  /** What a reader needs to know about the result that the dates do not say. */
  notes: string[];
}

interface Prepared {
  settings: GanttSettings;
  /** The vault default. Capacity is measured on it. */
  cal: WorkingCalendar;
  /** The hours each task keeps. Work is placed, and delays counted, on these. */
  calendarFor: (path: TaskPath) => WorkingCalendar;
  geometry: GeometryOptions;
  edges: Edge[];
  adjacency: ReturnType<typeof buildAdjacency>;
  order: TaskPath[];
  byPath: Map<TaskPath, GanttTask>;
  bars: Map<TaskPath, Bar>;
  duration: Map<TaskPath, number>;
  fixed: Map<TaskPath, ScheduledSpan>;
  skipped: { path: TaskPath; reason: string }[];
  /** Tasks whose length nothing anchored, so the default duration was used. */
  guessed: number;
  /** Tasks whose authored span falls entirely on non-working days. */
  nonWorking: number;
  /** Tasks left alone because a calendar they rely on is not settled. */
  unsettled: TaskPath[];
}

function prepare(input: AutoscheduleInput): Prepared {
  const { tasks, settings } = input;
  const cal = normalizeCalendar(calendarFrom(settings));
  const byPath = new Map(tasks.map((t) => [t.path, t]));

  const calendarFor = (path: TaskPath) => normalizeCalendar(calendarOf(byPath.get(path), cal));
  const geometry: GeometryOptions = {
    calendar: cal,
    dueDateInclusive: settings.dueDateInclusive,
    defaultDurationMinutes: settings.defaultDurationMinutes,
    todayMs: input.now
  };
  const bars = computeBars([...tasks], geometry);

  const { edges } = buildEdges([...tasks]);
  const paths = tasks.map((t) => t.path);
  const adjacency = buildAdjacency(paths, edges);

  const cycles = detectCycles(paths, adjacency);
  const inCycle = new Set<TaskPath>();
  for (const cycle of cycles) for (const member of cycle.members) inCycle.add(member);

  const { order, unordered } = topologicalOrder(paths, adjacency, inCycle);

  const skipped: { path: TaskPath; reason: string }[] = [];
  for (const path of inCycle) {
    skipped.push({ path, reason: 'in a circular dependency, so it has no earliest start' });
  }
  for (const path of unordered) {
    skipped.push({ path, reason: 'could not be ordered against its dependencies' });
  }

  // A finished task is history. Rescheduling it would rewrite the record of when the
  // work actually happened, and its successors are better constrained by where it
  // really ran than by where a plan would have put it.
  const fixed = new Map<TaskPath, ScheduledSpan>();
  const unsettled = new Set<TaskPath>();
  const backward = input.deadlineMs !== undefined && input.startMs === undefined;
  for (const path of backward ? [...order].reverse() : order) {
    const task = byPath.get(path);
    const bar = bars.get(path);
    if (task === undefined || bar === undefined) continue;
    const fixedPoint = settings.workingDayScheduling && isMilestone(task) && (task.scheduled || task.due);
    const unsafe = task.invalidDates || invertedDates(task.scheduled, task.due, calendarFor(path), settings.dueDateInclusive);
    if (!task.completed && !fixedPoint && !unsafe) {
      // A task placed after one on a fallback calendar would inherit the same guess, so
      // the whole chain waits. Visit it in the direction this pass places work.
      const links = (backward ? adjacency.successors : adjacency.predecessors).get(path) ?? [];
      const waits = links.some(edge => unsettled.has(backward ? edge.to : edge.from));
      if (!task.calendar?.problem && !waits) continue;
      unsettled.add(path);
      fixed.set(path, { startMs: bar.startMs, endMs: bar.endMs });
      skipped.push({ path, reason: task.calendar?.problem ? 'needs a calendar' : 'linked to a task that needs a calendar' });
      continue;
    }
    fixed.set(path, { startMs: bar.startMs, endMs: bar.endMs });
    skipped.push({ path, reason: task.completed ? 'already done' : unsafe ? 'check task dates' : 'fixed milestone' });
  }

  // Duration is the working length of the task's CURRENT bar — exactly what
  // `computeSchedule` uses for the critical path. Taking it from `timeEstimate`
  // instead would quietly re-estimate the work: a task the user gave a three-day
  // window and a two-hour estimate would come back two hours long.
  //
  // The exception is a span that contains no working time at all. Several tasks in
  // the reference vault are scheduled Saturday to Sunday, which measures as zero
  // working minutes — and a zero-length task lets its finish-to-start successor begin
  // the same morning, silently reproducing the very conflict this pass exists to
  // remove. A span across a closed weekend says nothing about how long the work is,
  // so the estimate answers instead.
  const duration = new Map<TaskPath, number>();
  let guessed = 0;
  let nonWorking = 0;
  for (const path of order) {
    const task = byPath.get(path);
    const bar = bars.get(path);
    if (task === undefined || bar === undefined) continue;

    // Nothing anchors this task's length: geometry gave it the default duration, and
    // laying it out again does not make that any more real.
    const anchored = task.timeEstimate !== null || (task.scheduled !== null && task.due !== null);
    if (!anchored) guessed += 1;

    const spanMinutes = Math.max(0, workMinutesBetween(calendarFor(path), bar.startMs, bar.endMs));
    if (isMilestone(task)) {
      duration.set(path, 0);
      continue;
    }
    if (spanMinutes > 0) {
      duration.set(path, spanMinutes);
      continue;
    }
    if (task.scheduled !== null || task.due !== null) nonWorking += 1;
    duration.set(path, task.timeEstimate ?? settings.defaultDurationMinutes);
  }

  return {
    settings, cal, calendarFor, geometry, edges, adjacency, order, byPath, bars, duration, fixed, skipped, guessed, nonWorking,
    unsettled: [...unsettled]
  };
}

/** The dates a placement would save. */
function datesFor(
  task: GanttTask, span: ScheduledSpan, settings: GanttSettings
): NonNullable<ScheduledSpan['dates']> {
  if (settings.workingDayScheduling) return datesForPlacement(task, span, settings.dueDateInclusive);
  const point = span.endMs === span.startMs;
  const dueMs = point || settings.dueDateInclusive ? span.endMs - 1 : startOfNextDay(span.endMs - 1);
  return {
    scheduled: formatTaskDate(point ? span.endMs - 1 : span.startMs, true),
    due: formatTaskDate(dueMs, true)
  };
}

/**
 * Where a placement sits once its dates are saved and read again.
 *
 * Another task can be open during the hours an all-day date rounds over, so what follows
 * has to be placed from this and not from the minute the work was calculated to end.
 */
function readBack(p: Prepared, task: GanttTask, span: ScheduledSpan): ScheduledSpan {
  const dates = datesFor(task, span, p.settings);
  const { startMs, endMs } = computeBar({
    ...task,
    scheduled: dates.scheduled === undefined ? task.scheduled : parseTaskDate(dates.scheduled),
    due: dates.due === undefined ? task.due : parseTaskDate(dates.due)
  }, p.geometry);
  return { startMs, endMs, dates };
}

/** Rounding can cross a bound more than once, for example at a close and then a day off. */
const PLACEMENT_ATTEMPTS = 8;

/**
 * Place work from `anchor` in the given direction, moving on until the dates it would
 * save hold every link. Each step is the next minute or day this task can use.
 */
function place(
  p: Prepared, task: GanttTask, anchor: number, minutes: number, direction: 1 | -1,
  holds: (saved: ScheduledSpan, attempt: number) => boolean
): ScheduledSpan {
  const cal = p.calendarFor(task.path);
  const { workingDayScheduling, dueDateInclusive } = p.settings;
  const placed = (from: number): ScheduledSpan => {
    if (workingDayScheduling) return placeWork(cal, from, minutes, direction, task, dueDateInclusive);
    if (direction < 0) {
      const endMs = dayEnd(cal, from);
      return { startMs: minutes === 0 ? endMs : dayStart(cal, subWorkMinutes(cal, endMs, minutes)), endMs };
    }
    const startMs = dayStart(cal, from);
    const endMs = minutes === 0 ? endOfWorkday(cal, startMs) : dayEnd(cal, addWorkMinutes(cal, startMs, minutes));
    return { startMs: minutes === 0 ? endMs : startMs, endMs };
  };
  const onward = ({ startMs, endMs }: ScheduledSpan, attempt: number): number => {
    if (!workingDayScheduling) return direction > 0 ? startOfNextDay(startMs) : startOfDay(endMs - 1);
    if (direction > 0) return startMs + MINUTE_MS;
    // An exclusive due date ends at an opening. After a close at midnight, a minute back
    // rounds up to the same opening, so the next step is the whole day.
    return (attempt === 1 || timedEdge(task, 'due') || dueDateInclusive ? endMs : startOfDay(endMs)) - MINUTE_MS;
  };
  let span = placed(anchor);
  let saved = readBack(p, task, span);
  for (let attempt = 1; attempt < PLACEMENT_ATTEMPTS && !holds(saved, attempt); attempt += 1) {
    span = placed(onward(span, attempt));
    saved = readBack(p, task, span);
  }
  return saved;
}

/** One forward pass. `start` is the earliest anything may begin; `pinned` overrides it. */
function forwardPass(
  p: Prepared,
  startMs: number,
  pinned: ReadonlyMap<TaskPath, number>
): Map<TaskPath, ScheduledSpan> {
  const spans = new Map<TaskPath, ScheduledSpan>();

  for (const path of p.order) {
    const already = p.fixed.get(path);
    const task = p.byPath.get(path);
    if (already !== undefined || task === undefined) {
      if (already !== undefined) spans.set(path, already);
      continue;
    }

    const cal = p.calendarFor(path);
    const minutes = p.duration.get(path) ?? 0;
    const bounds: Bound[] = [];
    for (const edge of p.adjacency.predecessors.get(path) ?? []) {
      const pred = spans.get(edge.from);
      if (pred === undefined) continue;
      bounds.push(forwardBound(edge, pred.startMs, pred.endMs, cal));
    }

    const floorMs = firstMoment(p, path, startMs);
    const fromNetwork = resolveEarlyStart(bounds, minutes, cal);
    const earliest = Math.max(fromNetwork ?? floorMs, floorMs, pinned.get(path) ?? floorMs);
    spans.set(path, place(p, task, earliest, minutes, 1, saved => withinBounds(saved, bounds)));
  }

  return spans;
}

/** One backward pass. Nothing finishes later than the deadline. */
function backwardPass(p: Prepared, deadlineMs: number): Map<TaskPath, ScheduledSpan> {
  const spans = new Map<TaskPath, ScheduledSpan>();

  for (const path of [...p.order].reverse()) {
    const already = p.fixed.get(path);
    const task = p.byPath.get(path);
    if (already !== undefined || task === undefined) {
      if (already !== undefined) spans.set(path, already);
      continue;
    }

    const cal = p.calendarFor(path);
    const minutes = p.duration.get(path) ?? 0;
    const bounds: Bound[] = [];
    const followers: { edge: Edge; succ: ScheduledSpan; own: WorkingCalendar }[] = [];
    for (const edge of p.adjacency.successors.get(path) ?? []) {
      const succ = spans.get(edge.to);
      if (succ === undefined) continue;
      const own = p.calendarFor(edge.to);
      followers.push({ edge, succ, own });
      bounds.push((own === cal ? backwardBound : latestBound)(edge, succ.startMs, succ.endMs, own));
    }

    const ceilingMs = lastMoment(p, path, deadlineMs);
    const fromNetwork = resolveLateFinish(bounds, minutes, cal);
    const latest = Math.min(fromNetwork ?? ceilingMs, ceilingMs);
    // The forward rule decides. Monday's opening and Friday's close can be the same moment
    // of work, so a clock time past the bound may still hold the link. Working-time plans
    // step back once before relying on that, which keeps the dates they have always given.
    spans.set(path, place(p, task, latest, minutes, -1, (saved, attempt) =>
      (attempt > 1 || !p.settings.workingDayScheduling || withinBounds(saved, bounds, -1)) &&
      followers.every(({ edge, succ, own }) =>
        withinBounds(succ, [forwardBound(edge, saved.startMs, saved.endMs, own)]))));
  }

  return spans;
}

/** The first moment a task can use on or after the plan's start. */
function firstMoment(p: Prepared, path: TaskPath, startMs: number): number {
  return (p.settings.workingDayScheduling ? snapForward : dayStart)(p.calendarFor(path), startMs);
}

/**
 * The last moment a task may use before the deadline.
 *
 * A deadline is read the way a due date is. `--deadline 2026-05-08` with inclusive due
 * dates means "finished by the end of the 8th"; taken as midnight it would quietly mean
 * the 7th, the classic Gantt off-by-one in its other direction. A team that is closed on
 * the 8th finishes at its last close before it.
 */
function lastMoment(p: Prepared, path: TaskPath, deadlineMs: number): number {
  const cal = p.calendarFor(path);
  const { workingDayScheduling, dueDateInclusive } = p.settings;
  if (workingDayScheduling && !dueDateInclusive) return startOfWorkday(cal, deadlineMs);
  return dayEnd(cal, dueDateInclusive ? endOfWorkday(cal, deadlineMs) : deadlineMs);
}

/** Spans as bars, so the capacity and schedule passes can read them. */
function spansToBars(spans: ReadonlyMap<TaskPath, ScheduledSpan>): Map<TaskPath, Bar> {
  const bars = new Map<TaskPath, Bar>();
  for (const [path, span] of spans) {
    bars.set(path, {
      path,
      startMs: span.startMs,
      endMs: span.endMs,
      displayStartMs: startOfDay(span.startMs),
      displayEndMs: startOfNextDay(span.endMs - 1),
      kind: 'planned'
    });
  }
  return bars;
}

/**
 * Lay out the schedule.
 *
 * Levelling runs as a loop rather than a single pass: pushing a task off an overloaded
 * day can break a dependency, so each round pins the pushed tasks to their new earliest
 * start and reschedules the whole network around them. It is bounded, and says so when
 * it does not converge — a levelling pass that quietly stopped short would look like a
 * solution.
 */
export function autoschedule(input: AutoscheduleInput): AutoscheduleResult {
  const p = prepare(input);
  const notes: string[] = [];
  const backward = input.deadlineMs !== undefined && input.startMs === undefined;

  const startMs = input.startMs ?? input.now;
  let spans = backward ? backwardPass(p, input.deadlineMs ?? input.now) : forwardPass(p, startMs, new Map());

  if (input.level === true && !backward) {
    const resourceField = input.resourceField ?? input.settings.resourceField;
    const capacityOptions = {
      calendar: p.cal,
      resourceField,
      defaultCapacityMinutes: input.settings.defaultCapacityMinutesPerDay,
      capacityOverrides: input.settings.capacityOverrides,
      includeCompleted: false
    };

    // Levelling against a field nobody fills in is a no-op that looks like a success:
    // every task lands in the unassigned pile, which is deliberately unlimited, so
    // nothing is ever over capacity. Say that plainly rather than reporting a clean
    // result the numbers do not support.
    const lanes = [...computeCapacity([...p.byPath.values()], spansToBars(spans), capacityOptions)
      .resources.values()].filter((lane) => !lane.unlimited);

    if (lanes.length === 0) {
      notes.push(
        `Nothing to level: no task in scope carries a value for \`${resourceField}\`, so all ` +
          `of them fall in the unassigned pile, which has no capacity limit. Pass ` +
          `\`--resource <field>\` to level against something this vault records.`
      );
    } else {
      const rounds = input.levellingRounds ?? 50;
      const pinned = new Map<TaskPath, number>();
      let outstanding = 0;

      for (let round = 0; round < rounds; round += 1) {
        const bars = spansToBars(spans);
        const schedule = computeSchedule({
          bars, edges: p.edges, calendar: p.cal, calendarFor: p.calendarFor,
          workingDayScheduling: input.settings.workingDayScheduling
        });
        const proposals = planLevelling([...p.byPath.values()], bars, {
          ...capacityOptions,
          excluded: new Set(p.fixed.keys()),
          priorityWeight: (task) =>
            input.catalog.priorities.find((def) => def.value === task.priority)?.weight ?? 0,
          floatMinutes: (path) => schedule.nodes.get(path)?.totalFloat ?? null,
          maxPushDays: 60
        });

        outstanding = proposals.length;
        if (outstanding === 0) {
          notes.push(
            `Levelled against \`${resourceField}\` over ${lanes.length} resource(s); settled ` +
              `after ${round} round${round === 1 ? '' : 's'}.`
          );
          break;
        }

        for (const proposal of proposals) {
          const span = spans.get(proposal.path);
          if (span === undefined) continue;
          // Pin the earliest start rather than the span: the next pass still has to
          // satisfy the dependencies, which may push it later still.
          pinned.set(proposal.path, addDays(span.startMs, proposal.dayDelta));
        }
        spans = forwardPass(p, startMs, pinned);
      }

      if (outstanding > 0) {
        notes.push(
          `Levelling did not settle in ${rounds} rounds: ${outstanding} task(s) still sit on ` +
            `a day their resource is over capacity. The remaining work may not fit in the ` +
            `calendar at all.`
        );
      } else {
        // Nothing more can move, which is not the same as nothing being over the limit.
        const over = [...computeCapacity([...p.byPath.values()], spansToBars(spans), capacityOptions)
          .resources.values()].flatMap((lane) => lane.unlimited ? [] : [...lane.days.values()]
          .filter((day) => isOver(day.minutes, day.capacity))
          .map((day) => `${lane.label} on ${formatTaskDate(day.dayMs, true)}`)).sort();
        if (over.length > 0) {
          notes.push(
            `${over.length} day(s) stay over capacity, because nothing on them can move: ` +
              `${over.slice(0, 5).join(', ')}${over.length > 5 ? `, and ${over.length - 5} more` : ''}.`
          );
        }
      }
    }
  } else if (input.level === true) {
    notes.push('Levelling is a forward-pass idea and was not applied to a backward plan.');
  }

  if (backward) {
    let first: { path: TaskPath; startMs: number } | null = null;
    for (const [path, span] of spans) {
      if (p.fixed.has(path)) continue;
      if (first === null || span.startMs < first.startMs) first = { path, startMs: span.startMs };
    }
    const floorMs = first ? firstMoment(p, first.path, startMs) : startMs;
    if (first !== null && first.startMs < floorMs) {
      const days = workDaysBetween(p.calendarFor(first.path), first.startMs, floorMs);
      notes.push(
        `This deadline needs work to have started on ${formatTaskDate(startOfDay(first.startMs), true)}` +
          `, which is ${days} working day(s) before ${formatTaskDate(startOfDay(floorMs), true)}. ` +
          `The deadline cannot be met without cutting scope or shortening estimates.`
      );
    }
  }

  notes.push(
    'Each task keeps the length it has now — the span between its dates, or its ' +
      'estimate where it has no span. This lays the work out again; it does not ' +
      're-estimate it.'
  );
  if (p.nonWorking > 0) {
    notes.push(
      `${p.nonWorking} task(s) are currently scheduled entirely on non-working days, so ` +
        `their spans measure as zero working time. Their estimates were used instead.`
    );
  }
  if (p.guessed > 0) {
    const hours = Math.round((input.settings.defaultDurationMinutes / 60) * 10) / 10;
    notes.push(
      `${p.guessed} task(s) have neither an estimate nor a start and due date, so each was ` +
        `given ${hours}h. Their lengths are a placeholder, not a plan.`
    );
  }

  // Conflicts that survive a clean layout are the ones this pass deliberately could
  // not touch: a finished task is not moved, so a contradiction it is part of stays.
  // Reporting the count keeps "4 conflicts remain" from reading as a failure of the
  // scheduler when it is a fact about the plan's history.
  const untouchable = new Set([...p.fixed.keys(), ...p.skipped.map((s) => s.path)]);
  const finalBars = spansToBars(spans);
  const remaining = computeSchedule({
    bars: finalBars,
    edges: p.edges,
    calendar: p.cal,
    calendarFor: p.calendarFor
  }).violations.filter((v) => untouchable.has(v.edge.to) || untouchable.has(v.edge.from));
  if (remaining.length > 0) {
    notes.push(
      `${remaining.length} dependency conflict(s) remain, all involving a task this pass ` +
        `left alone. Moving the other tasks cannot fix them.`
    );
  }

  const inCycle = p.skipped.filter((s) => s.reason.startsWith('in a circular')).length;
  if (inCycle > 0) {
    notes.push(`${inCycle} task(s) are in a circular dependency and were not scheduled.`);
  }
  if (p.unsettled.length > 0) {
    notes.push(
      `${p.unsettled.length} task(s) were left alone because they need a calendar, or are ` +
        `linked to a task that does.`
    );
    for (const path of p.unsettled.sort()) {
      const task = p.byPath.get(path);
      if (task?.calendar?.problem) notes.push(`${task.title}: ${task.calendar.problem}`);
    }
  }
  const done = p.skipped.filter((s) => s.reason === 'already done').length;
  if (done > 0) notes.push(`${done} finished task(s) were left where they are.`);

  return { spans, skipped: p.skipped, notes };
}

/**
 * Turn a layout into a proposal.
 *
 * Only tasks whose dates would actually change get an operation, so a schedule that
 * mostly agrees with the vault produces a short proposal rather than a hundred and
 * sixty no-ops for a reader to wade through.
 */
export function buildScheduleProposal(
  tasks: readonly GanttTask[],
  result: AutoscheduleResult,
  ids: IdMap
): Operation[] {
  const skippedPaths = new Set(result.skipped.map((s) => s.path));
  const operations: Operation[] = [];

  for (const task of tasks) {
    if (skippedPaths.has(task.path)) continue;
    const dates = result.spans.get(task.path)?.dates;
    if (dates === undefined) continue;
    if (task.scheduled?.raw !== dates.scheduled || task.due?.raw !== dates.due) {
      operations.push({ op: 'set_dates', id: idFor(task.path, ids), ...dates });
    }
  }

  return operations;
}
