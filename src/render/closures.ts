import type { WorkingCalendar } from '../model/calendar';
import type { Row } from './layout';
import { nonWorkingBands, type ClosedBand, type Timescale } from './timescale';

/** Neighbouring rows closed at the same times, painted as one block. */
interface ClosedRun {
  start: number;
  end: number;
  bands: readonly ClosedBand[];
}

/**
 * Closed time across the visible range, for the ruler and for each row.
 *
 * Rows on the same calendar share one list. A group whose tasks follow several calendars
 * shows only the time they are all closed, so it never takes one team's side.
 */
export class Closures {
  /** Closed on every calendar in the chart. The ruler may only show these. */
  readonly shared: readonly ClosedBand[];
  private single = new Map<WorkingCalendar, readonly ClosedBand[]>();
  private mixed = new Map<Row['calendars'], readonly ClosedBand[]>();

  constructor(private scale: Timescale, private fromX: number, private toX: number) {
    this.shared = nonWorkingBands(scale, fromX, toX);
    if (scale.calendars.length === 1) this.single.set(scale.calendars[0]!, this.shared);
  }

  of(calendars: Row['calendars']): readonly ClosedBand[] {
    if (!calendars?.length) return this.shared;
    const only = calendars.length === 1 ? calendars[0]!.calendar : null;
    let bands = only ? this.single.get(only) : this.mixed.get(calendars);
    if (!bands) {
      bands = nonWorkingBands(this.scale, this.fromX, this.toX, calendars.map(entry => entry.calendar));
      if (only) this.single.set(only, bands);
      else this.mixed.set(calendars, bands);
    }
    return bands;
  }

  runs(rows: readonly Row[], start = 0, end = rows.length): ClosedRun[] {
    const runs: ClosedRun[] = [];
    for (let i = start; i < end; i++) {
      const bands = this.of(rows[i]?.calendars);
      const last = runs[runs.length - 1];
      if (last?.bands === bands) last.end = i + 1;
      else runs.push({ start: i, end: i + 1, bands });
    }
    return runs;
  }
}
