import type { GanttTask, TaskNotesCatalog, TaskPath } from '../types';
import { calendarOf, type TaskCalendar } from '../model/calendar';
import { calendarFrom, type GanttSettings } from '../settings/defaults';
import { computeBars, invertedDates } from '../model/geometry';
import { parseTaskDate } from '../model/dates';
import { calendarNeeded, planDrag, type TaskDatePatch } from '../model/reschedule';
import type { ProposalIssue, ResolvedOperation } from './proposal';

/**
 * Apply a proposal to an in-memory copy of the tasks.
 *
 * Nothing here touches a file. The result feeds the validator, so an agent can be told
 * what a change would do before anything is written — which is the whole point of the
 * loop: a model that can check its own answer converges, one that cannot only guesses.
 */

export interface SimulationResult {
  tasks: GanttTask[];
  /** Operations that could not be applied, with the reason. */
  errors: ProposalIssue[];
  /** Paths the proposal actually changed. */
  touched: Set<TaskPath>;
}

function withField(extra: GanttTask['extra'], field: string, value: string | null): GanttTask['extra'] {
  const next = { ...extra };
  if (value === null) delete next[field];
  else next[field] = value;
  return next;
}

export function simulate(
  tasks: readonly GanttTask[],
  operations: readonly ResolvedOperation[],
  settings: GanttSettings,
  catalog: TaskNotesCatalog,
  now = Date.now(),
  calendarFor?: (task: GanttTask) => TaskCalendar | undefined
): SimulationResult {
  const standard = calendarFrom(settings);
  const byPath = new Map<TaskPath, GanttTask>(tasks.map((t) => [t.path, { ...t }]));
  const errors: ProposalIssue[] = [];
  const touched = new Set<TaskPath>();

  // A new calendar link counts from the start, in whatever order the operations come. A
  // shift may save a date worked out from the calendar, and that must be the new one.
  for (const { op, path } of operations) {
    const task = byPath.get(path);
    if (op.op !== 'set_field' || op.field !== settings.calendarField || !task?.calendar || !calendarFor) continue;
    const calendar = calendarFor({ ...task, extra: withField(task.extra, op.field, op.value) });
    if (calendar) byPath.set(path, { ...task, calendar });
  }

  // Bars from the ORIGINAL state, so a shift measures from where the chart shows the
  // task now rather than from a position an earlier operation moved it to.
  const bars = computeBars([...byPath.values()], {
    calendar: standard,
    dueDateInclusive: settings.dueDateInclusive,
    defaultDurationMinutes: settings.defaultDurationMinutes,
    todayMs: now
  });

  for (const entry of operations) {
    const task = byPath.get(entry.path);
    if (!task) {
      errors.push({ operation: entry.index, message: `Task is no longer in scope.` });
      continue;
    }

    const cal = calendarOf(task, standard);
    switch (entry.op.op) {
      case 'shift':
      case 'set_dates': {
        let patch: Pick<TaskDatePatch, 'scheduled' | 'due'>;
        if (entry.op.op === 'shift') {
          const bar = bars.get(entry.path);
          if (!bar) {
            errors.push({ operation: entry.index, message: 'This task has no position to shift.' });
            continue;
          }
          const planned = planDrag(task, bar, 'move', entry.op.days);
          if (!planned) {
            errors.push({ operation: entry.index, message: 'Shift would change nothing.' });
            continue;
          }
          const unsettled = calendarNeeded(task, planned.patch);
          if (unsettled) {
            errors.push({ operation: entry.index, message: unsettled, hint: 'Or give both dates with set_dates.' });
            continue;
          }
          patch = planned.patch;
        } else {
          patch = entry.op;
        }

        const unsafe = (['scheduled', 'due'] as const).some(key =>
          patch[key] !== undefined && task.invalidDates?.[key]);
        if (unsafe || invertedDates(task.scheduled, task.due, cal, settings.dueDateInclusive)) {
          errors.push({ operation: entry.index, message: 'Correct the task dates before editing. Undo cannot restore them.' });
          continue;
        }
        const next = { ...task };
        if (patch.scheduled !== undefined) next.scheduled = parseTaskDate(patch.scheduled);
        if (patch.due !== undefined) next.due = parseTaskDate(patch.due);
        if (next.scheduled && next.due && invertedDates(next.scheduled, next.due, cal, settings.dueDateInclusive)) {
          errors.push({
            operation: entry.index,
            message: `Due date ${next.due.raw} falls before the start ${next.scheduled.raw}.`,
            hint: 'Swap them, or set only the one you meant to move.'
          });
          continue;
        }
        byPath.set(entry.path, next);
        touched.add(entry.path);
        break;
      }

      case 'set_estimate': {
        byPath.set(entry.path, { ...task, timeEstimate: entry.op.minutes });
        touched.add(entry.path);
        break;
      }

      case 'add_dependency': {
        if (entry.targetPath === undefined) continue;
        const target = entry.targetPath;
        const already = task.dependencies.some((d) => d.path === target);
        const uid = target.replace(/\.md$/, '');
        const dependency = {
          uid,
          path: target,
          reltype: entry.op.type ?? ('FINISHTOSTART' as const),
          ...(entry.op.lag === undefined ? {} : { gap: entry.op.lag })
        };
        // Replacing rather than appending, so re-stating a dependency with a different
        // type or lag updates it instead of producing two conflicting edges.
        const dependencies = already
          ? task.dependencies.map((d) => (d.path === target ? dependency : d))
          : [...task.dependencies, dependency];
        byPath.set(entry.path, { ...task, dependencies });
        touched.add(entry.path);
        break;
      }

      case 'remove_dependency': {
        if (entry.targetPath === undefined) continue;
        const target = entry.targetPath;
        const dependencies = task.dependencies.filter((d) => d.path !== target);
        if (dependencies.length === task.dependencies.length) {
          errors.push({
            operation: entry.index,
            message: 'That dependency is not on this task.',
            hint:
              task.dependencies.length === 0
                ? 'It has no dependencies at all.'
                : `It waits for: ${task.dependencies.map((d) => d.uid).join(', ')}.`
          });
          continue;
        }
        byPath.set(entry.path, { ...task, dependencies });
        touched.add(entry.path);
        break;
      }

      case 'set_status': {
        // Bound locally: TypeScript drops the narrowing of `entry.op` inside a closure.
        const status = entry.op.status;
        // `completed` is derived from the catalog's isCompleted flag, never from the
        // literal string, so it has to be recomputed here — otherwise a task moved to
        // a done status would still count as outstanding work in every later pass.
        const definition = catalog.statuses.find((s) => s.value === status);
        byPath.set(entry.path, {
          ...task,
          status,
          completed: definition?.isCompleted ?? false
        });
        touched.add(entry.path);
        break;
      }

      case 'set_field': {
        byPath.set(entry.path, { ...task, extra: withField(task.extra, entry.op.field, entry.op.value) });
        touched.add(entry.path);
        break;
      }
    }
  }

  return { tasks: [...byPath.values()], errors, touched };
}
