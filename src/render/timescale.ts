import { DEFAULT_CALENDAR, isWorkday, workWindows, type WorkingCalendar } from '../model/calendar';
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
  calendar: WorkingCalendar;
}

export function createTimescale(
  originMs: number, zoom: ZoomLevel, pxPerDay?: number, calendar = DEFAULT_CALENDAR
): Timescale {
  return {
    originMs: startOfDay(originMs),
    zoom,
    calendar,
    pxPerDay: pxPerDay ?? ZOOM_PX_PER_DAY[zoom]
  };
}

export function xOf(scale: Timescale, ms: number): number {
  return ((ms - scale.originMs) / DAY_MS) * scale.pxPerDay;
}

export function msOf(scale: Timescale, x: number): number {
  return scale.originMs + (x / scale.pxPerDay) * DAY_MS;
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

function dayOff(calendar: WorkingCalendar, ms: number): string | null {
  if (isWorkday(calendar, ms)) return null;
  return calendar.holidayNames?.get(formatTaskDate(ms, true)) || 'Day off';
}

/** Monday of the ISO week containing `ms`. */
export function startOfWeek(ms: number): number {
  const d = new Date(startOfDay(ms));
  // getDay() is 0 for Sunday, so Sunday belongs to the week that began 6 days earlier.
  const offset = (d.getDay() + 6) % 7;
  return addDays(d.getTime(), -offset);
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
  return ms - d.getMinutes() * MINUTE_MS - d.getSeconds() * 1000 - d.getMilliseconds();
}

function hourLabel(d: Date, pxPerHour: number): string {
  const hour = d.getHours();
  const label = String(hour).padStart(2, '0') + ':00';
  const repeated = (delta: number) => new Date(d.getTime() + delta).getHours() === hour;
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
      step = ms => ms + HOUR_MS;
      label = d => hourLabel(d, scale.pxPerDay / 24);
      break;
    case 'day':
      cursor = startOfDay(fromMs);
      step = (ms) => addDays(ms, 1);
      label = (d) => String(d.getDate());
      break;
    case 'week':
      cursor = startOfWeek(fromMs);
      step = (ms) => addDays(ms, 7);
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

  let windows: ReturnType<typeof workWindows> = [];
  let refreshAt = -Infinity;
  while (cursor <= toMs && ticks.length < MAX_TICKS) {
    const d = new Date(cursor);
    const next = step(cursor);
    if (scale.zoom === 'hour' && cursor >= refreshAt) {
      windows = workWindows(scale.calendar, cursor);
      refreshAt = startOfNextDay(cursor);
    }
    const tick: Tick = {
      ms: cursor,
      x: xOf(scale, cursor),
      label: label(d),
      major: false,
      closed: scale.zoom === 'day' ? !isWorkday(scale.calendar, cursor)
        : scale.zoom === 'hour' && !windows
          .some(window => window.startMs < next && cursor < window.endMs)
    };
    if (scale.zoom === 'hour') tick.midnight = cursor === startOfDay(cursor);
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
      const reason = dayOff(scale.calendar, day);
      const label = dayLabel(day) + (reason ? ' · ' + reason : '');
      ticks.push({ ms: day, x: xOf(scale, day), label, major: true, closed: !!reason });
      day = startOfNextDay(day);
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
 * iteration by days visited even when every day is open. */
export function nonWorkingBands(scale: Timescale, fromX: number, toX: number): ClosedBand[] {
  const { calendar, zoom } = scale;
  const bands: ClosedBand[] = [];
  const from = msOf(scale, fromX);
  const to = msOf(scale, toX);
  const add = (startMs: number, endMs: number, reason: string, holiday = false) => {
    if (endMs <= startMs || endMs <= from || startMs >= to) return;
    const x = xOf(scale, startMs);
    const label = dayLabel(startMs) + ' · ' + reason;
    bands.push({ startMs, endMs, x, width: xOf(scale, endMs) - x, label, holiday });
  };

  if (zoom === 'quarter' && !calendar.holidays.size) return bands;
  let day = startOfDay(from);
  for (let i = 0; i < MAX_TICKS && day < to; i++) {
    const next = startOfNextDay(day);
    const reason = dayOff(calendar, day);
    if (reason) {
      const holiday = calendar.holidays.has(formatTaskDate(day, true));
      if (zoom !== 'quarter' || holiday) add(day, next, reason, holiday);
    } else if (zoom === 'hour') {
      const gap = (start: number, end: number) => {
        if (end > start) add(start, end, 'Closed ' + clock(start) + '–' + (end === next ? '24:00' : clock(end)));
      };
      let start = day;
      for (const window of workWindows(calendar, day)) {
        gap(start, window.startMs);
        start = window.endMs;
      }
      gap(start, next);
    }
    day = next;
  }
  return bands;
}

/** Detail for either the header or a task underneath it. */
export function timeAt(scale: Timescale, x: number): string {
  const ms = msOf(scale, x);
  const closed = nonWorkingBands(scale, x, x + 1).find(band => band.startMs <= ms && ms < band.endMs);
  const detail = closed?.label ?? dayLabel(ms);
  return scale.zoom === 'hour' ? detail + ' · ' + clock(ms) : detail;
}

/** Keep short tasks entirely within a closure visible. A longer bar retains
 * a continuous outline, with a lighter strip for each closed section. */
export function barBreaks(bands: readonly ClosedBand[], x: number, width: number) {
  const result: { x: number; width: number }[] = [];
  for (const band of bands) {
    const left = Math.max(x, band.x);
    const right = Math.min(x + width, band.x + band.width);
    if (right > left && right - left < width - 0.01) result.push({ x: left, width: right - left });
  }
  return result;
}
