import { allocate, isOver, type DailyLoad, type Misfit } from '../model/capacity';
import { dayLengthsVary, type WorkingCalendar } from '../model/calendar';
import type { Bar, GanttTask } from '../types';
import type { Timescale } from './timescale';

/** Leave enough room for hours and minutes after a pinch gesture. */
export function showDailyTime(scale: Timescale): boolean {
  return scale.zoom === 'day' && scale.pxPerDay >= 38;
}

export function formatTime(minutes: number): string {
  if (minutes <= 0) return '–';
  if (minutes < 1) return '<1m';
  // Preserve half minutes when a short estimate is split over two equal days.
  if (minutes < 60 && Math.abs(minutes % 1 - 0.5) < 1e-6) {
    return `${Math.floor(minutes)}½m`;
  }
  const rounded = Math.round(minutes);
  if (rounded < 60) return `${rounded}m`;
  const remainder = rounded % 60;
  return `${Math.floor(rounded / 60)}h${remainder ? String(remainder).padStart(2, '0') : ''}`;
}

/** Hours to show beside a number of days that can hide very different amounts of work.
 * Empty when every working day is as long, because the days already say it. */
export function hoursBeside(cal: WorkingCalendar, minutes: number): string {
  return minutes > 0.5 && dayLengthsVary(cal) ? formatTime(minutes) : '';
}

export function timeHeading(load: DailyLoad): string {
  const left = load.unallocatedMinutes > 0.5 ? ` · ${formatTime(load.unallocatedMinutes)} not placed` : '';
  return `Planned time · ${formatTime(load.capacity)} limit${left}`;
}

/** What a total leaves out or cannot fit, in sentences. Empty when there is nothing to add. */
export function loadNotes({ unallocatedMinutes, excessMinutes }: Misfit, filtered: boolean): string {
  return [
    ...(unallocatedMinutes > 0.5
      ? [`${formatTime(unallocatedMinutes)} of estimates have no working time between their dates, so no day counts them.`] : []),
    ...(excessMinutes > 0.5
      ? [`${formatTime(excessMinutes)} of estimates do not fit between their dates. The days still count them.`] : []),
    ...(filtered ? ['Only tasks that match the filters are counted.'] : [])
  ].join(' ');
}

/** Whether one task's estimate fits the working time between its dates, or null when it does. */
export function fitDetail(task: GanttTask, bar: Bar, standard: WorkingCalendar): string | null {
  if (task.completed || task.archived) return null;
  const { unallocatedMinutes, excessMinutes } = allocate(task, bar, standard);
  const estimate = formatTime(task.timeEstimate ?? 0);
  if (unallocatedMinutes > 0.5) return `Estimate: ${estimate}, with no working time between its dates`;
  if (excessMinutes <= 0.5) return null;
  const open = formatTime((task.timeEstimate ?? 0) - excessMinutes);
  return `Estimate: ${estimate}, but its dates have ${open} of working time. ${formatTime(excessMinutes)} does not fit`;
}

export function timeCell(load: DailyLoad, day: number): { label: string; over: boolean } {
  const minutes = load.days.get(day) ?? 0;
  return { label: formatTime(minutes), over: isOver(minutes, load.capacity) };
}
