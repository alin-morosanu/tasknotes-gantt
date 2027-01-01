import type { GanttTask } from '../types';

/** One line for the whole chart. A notice per row would repeat on every redraw. */
export function calendarBanner(tasks: readonly GanttTask[]): string | null {
  const unsettled = tasks.filter(task => task.calendar?.problem)
    .sort((a, b) => a.path.localeCompare(b.path));
  const first = unsettled[0];
  if (!first) return null;
  const summary = unsettled.length === 1
    ? '1 task needs a calendar. The chart shows it on the vault default and automatic changes leave it alone.'
    : `${unsettled.length} tasks need a calendar. The chart shows them on the vault default and automatic changes leave them alone.`;
  return `${summary} ${first.title}: ${first.calendar?.problem}${unsettled.length > 1 ? ' …' : ''}`;
}
