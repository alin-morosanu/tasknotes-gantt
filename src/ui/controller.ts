import type { App } from 'obsidian';
import type { Bar, Edge, GanttTask, RelType, ScheduleNode, TaskNotesCatalog, TaskPath } from '../types';
import { dependencyLink, sameEdge, type DependencyLink } from '../model/dependencies';
import { buildAdjacency, buildEdges, detectCycles, linkPreviewGraph, wouldCreateCycle } from '../model/graph';
import { hourRange } from '../render/bar-label';
import { calendarDetail, calendarLabel } from '../render/calendar-label';
import { Closures } from '../render/closures';
import { handoff } from '../render/handoff';
import { computeBars, projectBar, type GeometryOptions } from '../model/geometry';
import { boundsOf } from '../model/geometry';
import { calendarOf, calendarsUsed, type TaskCalendar } from '../model/calendar';
import { editReference, editStep, dragSteps, dragThreshold, type EditStep } from '../model/minute-move';
import { calendarFrom, type GanttSettings } from '../settings/defaults';
import {
  buildRows,
  groupBar,
  isShown,
  makeComparator,
  UNGROUPED,
  visibleRows,
  type Row
} from '../render/layout';
import {
  DEFAULT_METRICS,
  anchorOn,
  barRect,
  connectorAt,
  edgesAtPoint,
  hitsOffscreenMarker,
  hitZone,
  hiddenEditTime,
  insideBreak,
  offscreenMarkers,
  offscreenSide,
  prepareCanvas,
  renderChart,
  type ChartMetrics,
  type HitZone,
  type RoutedEdge
} from '../render/canvas';
import { readPalette } from '../render/theme';
import {
  createTimescale,
  elapsedSteps,
  msOf,
  timeAt,
  workingScale,
  xOf,
  type ClosedBand,
  type Timescale,
  type ZoomLevel
} from '../render/timescale';
import { addDays, startOfDay } from '../model/dates';
import { TaskGrid } from './grid';
import { TimelineZoom } from './zoom';
import { MinuteClock } from './minute-clock';
import { DependencyInspector } from './dependencies';
import { selectablePaths, selectionRect, tasksInBox, type Point } from './selection';
import { Menu, Notice } from 'obsidian';
import { automaticExclusions, relTypeFor, type DragMode, type ReversiblePatch } from '../model/reschedule';
import { planMove, type MovePlan } from '../model/move';
import { computeSchedule, criticalEdges, floatDays } from '../model/schedule';
import { conflictBanner, openConflicts, type OpenConflicts } from './conflicts';
import { calendarBanner } from './calendars';
import { planConflictFixes, planCycleBreaks, type CycleBreak } from '../model/autofix';
import {
  computeCapacity,
  computeDailyLoad,
  isOver,
  UNASSIGNED,
  type CapacityResult,
  type DailyLoad,
  type Misfit
} from '../model/capacity';
import { planLevellingRun } from '../model/levelling';
import { withProgress } from '../model/progress';
import {
  applyFilter,
  buildFacets,
  pruneFilter,
  type FacetDefinition
} from '../model/filter';
import {
  computeVariance,
  readBaseline,
  baselineExtent,
  type BaselineFields,
  type Variance
} from '../model/baseline';
import { fitDetail, hoursBeside, loadNotes, showDailyTime } from '../render/daily-time';
import { DailyFooter } from './daily-footer';
import type { FullScheduleResult } from '../model/schedule';
import type { GanttWriter } from '../bridge/writer';
import type { HistoryAction } from '../bridge/history';
import { buildHistoryControls } from './toolbar';

/**
 * Owns chart state and drives the render loop.
 *
 * View-agnostic on purpose: both the Bases view and the standalone tab construct one
 * of these, so the chart behaves identically in each and there is a single place
 * where model output becomes pixels.
 */

/** About a second of frames: long enough to outlast a re-layout, short enough not to spin. */
const MAX_DETACHED_RETRIES = 60;

export interface ControllerHost {
  app: App;
  settings: GanttSettings;
  /**
   * Read live, never captured.
   *
   * A view is constructed before the TaskNotes bridge has connected, so a catalog
   * snapshot taken here is the shipped defaults: no user fields, and every custom
   * status falling back to its raw value. The chart reloaded correctly afterwards and
   * the facet list did not, because it was still reading the object captured at
   * construction — a filter for the user's own field simply never appeared.
   */
  catalog: () => TaskNotesCatalog;
  /** Called when the user activates a row, to open the underlying note. */
  onOpenTask: (path: TaskPath) => void;
  /** Absent in a read-only context; editing gestures are then disabled. */
  writer?: GanttWriter;
  /** A Bases query can omit an intermediate task in a dependency chain. */
  dependencyTasks?: () => GanttTask[];
  /** Called after a successful write so the view can refetch. */
  onChanged?: () => void;
  /** Called when a group is switched on or off, so the view can persist it. */
  onHiddenGroupsChanged?: (ids: string[]) => void;
  /** A view can persist its final zoom without changing the source of an embed. */
  onZoom?: (zoom: ZoomLevel) => void;
}

/** An in-progress bar drag. */
interface DragState {
  paths: ReadonlySet<TaskPath>;
  mode: DragMode;
  startClientX: number;
  anchor: TaskPath;
  step: EditStep;
  delta: number;
  plan?: MovePlan;
  rows?: readonly Row[];
  moved: boolean;
}

interface BoxGesture {
  start: Point;
  original: Set<TaskPath>;
  additive: boolean;
  moved: boolean;
}

/** An in-progress dependency link. */
interface LinkState {
  graph: ReturnType<typeof buildAdjacency>;
  fromPath: TaskPath;
  fromEnd: 'start' | 'finish';
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  targetPath: TaskPath | null;
  targetEnd: 'start' | 'finish';
  valid: boolean;
}

export interface ChartData {
  tasks: GanttTask[];
  cycles: string[][];
}

export class GanttController {
  private rootEl: HTMLElement;
  private timelineEl: HTMLElement;
  private grid: TaskGrid;
  private canvas: HTMLCanvasElement;
  private scrollEl: HTMLElement;
  private spacerEl: HTMLElement;
  private liveRegion: HTMLElement;

  private tasks: GanttTask[] = [];
  private bars: Map<TaskPath, Bar> = new Map();
  private edges: Edge[] = [];
  private rows: Row[] = [];
  private cycles: string[][] = [];
  private collapsed = new Set<string>();
  private hiddenGroups = new Set<string>();
  /** Every task before filtering, so facet counts reflect the whole data set. */
  private unfiltered: GanttTask[] = [];
  private schedule: FullScheduleResult | null = null;
  private criticalEdgeSet: ReadonlySet<Edge> = new Set();
  private conflicts: OpenConflicts = new Map();
  private loads: Map<string, DailyLoad> = new Map();
  private includedTasks: GanttTask[] = [];
  private dailyLoad: DailyLoad | null = null;
  private footer: DailyFooter;
  private historyControls?: ReturnType<typeof buildHistoryControls>;
  private capacity: CapacityResult | null = null;
  private baselines: Map<TaskPath, ReturnType<typeof baselineExtent>> = new Map();
  private variances: Map<TaskPath, Variance> = new Map();

  private scale: Timescale;
  /** Every calendar the shown tasks follow. Empty while assignments are off. */
  private calendars: TaskCalendar[] = [];
  private unsettled = 0;
  private fitted = false;
  private includeToday = false;
  readonly zoomControl: TimelineZoom;
  private metrics: ChartMetrics;
  private hoveredId: string | null = null;
  private hoveredBar = -1;
  private hoveredZone: HitZone | null = null;
  private selectedIds = new Set<string>();
  private selecting = false;
  private box: BoxGesture | null = null;
  private boxEl: HTMLElement;
  private previewEl: HTMLElement;
  private pointerId: number | null = null;
  private selectionStatus: HTMLElement;
  private inspector: DependencyInspector;
  private routes: RoutedEdge[] = [];
  private taskMenu: Menu | null = null;
  private drag: DragState | null = null;
  private suppressClick = false;
  private link: LinkState | null = null;
  private adjacency = buildAdjacency([], []);
  private frame = 0;
  private disposed = false;
  /**
   * Redraws whenever the timeline changes size.
   *
   * A chart can be built before its container has been laid out — a code block in a
   * note is rendered before Obsidian inserts it into the page — and a draw at zero
   * width is skipped. Without this the canvas stayed at the browser's default 300x150
   * with nothing on it, because the only other redraw trigger was a window resize.
   */
  private resizeObserver: ResizeObserver | null = null;
  private clock: MinuteClock;
  private hoursButton?: HTMLButtonElement;
  private compactAnchor?: { left: number; pivot: number; instant: number };
  private detachedRetries = 0;

  constructor(
    private host: ControllerHost,
    private containerEl: HTMLElement
  ) {
    this.metrics = { ...DEFAULT_METRICS, rowHeight: host.settings.rowHeight };
    this.scale = createTimescale(startOfDay(Date.now()), host.settings.zoom, undefined, [calendarFrom(host.settings)]);
    this.hiddenGroups = new Set(host.settings.hiddenGroups);

    // The chart gets its own absolutely-positioned wrapper rather than restyling the
    // host, which the host's own flex layout would fight.
    this.rootEl = containerEl.createDiv({ cls: 'tng-chart' });

    // Task names on the left, timeline on the right. The grid is what makes a bar
    // mean something, so it is part of the chart rather than an optional extra.
    this.grid = new TaskGrid(
      this.rootEl,
      {
        rowHeight: this.metrics.rowHeight,
        headerHeight: this.metrics.headerHeight,
        statuses: () => host.catalog().statuses,
        calendar: () => calendarFrom(host.settings),
        hourly: () => this.zoom === 'hour',
        onToggleGroup: (id) => this.toggleGroup(id),
        onToggleGroupVisible: (id) => this.toggleGroupVisible(id),
        onSelect: (index) => this.selectRow(index),
        onContextMenu: (index, event) => this.openTaskMenu(index, event),
        onToggleSelection: host.writer ? () => this.toggleSelection() : undefined,
        onOpen: (id) => host.onOpenTask(id),
        onWheel: (event) => this.forwardWheel(event),
        onResize: () => this.requestRender(),
        floatFor: (path) => this.floatFor(path),
        loadFor: (id) => {
          const data = this.loads.get(id);
          if (!data) return null;
          return {
            peakMinutes: data.peakMinutes,
            capacity: data.capacity,
            overDays: [...data.days.values()].filter((m) => isOver(m, data.capacity)).length
          };
        },
        showFloat: () => this.host.settings.showCriticalPath,
        varianceDaysFor: (path) => this.variances.get(path)?.endDays ?? null,
        showVariance: () => this.host.settings.showBaseline && this.baselines.size > 0
      },
      host.settings.gridWidth
    );

    this.timelineEl = this.rootEl.createDiv({ cls: 'tng-timeline' });
    this.inspector = new DependencyInspector(this.rootEl, (paths) => {
      this.grid.setConnected(paths);
      this.requestRender();
    }, (edge, labels) => this.explainLink(edge, labels));
    this.footer = new DailyFooter(this.rootEl);
    this.canvas = this.timelineEl.createEl('canvas', { cls: 'tng-canvas' });
    this.resizeObserver = new ResizeObserver(() => this.requestRender());
    this.resizeObserver.observe(this.timelineEl);
    this.clock = new MinuteClock(this.timelineEl, () => this.zoom === 'hour', () => this.requestRender());
    this.timelineEl.addEventListener('pointermove', this.onRulerHover);

    // The scroll layer sits ON TOP of the canvas and owns both scrolling and pointer
    // input, so every interaction listener belongs here — a listener on the canvas
    // beneath it would never fire.
    this.scrollEl = this.timelineEl.createDiv({ cls: 'tng-scroll' });
    this.scrollEl.style.top = `${this.metrics.headerHeight}px`;
    this.spacerEl = this.scrollEl.createDiv({ cls: 'tng-spacer' });
    this.zoomControl = new TimelineZoom(this.scrollEl, () => this.scale, (zoom, width) => {
      this.clearRoutes();
      const changeProjection = (this.zoom === 'hour') !== (zoom === 'hour');
      this.scale = zoom === 'hour' && this.workingHoursOnly
        ? { ...this.scale, pxPerDay: width }
        : createTimescale(this.scale.originMs, zoom, width, this.scale.calendars);
      this.host.settings.zoom = zoom;
      this.compactAnchor = undefined;
      this.syncHoursButton();
      if (changeProjection) {
        this.clock.sync();
        for (const task of this.tasks) {
          const bar = this.bars.get(task.path);
          if (bar) this.bars.set(task.path, projectBar(task, bar, zoom === 'hour', this.host.settings.dueDateInclusive));
        }
        this.rebuildRows();
      } else {
        this.updateDailyTime();
      }
      this.updateSpacer();
      this.requestRender();
    }, host.onZoom);
    this.boxEl = this.timelineEl.createDiv({ cls: 'tng-selection-box' });
    this.boxEl.hide();
    this.previewEl = this.timelineEl.createDiv({ cls: 'tng-move-preview', attr: { role: 'status' } });
    this.previewEl.hide();
    this.selectionStatus = this.timelineEl.createDiv({ cls: 'tng-a11y', attr: { role: 'status' } });

    // An off-screen mirror of the visible rows. Canvas is invisible to screen readers,
    // so without this the chart would be entirely unusable with one.
    this.liveRegion = this.timelineEl.createDiv({ cls: 'tng-a11y' });
    this.liveRegion.setAttribute('role', 'grid');
    this.liveRegion.setAttribute('aria-label', 'Gantt chart rows');

    this.scrollEl.addEventListener('scroll', this.onScroll, { passive: true });
    this.scrollEl.addEventListener('pointerdown', this.onPointerDown);
    this.scrollEl.addEventListener('pointermove', this.onPointerMove);
    this.scrollEl.addEventListener('pointerup', this.onPointerUp);
    this.scrollEl.addEventListener('pointercancel', this.onPointerCancel);
    this.scrollEl.addEventListener('lostpointercapture', this.onPointerCancel);
    this.scrollEl.addEventListener('pointerleave', this.onPointerLeave);
    this.scrollEl.addEventListener('dblclick', this.onDoubleClick);
    this.scrollEl.addEventListener('click', this.onClick);
    this.scrollEl.addEventListener('contextmenu', this.onContextMenu);
    this.scrollEl.addEventListener('wheel', this.onWheel, { passive: false });
    this.scrollEl.addEventListener('keydown', this.onKeyDown);

    // Focusable so the chart can be reached and driven from the keyboard alone.
    this.scrollEl.tabIndex = 0;
    this.scrollEl.setAttribute('role', 'application');
    this.scrollEl.setAttribute('aria-label', 'Gantt chart. Use arrow keys to move between tasks.');

    // Vertical panning is the browser's; horizontal and pinch are ours, and without
    // this the page scrolls instead of the chart on a touch screen.
    this.scrollEl.addEventListener('touchstart', this.onTouchStart, { passive: true });
    this.scrollEl.addEventListener('touchmove', this.onTouchMove, { passive: false });
    this.scrollEl.addEventListener('touchend', this.onTouchEnd, { passive: true });
    this.scrollEl.addEventListener('touchcancel', this.onTouchEnd, { passive: true });
  }

  /** Index of the row the keyboard is on, or -1. */
  private focusedRow = -1;

  mountHistory(parent: HTMLElement): void {
    if (!this.host.writer) return;
    this.historyControls?.dispose();
    this.historyControls = buildHistoryControls(parent, this.host.writer, (action) => {
      this.scrollEl.focus({ preventScroll: true });
      void this.replayChange(action);
    });
  }

  private async replayChange(action: HistoryAction): Promise<void> {
    const { writer } = this.host;
    if (!writer || this.disposed || this.pointerId !== null || writer.history.isBusy) return;
    const result = await writer[action]();
    if (result.written && !this.disposed) this.host.onChanged?.();
  }

  /** Move keyboard focus, keeping it on screen. */
  private moveFocus(delta: number, extend = false): void {
    if (this.rows.length === 0) return;
    let next = Math.min(
      this.rows.length - 1,
      Math.max(0, (this.focusedRow < 0 ? 0 : this.focusedRow + delta))
    );
    if (this.selecting) {
      while (this.rows[next] && this.rows[next]?.kind !== 'task') next += delta < 0 ? -1 : 1;
      if (!this.rows[next]) return;
      const previous = this.rows[this.focusedRow];
      if (extend && previous?.kind === 'task' && previous.bar) this.selectedIds.add(previous.id);
    }
    this.focusedRow = next;
    const row = this.rows[next];
    if (row) {
      if (this.selecting) {
        if (extend && row.bar) this.selectedIds.add(row.id);
        this.syncSelection();
      } else this.selectRow(next);
      if (row.bar) this.ensureRowVisible(next, row.bar);
    }
  }

  private ensureRowVisible(index: number, bar: Bar): void {
    const top = index * this.metrics.rowHeight;
    const viewTop = this.scrollEl.scrollTop;
    const viewBottom = viewTop + this.scrollEl.clientHeight;
    if (top < viewTop) this.scrollEl.scrollTop = top;
    else if (top + this.metrics.rowHeight > viewBottom) {
      this.scrollEl.scrollTop = top + this.metrics.rowHeight - this.scrollEl.clientHeight;
    }
    if (offscreenSide(bar, this.scale, this.scrollEl.scrollLeft, this.scrollEl.clientWidth)) {
      this.scrollToBar(bar);
    }
    this.requestRender();
  }

  /**
   * Keyboard equivalents for every pointer gesture.
   *
   * Canvas content cannot be reached with a pointer alone by everyone, and a chart that
   * can only be edited by dragging is a chart some people cannot edit at all.
   */
  private onKeyDown = (event: KeyboardEvent): void => {
    if (event.target !== this.scrollEl || event.isComposing) return;
    const row = this.focusedRow >= 0 ? this.rows[this.focusedRow] : null;

    if (event.key === 'Escape' && (this.selecting || this.pointerId !== null)) {
      event.preventDefault();
      event.stopPropagation();
      if (this.pointerId !== null) this.cancelGesture();
      else this.toggleSelection();
      return;
    }
    if (this.pointerId !== null) return;
    const selected = this.inspector.selected;
    if (selected && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey &&
      ['Escape', 'Delete', 'Backspace', 'Enter'].includes(event.key)) {
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat || this.taskMenu || this.scrollEl.ownerDocument.activeElement !== this.scrollEl) return;
      if (event.key === 'Escape') this.deselectDependency();
      else if (event.key === 'Enter') this.inspectDependencies([selected]);
      else if (this.canEdit) void this.changeDependency(selected);
      return;
    }
    if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
      if (selected) {
        event.preventDefault();
        this.inspectDependencies([selected]);
      } else if (row?.kind === 'task') {
        event.preventDefault();
        this.openTaskMenu(this.focusedRow);
      }
      return;
    }
    if (event.ctrlKey || event.metaKey) {
      const key = event.key.toLowerCase();
      const ctrlY = key === 'y' && event.ctrlKey && !event.shiftKey;
      if (this.host.writer && !event.altKey && !event.isComposing && (key === 'z' || ctrlY)) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) void this.replayChange(ctrlY || event.shiftKey ? 'redo' : 'undo');
        return;
      }
      if (this.selecting && key === 'a') {
        event.preventDefault();
        event.stopPropagation();
        this.selectedIds = selectablePaths(this.rows);
        this.syncSelection();
      }
      return;
    }
    if (event.key.toLowerCase() === 's' && !event.altKey && this.host.writer) {
      event.preventDefault();
      if (!event.repeat) this.toggleSelection();
      return;
    }
    if (this.selecting && event.key === ' ') {
      event.preventDefault();
      if (!event.repeat) this.selectRow(this.focusedRow);
      return;
    }
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        this.moveFocus(this.focusedRow < 0 ? 0 : 1, event.shiftKey);
        return;
      case 'ArrowUp':
        event.preventDefault();
        this.moveFocus(-1, event.shiftKey);
        return;
      case 'Home':
        event.preventDefault();
        this.focusedRow = -1;
        this.moveFocus(0);
        return;
      case 'End':
        event.preventDefault();
        this.focusedRow = this.rows.length;
        this.moveFocus(-1);
        return;
      case 'Enter':
        if (row?.kind === 'task') {
          event.preventDefault();
          this.host.onOpenTask(row.id);
        } else if (row?.kind === 'group') {
          event.preventDefault();
          this.toggleGroup(row.id);
        }
        return;
      case 'ArrowLeft':
      case 'ArrowRight': {
        const direction = event.key === 'ArrowRight' ? 1 : -1;
        if (this.selecting && this.selectedIds.size) {
          event.preventDefault();
          event.stopPropagation();
          if (!event.altKey && !event.repeat && this.canEdit) {
            this.moveByKey(new Set(this.selectedIds), 'move', direction);
          }
          return;
        }
        // Plain arrows pan. The same edit increments apply to the keyboard and pointer.
        if (!event.shiftKey && !event.altKey) {
          event.preventDefault();
          this.scrollEl.scrollLeft += direction * this.scale.pxPerDay * (this.zoom === 'hour' ? 1 / 24 : 7);
          this.requestRender();
          return;
        }
        if (this.selecting || row?.kind !== 'task' || !row.bar || !this.canEdit) return;
        event.preventDefault();
        event.stopPropagation();
        const mode: DragMode = event.altKey ? (event.shiftKey ? 'resize-start' : 'resize-end') : 'move';
        if (!event.repeat) this.moveByKey(new Set([row.id]), mode, direction);
        return;
      }
      default:
        return;
    }
  };

  private onTouchStart = (event: TouchEvent): void => {
    if (event.touches.length !== 2) return;
    this.cancelGesture();
    const [a, b] = [event.touches[0], event.touches[1]];
    if (!a || !b) return;
    this.zoomControl.beginPinch(Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), (a.clientX + b.clientX) / 2);
  };

  /** Pinch to zoom the timescale, which is the only natural gesture for it on touch. */
  private onTouchMove = (event: TouchEvent): void => {
    if (event.touches.length !== 2) return;
    const [a, b] = [event.touches[0], event.touches[1]];
    if (!a || !b) return;
    event.preventDefault();
    this.zoomControl.movePinch(Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), (a.clientX + b.clientX) / 2);
  };

  private onTouchEnd = (): void => {
    this.zoomControl.finish();
  };

  get zoom(): ZoomLevel {
    return this.scale.zoom;
  }

  get workingHoursOnly(): boolean {
    return !!this.scale.axis;
  }

  /** Whether the pointer is moving a bar, drawing a link or selecting. A redraw cancels it. */
  get isGesturing(): boolean {
    return this.pointerId !== null;
  }

  mountHours(parent: HTMLElement): void {
    this.hoursButton?.remove();
    this.hoursButton = parent.createEl('button', {
      cls: 'tng-toolbar-button tng-working-hours', text: 'Working hours only', attr: { type: 'button' }
    });
    this.hoursButton.addEventListener('click', () => this.setWorkingHoursOnly(!this.workingHoursOnly));
    this.syncHoursButton();
  }

  private syncHoursButton(): void {
    const button = this.hoursButton;
    if (!button) return;
    button.toggle(this.zoom === 'hour');
    button.toggleClass('is-active', this.workingHoursOnly);
    button.setAttribute('aria-pressed', String(this.workingHoursOnly));
    button.title = this.workingHoursOnly
      ? 'Show the full day, including breaks and days off'
      : this.calendars.length > 1 ? 'Collapse time when every calendar on this chart is closed'
        : 'Collapse breaks and days off on this chart';
  }

  /** A view preference only. Keep the instant beneath the pivot pixel in place. */
  setWorkingHoursOnly(enabled: boolean, pivot = this.scrollEl.clientWidth / 2, at?: number): void {
    if (this.disposed || this.zoom !== 'hour' || enabled === this.workingHoursOnly) return;
    this.cancelGesture();
    this.clearRoutes();
    const saved = this.compactAnchor;
    const restore = !enabled && saved && saved.left === this.scrollEl.scrollLeft && saved.pivot === pivot;
    const instant = at ?? (restore ? saved.instant : msOf(this.scale, this.scrollEl.scrollLeft + pivot));
    this.fitScaleToData(enabled);
    this.scrollEl.scrollLeft = Math.max(0, xOf(this.scale, instant) - pivot);
    this.compactAnchor = this.workingHoursOnly ? { left: this.scrollEl.scrollLeft, pivot, instant } : undefined;
    this.syncSelection();
    this.requestRender();
  }

  get cycleReport(): string[][] {
    return this.cycles;
  }

  get taskCount(): number {
    return this.tasks.length;
  }

  private get geometry(): GeometryOptions {
    return {
      calendar: calendarFrom(this.host.settings),
      hourly: this.zoom === 'hour',
      dueDateInclusive: this.host.settings.dueDateInclusive,
      defaultDurationMinutes: this.host.settings.defaultDurationMinutes,
      todayMs: Date.now()
    };
  }

  get baselineFields(): BaselineFields {
    return {
      start: this.host.settings.baselineStartField,
      end: this.host.settings.baselineEndField
    };
  }

  /** Variance against baseline for one task, or null when it has no baseline. */
  varianceFor(path: TaskPath): Variance | null {
    return this.variances.get(path) ?? null;
  }

  /** Every task currently loaded, for commands that act on the visible set. */
  get visibleTasks(): readonly GanttTask[] {
    return this.tasks;
  }

  get barsByPath(): ReadonlyMap<TaskPath, Bar> {
    return this.bars;
  }

  /**
   * A snapshot of everything an export needs.
   *
   * Exports draw from the same rows, bars and scale the canvas does, so what lands in
   * the file is what was on screen rather than a second, subtly different chart.
   */
  exportSnapshot(): {
    rows: readonly Row[];
    dailyLoad: DailyLoad | null;
    baselines: ReadonlyMap<TaskPath, ReturnType<typeof baselineExtent>>;
    bars: ReadonlyMap<TaskPath, Bar>;
    edges: readonly Edge[];
    scale: Timescale;
    metrics: ChartMetrics;
    palette: ReturnType<typeof readPalette>;
    critical: ReadonlySet<TaskPath>;
    bounds: { startX: number; endX: number };
    scheduleFor: (path: TaskPath) => ScheduleNode | null;
    varianceFor: (path: TaskPath) => Variance | null;
  } {
    const span = boundsOf(this.bars.values(), this.zoom === 'hour' ? 0 : 2);
    return {
      rows: this.rows,
      dailyLoad: this.dailyLoad,
      baselines: this.host.settings.showBaseline ? this.baselines : new Map(),
      bars: this.bars,
      edges: this.edges,
      scale: this.scale,
      metrics: this.metrics,
      palette: readPalette(this.containerEl),
      critical: this.schedule?.critical ?? new Set(),
      bounds: span
        ? { startX: xOf(this.scale, span.startMs), endX: xOf(this.scale, span.endMs) }
        : { startX: 0, endX: this.timelineEl.clientWidth },
      scheduleFor: (path) => this.schedule?.nodes.get(path) ?? null,
      varianceFor: (path) => this.variances.get(path) ?? null
    };
  }

  /**
   * Read each task's baseline and compare it with where the task sits now.
   *
   * Kept out of the normalizer because baseline fields are this plugin's own: the
   * normalizer's job is to speak TaskNotes' vocabulary, not ours.
   */
  private rebuildBaselines(): void {
    const fields = this.baselineFields;
    const cal = calendarFrom(this.host.settings);
    this.baselines = new Map();
    this.variances = new Map();
    for (const task of this.tasks) {
      const baseline = readBaseline(task, fields);
      if (!baseline) continue;
      this.baselines.set(task.path, baselineExtent(baseline, this.host.settings.dueDateInclusive));
      const bar = this.bars.get(task.path);
      if (bar) {
        this.variances.set(
          task.path,
          computeVariance(bar, baseline, calendarOf(task, cal), this.host.settings.dueDateInclusive)
        );
      }
    }
  }

  /** The facets available for the current vault and settings. */
  get facets(): FacetDefinition[] {
    return buildFacets(this.host.catalog(), this.host.settings.resourceField);
  }

  /** Every task before filtering, for facet counts. */
  get allTasks(): readonly GanttTask[] {
    return this.unfiltered;
  }

  /** Groups currently switched off. */
  get hidden(): ReadonlySet<string> {
    return this.hiddenGroups;
  }

  toggleGroupVisible(id: string): void {
    if (this.hiddenGroups.has(id)) this.hiddenGroups.delete(id);
    else this.hiddenGroups.add(id);
    this.host.onHiddenGroupsChanged?.([...this.hiddenGroups]);
    this.rebuildRows();
    this.updateSpacer();
    this.requestRender();
  }

  /**
   * Collapse every group, or expand every one.
   *
   * A single button rather than two: with two dozen projects the useful action is
   * always "the opposite of what I mostly have", and it is one click either way.
   */
  toggleAllGroups(): void {
    const groups = this.rows.filter((r) => r.kind === 'group').map((r) => r.id);
    const anyExpanded = groups.some((id) => !this.collapsed.has(id));
    this.collapsed = anyExpanded ? new Set(groups) : new Set();
    this.rebuildRows();
    this.updateSpacer();
    this.requestRender();
  }

  get allGroupsCollapsed(): boolean {
    const groups = this.rows.filter((r) => r.kind === 'group');
    return groups.length > 0 && groups.every((r) => this.collapsed.has(r.id));
  }

  /** Re-apply the filter to the data already loaded. */
  applyCurrentFilter(): void {
    this.setTasks([...this.unfiltered]);
  }

  /** Replace the data set and rebuild everything derived from it. */
  setTasks(tasks: GanttTask[]): void {
    this.historyControls?.refresh();
    this.unfiltered = tasks;
    // Filtering happens before progress and geometry so everything downstream — the
    // critical path, the load histogram, the exports — describes the visible set
    // rather than quietly including work the user has filtered away.
    const filter = pruneFilter(this.host.settings.filter, this.facets);
    const filtered = applyFilter(tasks, filter, this.facets);

    // Progress is resolved here rather than in the adapter so a change to the source
    // order takes effect without refetching the vault.
    this.tasks = withProgress(
      filtered,
      this.host.catalog().statuses,
      this.host.settings.progressOrder
    );
    tasks = this.tasks;
    this.syncCalendars();
    this.bars = computeBars(tasks, this.geometry);
    this.rebuildBaselines();

    const built = buildEdges(tasks);
    this.edges = built.edges;

    const paths = tasks.map((t) => t.path);
    this.adjacency = buildAdjacency(paths, this.edges);
    this.cycles = detectCycles(paths, this.adjacency).map((c) => c.members);
    this.inspector.setTasks(tasks, this.edges);

    this.runSchedule();
    this.rebuildRows();
    this.fitScaleToData();
    this.requestRender();
  }

  /**
   * Re-read settings that affect layout without refetching data.
   *
   * The zoom is reconciled here too. Anything that changes `settings.zoom` without
   * going through the zoom control would otherwise leave the toolbar and the ruler showing
   * different timescales.
   */
  refresh(): void {
    this.syncCalendars();
    this.metrics = { ...this.metrics, rowHeight: this.host.settings.rowHeight };
    if (this.host.settings.zoom !== this.scale.zoom) {
      this.zoomControl.select(this.host.settings.zoom, false);
    }
    this.tasks = withProgress(
      this.tasks,
      this.host.catalog().statuses,
      this.host.settings.progressOrder
    );
    this.bars = computeBars(this.tasks, this.geometry);
    this.rebuildBaselines();
    this.runSchedule();
    this.rebuildRows();
    if (this.workingHoursOnly) this.fitScaleToData();
    else this.updateSpacer();
    this.requestRender();
  }

  /**
   * Which calendars share this timeline, from the tasks the filters let through.
   *
   * Collapsed groups and rows out of view still count, so the ruler stays put while the
   * user scrolls, folds a group or drags a bar.
   */
  private syncCalendars(): void {
    const shown = this.tasks.filter(task => isShown(task, this.host.settings));
    this.calendars = calendarsUsed(shown);
    this.unsettled = shown.filter(task => task.calendar?.problem).length;
    this.scale.calendars = this.calendars.length
      ? this.calendars.map(entry => entry.calendar) : [calendarFrom(this.host.settings)];
  }

  private rebuildRows(): void {
    this.taskMenu?.hide();
    this.clearRoutes();
    const settings = this.host.settings;
    const catalog = this.host.catalog();
    const priorityWeight = (value: string) =>
      catalog.priorities.find((p) => p.value === value)?.weight ?? 0;
    const statusOrder = (value: string) =>
      catalog.statuses.find((s) => s.value === value)?.order ?? Number.MAX_SAFE_INTEGER;

    const compare = makeComparator(settings.sortKey, this.bars, priorityWeight, statusOrder);
    const result = buildRows(
      this.tasks,
      this.bars,
      {
        groupBy: settings.groupBy,
        resourceField: settings.resourceField,
        collapsed: this.collapsed,
        hidden: this.hiddenGroups,
        showCompleted: settings.showCompleted,
        showArchived: settings.showArchived,
        showCapacity: settings.showCapacity
      },
      compare
    );
    const focusId = this.rows[this.focusedRow]?.id;
    this.rows = result.rows;
    if (focusId !== this.rows[this.focusedRow]?.id) {
      this.focusedRow = this.rows.findIndex(row => row.id === focusId);
    }
    if (this.box || this.drag || this.link) this.cancelGesture();
    const visible = selectablePaths(this.rows);
    const edge = this.inspector.selected;
    if (edge && (!settings.showDependencies || !visible.has(edge.from) || !visible.has(edge.to))) {
      this.deselectDependency();
    }
    for (const path of this.selectedIds) if (!visible.has(path)) this.selectedIds.delete(path);
    this.syncSelection();
    this.includedTasks = result.includedTasks;
    this.dailyLoad = null;
    this.updateDailyTime();
    this.rebuildLoads();
    this.grid.setRows(this.rows);
    this.updateAccessibleRows();
  }

  /**
   * Run the critical path analysis.
   *
   * Recomputed in full on every data change: it is O(V+E), which at these sizes is
   * microseconds, and an incremental version would be a source of subtle staleness
   * for no measurable gain.
   */
  private runSchedule(): void {
    const tasks = new Map(this.tasks.map(t => [t.path, t]));
    const standard = calendarFrom(this.host.settings);
    const result = computeSchedule({
      bars: this.bars,
      edges: this.edges,
      calendar: standard,
      calendarFor: path => calendarOf(tasks.get(path), standard),
      workingDayScheduling: this.host.settings.workingDayScheduling,
      labelFor: path => tasks.get(path)?.title ?? path
    });
    this.schedule = result;
    this.criticalEdgeSet = criticalEdges(this.edges, result.critical);

    this.conflicts = this.host.settings.showViolations
      ? openConflicts(result.violations, tasks)
      : new Map();
  }

  /** Explain a link between tasks on their own calendars. A loop has no earliest date. */
  private explainLink(edge: Edge, labels: ReadonlyMap<string, string>): string | null {
    if (this.cycles.some(cycle => cycle.includes(edge.from) || cycle.includes(edge.to))) return null;
    const end = (path: TaskPath) => {
      const task = this.tasks.find(t => t.path === path);
      const bar = this.bars.get(path);
      return task && bar ? { task, bar, label: labels.get(path) ?? task.title } : null;
    };
    const from = end(edge.from);
    const to = end(edge.to);
    return from && to ? handoff(edge, from, to, this.geometry) : null;
  }

  get capacityResult(): CapacityResult | null {
    return this.capacity;
  }

  /** What the load chart leaves out. Empty until tasks have calendars of their own. */
  get loadNotes(): string {
    return this.capacity ? this.notesFor(this.capacity) : '';
  }

  private notesFor(load: Misfit): string {
    return this.calendars.length ? loadNotes(load, this.filtered) : '';
  }

  private get filtered(): boolean {
    return this.tasks.length < this.unfiltered.length;
  }

  private get excluded(): Set<TaskPath> {
    return automaticExclusions(this.cycles, this.tasks);
  }

  private label(path: TaskPath): string {
    return this.tasks.find((t) => t.path === path)?.title ?? path;
  }

  calendarWarning(): string | null {
    return calendarBanner(this.tasks.filter(task => isShown(task, this.host.settings)));
  }

  dependencyWarning(allowRepair = false) {
    const conflicts = this.conflicts;
    if (!allowRepair || !this.canEdit) return conflictBanner(conflicts);
    return conflictBanner(conflicts, {
      plan: () => planConflictFixes({
        tasks: new Map(this.tasks.map(t => [t.path, t])),
        bars: this.bars,
        adjacency: this.adjacency,
        ...this.geometry,
        workingDayScheduling: this.host.settings.workingDayScheduling,
        excluded: this.excluded
      }),
      apply: changes => {
        // Ignore clicks from a banner replaced by a refresh or filter change.
        if (conflicts === this.conflicts) void this.fixConflicts(changes);
      }
    });
  }

  /** Apply exactly the previewed changes in one undoable operation. */
  private async fixConflicts(patches: readonly ReversiblePatch[]): Promise<void> {
    const writer = this.host.writer;
    if (!writer || this.disposed || !this.canEdit || writer.history.isBusy) return;
    const result = await writer.apply(patches, {
      label: `Reschedule ${patches.length} task${patches.length === 1 ? '' : 's'} to respect dependencies`
    });
    if (result.written > 0 && !this.disposed) {
      new Notice(`TaskNotes Gantt Planner: rescheduled ${result.written} task${result.written === 1 ? '' : 's'}.`);
      this.host.onChanged?.();
    }
  }

  /**
   * Push work off the days a resource cannot absorb.
   *
   * Push-only, and dependency-safe: it keeps the plan as authored and resolves only
   * the overload, restoring dependency order after every levelling round. Like
   * `fixConflicts`, it is offered rather than applied automatically, and goes through
   * the ordinary write gates — safe mode, the confirmation threshold, one undo.
   */
  async levelResources(): Promise<void> {
    const writer = this.host.writer;
    if (!writer) return;

    const settings = this.host.settings;
    const field = settings.resourceField;
    const run = planLevellingRun(this.tasks, this.bars, {
      ...this.geometry,
      workingDayScheduling: settings.workingDayScheduling,
      resourceField: field,
      defaultCapacityMinutes: settings.defaultCapacityMinutesPerDay,
      capacityOverrides: settings.capacityOverrides,
      includeCompleted: false,
      priorityWeight: (task) =>
        this.host.catalog().priorities.find((p) => p.value === task.priority)?.weight ?? 0,
      floatMinutes: (path) => this.schedule?.nodes.get(path)?.totalFloat ?? null,
      maxPushDays: 60,
      adjacency: this.adjacency,
      excluded: this.excluded
    });

    // Levelling against a field nobody fills in silently does nothing: every task
    // lands in the unassigned lane, which is deliberately unlimited. Saying so names
    // the setting that would fix it.
    if (run.lanes === 0) {
      new Notice(
        `TaskNotes Gantt Planner: nothing to level. No visible task has a value for "${field}", ` +
          'so there is no resource to be over capacity. Change the resource field in settings.'
      );
      return;
    }

    const scope = this.calendars.length && this.filtered ? ' Only tasks that match the filters were counted.' : '';
    const left = run.overloadedDays === 0 ? ''
      : ` ${run.overloadedDays} day${run.overloadedDays === 1 ? ' is' : 's are'} still above capacity.` +
        (run.waitingFor.length ? ` First choose a calendar for ${run.waitingFor.map(t => t.title).join(', ')}.` : '');
    if (run.patches.length === 0) {
      new Notice(`TaskNotes Gantt Planner: ${left ? `nothing can move to level the load.${left}` : 'no resource is over capacity.'}${scope}`);
      return;
    }

    const result = await writer.apply(run.patches, {
      label: `Level ${run.patches.length} task${run.patches.length === 1 ? '' : 's'} across ${run.lanes} resource${run.lanes === 1 ? '' : 's'}`
    });
    if (result.written === 0) return;

    new Notice(`TaskNotes Gantt Planner: levelled ${result.written} task${result.written === 1 ? '' : 's'}.${left}${scope}`);
    this.host.onChanged?.();
  }

  /** Whether any resource is over capacity, so a view can offer to level. */
  get overloadedDays(): number {
    let days = 0;
    for (const lane of this.capacity?.resources.values() ?? []) {
      if (!lane.unlimited) days += lane.overloadedDays;
    }
    return days;
  }

  /** The dependency removals that would break every cycle, for preview. */
  proposedCycleBreaks(): CycleBreak[] {
    const cycles = (this.schedule?.cycles ?? []).map((c) => c);
    return planCycleBreaks(cycles, this.edges, this.bars, (path) => this.label(path));
  }

  /**
   * Remove one dependency from each cycle.
   *
   * Deleting a dependency destroys a statement about the work, which no heuristic
   * should do unasked — so this always confirms, whatever the threshold, and names
   * exactly which entry goes.
   */
  async breakCycles(confirm: (label: string, lines: string[]) => Promise<boolean>): Promise<void> {
    const writer = this.host.writer;
    if (!writer) return;

    const breaks = this.proposedCycleBreaks();
    if (breaks.length === 0) {
      new Notice('TaskNotes Gantt Planner: no circular dependencies to break.');
      return;
    }

    const blocked = writer.blockedReason();
    if (blocked !== null) {
      new Notice(`TaskNotes Gantt Planner: ${blocked}`);
      return;
    }

    const links: DependencyLink[] = [];
    for (const { successor, predecessor, uid } of breaks) {
      const edge = this.edges.find(e => e.to === successor && e.from === predecessor && e.uid === uid);
      const link = edge && dependencyLink(edge, this.unfiltered);
      if (!link) {
        new Notice('TaskNotes Gantt Planner: a dependency is missing or ambiguous. Refresh before trying again.');
        return;
      }
      links.push(link);
    }
    const approved = await confirm(
      `Remove ${breaks.length} dependenc${breaks.length === 1 ? 'y' : 'ies'} to break ${
        breaks.length === 1 ? 'a circular chain' : 'circular chains'
      }`,
      breaks.map((b) => b.description)
    );
    if (!approved || this.disposed) return;
    const { written: removed, cancelled } = await writer.removeDependencies(links);
    if (cancelled || this.disposed) return;
    if (removed) {
      new Notice(
        `TaskNotes Gantt Planner: removed ${removed} dependenc${removed === 1 ? 'y' : 'ies'}.`
      );
    }
    // An unverified write may have changed the note. The writer reports any errors.
    this.host.onChanged?.();
  }

  /**
   * Build one histogram per capacity row, from that row's own members.
   *
   * Computed per group rather than globally so the numbers match the rows above them:
   * a task in two projects contributes to both, which is what each project's plan
   * actually needs from it.
   */
  private rebuildLoads(): void {
    const settings = this.host.settings;
    this.loads = new Map();
    if (!settings.showCapacity) {
      this.capacity = null;
      return;
    }

    const shared = {
      calendar: calendarFrom(settings),
      resourceField: settings.resourceField,
      defaultCapacityMinutes: settings.defaultCapacityMinutesPerDay,
      capacityOverrides: settings.capacityOverrides,
      includeCompleted: false
    };

    // A whole-data-set pass, for the coverage banner.
    this.capacity = computeCapacity(this.tasks, this.bars, shared);

    for (const row of this.rows) {
      if (row.kind !== 'capacity' || !row.members) continue;
      const groupKey = row.id.slice('capacity:'.length);
      // The pile nobody owns has no daily limit, here as in the totals above.
      const nobody = settings.groupBy === 'assignee' && groupKey === UNGROUPED;
      const override = settings.capacityOverrides[nobody ? UNASSIGNED : groupKey];
      this.loads.set(row.id, computeDailyLoad(
        row.members, this.bars, shared.calendar, override ?? (nobody ? Infinity : shared.defaultCapacityMinutes)
      ));
    }
  }

  /** Independent of the optional per-group histograms. Never scan tasks on scroll. */
  private updateDailyTime(): void {
    const show = showDailyTime(this.scale) && this.includedTasks.length > 0;
    this.rootEl.toggleClass('tng-show-time', show);
    if (!show) return;
    const settings = this.host.settings;
    this.dailyLoad ??= computeDailyLoad(
      this.includedTasks, this.bars, this.geometry.calendar, settings.defaultCapacityMinutesPerDay
    );
    const end = this.metrics.headerHeight + this.rows.length * this.metrics.rowHeight;
    this.rootEl.style.setProperty('--tng-tasks-end', `${end}px`);
  }

  /** Total float in the task's own working days, for the grid column. */
  floatFor(path: TaskPath): { days: number; hours: string } | null {
    const node = this.schedule?.nodes.get(path);
    if (!node) return null;
    const cal = calendarOf(this.tasks.find(t => t.path === path), this.geometry.calendar);
    return { days: floatDays(cal, node), hours: hoursBeside(cal, node.totalFloat) };
  }

  /** Choose an origin and width that put the whole plan on screen. */
  private fitScaleToData(compact = this.workingHoursOnly): void {
    const bounds = boundsOf(this.bars.values(), compact ? 10 : 3);
    const origin = bounds?.startMs ?? startOfDay(Date.now());
    const oldLeft = msOf(this.scale, this.scrollEl.scrollLeft);
    this.scale = createTimescale(this.includeToday ? Math.min(origin, startOfDay(Date.now())) : origin,
      this.scale.zoom, this.scale.pxPerDay, this.scale.calendars);
    if (compact && this.unsettled) {
      // The missing hours are unknown, so collapsing could hide exactly when that work is open.
      new Notice(`${this.unsettled} ${this.unsettled === 1 ? 'task needs' : 'tasks need'} a calendar before closed hours ` +
        'can be collapsed. Showing the full day.');
    } else if (compact) {
      const end = bounds?.endMs ?? addDays(origin, 1);
      const candidate = workingScale(this.scale, this.includeToday ? Math.max(end, addDays(Date.now(), 1)) : end);
      let first = Infinity;
      let last = -Infinity;
      for (const bar of this.bars.values()) {
        first = Math.min(first, bar.displayStartMs);
        last = Math.max(last, bar.displayEndMs);
      }
      const until = last === first ? last + 1 : last;
      if (candidate && first <= last && xOf(candidate, first) < xOf(candidate, until)) {
        this.scale = candidate;
      } else {
        new Notice(candidate ? 'No working time in this task range. Showing the full day.'
          : 'Working hours cannot be shown for this range. Showing the full day.');
      }
    }
    this.syncHoursButton();
    this.updateSpacer();
    if (this.fitted) {
      this.scrollEl.scrollLeft = Math.max(0, xOf(this.scale, oldLeft));
    } else if (this.scale.zoom === 'hour' && bounds) {
      let first = Infinity;
      for (const bar of this.bars.values()) first = Math.min(first, bar.displayStartMs);
      this.scrollEl.scrollLeft = Math.max(0, xOf(this.scale, first) - 96);
    }
    this.fitted = Boolean(bounds);
  }

  private updateSpacer(): void {
    const bounds = boundsOf(this.bars.values(), this.workingHoursOnly ? 10 : 3);
    const end = bounds?.endMs ?? addDays(Date.now(), 1);
    const width = xOf(this.scale, this.includeToday ? Math.max(end, addDays(Date.now(), 1)) : end);
    this.spacerEl.style.width = `${Math.max(width, this.timelineEl.clientWidth)}px`;
    this.spacerEl.style.height = `${this.rows.length * this.metrics.rowHeight}px`;
  }

  /** Scroll so that today is visible. */
  scrollToToday(): void {
    if (this.workingHoursOnly) this.setWorkingHoursOnly(false);
    this.includeToday = true;
    this.fitScaleToData();
    const x = xOf(this.scale, Date.now());
    this.scrollEl.scrollLeft = Math.max(0, x - this.scrollEl.clientWidth / 3);
    this.requestRender();
  }

  toggleGroup(id: string): void {
    if (this.collapsed.has(id)) this.collapsed.delete(id);
    else this.collapsed.add(id);
    this.rebuildRows();
    this.updateSpacer();
    this.requestRender();
  }

  private rowAt(clientY: number): { row: Row; index: number } | null {
    const rect = this.scrollEl.getBoundingClientRect();
    const y = clientY - rect.top + this.scrollEl.scrollTop;
    if (y < 0) return null;
    const index = Math.floor(y / this.metrics.rowHeight);
    const row = this.rows[index];
    return row ? { row, index } : null;
  }

  private onScroll = (): void => {
    this.clearRoutes();
    this.grid.setScrollTop(this.scrollEl.scrollTop);
    this.requestRender();
  };

  /** A wheel gesture over the grid scrolls the chart, keeping the panes locked. */
  private forwardWheel(event: WheelEvent): void {
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault();
      this.zoomControl.wheel(event.deltaY);
      return;
    }
    event.preventDefault();
    this.scrollEl.scrollTop += event.deltaY;
    this.scrollEl.scrollLeft += event.deltaX;
  }

  private toggleSelection(): void {
    this.cancelGesture();
    this.deselectDependency();
    this.selecting = !this.selecting;
    this.selectedIds.clear();
    this.rootEl.toggleClass('is-selecting', this.selecting);
    this.liveRegion.setAttribute('aria-multiselectable', String(this.selecting));
    this.scrollEl.focus({ preventScroll: true });
    if (this.selecting) {
      // Entering Select should leave the current date range and rows in view.
      const first = Math.floor(this.scrollEl.scrollTop / this.metrics.rowHeight);
      const end = Math.ceil((this.scrollEl.scrollTop + this.scrollEl.clientHeight) / this.metrics.rowHeight);
      if (this.focusedRow < first || this.focusedRow >= end || this.rows[this.focusedRow]?.kind !== 'task') {
        this.focusedRow = this.rows.findIndex((row, i) => i >= first && row.kind === 'task' && !!row.bar);
      }
    }
    this.syncSelection();
  }

  private selectRow(index: number): void {
    this.deselectDependency();
    const row = this.rows[index];
    if (!row || (this.selecting && (row.kind !== 'task' || !row.bar))) return;
    this.focusedRow = index;
    if (!this.selecting) this.selectedIds.clear();
    if (!this.selectedIds.delete(row.id)) this.selectedIds.add(row.id);
    this.scrollEl.focus({ preventScroll: true });
    this.syncSelection();
  }

  private syncSelection(): void {
    this.grid.setSelection(this.selectedIds, this.selecting, this.focusedRow);
    const row = this.rows[this.focusedRow];
    const label = row ? this.describeRow(row) : '';
    const selectionStep = this.zoom === 'hour'
      ? `Timed tasks move by ${this.host.settings.hourStepMinutes} minutes. Date-only tasks move by one day.`
      : 'Tasks move by one day.';
    this.scrollEl.setAttribute('aria-label', this.selecting
      ? `Select tasks. Space toggles a task. Left and right move the selection. ${selectionStep} Escape exits.`
      : 'Gantt chart. Use arrow keys to move between tasks.');
    this.selectionStatus.setText(this.inspector.selected
      ? [`Selected dependency. ${this.inspector.describe(this.inspector.selected)}`,
        this.inspector.reason(this.inspector.selected)].filter(Boolean).join('. ')
      : this.selecting ? `${label}. ${this.selectedIds.size} selected.` : label);
    this.requestRender();
  }

  /** Timeline x coordinate for a pointer event, in chart space. */
  private timelineX(clientX: number): number {
    const rect = this.scrollEl.getBoundingClientRect();
    return clientX - rect.left + this.scrollEl.scrollLeft;
  }

  /** Which row and which part of its bar the pointer is over. */
  private hitTest(
    clientX: number,
    clientY: number
  ): { row: Row; index: number; zone: HitZone | null } | null {
    const hit = this.rowAt(clientY);
    if (!hit) return null;
    const bar = hit.row.bar;
    const y = clientY - this.scrollEl.getBoundingClientRect().top + this.scrollEl.scrollTop;
    const centre = (hit.index + 0.5) * this.metrics.rowHeight;
    const zone = bar && Math.abs(y - centre) <= this.metrics.barHeight / 2 + 1
      ? hitZone(bar, this.scale, this.timelineX(clientX)) : null;
    return { ...hit, zone };
  }

  /**
   * The off-screen marker under the pointer, if any.
   *
   * Only the edge strips respond, so a click in the body of the row still selects the
   * task rather than jumping the viewport.
   */
  private offscreenHit(
    clientX: number,
    clientY: number
  ): { row: Row; side: 'left' | 'right' } | null {
    const hit = this.rowAt(clientY);
    const bar = hit?.row.bar;
    if (!hit || !bar || hit.row.kind === 'capacity') return null;

    const markers = offscreenMarkers(this.scrollEl);
    const side = offscreenSide(bar, this.scale, this.scrollEl.scrollLeft, markers.width);
    if (side === null) return null;

    const x = clientX - this.scrollEl.getBoundingClientRect().left;
    return hitsOffscreenMarker(markers, side, x) ? { row: hit.row, side } : null;
  }

  /** Scroll horizontally until a bar is comfortably in view. */
  private scrollToBar(bar: Bar): void {
    const width = this.scrollEl.clientWidth;
    const barWidth = xOf(this.scale, bar.displayEndMs) - xOf(this.scale, bar.displayStartMs);
    // Centre it when it fits, otherwise show its start with a margin.
    const target =
      barWidth < width * 0.8
        ? xOf(this.scale, bar.displayStartMs) - (width - barWidth) / 2
        : xOf(this.scale, bar.displayStartMs) - width * 0.1;
    this.scrollEl.scrollLeft = Math.max(0, target);
    this.requestRender();
  }

  private get canEdit(): boolean {
    return this.host.writer !== undefined && this.host.writer.blockedReason() === null;
  }

  private get connectorRow(): number {
    if (this.selecting || this.drag || this.inspector.selected || !this.canEdit) return -1;
    return this.hoveredBar >= 0 ? this.hoveredBar : this.focusedRow;
  }

  private get resizeControls() {
    if (this.hoveredBar < 0 || !this.hoveredZone || this.selecting || this.link ||
        this.drag?.mode === 'move' || this.inspector.selected || !this.canEdit) return;
    return { index: this.hoveredBar, zone: this.hoveredZone };
  }

  private dotAt(event: PointerEvent, hit: { row: Row; index: number } | null) {
    if (!hit?.row.bar || hit.row.kind !== 'task' || hit.index !== this.connectorRow) return null;
    const { x, y } = this.chartPoint(event);
    return connectorAt(hit.row.bar, barRect(hit.row.bar, hit.index, this.scale, this.metrics), this.metrics, x, y);
  }

  private onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 || this.pointerId !== null || !event.isPrimary) return;
    this.suppressClick = false;
    // The marker strips take precedence over dragging, so a bar that happens to end
    // under one cannot be grabbed by accident.
    if (this.offscreenHit(event.clientX, event.clientY)) return;
    const hit = this.hitTest(event.clientX, event.clientY);
    const dot = this.dotAt(event, hit);
    this.deselectDependency();
    if (this.selecting) {
      this.scrollEl.focus({ preventScroll: true });
      this.pointerId = event.pointerId;
      this.scrollEl.setPointerCapture(event.pointerId);
      event.preventDefault();
      if (hit?.row.kind === 'task' && hit.zone && this.selectedIds.has(hit.row.id) && this.canEdit) {
        this.focusedRow = hit.index;
        this.drag = {
          paths: new Set(this.selectedIds), mode: 'move', startClientX: event.clientX,
          anchor: hit.row.id, step: this.stepFor(hit.row, 'move'), delta: 0, moved: false
        };
      } else {
        this.box = {
          start: this.chartPoint(event), original: new Set(this.selectedIds),
          additive: event.shiftKey || event.metaKey || event.ctrlKey, moved: false
        };
      }
      return;
    }
    if (!hit || hit.row.kind !== 'task' || !hit.row.bar || (!dot && hit.zone === null)) return;
    if (!this.canEdit) return;

    this.pointerId = event.pointerId;
    this.scrollEl.focus({ preventScroll: true });
    this.scrollEl.setPointerCapture(event.pointerId);

    if (dot || event.shiftKey) {
      this.scrollEl.title = '';
      const rect = barRect(hit.row.bar, hit.index, this.scale, this.metrics);
      const fromEnd = dot ?? (hit.zone === 'start' ? 'start' : 'finish');
      const { x: fromX, y: fromY } = anchorOn(hit.row.bar, rect, fromEnd, this.metrics);
      this.link = {
        graph: linkPreviewGraph(this.unfiltered, this.host.dependencyTasks?.()),
        fromPath: hit.row.id,
        fromEnd,
        fromX,
        fromY,
        toX: fromX,
        toY: fromY,
        targetPath: null,
        targetEnd: 'start',
        valid: false
      };
      event.preventDefault();
      return;
    }

    const mode: DragMode =
      hit.zone === 'start' ? 'resize-start' : hit.zone === 'end' ? 'resize-end' : 'move';
    this.hoveredBar = hit.index;
    this.hoveredZone = hit.zone;
    this.drag = {
      paths: new Set([hit.row.id]),
      mode,
      startClientX: event.clientX,
      anchor: hit.row.id, step: this.stepFor(hit.row, mode), delta: 0,
      moved: false
    };
    this.requestRender();
    event.preventDefault();
  };

  private chartPoint(event: MouseEvent): Point {
    const rect = this.scrollEl.getBoundingClientRect();
    return {
      x: event.clientX - rect.left + this.scrollEl.scrollLeft,
      y: event.clientY - rect.top + this.scrollEl.scrollTop
    };
  }

  private updateBox(event: PointerEvent, box: BoxGesture): void {
    const { scrollLeft, scrollTop, clientWidth, clientHeight } = this.scrollEl;
    const { x, y } = this.chartPoint(event);
    const rect = selectionRect(box.start, {
      x: Math.max(scrollLeft, Math.min(x, scrollLeft + clientWidth)),
      y: Math.max(scrollTop, Math.min(y, scrollTop + clientHeight))
    });
    if (!box.moved && Math.max(rect.width, rect.height) < 4) return;
    box.moved = true;
    this.boxEl.show();
    this.boxEl.setCssStyles({
      left: `${rect.x - this.scrollEl.scrollLeft}px`,
      top: `${rect.y + this.metrics.headerHeight - this.scrollEl.scrollTop}px`,
      width: `${rect.width}px`, height: `${rect.height}px`
    });
    this.selectedIds = tasksInBox(this.rows, this.scale, this.metrics, rect,
      box.additive ? box.original : undefined);
    this.syncSelection();
  }

  private updateLink(event: PointerEvent, link: LinkState): void {
    const { x, y } = this.chartPoint(event);
    link.toX = x;
    link.toY = y;
    const { scrollLeft, scrollTop, clientWidth, clientHeight } = this.scrollEl;
    const inside = x >= scrollLeft && x < scrollLeft + clientWidth && y >= scrollTop && y < scrollTop + clientHeight;
    const hit = inside && !this.offscreenHit(event.clientX, event.clientY)
      ? this.hitTest(event.clientX, event.clientY) : null;
    this.hoveredBar = hit?.row.kind === 'task' ? hit.index : -1;
    this.hoveredZone = null;
    const dot = this.dotAt(event, hit);
    link.targetPath = hit?.row.kind === 'task' && (hit.zone || dot) ? hit.row.id : null;
    link.targetEnd = dot ?? (hit?.zone === 'end' ? 'finish' : 'start');
    link.valid = link.targetPath !== null && this.canEdit &&
      !link.graph.predecessors.get(link.targetPath)?.some(e => e.from === link.fromPath) &&
      !wouldCreateCycle(link.fromPath, link.targetPath, link.graph);
    if (hit?.row.bar && link.targetPath) {
      const rect = barRect(hit.row.bar, hit.index, this.scale, this.metrics);
      const anchor = anchorOn(hit.row.bar, rect, link.targetEnd, this.metrics);
      link.toX = anchor.x;
      link.toY = anchor.y;
    }
    this.inspector.previewLink(link.fromPath, link.targetPath,
      relTypeFor(link.fromEnd, link.targetEnd), link.valid, event);
    this.requestRender();
  }

  private onRulerHover = (event: PointerEvent): void => {
    if (event.target !== this.timelineEl && event.target !== this.canvas) return;
    this.timelineEl.title = timeAt(this.scale, this.timelineX(event.clientX));
  };

  private onPointerMove = (event: PointerEvent): void => {
    if (this.pointerId !== null && event.pointerId !== this.pointerId) return;
    if (this.box) {
      this.updateBox(event, this.box);
      return;
    }
    if (this.drag) {
      const deltaPx = event.clientX - this.drag.startClientX;
      const { anchor, mode, step } = this.drag;
      if (!this.drag.moved && Math.abs(deltaPx) < dragThreshold(this.scale.pxPerDay, step)) return;
      let delta = dragSteps(deltaPx, this.scale.pxPerDay, step);
      if (this.workingHoursOnly) {
        const task = this.tasks.find(t => t.path === anchor);
        const bar = this.bars.get(anchor);
        if (!task || !bar) return;
        const reference = editReference(task, bar, mode, this.workingHoursOnly);
        const elapsed = step === 'day' ? null : elapsedSteps(this.scale, reference, delta, step);
        if (elapsed === null) {
          this.revealForEdit(reference.ms);
          return;
        }
        delta = elapsed;
      }
      if (delta !== this.drag.delta) {
        this.drag.delta = delta;
        this.drag.moved = this.drag.moved || delta !== 0;
        this.previewMove(this.drag);
        this.requestRender();
      }
      return;
    }

    if (this.link) {
      this.updateLink(event, this.link);
      return;
    }

    const marker = this.offscreenHit(event.clientX, event.clientY);
    this.scrollEl.toggleClass('tng-over-marker', Boolean(marker));
    if (marker) {
      this.hoveredBar = -1;
      this.inspector.clear();
      this.scrollEl.style.removeProperty('cursor');
      this.scrollEl.title = `${marker.row.label} — off screen to the ${marker.side}. Click to scroll to it.`;
      if (marker.row.id !== this.hoveredId) {
        this.hoveredId = marker.row.id;
        this.grid.setHovered(marker.row.id);
        this.requestRender();
      }
      return;
    }

    const hit = this.hitTest(event.clientX, event.clientY);
    const dot = this.dotAt(event, hit);
    const bar = hit?.row.kind === 'task' && (hit.zone || dot) ? hit.index : -1;
    const zone = bar >= 0 && !event.shiftKey ? hit?.zone ?? null : null;
    if (bar !== this.hoveredBar || zone !== this.hoveredZone) {
      this.hoveredBar = bar;
      this.hoveredZone = zone;
      this.requestRender();
    }
    const edges = hit?.zone || dot ? [] : this.connectionsAt(event);
    this.inspector.show(edges, event, this.selecting);
    const id = edges.length ? null : hit?.row.id ?? null;
    if (id !== this.hoveredId) {
      this.hoveredId = id;
      this.grid.setHovered(id);
      this.requestRender();
    }
    const cursor = dot ? 'crosshair' : edges.length && !this.selecting
      ? 'pointer' : this.cursorFor(hit, event.shiftKey);
    this.scrollEl.style.cursor = cursor;
    const time = timeAt(this.scale, this.timelineX(event.clientX),
      hit?.row.calendars?.map(entry => entry.calendar));
    this.scrollEl.title = dot ? `Drag from the ${dot} to link another task`
      : cursor === 'ew-resize' && hit ? `Drag to resize the ${hit.zone}\n${this.describeRow(hit.row)}\n${time}`
      : edges.length ? '' : hit ? this.describeRow(hit.row) + '\n' + time : time;
  };

  private cursorFor(
    hit: { row: Row; zone: HitZone | null } | null,
    shift: boolean
  ): string {
    if (this.selecting) {
      return hit?.zone && this.selectedIds.has(hit.row.id) && this.canEdit ? 'grab' : 'crosshair';
    }
    if (!hit) return 'default';
    if (hit.row.kind === 'group') return 'pointer';
    if (hit.zone === null || !this.canEdit) return 'pointer';
    if (shift) return 'crosshair';
    if (hit.zone === 'start' || hit.zone === 'end') return 'ew-resize';
    return 'grab';
  }

  private endGesture(): void {
    const pointer = this.pointerId;
    if (this.link) this.inspector.clear();
    this.pointerId = null;
    if (this.drag) {
      this.grid.previewRows(this.rows);
      this.previewEl.hide();
    }
    this.drag = null;
    this.link = null;
    this.box = null;
    this.boxEl.hide();
    if (pointer !== null && this.scrollEl.hasPointerCapture(pointer)) {
      this.scrollEl.releasePointerCapture(pointer);
    }
    this.requestRender();
  }

  private cancelGesture(): void {
    if (this.pointerId === null) return;
    if (this.box) this.selectedIds = this.box.original;
    this.suppressClick = true;
    this.endGesture();
    this.syncSelection();
  }

  private onPointerCancel = (event: PointerEvent): void => {
    if (this.pointerId === event.pointerId) this.cancelGesture();
  };

  private onPointerUp = (event: PointerEvent): void => {
    if (this.pointerId !== event.pointerId) return;
    const { drag, link, box } = this;
    if (link) this.updateLink(event, link);
    this.endGesture();
    if (box) {
      this.suppressClick = box.moved;
      if (box.moved) {
        this.focusedRow = this.rows.findIndex(row => this.selectedIds.has(row.id));
        this.syncSelection();
      }
      return;
    }

    if (drag) {
      this.suppressClick = drag.moved;
      if (drag.moved && drag.plan) void this.applyMove(drag.plan, drag.mode);
      return;
    }

    if (link) {
      this.suppressClick = true;
      if (link.valid && link.targetPath !== null) void this.commitLink(link);
      this.requestRender();
    }
  };

  private stepFor(row: Row, mode: DragMode): EditStep {
    return row.task ? editStep(row.task, mode, this.zoom === 'hour', this.host.settings.hourStepMinutes) : 'day';
  }

  private moveByKey(paths: ReadonlySet<TaskPath>, mode: DragMode, direction: number): void {
    const focused = this.rows[this.focusedRow];
    const row = focused && paths.has(focused.id) ? focused : this.rows.find(r => paths.has(r.id));
    if (!row) return;
    const plan = this.movePlan(paths, mode, direction, row.id, this.stepFor(row, mode));
    void this.applyMove(plan, mode);
  }

  private revealHiddenMove(plan: MovePlan): boolean {
    const hidden = hiddenEditTime(plan, this.bars, this.scale);
    if (hidden === null) return false;
    this.revealForEdit(hidden);
    return true;
  }

  private revealForEdit(ms: number): void {
    this.setWorkingHoursOnly(false, this.scrollEl.clientWidth / 3, ms);
    new Notice('Showing the full day for this edit. Repeat the move to change the task.');
  }

  private movePlan(
    paths: ReadonlySet<TaskPath>, mode: DragMode, delta: number, anchor?: TaskPath, step: EditStep = 'day'
  ): MovePlan {
    const settings = this.host.settings;
    const focused = this.rows[this.focusedRow]?.id;
    return planMove({
      paths, mode, delta, step,
      anchor: anchor ?? (focused && paths.has(focused) ? focused : paths.values().next().value ?? '')
    }, {
      ...this.geometry, tasks: new Map(this.tasks.map(task => [task.path, task])),
      bars: this.bars, adjacency: this.adjacency, excluded: this.excluded,
      workingHoursOnly: this.workingHoursOnly,
      snapToWorkingDays: settings.snapToWorkingDays,
      workingDayScheduling: settings.workingDayScheduling,
      cascadeDependents: settings.cascadeDependents
    });
  }

  private async commitMove(paths: ReadonlySet<TaskPath>, mode: DragMode, days: number): Promise<void> {
    if (!this.canEdit || this.disposed || !days) return;
    await this.applyMove(this.movePlan(paths, mode, days), mode);
  }

  private async applyMove(plan: MovePlan, mode: DragMode): Promise<void> {
    const writer = this.host.writer;
    if (!writer || this.disposed || !this.canEdit) return;
    if (plan.problem) {
      new Notice(plan.problem);
      return;
    }
    const first = plan.changes[0];
    if (!first || this.revealHiddenMove(plan)) return;
    const target = plan.primaryCount > 1 ? `${plan.primaryCount} tasks` : plan.tasks.get(first.patch.path)?.title;
    const label = mode === 'move' ? `Reschedule ${target}` : `Resize ${target}`;
    const extra = plan.changes.length - plan.primaryCount;
    const result = await writer.apply(plan.changes, {
      confirmTimes: plan.confirmTimes,
      label: extra ? `${label} and ${extra} dependent${extra > 1 ? 's' : ''}` : label
    });
    if (result.written > 0) this.host.onChanged?.();
  }

  private async commitLink(link: LinkState): Promise<void> {
    const writer = this.host.writer;
    if (!writer || link.targetPath === null) return;
    // The bar you drag FROM is the predecessor; the one you drop ON is blocked by it.
    const reltype = relTypeFor(link.fromEnd, link.targetEnd);
    const target = this.tasks.find((task) => task.path === link.targetPath);
    if (!target || target.dependencies.some((dep) =>
      dep.path === link.fromPath || dep.uid === link.fromPath.replace(/\.md$/, ''))) {
      new Notice('TaskNotes Gantt Planner: this dependency already exists or the task is unavailable.');
      return;
    }
    const ok = await writer.addDependency(link.targetPath, link.fromPath, reltype);
    if (ok) this.host.onChanged?.();
  }

  private onPointerLeave = (): void => {
    if (this.hoveredBar >= 0) this.requestRender();
    this.hoveredBar = -1;
    this.inspector.clear();
    this.scrollEl.removeClass('tng-over-marker');
    if (this.hoveredId === null) return;
    this.hoveredId = null;
    this.grid.setHovered(null);
    this.requestRender();
  };

  private clearRoutes(): void {
    this.routes = [];
    if (!this.drag) this.hoveredBar = -1;
    this.inspector.clear();
  }

  private connectionsAt(event: MouseEvent): Edge[] {
    if (!this.host.settings.showDependencies) return [];
    const { x, y } = this.chartPoint(event);
    return edgesAtPoint(this.routes, x, y);
  }

  private deselectDependency(): void {
    if (this.inspector.selected) this.selectionStatus.setText('');
    this.inspector.clear(true);
  }

  private selectDependency(edge: Edge): void {
    if (this.disposed) return;
    const current = this.edges.find(e => sameEdge(e, edge));
    const visible = selectablePaths(this.rows);
    if (!current || !this.host.settings.showDependencies || !visible.has(edge.from) || !visible.has(edge.to)) {
      new Notice('Show the dependency and both tasks on the chart to select this link.');
      return;
    }
    if (this.selecting) this.toggleSelection();
    this.selectedIds.clear();
    this.focusedRow = -1;
    this.inspector.pin(current);
    this.scrollEl.focus({ preventScroll: true });
    this.syncSelection();
  }

  private inspectDependencies(edges: readonly Edge[]): void {
    this.inspector.inspect(this.host.app, edges, {
      open: this.host.onOpenTask,
      select: edge => this.selectDependency(edge),
      edit: this.canEdit ? edge => this.editDependency(edge) : undefined,
      remove: this.canEdit ? edge => { void this.changeDependency(edge); } : undefined
    });
  }

  private editDependency(edge: Edge): void {
    if (!this.canEdit || this.disposed) return;
    this.inspector.edit(this.host.app, edge, (reltype, gap) => {
      void this.changeDependency(edge, reltype, gap);
    });
  }

  private async changeDependency(edge: Edge, type?: RelType, gap?: string): Promise<void> {
    const { writer } = this.host;
    if (this.disposed || !writer || !this.canEdit || writer.history.isBusy) return;
    const link = this.edges.some(e => sameEdge(e, edge)) && dependencyLink(edge, this.unfiltered);
    if (!link) {
      this.deselectDependency();
      new Notice('This dependency changed or has duplicate entries. Check the task note before editing.');
      return;
    }
    const result = type
      ? await writer.updateDependency(link, type, gap)
      : await writer.removeDependencies([link]);
    if (this.disposed || result.cancelled) return;
    this.deselectDependency();
    this.host.onChanged?.();
    if (result.written) new Notice(type ? 'Dependency updated.' : 'Dependency removed. Use Undo to restore it.');
  }

  private dependencyAt(event: MouseEvent): Edge[] {
    if (this.selecting || this.offscreenHit(event.clientX, event.clientY) ||
      this.hitTest(event.clientX, event.clientY)?.zone) return [];
    return this.connectionsAt(event);
  }

  private onContextMenu = (event: MouseEvent): void => {
    const edges = this.dependencyAt(event);
    const edge = edges[0];
    if (edge) {
      event.preventDefault();
      event.stopPropagation();
      this.cancelGesture();
      this.taskMenu?.hide();
      this.deselectDependency();
      if (edges.length > 1) {
        this.inspectDependencies(edges);
        return;
      }
      this.selectDependency(edge);
      const menu = new Menu();
      this.taskMenu = menu;
      menu.onHide(() => { if (this.taskMenu === menu) this.taskMenu = null; });
      menu.addItem(item => item.setTitle(this.inspector.describe(edge)).setIsLabel(true));
      menu.addItem(item => item.setTitle('Show dependency').setIcon('git-branch')
        .onClick(() => this.inspectDependencies([edge])));
      if (this.canEdit) {
        menu.addItem(item => item.setTitle('Edit dependency').setIcon('pencil')
          .onClick(() => this.editDependency(edge)));
        menu.addItem(item => item.setTitle('Remove dependency').setIcon('unlink')
          .onClick(() => this.changeDependency(edge)));
      }
      menu.showAtMouseEvent(event);
      return;
    }
    const hit = this.rowAt(event.clientY);
    if (hit?.row.kind === 'task') this.openTaskMenu(hit.index, event);
  };

  private openTaskMenu(index: number, event?: MouseEvent): void {
    const row = this.rows[index];
    if (row?.kind !== 'task') return;
    event?.preventDefault();
    event?.stopPropagation();
    this.cancelGesture();
    this.deselectDependency();
    this.taskMenu?.hide();
    const menu = new Menu();
    this.taskMenu = menu;
    menu.onHide(() => { if (this.taskMenu === menu) this.taskMenu = null; });
    const paths = this.selecting && this.selectedIds.has(row.id)
      ? new Set(this.selectedIds) : new Set([row.id]);
    const edges = [...(this.adjacency.predecessors.get(row.id) ?? []),
      ...(this.adjacency.successors.get(row.id) ?? [])];
    const currentIndex = () => this.rows.findIndex(r => r.id === row.id);
    menu.addItem(item => item.setTitle('Open task note').setIcon('file-text')
      .onClick(() => this.host.onOpenTask(row.id)));
    const calendar = row.task?.calendar;
    if (calendar) {
      // Tooltips need a pointer. The menu also opens from the keyboard.
      menu.addItem(item => item.setTitle(calendar.problem ? 'Needs a calendar' : calendarLabel(calendar))
        .setIcon(calendar.problem ? 'calendar-x' : 'calendar-clock')
        .setDisabled(!calendar.problem && !calendar.note)
        .onClick(() => {
          if (calendar.problem) new Notice(`${row.label}: ${calendar.problem}`, 10_000);
          else if (calendar.note) this.host.onOpenTask(calendar.note);
        }));
    }
    menu.addItem(item => item.setTitle('Show on timeline').setIcon('locate-fixed')
      .setDisabled(!row.bar).onClick(() => {
        const i = currentIndex();
        const bar = this.rows[i]?.bar;
        if (!bar) return;
        this.focusedRow = i;
        this.ensureRowVisible(i, bar);
        this.scrollToBar(bar);
        this.scrollEl.focus({ preventScroll: true });
        this.syncSelection();
      }));
    menu.addItem(item => item.setTitle(`Show dependencies (${edges.length})`).setIcon('git-branch')
      .setDisabled(!edges.length).onClick(() => this.inspectDependencies(edges)));
    if (this.host.writer && row.bar) {
      menu.addSeparator();
      const selected = this.selecting && this.selectedIds.has(row.id);
      menu.addItem(item => item.setTitle(selected ? 'Remove from selection' : 'Add to selection')
        .setIcon(selected ? 'square-minus' : 'square-plus').onClick(() => {
          if (!this.selecting) this.toggleSelection();
          this.selectRow(currentIndex());
        }));
      const target = paths.size === 1 ? 'task' : `${paths.size} tasks`;
      for (const days of [-1, 1]) {
        menu.addItem(item => item.setTitle(`Move ${target} one day ${days < 0 ? 'earlier' : 'later'}`)
          .setIcon(days < 0 ? 'arrow-left' : 'arrow-right').setDisabled(!this.canEdit)
          .onClick(() => this.commitMove(paths, 'move', days)));
      }
    }
    if (event) menu.showAtMouseEvent(event);
    else {
      const rect = this.scrollEl.getBoundingClientRect();
      menu.showAtPosition({
        x: rect.left, y: rect.top + (index + 0.5) * this.metrics.rowHeight - this.scrollEl.scrollTop
      }, this.scrollEl.ownerDocument);
    }
  }

  private onClick = (event: MouseEvent): void => {
    // The pointer handlers already resolved a drag or link; a synthesized click on
    // top of that would re-select or toggle a group the user never aimed at.
    if (this.suppressClick) {
      this.suppressClick = false;
      return;
    }
    const marker = this.offscreenHit(event.clientX, event.clientY);
    if (marker?.row.bar) {
      this.scrollToBar(marker.row.bar);
      if (!this.selecting) this.selectRow(this.rows.indexOf(marker.row));
      return;
    }

    const edges = this.dependencyAt(event);
    if (edges[0]) {
      if (edges.length === 1) this.selectDependency(edges[0]);
      else {
        this.deselectDependency();
        this.inspectDependencies(edges);
      }
      return;
    }

    this.deselectDependency();
    const hit = this.rowAt(event.clientY);
    if (!hit) {
      if (this.selecting) {
        this.selectedIds.clear();
        this.syncSelection();
      }
      return;
    }
    if (hit.row.kind === 'capacity') return;
    if (hit.row.kind === 'group') {
      this.toggleGroup(hit.row.id);
      return;
    }
    if (!this.selecting && hit.row.bar && insideBreak(hit.row.bar, this.scale) &&
        hitZone(hit.row.bar, this.scale, this.timelineX(event.clientX))) {
      this.setWorkingHoursOnly(false, this.scrollEl.clientWidth / 3, hit.row.bar.displayStartMs);
    }
    this.selectRow(hit.index);
  };

  private onDoubleClick = (event: MouseEvent): void => {
    if (this.selecting) return;
    const edges = this.dependencyAt(event);
    if (edges.length) {
      this.inspectDependencies(edges);
      return;
    }
    const hit = this.rowAt(event.clientY);
    if (hit?.row.kind === 'task') this.host.onOpenTask(hit.row.id);
  };

  private onWheel = (event: WheelEvent): void => {
    // Only hijack the wheel when a modifier is held, so ordinary scrolling still works.
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    this.zoomControl.wheel(event.deltaY, event.clientX);
  };

  private describeRow(row: Row): string {
    if (row.kind === 'capacity') {
      const data = this.loads.get(row.id);
      if (!data) return row.label;
      const hours = (m: number) => `${(m / 60).toFixed(1)}h`;
      const limit = Number.isFinite(data.capacity) ? `capacity ${hours(data.capacity)}/day` : 'no daily limit';
      const over = [...data.days.values()].filter((m) => isOver(m, data.capacity)).length;
      const notes = this.calendars.length ? [
        this.notesFor(data),
        ...(this.host.settings.groupBy === 'assignee' ? []
          : ['Counts this group only. A person’s daily limit covers all their tasks.'])
      ].filter(Boolean).map(note => `\n${note}`).join('') : '';
      return `${row.label} — peak ${hours(data.peakMinutes)}/day, ${limit}${
        over > 0 ? `, over on ${over} day${over === 1 ? '' : 's'}` : ''}${notes}`;
    }
    if (row.kind === 'group') {
      const suffix = row.unresolved ? ' (unresolved project)' : '';
      const calendars = row.calendars && row.calendars.length > 1
        ? `\nCalendars: ${row.calendars.map(entry => entry.name).join(', ')}` : '';
      return `${row.label} — ${row.count ?? 0} tasks${suffix}${calendars}`;
    }
    const bar = row.bar;
    if (!bar) return row.label;
    const fmt = (ms: number) => new Date(ms).toLocaleDateString();
    const kind =
      bar.kind === 'planned'
        ? ''
        : bar.kind === 'milestone'
          ? ' (milestone)'
          : bar.kind === 'invalid'
            ? ` (${bar.problem ?? 'invalid dates'})`
            : ' (inferred)';
    const base = this.zoom === 'hour' && row.task
      ? `${row.label} — ${hourRange(row.task, bar)}${kind}` : bar.kind === 'milestone'
        ? `${row.label} — ${fmt(bar.startMs)}${kind}`
        : `${row.label} — ${fmt(bar.startMs)} to ${fmt(bar.endMs)}${kind}`;

    const extras: string[] = [];
    const calendar = row.task?.calendar;
    if (calendar) extras.push(calendarDetail(calendar));
    const fit = calendar && row.task ? fitDetail(row.task, bar, this.geometry.calendar) : null;
    if (fit) extras.push(fit);
    if (insideBreak(bar, this.scale)) extras.push('Outside working hours. Click the marker to show the full day.');
    if (this.host.settings.showDependencies) {
      const incoming = this.adjacency.predecessors.get(row.id);
      const outgoing = this.adjacency.successors.get(row.id);
      if (incoming?.length) extras.push(`Depends on ${this.inspector.names(incoming, 'from')}`);
      if (outgoing?.length) extras.push(`Blocks ${this.inspector.names(outgoing, 'to')}`);
    }

    // Announced as well as drawn: a screen-reader user gets the same "there is
    // something here you cannot see" cue the marker gives everyone else.
    const side = offscreenSide(bar, this.scale, this.scrollEl.scrollLeft, this.scrollEl.clientWidth);
    if (side !== null) extras.push(`Off screen to the ${side}`);

    const node = this.schedule?.nodes.get(row.id);
    if (node && this.host.settings.showCriticalPath) {
      const float = this.floatFor(row.id);
      const measured = [float?.hours, calendar?.name].filter(Boolean).join(', ');
      extras.push(
        node.critical
          ? 'On the critical path'
          : `Float: ${float?.days.toFixed(1) ?? '?'} days${measured ? ` (${measured})` : ''}`
      );
    }
    const variance = this.variances.get(row.id);
    if (variance) {
      const days = Math.abs(variance.endDays).toFixed(1);
      const measured = calendar ? ` (${calendar.name})` : '';
      extras.push(
        (variance.slipped
          ? `${days} working days later than baseline`
          : variance.endDays < -0.5
            ? `${days} working days ahead of baseline`
            : 'On baseline') + measured
      );
    }

    for (const violation of this.conflicts.get(row.id) ?? []) extras.push(violation.message);

    return extras.length > 0 ? `${base}\n${extras.join('\n')}` : base;
  }

  /**
   * Mirror the visible rows into the DOM for assistive technology.
   *
   * Only the visible slice is mirrored, so the cost stays constant no matter how many
   * tasks the chart holds.
   */
  private updateAccessibleRows(): void {
    const slice = visibleRows(this.rows.length, {
      scrollTop: this.scrollEl.scrollTop,
      height: this.scrollEl.clientHeight,
      rowHeight: this.metrics.rowHeight
    });

    this.liveRegion.empty();
    for (let i = slice.start; i < slice.end; i += 1) {
      const row = this.rows[i];
      if (!row) continue;
      const el = this.liveRegion.createDiv({ cls: 'tng-a11y-row' });
      el.setAttribute('role', 'row');
      el.setAttribute('aria-rowindex', String(i + 1));
      if (row.kind === 'task') el.setAttribute('aria-selected', String(this.selectedIds.has(row.id)));
      el.tabIndex = -1;
      el.setText(this.describeRow(row));
    }
  }

  requestRender(): void {
    if (this.disposed || this.frame !== 0) return;
    this.frame = this.containerEl.win.requestAnimationFrame(() => {
      this.frame = 0;
      this.render();
    });
  }

  /** Keep the preview order fixed even if the change would sort a task into another row. */
  private previewMove(drag: DragState): void {
    const plan = this.movePlan(drag.paths, drag.mode, drag.delta, drag.anchor, drag.step);
    if (this.revealHiddenMove(plan)) return;
    drag.plan = plan;
    const bars = new Map(this.bars);
    for (const [path, bar] of plan.bars) bars.set(path, bar);
    drag.rows = this.rows.map(row => {
      if (row.kind === 'group' && row.bar && row.members) return { ...row, bar: groupBar(row.id, row.members, bars) };
      if (row.kind !== 'task' || !plan.bars.has(row.id)) return row;
      return { ...row, bar: bars.get(row.id), task: plan.tasks.get(row.id) };
    });
    this.grid.previewRows(drag.rows);
    const text = plan.problem ?? plan.changes.map(change => change.description).join('\n');
    this.previewEl.setText(text);
    this.previewEl.toggle(Boolean(text));
  }

  /** Closed time in view, in words. Name the calendar when only some rows are closed. */
  private closedDetails(closures: Closures): string[] {
    const labels = (bands: readonly ClosedBand[]) =>
      bands.filter(band => this.zoom === 'hour' || band.holiday).map(band => band.label);
    const shared = labels(closures.shared);
    if (this.calendars.length < 2) return shared;
    return shared.concat(this.calendars.flatMap(entry => labels(closures.of([entry]))
      .filter(label => !shared.includes(label)).map(label => `${entry.name}: ${label}`)));
  }

  private rowsForRender(): readonly Row[] {
    return this.drag?.rows ?? this.rows;
  }

  private render(): void {
    // Obsidian's reading view detaches a note's sections and re-attaches them within a
    // single frame while it lays the note out. A draw landing in that gap measures a
    // detached element as zero wide and gives up — and because the chart comes back at
    // exactly the size the resize observer last reported, the observer never fires
    // again. The chart stayed blank until something happened to resize it. So a draw
    // that finds the chart detached tries again next frame, a bounded number of times.
    if (!this.timelineEl.isConnected) {
      if (this.detachedRetries < MAX_DETACHED_RETRIES) {
        this.detachedRetries += 1;
        this.requestRender();
      }
      return;
    }
    this.detachedRetries = 0;

    const width = this.timelineEl.clientWidth;
    const height = this.timelineEl.clientHeight;
    // Attached but zero-sized means hidden — an inactive tab, or the editor-mode copy
    // of a code block. The resize observer reports when that changes.
    if (width === 0 || height === 0) return;

    const ctx = prepareCanvas(this.canvas, width, height);
    if (!ctx) return;

    const left = this.scrollEl.scrollLeft;
    const closures = new Closures(this.scale, left, left + width);
    const details = this.closedDetails(closures);
    const now = Date.now();
    if (this.scale.axis?.closedAt(now)) details.unshift('Current time is in closed hours. Use Today to reveal it.');
    this.scrollEl.setAttribute('aria-description', details.join('. '));
    this.routes = renderChart(ctx, {
      closures,
      rows: this.rowsForRender(),
      edges: this.edges,
      scale: this.scale,
      palette: readPalette(this.containerEl),
      metrics: this.metrics,
      statuses: this.host.catalog().statuses,
      markers: offscreenMarkers(this.scrollEl),
      viewport: {
        scrollTop: this.scrollEl.scrollTop,
        height: Math.max(0, height - this.metrics.headerHeight),
        rowHeight: this.metrics.rowHeight
      },
      scrollLeft: this.scrollEl.scrollLeft,
      width,
      height,
      todayMs: now,
      hoveredId: this.hoveredId,
      connectorRow: this.connectorRow,
      resize: this.resizeControls,
      selectedIds: this.selectedIds,
      inspectedEdges: this.inspector.active,
      showDependencies: this.host.settings.showDependencies,
      showArrowheads: this.host.settings.showArrowheads,
      critical: this.host.settings.showCriticalPath
        ? (this.schedule?.critical ?? new Set())
        : new Set(),
      criticalEdges: this.host.settings.showCriticalPath ? this.criticalEdgeSet : new Set(),
      violations: this.conflicts,
      loads: this.loads,
      baselines: this.host.settings.showBaseline ? this.baselines : new Map(),
      linkLine: this.link
        ? {
            fromX: this.link.fromX,
            fromY: this.link.fromY,
            toX: this.link.toX,
            toY: this.link.toY,
            valid: this.link.valid
          }
        : null
    });

    if (this.dailyLoad && showDailyTime(this.scale)) {
      this.footer.render(this.dailyLoad, this.scale, this.scrollEl.scrollLeft, width, this.timelineEl.offsetLeft,
        this.notesFor(this.dailyLoad));
    }
    this.grid.render();
    this.updateAccessibleRows();
  }

  /** Screen rectangle of a bar, for the interaction layer added in Phase 2. */
  rectFor(path: TaskPath): { x: number; width: number; y: number; height: number } | null {
    const index = this.rows.findIndex((r) => r.id === path);
    const bar = this.rows[index]?.bar;
    if (index < 0 || !bar) return null;
    return barRect(bar, index, this.scale, this.metrics);
  }

  dispose(): void {
    this.disposed = true;
    this.zoomControl.dispose();
    this.hoursButton?.remove();
    this.clock.dispose();
    this.timelineEl.removeEventListener('pointermove', this.onRulerHover);
    this.historyControls?.dispose();
    this.taskMenu?.hide();
    this.cancelGesture();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    if (this.frame !== 0) this.containerEl.win.cancelAnimationFrame(this.frame);
    this.scrollEl.removeEventListener('scroll', this.onScroll);
    this.scrollEl.removeEventListener('pointerdown', this.onPointerDown);
    this.scrollEl.removeEventListener('pointermove', this.onPointerMove);
    this.scrollEl.removeEventListener('pointerup', this.onPointerUp);
    this.scrollEl.removeEventListener('pointercancel', this.onPointerCancel);
    this.scrollEl.removeEventListener('lostpointercapture', this.onPointerCancel);
    this.scrollEl.removeEventListener('pointerleave', this.onPointerLeave);
    this.scrollEl.removeEventListener('dblclick', this.onDoubleClick);
    this.scrollEl.removeEventListener('click', this.onClick);
    this.scrollEl.removeEventListener('contextmenu', this.onContextMenu);
    this.scrollEl.removeEventListener('wheel', this.onWheel);
    this.scrollEl.removeEventListener('keydown', this.onKeyDown);
    this.scrollEl.removeEventListener('touchstart', this.onTouchStart);
    this.scrollEl.removeEventListener('touchmove', this.onTouchMove);
    this.scrollEl.removeEventListener('touchend', this.onTouchEnd);
    this.scrollEl.removeEventListener('touchcancel', this.onTouchEnd);
    this.grid.dispose();
    this.rootEl.remove();
  }
}
