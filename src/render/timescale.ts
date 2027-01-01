import { DEFAULT_CALENDAR, dayOffName, isWorkday, openWindows, type WorkingCalendar } from '../model/calendar';
import { WorkingAxis } from './working-axis';
import { DAY_MS, HOUR_MS, MINUTE_MS, addDays, formatTaskDate, startOfDay, startOfNextDay } from '../model/dates';

/**
 * Horizontal mapping between time and pixels, plus the ruler ticks that label it.
 *
 * Pure and viewport-agnostic: the canvas painter asks for the ticks intersecting a
 * pixel range and gets back exactly those, so nothing off-screen is ever built.
 */

export type ZoomLevel = 'hour' | 'day' | 'week' | 'month' | 'quarter';

export const ZOOM_LEVELS: readonly ZoomLevel[] = ['hour', 'day', 'week', 'month', 'quarter'];

/** Default pixels per day at each zoom. Chosen so a bar stays legible at every level. */
export const ZOOM_PX_PER_DAY: Record<ZoomLevel, number> = {
  hour: 48 * 24,
  day: 48,
  week: 14,
  month: 4.5,
  quarter: 1.6
};

export interface Timescale {
  /** Instant at x = 0. Always local midnight, so day boundaries land on whole pixels. */
  originMs: number;
  pxPerDay: number;
  zoom: ZoomLevel;
  /** Every calendar in the chart. The shared ruler is closed only when they all are. */
  calendars: readonly WorkingCalendar[];
  axis?: WorkingAxis;
}

export function createTimescale(
  originMs: number, zoom: ZoomLevel, pxPerDay?: number, calendars: readonly WorkingCalendar[] = [DEFAULT_CALENDAR]
): Timescale {
  return {
    originMs: startOfDay(originMs),
    zoom,
    calendars,
    pxPerDay: pxPerDay ?? ZOOM_PX_PER_DAY[zoom]
  };
}

export function xOf(scale: Timescale, ms: number): number {
  const elapsed = scale.axis ? scale.axis.elapsed(ms) : ms - scale.originMs;
  return (elapsed / DAY_MS) * scale.pxPerDay;
}

function elapsedAt(scale: Timescale, x: number): number {
  return (x / scale.pxPerDay) * DAY_MS;
}

export function msOf(scale: Timescale, x: number, edge: 'start' | 'end' = 'start'): number {
  const elapsed = elapsedAt(scale, x);
  return scale.axis ? scale.axis.instant(elapsed, edge) : scale.originMs + elapsed;
}

export function workingScale(scale: Timescale, end: number): Timescale | null {
  if (scale.zoom !== 'hour') return null;
  const axis = WorkingAxis.build(scale.calendars, scale.originMs, end);
  return axis ? { ...scale, axis } : null;
}

/** Translate open-time pixels back to elapsed increments for the shared planner.
 * A null result means an edit would guess a hidden time or change the step size. */
export function elapsedSteps(
  scale: Timescale, reference: { ms: number; finish: boolean }, steps: number, minutes: number
): number | null {
  if (!scale.axis || !steps) return steps;
  const edge = reference.finish ? 'end' : 'start';
  const x = xOf(scale, reference.ms);
  if (msOf(scale, x, edge) !== reference.ms) return null;
  const target = msOf(scale, x + steps * scale.pxPerDay * minutes / 1440, edge);
  const count = (target - reference.ms) / (MINUTE_MS * minutes);
  return Number.isSafeInteger(count) ? count : null;
}

/** Total width needed to draw a time range at this scale. */
export function widthOf(scale: Timescale, startMs: number, endMs: number): number {
  return xOf(scale, endMs) - xOf(scale, startMs);
}

export interface Tick {
  ms: number;
  x: number;
  label: string;
  /** A local day can span 23 or 25 hours at clock changes. */
  day?: { weekday: string; width: number };
  /** Major ticks get a heavier rule and a bolder label. */
  major: boolean;
  midnight?: boolean;
  closed: boolean;
}

/** Zoom out one step, or stay at the coarsest level. */
export function zoomOut(zoom: ZoomLevel): ZoomLevel {
  const i = ZOOM_LEVELS.indexOf(zoom);
  return ZOOM_LEVELS[Math.min(i + 1, ZOOM_LEVELS.length - 1)] ?? zoom;
}

/** Zoom in one step, or stay at the finest level. */
export function zoomIn(zoom: ZoomLevel): ZoomLevel {
  const i = ZOOM_LEVELS.indexOf(zoom);
  return ZOOM_LEVELS[Math.max(i - 1, 0)] ?? zoom;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'
];

function dayOff(calendars: readonly WorkingCalendar[], ms: number): string | null {
  return calendars.some(cal => isWorkday(cal, ms)) ? null : dayOffName(calendars, formatTaskDate(ms, true));
}

/** Monday of the ISO week containing `ms`. */
export function startOfWeek(ms: number): number {
  const d = new Date(startOfDay(ms));
  // getDay() is 0 for Sunday, so Sunday belongs to the week that began 6 days earlier.
  const offset = (d.getDay() + 6) % 7;
  return startOfDay(addDays(d.getTime(), -offset));
}

function startOfMonth(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
}

function startOfQuarter(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), Math.floor(d.getMonth() / 3) * 3, 1).getTime();
}

/**
 * Guard against a pathological viewport (a huge range at a tiny scale) producing
 * millions of ticks and locking the UI thread.
 */
export const MAX_TICKS = 2000;

/** A week may straddle two months. Use the real boundary at every zoom level. */
export function calendarDividers(scale: Timescale, fromX: number, toX: number) {
  const result: { x: number; year: boolean; width: number; opacity: number }[] = [];
  const end = msOf(scale, toX);
  const cursor = new Date(startOfMonth(msOf(scale, fromX)));
  for (let i = 0; i < MAX_TICKS && cursor.getTime() <= end; i++) {
    const x = xOf(scale, cursor.getTime());
    const year = cursor.getMonth() === 0;
    if (x >= fromX) result.push({ x, year, width: year ? 2.5 : 1.5, opacity: year ? 0.72 : 0.42 });
    cursor.setMonth(cursor.getMonth() + 1);
  }
  return result;
}

/** Subtract minutes instead of resetting them on a Date. Resetting would always
 * choose the first occurrence of a repeated hour in autumn. */
function startOfHour(ms: number): number {
  const d = new Date(ms);
  const candidate = d.getTime() - d.getMinutes() * MINUTE_MS - d.getSeconds() * 1000 - d.getMilliseconds();
  // A half-hour clock change can put that subtraction on the other side
  // of the transition, at :30 in the previous hour.
  return candidate - new Date(candidate).getMinutes() * MINUTE_MS;
}

function nextHour(ms: number): number {
  const next = ms + HOUR_MS;
  const minute = new Date(next).getMinutes();
  if (minute === 0) return next;
  const earlier = startOfHour(next);
  return earlier > ms ? earlier : next + (60 - minute) * MINUTE_MS;
}

function hourLabel(d: Date, pxPerHour: number): string {
  const hour = d.getHours();
  const label = String(hour).padStart(2, '0') + ':00';
  const repeated = (delta: number) => {
    const other = new Date(d.getTime() + delta);
    return other.getHours() === hour && other.getMinutes() === 0;
  };
  const suffix = repeated(-HOUR_MS) ? 'b' : repeated(HOUR_MS) ? 'a' : '';
  const stride = [1, 2, 3, 4, 6, 12, 24].find(n => n * pxPerHour >= 40) ?? 24;
  return hour % stride === 0 && (!suffix || stride === 1) ? label + suffix : '';
}

export function dayLabel(ms: number): string {
  const d = new Date(ms);
  return `${WEEKDAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

/** Keep the date visible even when a long holiday name cannot fit. */
export function rulerLabel(tick: Tick, available: number, measure: (label: string) => number): string {
  if (measure(tick.label) <= available) return tick.label;
  if (!tick.closed) return '';
  const date = dayLabel(tick.ms);
  return measure(date) <= available ? date : '';
}

/**
 * Ticks for the lower ruler row: the unit the user actually reads at this zoom.
 * Only ticks intersecting [fromX, toX] are produced.
 */
export function minorTicks(scale: Timescale, fromX: number, toX: number): Tick[] {
  const fromMs = msOf(scale, fromX);
  const toMs = msOf(scale, toX);
  const ticks: Tick[] = [];

  let cursor: number;
  let step: (ms: number) => number;
  let label: (d: Date) => string;

  switch (scale.zoom) {
    case 'hour':
      cursor = startOfHour(fromMs);
      step = nextHour;
      label = d => hourLabel(d, scale.pxPerDay / 24);
      break;
    case 'day':
      cursor = startOfDay(fromMs);
      step = startOfNextDay;
      label = (d) => String(d.getDate());
      break;
    case 'week':
      cursor = startOfWeek(fromMs);
      step = (ms) => startOfDay(addDays(ms, 7));
      label = (d) => `${d.getDate()} ${MONTHS[d.getMonth()]}`;
      break;
    case 'month':
      cursor = startOfMonth(fromMs);
      step = (ms) => {
        const d = new Date(ms);
        return new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime();
      };
      label = (d) => MONTHS[d.getMonth()] ?? '';
      break;
    case 'quarter':
      cursor = startOfQuarter(fromMs);
      step = (ms) => {
        const d = new Date(ms);
        return new Date(d.getFullYear(), d.getMonth() + 3, 1).getTime();
      };
      label = (d) => `Q${Math.floor(d.getMonth() / 3) + 1}`;
      break;
  }

  let windows: ReturnType<typeof openWindows> = [];
  let refreshAt = -Infinity;
  let lastLabel = -Infinity;
  while (cursor <= toMs && ticks.length < MAX_TICKS) {
    const gap = scale.axis?.closedAt(cursor);
    if (gap) {
      // Jump across even a long holiday in one step. If work resumes at
      // 08:30, the first whole-hour tick belongs at 09:00.
      const hour = startOfHour(gap.endMs);
      cursor = hour < gap.endMs ? nextHour(hour) : hour;
      continue;
    }
    const d = new Date(cursor);
    const next = step(cursor);
    if (scale.zoom === 'hour' && cursor >= refreshAt) {
      windows = openWindows(scale.calendars, cursor);
      refreshAt = startOfNextDay(cursor);
    }
    const tick: Tick = {
      ms: cursor,
      x: xOf(scale, cursor),
      label: label(d),
      major: false,
      closed: scale.zoom === 'day' ? !scale.calendars.some(cal => isWorkday(cal, cursor))
        : scale.zoom === 'hour' && !windows
          .some(window => window.startMs < next && cursor < window.endMs)
    };
    if (scale.zoom === 'hour') {
      tick.midnight = cursor === startOfDay(cursor);
      if (tick.label && tick.x - lastLabel < 39) tick.label = '';
      if (tick.label) lastLabel = tick.x;
    }
    if (scale.zoom === 'day') {
      tick.day = { weekday: WEEKDAYS[d.getDay()] ?? '', width: xOf(scale, next) - tick.x };
    }
    ticks.push(tick);
    // A step that fails to advance would spin forever; bail rather than hang.
    if (next <= cursor) break;
    cursor = next;
  }

  return ticks;
}

/** Ticks for the upper ruler row: the coarser unit that gives the lower row context. */
export function majorTicks(scale: Timescale, fromX: number, toX: number): Tick[] {
  const fromMs = msOf(scale, fromX);
  const toMs = msOf(scale, toX);
  const ticks: Tick[] = [];

  if (scale.zoom === 'hour') {
    let day = startOfDay(fromMs);
    while (day <= toMs && ticks.length < MAX_TICKS) {
      const next = startOfNextDay(day);
      if (scale.axis && xOf(scale, next) === xOf(scale, day)) {
        day = Math.max(next, startOfDay(scale.axis.closedAt(day)?.endMs ?? next));
        continue;
      }
      const reason = dayOff(scale.calendars, day);
      const label = dayLabel(day) + (reason ? ' · ' + reason : '');
      ticks.push({ ms: day, x: xOf(scale, day), label, major: true, closed: !!reason });
      day = next;
    }
    return ticks;
  }

  const monthly = scale.zoom === 'day' || scale.zoom === 'week';
  let cursor = monthly ? startOfMonth(fromMs) : new Date(new Date(fromMs).getFullYear(), 0, 1).getTime();

  while (cursor <= toMs && ticks.length < MAX_TICKS) {
    const d = new Date(cursor);
    ticks.push({
      ms: cursor,
      x: xOf(scale, cursor),
      label: monthly ? `${MONTHS[d.getMonth()]} ${d.getFullYear()}` : String(d.getFullYear()),
      major: true,
      closed: false
    });
    const next = monthly
      ? new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime()
      : new Date(d.getFullYear() + 1, 0, 1).getTime();
    if (next <= cursor) break;
    cursor = next;
  }

  return ticks;
}

export interface ClosedBand {
  x: number;
  width: number;
  startMs: number;
  endMs: number;
  label: string;
  holiday: boolean;
}

function clock(ms: number): string {
  return formatTaskDate(ms, false).slice(11);
}

/** The complement of the same local work windows used for scheduling. Limit
 * iteration by days visited even when every day is open.
 *
 * Pass one row's calendars to get that row's closed time on the shared timeline. */
export function nonWorkingBands(
  scale: Timescale, fromX: number, toX: number, calendars = scale.calendars
): ClosedBand[] {
  const { zoom } = scale;
  const bands: ClosedBand[] = [];
  if (scale.axis) {
    const from = elapsedAt(scale, fromX - 4);
    const to = elapsedAt(scale, toX + 4);
    const local = (ms: number) => dayLabel(ms) + ' ' + clock(ms);
    for (const { startMs, endMs, holidays } of scale.axis.between(from, to)) {
      const end = startOfDay(startMs) === startOfDay(endMs) ? clock(endMs) : local(endMs);
      const names = holidays.length ? ' · ' + holidays.join(', ') : '';
      bands.push({ startMs, endMs, x: xOf(scale, startMs), width: 0, holiday: holidays.length > 0,
        label: 'Closed ' + local(startMs) + '–' + end + names });
    }
    // Collapsing already removed what every calendar closes. A row can be closed for longer.
    if (calendars === scale.calendars) return bands;
  }
  const from = msOf(scale, fromX);
  const to = msOf(scale, toX, 'end');
  const add = (startMs: number, endMs: number, reason: string, holiday = false) => {
    if (endMs <= startMs || endMs <= from || startMs >= to) return;
    const x = xOf(scale, startMs);
    const width = xOf(scale, endMs) - x;
    if (scale.axis && width <= 0) return;
    bands.push({ startMs, endMs, x, width, label: dayLabel(startMs) + ' · ' + reason, holiday });
  };

  if (zoom === 'quarter' && !calendars.every(cal => cal.holidays.size)) return bands;
  let day = startOfDay(from);
  for (let i = 0; i < MAX_TICKS && day < to; i++) {
    const next = startOfNextDay(day);
    const reason = dayOff(calendars, day);
    if (reason) {
      const date = formatTaskDate(day, true);
      const holiday = calendars.every(cal => cal.holidays.has(date));
      if (zoom !== 'quarter' || holiday) add(day, next, reason, holiday);
    } else if (zoom === 'hour') {
      const gap = (start: number, end: number) => {
        if (end > start) add(start, end, 'Closed ' + clock(start) + '–' + (end === next ? '24:00' : clock(end)));
      };
      let start = day;
      for (const window of openWindows(calendars, day)) {
        gap(start, window.startMs);
        start = window.endMs;
      }
      gap(start, next);
    }
    day = next;
  }
  return bands;
}

/** Detail for the shared header, or for one row when given its calendars. */
export function timeAt(scale: Timescale, x: number, calendars = scale.calendars): string {
  const ms = msOf(scale, x);
  if (scale.axis) {
    const marker = nonWorkingBands(scale, x - 2, x + 2).find(gap => Math.abs(gap.x - x) <= 6);
    if (marker) return marker.label + '. Show the full day to see closed hours.';
  }
  const closed = nonWorkingBands(scale, x, x + 1, calendars).find(band => band.startMs <= ms && ms < band.endMs);
  const detail = closed?.label ?? dayLabel(ms);
  return scale.zoom === 'hour' ? detail + ' · ' + clock(ms) : detail;
}

/** Keep short tasks entirely within a closure visible. A longer bar retains
 * a continuous outline, with a lighter strip for each closed section. */
export function barBreaks(bands: readonly ClosedBand[], x: number, width: number) {
  const result: { x: number; width: number }[] = [];
  for (const band of bands) {
    if (!band.width && band.x > x && band.x < x + width) {
      result.push({ x: band.x - 1, width: 2 });
      continue;
    }
    const left = Math.max(x, band.x);
    const right = Math.min(x + width, band.x + band.width);
    if (right > left && right - left < width - 0.01) result.push({ x: left, width: right - left });
  }
  return result;
}
