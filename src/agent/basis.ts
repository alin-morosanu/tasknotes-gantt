import type { GanttTask, TaskPath } from '../types';
import { calendarKey, calendarOf, normalizeCalendar, workMinutesBetween } from '../model/calendar';
import { formatTaskDate } from '../model/dates';
import { computeBars } from '../model/geometry';
import { calendarFrom, type GanttSettings } from '../settings/defaults';
import { idFor, type IdMap } from './ids';
import type { AgentSnapshot } from './snapshot';
import type { ProposalIssue, ResolvedOperation } from './proposal';

/**
 * What a plan was checked against.
 *
 * A proposal names dates. The hours between them come from calendar notes that anyone can
 * edit before the plan is applied. The plan therefore carries the result it was approved
 * on, and apply works that result out again and compares.
 */

export interface TaskBasis {
  calendar: string;
  /** The calendar's hours and days off, or `unsettled` while it is only a fallback. */
  key: string;
  start: string;
  end: string;
  /** Working time between them. */
  minutes: number;
}

export interface PlanBasis {
  /** Conflicts left on the tasks below. */
  conflicts: number;
  tasks: Record<string, TaskBasis>;
}

const UNSETTLED = 'unsettled';

/** Tasks whose position a proposal decides. A change of status relies on no calendar. */
export function placedBy(operations: readonly ResolvedOperation[], calendarField: string): Set<TaskPath> {
  return new Set(operations.filter(({ op }) => op.op === 'set_dates' || op.op === 'shift' || op.op === 'set_estimate' ||
    (op.op === 'set_field' && op.field === calendarField)).map(({ path }) => path));
}

/** `tasks` and `after` describe the vault with the proposal applied. */
export function basisOf(
  tasks: readonly GanttTask[], paths: ReadonlySet<TaskPath>, after: AgentSnapshot,
  ids: IdMap, settings: GanttSettings, now: number
): PlanBasis {
  const standard = calendarFrom(settings);
  // A task without dates is drawn at today, which says nothing about its calendar.
  const placed = tasks.filter(task => paths.has(task.path) && (task.scheduled || task.due));
  const bars = computeBars(placed, {
    calendar: standard, dueDateInclusive: settings.dueDateInclusive,
    defaultDurationMinutes: settings.defaultDurationMinutes, todayMs: now
  });
  const found: PlanBasis = { conflicts: 0, tasks: {} };
  for (const task of placed) {
    const bar = bars.get(task.path);
    if (!bar) continue;
    const calendar = normalizeCalendar(calendarOf(task, standard));
    found.tasks[idFor(task.path, ids)] = {
      calendar: task.calendar?.name ?? 'the vault default',
      key: task.calendar?.problem ? UNSETTLED : calendarKey(calendar),
      start: formatTaskDate(bar.startMs, false), end: formatTaskDate(bar.endMs, false),
      minutes: Math.round(workMinutesBetween(calendar, bar.startMs, bar.endMs))
    };
  }
  found.conflicts = after.problems.conflicts.filter(c => c.task in found.tasks || c.blockedBy in found.tasks).length;
  return found;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Null when it is not one. Ignoring a damaged record would pass for a successful check. */
export function readBasis(value: unknown): PlanBasis | null {
  if (!isRecord(value) || typeof value['conflicts'] !== 'number' || !isRecord(value['tasks'])) return null;
  const tasks: PlanBasis['tasks'] = {};
  for (const [id, entry] of Object.entries(value['tasks'])) {
    if (!isRecord(entry)) return null;
    const { calendar, key, start, end, minutes } = entry;
    if (typeof calendar !== 'string' || typeof key !== 'string' || typeof start !== 'string' ||
      typeof end !== 'string' || typeof minutes !== 'number') return null;
    tasks[id] = { calendar, key, start, end, minutes };
  }
  return { conflicts: value['conflicts'], tasks };
}

const hours = (minutes: number) => `${Number((minutes / 60).toFixed(2))}h`;
const readable = (date: string) => date.replace('T', ' ');

export interface BasisChange {
  /** Differences in the plan itself. It must be checked again. */
  issues: ProposalIssue[];
  /** A calendar changed without moving anything in this plan. */
  notes: string[];
}

/** Compare the result a plan was approved on with the result it would have now. */
export function compareBasis(
  was: PlanBasis, now: PlanBasis, operationOf: (id: string) => number, problemOf: (id: string) => string | undefined
): BasisChange {
  const issues: ProposalIssue[] = [];
  const harmless = new Map<string, string[]>();
  for (const [id, before] of Object.entries(was.tasks)) {
    const current = now.tasks[id];
    if (!current) continue;
    const problem = current.key === before.key ? undefined : problemOf(id);
    const why = problem ?? (current.key === before.key ? 'Its dates or estimate changed since this plan was checked.'
      : current.calendar === before.calendar ? `${current.calendar} changed since this plan was checked.`
        : `It now follows ${current.calendar} instead of ${before.calendar}.`);
    const what = current.start !== before.start ? `would now start ${readable(current.start)} instead of ${readable(before.start)}`
      : current.end !== before.end ? `would now finish ${readable(current.end)} instead of ${readable(before.end)}`
        : current.minutes !== before.minutes
          ? `would now have ${hours(current.minutes)} of working time between its dates instead of ${hours(before.minutes)}`
          : problem ? 'needs a calendar again' : null;
    if (what) issues.push({ operation: operationOf(id), kind: 'stale', message: `${id} ${what}. ${why}` });
    else if (current.key !== before.key) harmless.set(why, [...harmless.get(why) ?? [], id]);
  }
  if (now.conflicts > was.conflicts) {
    issues.push({
      operation: -1, kind: 'stale',
      message: `This plan would now leave ${now.conflicts} dependency conflict(s). It left ${was.conflicts} when it was checked.`
    });
  }
  return { issues, notes: [...harmless].map(([why, ids]) => `${why} The dates of ${ids.join(', ')} still hold.`) };
}
