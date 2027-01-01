import type { TaskCalendar } from '../model/calendar';

function projectName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/i, '');
}

/** Where a task's calendar came from, in the words the settings use. */
export function calendarSource({ source, projects, problem }: TaskCalendar): string {
  if (problem) return 'vault default until fixed';
  if (source === 'task') return 'set on this task';
  return source === 'project' ? `from ${projects.map(projectName).join(' and ')}` : 'vault default';
}

/** One line for the tooltip, the accessible row and the task menu. */
export function calendarLabel(calendar: TaskCalendar): string {
  return `Calendar: ${calendar.name} (${calendarSource(calendar)})`;
}

/** The same line with the reason and remedy when the calendar is not settled. */
export function calendarDetail(calendar: TaskCalendar): string {
  return calendar.problem ? `Needs a calendar. ${calendar.problem}\n${calendarLabel(calendar)}` : calendarLabel(calendar);
}
