import type { DailyLoad } from '../model/capacity';
import { timeCell, timeHeading } from '../render/daily-time';
import { minorTicks, type Timescale } from '../render/timescale';

const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'full' });

/** Keep the totals just below the tasks, pinned in view on a long chart. */
export class DailyFooter {
  private el: HTMLElement;
  private previous?: { load: DailyLoad; scale: Timescale; left: number; width: number; inset: number };

  constructor(root: HTMLElement) {
    this.el = root.createDiv({ cls: 'tng-daily-footer' });
  }

  render(load: DailyLoad, scale: Timescale, left: number, width: number, inset: number, note = ''): void {
    const last = this.previous;
    if (last?.load === load && last.scale === scale && last.left === left &&
        last.width === width && last.inset === inset) {
      return;
    }
    this.previous = { load, scale, left, width, inset };
    this.el.empty();
    const heading = this.el.createDiv({ cls: 'tng-time-heading', text: timeHeading(load) });
    heading.style.width = `${inset}px`;
    heading.title = `Estimates for unfinished tasks, counted once across the selected groups${note && `. ${note}`}`;
    const cells = this.el.createDiv({ cls: 'tng-time-cells' });
    for (const tick of minorTicks(scale, left, left + width)) {
      if (!tick.day || tick.x >= left + width) continue;
      const { label, over } = timeCell(load, tick.ms);
      const cell = cells.createDiv({ cls: 'tng-time-cell', text: label });
      cell.style.left = `${tick.x - left}px`;
      cell.style.width = `${tick.day.width}px`;
      cell.toggleClass('is-over', over);
      cell.toggleClass('is-empty', !load.days.has(tick.ms));
      const date = fullDate.format(tick.ms);
      cell.title = `${date} · ${label}${over ? ' · over limit' : ''}`;
      cell.setAttribute('aria-label', cell.title);
    }
  }
}
