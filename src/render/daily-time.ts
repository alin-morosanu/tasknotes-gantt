import type { DailyLoad } from '../model/capacity';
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

export function timeHeading(load: DailyLoad): string {
  return `Planned time · ${formatTime(load.capacity)} limit`;
}

export function timeCell(load: DailyLoad, day: number): { label: string; over: boolean } {
  const minutes = load.days.get(day) ?? 0;
  return { label: formatTime(minutes), over: minutes - load.capacity > 0.5 };
}
