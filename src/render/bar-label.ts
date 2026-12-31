import type { Bar, GanttTask } from '../types';
import { formatTaskDate } from '../model/dates';
import { usesExactTime } from '../model/geometry';

/** Explain the painted extent in the task tooltip, accessible rows and graphic export. */
export function hourRange(task: GanttTask, bar: Bar): string {
  const timestamp = (ms: number) => formatTaskDate(ms, false).replace('T', ' ');
  if (bar.kind === 'milestone') {
    const point = task.due ?? task.scheduled;
    return point?.dateOnly ? point.raw + ' (all day)' : timestamp(bar.startMs);
  }
  if (!usesExactTime(task)) {
    const start = task.scheduled?.raw ?? formatTaskDate(bar.displayStartMs, true);
    const end = task.due?.raw ?? formatTaskDate(bar.displayEndMs - 1, true);
    return (start === end ? start : start + ' to ' + end) + ' (all day)';
  }
  const start = task.scheduled?.dateOnly && task.due ? task.scheduled.raw : timestamp(bar.startMs);
  const end = task.due?.dateOnly && task.scheduled ? task.due.raw : timestamp(bar.endMs);
  return start + (task.scheduled ? '' : ' (estimated)') + ' to ' + end + (task.due ? '' : ' (estimated)');
}
