import type { Bar, GanttTask, TaskDate, TaskNotesCatalog, TaskPath } from '../types';
import { calendarFrom, type GanttSettings } from '../settings/defaults';
import { computeBars } from '../model/geometry';
import { buildEdges } from '../model/graph';
import { computeSchedule, floatDays } from '../model/schedule';
import { allocate, computeCapacity, resourceValues, UNASSIGNED } from '../model/capacity';
import { withProgress } from '../model/progress';
import { formatTaskDate, startOfDay } from '../model/dates';
import {
  calendarOf,
  calendarsUsed,
  dayLengthsVary,
  minutesPerDay,
  shifts,
  normalizeCalendar,
  weekHours,
  workDaysBetween,
  workMinutesBetween,
  type WorkInterval,
  type WorkingCalendar
} from '../model/calendar';
import { DAY_NAMES } from '../model/calendar-input';
import { buildIdMap, idFor, type IdMap } from './ids';

/**
 * The project state, in a form an agent can reason about.
 *
 * Two things separate this from a plain dump of the vault, and both exist because a
 * language model will otherwise reason confidently from a false premise:
 *
 *   - Every date says whether it was AUTHORED or INFERRED. Twenty-three tasks in the
 *     reference vault have a due date and no start; the chart works one out. A
 *     snapshot that presents that guess as a plan invites the model to protect a date
 *     nobody chose.
 *   - What is NOT known is stated. Tasks with no estimate contribute nothing to
 *     capacity, links dangle, cycles are excluded from scheduling. An agent told the
 *     totals are incomplete reasons differently from one handed a confident number.
 */

export type DateOrigin = 'authored' | 'inferred';

export interface SnapshotDate {
  date: string;
  origin: DateOrigin;
  /** Clock time as HH:MM for a timed task. Only given when tasks have their own calendars. */
  time?: string;
}

/** Which calendar a task follows, and why. Absent while assignments are off. */
export interface SnapshotTaskCalendar {
  name: string;
  /** Path of the calendar note. Null for the local settings. */
  note: string | null;
  source: 'task' | 'project' | 'default';
  /** The project notes an inherited calendar came from. */
  projects?: string[];
  /** Why no calendar could be chosen, and the remedy. The named one is then a placeholder. */
  problem?: string;
}

export interface SnapshotCalendar {
  name: string;
  note: string | null;
  workdays: string[];
  workingHours: string[];
  hoursPerDay: number;
  hoursByDay?: Record<string, string[]>;
  holidays: string[];
  taskCount: number;
}

export interface SnapshotDependency {
  /** Short id of the blocking task, or the raw link when it does not resolve. */
  blockedBy: string;
  type: string;
  /** Lag in working minutes; negative is a lead. Omitted when zero. */
  lagMinutes?: number;
  /** True when the link points at nothing in this vault. */
  unresolved?: boolean;
}

export interface SnapshotTask {
  id: string;
  path: TaskPath;
  title: string;
  status: string;
  /** Whether this status counts as complete, so the agent need not guess. */
  done: boolean;
  priority: string;
  start: SnapshotDate;
  end: SnapshotDate;
  /** Working days the bar spans. */
  durationDays: number;
  durationMinutes: number;
  estimateMinutes: number | null;
  milestone?: boolean;
  projects: string[];
  contexts: string[];
  assignee?: string;
  /** User-defined TaskNotes fields, e.g. `initiative`. */
  fields: Record<string, string>;
  /** Ratio in [0,1], or null when nothing recorded knows. */
  progress: number | null;
  dependencies: SnapshotDependency[];
  /** Working days of slack. Null for a task excluded from scheduling. */
  floatDays: number | null;
  /** The same slack in working minutes. Present when working days differ in length. */
  floatMinutes?: number;
  critical: boolean;
  calendar?: SnapshotTaskCalendar;
  /** Estimated minutes with no working time between the dates, so no day counts them. */
  unallocatedMinutes?: number;
  /** Estimated minutes that do not fit between the dates. The days still count them. */
  excessMinutes?: number;
}

export interface SnapshotConflict {
  task: string;
  blockedBy: string;
  type: string;
  /** Working days by which the task starts too early. */
  overlapDays: number;
  message: string;
}

export interface SnapshotResourceDay {
  date: string;
  hours: number;
  capacityHours: number;
}

export interface SnapshotResource {
  name: string;
  taskCount: number;
  totalHours: number;
  capacityHoursPerDay: number | null;
  overloadedDays: number;
  /** Only the days that exceed capacity, so the list stays short. */
  overloads: SnapshotResourceDay[];
  /** Tasks in this lane with no estimate, which contribute nothing to the totals. */
  unestimatedCount: number;
  /** Estimates with no working time between their dates. No day and no total counts them. */
  unallocatedHours?: number;
  /** Estimated hours that do not fit between their dates. The days still count them. */
  excessHours?: number;
}

export interface SnapshotUnknowns {
  tasksWithoutEstimate: number;
  tasksWithoutDates: number;
  tasksWithInferredDates: number;
  danglingDependencies: { task: string; link: string }[];
  danglingProjects: { project: string; taskCount: number }[];
  /** Tasks in a cycle have no earliest start, so they carry no float or criticality. */
  excludedFromScheduling: string[];
  /** Tasks without one usable calendar. Their bars use the vault default as a placeholder. */
  unsettledCalendars?: { task: string; problem: string }[];
}

export interface AgentSnapshot {
  generatedAt: string;
  vault: string;
  scope: { description: string; taskCount: number; totalInVault: number };
  calendar: {
    workdays: string[];
    dayStart: string;
    dayEnd: string;
    /** The average when days differ. `hoursByDay` then has the hours of each one. */
    hoursPerDay: number;
    workingHours: string[];
    hoursByDay?: Record<string, string[]>;
    holidayNames: Record<string, string>;
    workingDayScheduling: boolean;
    holidays: string[];
    dueDateInclusive: boolean;
  };
  /** Every calendar these tasks follow. `calendar` above stays the vault default. */
  calendars?: SnapshotCalendar[];
  vocabulary: {
    statuses: { value: string; label: string; done: boolean }[];
    priorities: { value: string; label: string; weight: number }[];
    userFields: string[];
  };
  timeline: { start: string | null; end: string | null };
  problems: {
    conflicts: SnapshotConflict[];
    cycles: string[][];
  };
  unknowns: SnapshotUnknowns;
  criticalPath: string[];
  resources: SnapshotResource[];
  tasks: SnapshotTask[];
}

export interface SnapshotInput {
  vaultPath: string;
  /** Tasks in scope. Filtering happens before this. */
  tasks: GanttTask[];
  /** Total in the vault, so the snapshot can say how much it is not showing. */
  totalInVault: number;
  scopeDescription: string;
  catalog: TaskNotesCatalog;
  settings: GanttSettings;
  now?: number;
}


function timeOfDay(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function dateOf(ms: number): string {
  return formatTaskDate(startOfDay(ms), true);
}

function snapshotDate(authored: TaskDate | null, fallbackMs: number, timed: boolean): SnapshotDate {
  const ms = authored?.ms ?? fallbackMs;
  return {
    date: dateOf(ms), origin: authored === null ? 'inferred' : 'authored',
    ...(timed && !authored?.dateOnly ? { time: formatTaskDate(ms, false).slice(11, 16) } : {})
  };
}

const workdayNames = (cal: WorkingCalendar) => DAY_NAMES.filter((_, i) => cal.workdays[i] === true);
const ranges = (hours: readonly WorkInterval[]) =>
  hours.map(({ start, end }) => timeOfDay(start) + '-' + timeOfDay(end));
const hourRanges = (cal: WorkingCalendar) => ranges(shifts(cal));

/** Every working day with its hours. Absent when they all keep the same ones. */
function hoursByDay(cal: WorkingCalendar): { hoursByDay?: Record<string, string[]> } {
  const week = weekHours(cal);
  return week ? { hoursByDay: Object.fromEntries(week.flatMap((hours, day) => hours ? [[DAY_NAMES[day]!, ranges(hours)]] : [])) } : {};
}

function calendarList(tasks: readonly GanttTask[]): SnapshotCalendar[] {
  return calendarsUsed(tasks).map(({ calendar, name, note }) => {
    const cal = normalizeCalendar(calendar);
    return {
      name, note, workdays: workdayNames(cal), workingHours: hourRanges(cal),
      hoursPerDay: minutesPerDay(cal) / 60, ...hoursByDay(cal), holidays: [...cal.holidays].sort(),
      taskCount: tasks.filter((t) => t.calendar?.note === note).length
    };
  });
}

/** `~` marks a date the chart inferred. */
export function dateText({ date, origin, time }: SnapshotDate): string {
  return (origin === 'inferred' ? '~' : '') + date + (time === undefined ? '' : ` ${time}`);
}

/** Build the snapshot. Pure: every input is supplied, nothing is read from the app. */
export function buildSnapshot(input: SnapshotInput): AgentSnapshot {
  const { catalog, settings } = input;
  const now = input.now ?? Date.now();
  const cal = normalizeCalendar(calendarFrom(settings));
  const perDay = minutesPerDay(cal);

  const tasks = withProgress(input.tasks, catalog.statuses, settings.progressOrder);
  const ids = buildIdMap(tasks);
  const ref = (path: TaskPath) => idFor(path, ids);

  const bars = computeBars(tasks, {
    calendar: cal,
    dueDateInclusive: settings.dueDateInclusive,
    defaultDurationMinutes: settings.defaultDurationMinutes,
    todayMs: now
  });

  const { edges, dangling } = buildEdges(tasks);
  const byPath = new Map(tasks.map((t) => [t.path, t]));
  const calendarFor = (path: TaskPath) => calendarOf(byPath.get(path), cal);
  const schedule = computeSchedule({
    bars,
    edges,
    calendar: cal,
    calendarFor,
    workingDayScheduling: settings.workingDayScheduling,
    labelFor: (path) => byPath.get(path)?.title ?? path
  });

  const capacity = computeCapacity(tasks, bars, {
    calendar: cal,
    resourceField: settings.resourceField,
    defaultCapacityMinutes: settings.defaultCapacityMinutesPerDay,
    capacityOverrides: settings.capacityOverrides,
    includeCompleted: false
  });

  const excluded = new Set<TaskPath>();
  for (const cycle of schedule.cycles) for (const m of cycle.members) excluded.add(m);

  const snapshotTasks = buildTaskList(tasks, bars, schedule, ids, cal, settings, catalog);
  const timeline = timelineOf(bars);
  const calendars = calendarList(tasks.filter((t) => !t.calendar?.problem));
  const unsettled = tasks.flatMap((t) => t.calendar?.problem ? [{ task: ref(t.path), problem: t.calendar.problem }] : []);

  return {
    generatedAt: new Date(now).toISOString(),
    vault: input.vaultPath,
    scope: {
      description: input.scopeDescription,
      taskCount: tasks.length,
      totalInVault: input.totalInVault
    },
    calendar: {
      workdays: workdayNames(cal),
      dayStart: timeOfDay(cal.dayStartMinutes),
      dayEnd: timeOfDay(cal.dayEndMinutes),
      hoursPerDay: perDay / 60,
      workingHours: hourRanges(cal),
      ...hoursByDay(cal),
      holidayNames: Object.fromEntries(cal.holidayNames ?? []),
      workingDayScheduling: settings.workingDayScheduling,
      holidays: [...cal.holidays],
      dueDateInclusive: settings.dueDateInclusive
    },
    ...(calendars.length > 0 ? { calendars } : {}),
    vocabulary: {
      statuses: catalog.statuses.map((s) => ({
        value: s.value,
        label: s.label,
        done: s.isCompleted
      })),
      priorities: catalog.priorities.map((p) => ({
        value: p.value,
        label: p.label,
        weight: p.weight
      })),
      userFields: catalog.userFields.map((f) => f.key)
    },
    timeline,
    problems: {
      conflicts: schedule.violations.map((v) => ({
        task: ref(v.edge.to),
        blockedBy: ref(v.edge.from),
        type: v.edge.reltype,
        overlapDays: round(v.overlapDays),
        message: v.message
      })),
      cycles: schedule.cycles.map((c) => c.members.map(ref))
    },
    unknowns: {
      tasksWithoutEstimate: tasks.filter((t) => t.timeEstimate === null).length,
      tasksWithoutDates: tasks.filter((t) => t.scheduled === null && t.due === null).length,
      tasksWithInferredDates: tasks.filter((t) => t.scheduled === null || t.due === null).length,
      danglingDependencies: dangling.map((d) => ({ task: ref(d.from), link: d.uid })),
      danglingProjects: danglingProjects(tasks),
      excludedFromScheduling: [...excluded].map(ref),
      ...(unsettled.length > 0 ? { unsettledCalendars: unsettled } : {})
    },
    criticalPath: criticalChain(snapshotTasks),
    resources: buildResources(capacity),
    tasks: snapshotTasks
  };
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

function timelineOf(bars: ReadonlyMap<TaskPath, Bar>): { start: string | null; end: string | null } {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const bar of bars.values()) {
    if (bar.displayStartMs < min) min = bar.displayStartMs;
    if (bar.displayEndMs > max) max = bar.displayEndMs;
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { start: null, end: null };
  // The drawn end is exclusive, so step back inside it for a date a person would say.
  return { start: dateOf(min), end: dateOf(max - 1) };
}

function danglingProjects(tasks: readonly GanttTask[]): { project: string; taskCount: number }[] {
  const counts = new Map<string, number>();
  for (const task of tasks) {
    for (const ref of task.projects) {
      if (ref.path !== null) continue;
      counts.set(ref.target, (counts.get(ref.target) ?? 0) + 1);
    }
  }
  return [...counts.entries()].map(([project, taskCount]) => ({ project, taskCount }));
}

function buildTaskList(
  tasks: readonly GanttTask[],
  bars: ReadonlyMap<TaskPath, Bar>,
  schedule: ReturnType<typeof computeSchedule>,
  ids: IdMap,
  cal: WorkingCalendar,
  settings: GanttSettings,
  catalog: TaskNotesCatalog
): SnapshotTask[] {
  const ref = (path: TaskPath) => idFor(path, ids);
  const known = new Set(tasks.map((t) => t.path));
  const userFieldKeys = catalog.userFields.map((f) => f.key);

  return tasks
    .map((task): SnapshotTask => {
      const bar = bars.get(task.path);
      const own = normalizeCalendar(calendarOf(task, cal));
      const durationMinutes = bar ? workMinutesBetween(own, bar.startMs, bar.endMs) : 0;
      const node = schedule.nodes.get(task.path);

      const fields: Record<string, string> = {};
      for (const key of userFieldKeys) {
        const value = task.extra[key];
        if (typeof value === 'string' && value.trim() !== '') fields[key] = value.trim();
      }

      const assignee = resourceValues(task, settings.resourceField).filter(
        (v) => v !== UNASSIGNED
      );

      const follows = task.calendar;
      const timed = !!follows && [task.scheduled, task.due].some((d) => d !== null && !d.dateOnly);

      const entry: SnapshotTask = {
        id: ref(task.path),
        path: task.path,
        title: task.title,
        status: task.status,
        done: task.completed,
        priority: task.priority,
        start: snapshotDate(task.scheduled, bar?.startMs ?? 0, timed),
        end: snapshotDate(task.due, bar?.endMs ?? 0, timed),
        // Working days, which is what the field claims. Elapsed time divided by the
        // length of a working day says a Saturday-to-Monday task takes seven of them.
        durationDays: Number((bar ? workDaysBetween(own, bar.startMs, bar.endMs) : 0).toFixed(2)),
        durationMinutes,
        estimateMinutes: task.timeEstimate,
        projects: task.projects.map((p) => p.alias ?? p.target),
        contexts: task.contexts,
        fields,
        progress: task.progress,
        dependencies: task.dependencies.map((dep): SnapshotDependency => {
          const entry: SnapshotDependency = {
            blockedBy: dep.path !== null && known.has(dep.path) ? ref(dep.path) : dep.uid,
            type: dep.reltype
          };
          if (dep.path === null || !known.has(dep.path)) entry.unresolved = true;
          return entry;
        }),
        floatDays: node ? Number(floatDays(own, node).toFixed(2)) : null,
        ...(node && dayLengthsVary(own) ? { floatMinutes: node.totalFloat } : {}),
        critical: node?.critical ?? false
      };

      if (bar?.kind === 'milestone') entry.milestone = true;
      if (assignee.length > 0) entry.assignee = assignee.join(', ');
      if (follows) {
        entry.calendar = {
          name: follows.name, note: follows.note, source: follows.source,
          ...(follows.source === 'project' ? { projects: [...follows.projects] } : {}),
          ...(follows.problem ? { problem: follows.problem } : {})
        };
        if (bar && !task.completed && !task.archived) {
          const { unallocatedMinutes, excessMinutes } = allocate(task, bar, cal);
          if (unallocatedMinutes > 0.5) entry.unallocatedMinutes = Math.round(unallocatedMinutes);
          if (excessMinutes > 0.5) entry.excessMinutes = Math.round(excessMinutes);
        }
      }
      return entry;
    })
    .sort((a, b) => a.start.date.localeCompare(b.start.date) || a.id.localeCompare(b.id));
}

/**
 * The critical tasks, in date order.
 *
 * Presented as a chain rather than a set because that is how it is acted on: the
 * sequence is what determines the end date.
 */
function criticalChain(tasks: readonly SnapshotTask[]): string[] {
  return tasks.filter((t) => t.critical).map((t) => t.id);
}

function buildResources(
  capacity: ReturnType<typeof computeCapacity>
): SnapshotResource[] {
  const resources: SnapshotResource[] = [];

  for (const lane of capacity.resources.values()) {
    const overloads: SnapshotResourceDay[] = [];
    if (!lane.unlimited) {
      for (const day of lane.days.values()) {
        if (day.over <= 0.5) continue;
        overloads.push({
          date: dateOf(day.dayMs),
          hours: round(day.minutes / 60),
          capacityHours: round(day.capacity / 60)
        });
      }
      overloads.sort((a, b) => a.date.localeCompare(b.date));
    }

    resources.push({
      name: lane.label,
      taskCount: lane.taskCount,
      totalHours: round(lane.totalMinutes / 60),
      capacityHoursPerDay: lane.unlimited ? null : round(lane.capacity / 60),
      overloadedDays: lane.overloadedDays,
      overloads,
      unestimatedCount: lane.unestimatedCount,
      ...(lane.unallocatedMinutes > 0 ? { unallocatedHours: round(lane.unallocatedMinutes / 60) } : {}),
      ...(lane.excessMinutes > 0 ? { excessHours: round(lane.excessMinutes / 60) } : {})
    });
  }

  return resources.sort((a, b) => b.totalHours - a.totalHours);
}
