import type { GanttTask, TaskPath } from '../types';
import type { Violation } from '../model/constraints';
import type { ReversiblePatch } from '../model/reschedule';
import { violationsByTask } from '../model/schedule';
import type { BannerAction } from './toolbar';

export type OpenConflicts = ReadonlyMap<TaskPath, readonly Violation[]>;

/** Completed and archived predecessors still constrain open work. */
export function openConflicts(
  violations: readonly Violation[], tasks: ReadonlyMap<TaskPath, GanttTask>
): OpenConflicts {
  return violationsByTask(violations.filter(v => {
    const task = tasks.get(v.edge.to);
    return task && !task.completed && !task.archived;
  }));
}

interface Repair {
  plan: () => readonly ReversiblePatch[];
  apply: (changes: readonly ReversiblePatch[]) => void;
}

export function conflictBanner(
  conflicts: OpenConflicts, repair?: Repair
): { message: string; action?: BannerAction } | null {
  const count = conflicts.size;
  if (!count) return null;

  const examples: string[] = [];
  for (const [first] of conflicts.values()) {
    if (first) examples.push(first.message);
    if (examples.length === 3) break;
  }
  const summary = count === 1
    ? '1 open task has a dependency conflict.'
    : `${count} open tasks have dependency conflicts.`;
  const message = `${summary} ${examples.join('. ')}${count > 3 ? ' …' : '.'}`;
  if (!repair) return { message };

  let changes: readonly ReversiblePatch[];
  try {
    changes = repair.plan();
  } catch (error) {
    // A proposed time can be ambiguous during a clock change. Keep the chart usable.
    const reason = error instanceof Error ? error.message : 'Check the task dates.';
    return { message: `${message} Automatic rescheduling is unavailable. ${reason}` };
  }

  // A repair can move downstream tasks too. Compare paths, not the two totals.
  const moved = new Set(changes.map(change => change.patch.path));
  let manual = 0;
  for (const path of conflicts.keys()) if (!moved.has(path)) manual++;
  const review = manual === 0 ? '' : manual === 1
    ? ' 1 task needs manual review.'
    : ` ${manual} tasks need manual review.`;
  if (!changes.length) return { message: message + review };

  return {
    message: message + review,
    action: {
      label: `Reschedule ${changes.length} task${changes.length === 1 ? '' : 's'}`,
      tooltip: 'Move tasks later to respect dependencies. This includes any downstream moves. You can undo the changes together.',
      onClick: () => repair.apply(changes)
    }
  };
}
