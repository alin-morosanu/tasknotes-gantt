/** A visible Hour chart needs a repaint at the next wall-clock minute. Use
 * the owner window so pop-outs and hidden panes have independent lifetimes. */
export class MinuteClock {
  private timer: number | null = null;
  private visible = false;
  private disposed = false;
  private observer: IntersectionObserver;

  constructor(
    private element: HTMLElement,
    private hourly: () => boolean,
    private redraw: () => void
  ) {
    this.observer = new IntersectionObserver(entries => {
      this.visible = !!entries[entries.length - 1]?.isIntersecting;
      this.sync();
    });
    this.observer.observe(element);
    element.ownerDocument.addEventListener('visibilitychange', this.sync);
    element.win.addEventListener('pageshow', this.sync);
    element.win.addEventListener('focus', this.sync);
  }

  sync = (): void => {
    const win = this.element.win;
    if (this.timer !== null) win.clearTimeout(this.timer);
    this.timer = null;
    if (this.disposed || !this.visible || !this.hourly() || this.element.ownerDocument.hidden) return;
    this.redraw();
    this.timer = win.setTimeout(this.sync, 60_000 - Date.now() % 60_000);
  };

  dispose(): void {
    this.disposed = true;
    this.sync();
    this.observer.disconnect();
    this.element.ownerDocument.removeEventListener('visibilitychange', this.sync);
    this.element.win.removeEventListener('pageshow', this.sync);
    this.element.win.removeEventListener('focus', this.sync);
  }
}
