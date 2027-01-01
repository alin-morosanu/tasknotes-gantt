import type { Bar, Edge, GanttTask } from '../types';
import { calendarOf, minutesPerDay, normalizeCalendar, workMinutesBetween, type WorkingCalendar } from '../model/calendar';
import { forwardBound, resolveEarlyStart } from '../model/constraints';
import { formatTaskDate } from '../model/dates';
import { isMilestone } from '../model/geometry';
import { placeWork, withinBounds } from '../model/placement';
import { dayLabel } from './timescale';

export interface HandoffEnd {
  task: GanttTask;
  bar: Bar;
  label: string;
}

const time = (ms: number) => dayLabel(ms) + ' ' + formatTaskDate(ms, false).slice(11);

/**
 * Why a linked task cannot run sooner, in the hours of the task that waits.
 *
 * Two teams can hand work over on a day only one of them is open, and a two-hour lag can
 * end the next afternoon. Null while calendar assignments are off.
 */
export function handoff(
  edge: Edge, from: HandoffEnd, to: HandoffEnd,
  options: { calendar: WorkingCalendar; dueDateInclusive: boolean }
): string | null {
  const assigned = to.task.calendar;
  if (!assigned || from.bar.kind === 'invalid' || to.bar.kind === 'invalid') return null;
  const unsettled = [from, to].find(end => end.task.calendar?.problem);
  if (unsettled) return `${unsettled.label} needs a calendar before this handoff can be worked out.`;

  const cal = normalizeCalendar(calendarOf(to.task, options.calendar));
  const bound = forwardBound(edge, from.bar.startMs, from.bar.endMs, cal);
  let earliest = bound.ms;
  // A milestone is a point, so it can sit in closed time. Work has to be placed.
  if (!isMilestone(to.task)) {
    const minutes = workMinutesBetween(cal, to.bar.startMs, to.bar.endMs) || to.task.timeEstimate || minutesPerDay(cal);
    const place = (anchor: number) => placeWork(cal, anchor, minutes, 1, to.task, options.dueDateInclusive);
    let span = place(resolveEarlyStart([bound], minutes, cal)!);
    if (!withinBounds(span, [bound])) span = place(span.startMs + 60_000);
    earliest = bound.field === 'start' ? span.startMs : span.endMs;
  }

  const starts = edge.reltype === 'STARTTOSTART' || edge.reltype === 'STARTTOFINISH';
  const gap = !edge.gapMinutes ? '' : `The ${edge.gapMinutes > 0 ? 'lag' : 'lead'} counts working hours on ${assigned.name}. `;
  return `${from.label} ${starts ? 'starts' : 'finishes'} ${time(starts ? from.bar.startMs : from.bar.endMs)}. ${gap}` +
    `${to.label} can ${bound.field} from ${time(earliest)}${gap ? '' : ` on ${assigned.name}`}.`;
}
