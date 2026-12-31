import {
  msOf, xOf, zoomIn, zoomOut, ZOOM_LEVELS, ZOOM_PX_PER_DAY,
  type Timescale, type ZoomLevel
} from '../render/timescale';

type Pinch = { distance: number; width: number; instant: number };

/** Choose the nearest preset on a logarithmic scale, with room for finger jitter. */
function levelAt(width: number, current: ZoomLevel): ZoomLevel {
  const gap = (level: ZoomLevel) => Math.abs(Math.log(ZOOM_PX_PER_DAY[level] / width));
  const nearest = ZOOM_LEVELS.reduce((best, level) => gap(level) < gap(best) ? level : best);
  return gap(nearest) + 0.1 < gap(current) ? nearest : current;
}

/** One zoom path for the chart, grid and toolbar. Only saving waits for a gesture to end. */
export class TimelineZoom {
  private showLevel?: (level: ZoomLevel) => void;
  private pinch: Pinch | null = null;
  private timer: number | null = null;
  private initial: ZoomLevel | null = null;

  constructor(
    private scroll: HTMLElement,
    private scale: () => Timescale,
    private apply: (level: ZoomLevel, width: number) => void,
    private save?: (level: ZoomLevel) => void
  ) {}

  bind(display: (level: ZoomLevel) => void): void {
    this.showLevel = display;
    display(this.scale().zoom);
  }

  get pending(): boolean {
    return this.initial !== null;
  }

  private change(level: ZoomLevel, width: number, x: number, instant?: number): void {
    const previous = this.scale();
    if (previous.pxPerDay === width && previous.zoom === level) return;
    const anchor = instant ?? msOf(previous, this.scroll.scrollLeft + x);
    this.apply(level, width);
    this.scroll.scrollLeft = Math.max(0, xOf(this.scale(), anchor) - x);
    if (level !== previous.zoom) this.showLevel?.(level);
  }

  /** Explicit selection or an external change such as a Bases option. */
  select(level: ZoomLevel, persist = true): void {
    this.cancelTimer();
    this.initial = null;
    this.pinch = null;
    this.change(level, ZOOM_PX_PER_DAY[level], this.scroll.clientWidth / 2);
    if (persist) this.save?.(level);
  }

  step(direction: 'in' | 'out'): void {
    const current = this.scale().zoom;
    const next = direction === 'in' ? zoomIn(current) : zoomOut(current);
    if (current !== next) this.select(next);
  }

  wheel(deltaY: number, clientX?: number): void {
    if (!deltaY || this.pinch) return;
    const current = this.scale().zoom;
    const level = deltaY < 0 ? zoomIn(current) : zoomOut(current);
    if (current === level) return;
    this.initial ??= current;
    const anchor = clientX === undefined ? this.scroll.clientWidth / 2 : clientX - this.scroll.getBoundingClientRect().left;
    this.change(level, ZOOM_PX_PER_DAY[level], anchor);
    this.cancelTimer();
    this.timer = this.scroll.win.setTimeout(() => this.finish(), 180);
  }

  beginPinch(distance: number, midpoint: number): void {
    if (distance <= 0) return;
    this.cancelTimer();
    const scale = this.scale();
    this.initial ??= scale.zoom;
    this.pinch = {
      distance, width: scale.pxPerDay,
      instant: msOf(scale, this.scroll.scrollLeft + midpoint - this.scroll.getBoundingClientRect().left)
    };
  }

  movePinch(distance: number, midpoint: number): void {
    if (!this.pinch || distance <= 0) return;
    const width = Math.min(ZOOM_PX_PER_DAY.hour,
      Math.max(ZOOM_PX_PER_DAY.quarter, this.pinch.width * distance / this.pinch.distance));
    this.change(levelAt(width, this.scale().zoom), width,
      midpoint - this.scroll.getBoundingClientRect().left, this.pinch.instant);
  }

  finish(): void {
    this.cancelTimer();
    this.pinch = null;
    const start = this.initial;
    this.initial = null;
    if (start && start !== this.scale().zoom) this.save?.(this.scale().zoom);
  }

  private cancelTimer(): void {
    if (this.timer !== null) this.scroll.win.clearTimeout(this.timer);
    this.timer = null;
  }

  dispose(): void {
    this.showLevel = undefined;
    this.finish();
  }
}
