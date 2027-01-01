import type { GanttTask, TaskPath } from '../types';
import type { ConflictRepair } from '../model/autofix';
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
  plan: () => ConflictRepair;
  apply: (changes: readonly ReversiblePatch[]) => void;
}

/** How many changes the button lists before it only counts the rest. */
const PREVIEWED = 5;

/** What the button would do, in the same words the confirmation uses. */
function preview(changes: readonly ReversiblePatch[]): string {
  const lines = changes.slice(0, PREVIEWED).map(change => change.description);
  const rest = changes.length - lines.length;
  return [
    'Move tasks later to respect dependencies. This includes any downstream moves. You can undo the changes together.',
    ...lines, ...(rest ? [`And ${rest} more.`] : [])
  ].join('\n');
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
  let waitingFor: readonly GanttTask[];
  try {
    ({ changes, waitingFor } = repair.plan());
  } catch (error) {
    // A proposed time can be ambiguous during a clock change. Keep the chart usable.
    const reason = error instanceof Error ? error.message : 'Check the task dates.';
    return { message: `${message} Automatic rescheduling is unavailable. ${reason}` };
  }

  // A repair can move downstream tasks too. Compare paths, not the two totals.
  const moved = new Set(changes.map(change => change.patch.path));
  let manual = 0;
  for (const path of conflicts.keys()) if (!moved.has(path)) manual++;
  const review = (manual === 0 ? '' : manual === 1
    ? ' 1 task needs manual review.'
    : ` ${manual} tasks need manual review.`) +
    (waitingFor.length ? ` To reschedule linked work, first choose a calendar for ${waitingFor.map(t => t.title).join(', ')}.` : '');
  if (!changes.length) return { message: message + review };

  return {
    message: message + review,
    action: {
      label: `Reschedule ${changes.length} task${changes.length === 1 ? '' : 's'}`,
      tooltip: preview(changes),
      onClick: () => repair.apply(changes)
    }
  };
}
