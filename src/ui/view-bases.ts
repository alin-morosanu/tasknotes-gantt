import { BasesView, type BasesViewRegistration, type QueryController } from 'obsidian';
import type TaskNotesGanttPlugin from '../main';
import { GanttController } from './controller';
import { tasksFromEntries } from '../data/adapter-bases';
import { buildBanner } from './toolbar';
import { TFile } from 'obsidian';
import { calendarFrom, type GanttSettings } from '../settings/defaults';
import { ZOOM_LEVELS, type ZoomLevel } from '../render/timescale';
import { resourceGroupLabel } from '../model/filter';
import type { GanttTask } from '../types';

export const GANTT_BASES_VIEW_TYPE = 'tasknotesGanttChart';

/** Everything Bases can change on a chart. JSON leaves out sets, maps and a note's calendar. */
function snapshot(settings: GanttSettings, tasks: readonly GanttTask[]): string {
  return JSON.stringify([settings, calendarFrom(settings), tasks], (_key, value: unknown) =>
    value instanceof Set || value instanceof Map ? [...value] as unknown[] : value);
}

/**
 * The Gantt as a Bases view type.
 *
 * TaskNotes 4.x renders its own Task List, Kanban and Calendar this way, so registering
 * here puts the chart in the same view switcher and lets an existing `.base` file be
 * viewed as a Gantt with no new configuration at all.
 */
export class GanttBasesView extends BasesView {
  type = GANTT_BASES_VIEW_TYPE;

  private controller: GanttController | null = null;
  private bannersEl: HTMLElement;
  private chartEl: HTMLElement;

  /**
   * This view's own settings, seeded from the plugin defaults.
   *
   * Kept separate rather than mutating `plugin.settings`: several Gantts can be open
   * at once, each with different per-view options stored in its own `.base` file, and
   * writing through to the shared object would make the last one rendered silently
   * reconfigure all the others.
   */
  private viewSettings: GanttSettings;
  private shownTasks: GanttTask[] = [];

  constructor(
    controller: QueryController,
    private containerEl: HTMLElement,
    private plugin: TaskNotesGanttPlugin
  ) {
    super(controller);
    this.viewSettings = { ...plugin.settings };
    this.containerEl.empty();
    this.containerEl.addClass('tng-view', 'tng-view-bases');
    this.bannersEl = this.containerEl.createDiv({ cls: 'tng-banners' });
    this.chartEl = this.containerEl.createDiv({ cls: 'tng-chart-host' });
  }

  private configuredZoom(): ZoomLevel {
    const zoom = this.option<ZoomLevel>('zoom', this.plugin.settings.zoom);
    return ZOOM_LEVELS.includes(zoom) ? zoom : this.plugin.settings.zoom;
  }

  private active = false;

  onload(): void {
    this.active = true;
    const refresh = () => {
      if (this.config && this.data) this.redraw();
    };
    refresh();
    // Bases only calls when its own data changes, not when a setting or TaskNotes does.
    this.register(this.plugin.onSettingsChange(refresh));
  }

  // Bases supplies the view's options with the first query result. Mounting the
  // wheel listener earlier can apply the vault default to the user's first zoom.
  private mount(): void {
    this.viewSettings.zoom = this.configuredZoom();
    this.controller = new GanttController(
      {
        app: this.app,
        settings: this.viewSettings,
        catalog: () => this.plugin.bridge.catalog,
        onOpenTask: (path) => void this.openTask(path),
        writer: this.plugin.writer,
        dependencyTasks: () => this.plugin.readTasks(),
        onChanged: () => this.redraw(),
        onZoom: zoom => this.config?.set('zoom', zoom)
      },
      this.chartEl
    );
    const controls = this.bannersEl.createDiv({ cls: 'tng-toolbar' });
    this.controller.mountHistory(controls);
    this.controller.mountHours(controls);
  }

  onunload(): void {
    this.active = false;
    this.controller?.dispose();
    this.controller = null;
  }

  private async openTask(path: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file instanceof TFile) await this.app.workspace.getLeaf('tab').openFile(file);
  }

  /**
   * Read a per-view option, falling back to the plugin-wide setting.
   *
   * Bases stores these in the `.base` file, so a user can have a Gantt of one project
   * grouped by assignee and another grouped by status without either overriding their
   * global preference.
   */
  private option<T>(key: string, fallback: T): T {
    const value = this.config?.get(key);
    return value === undefined || value === null ? fallback : (value as T);
  }

  /**
   * Bases calls this when its data changes, and also when its file becomes the active one.
   * After using a note, the press that starts a drag does that, and a redraw cancels the
   * drag. So during one, only redraw for something new. A drop must not use outdated dates.
   */
  onDataUpdated(): void {
    if (this.controller?.isGesturing &&
      snapshot(this.readSettings(), this.readTasks()) === snapshot(this.viewSettings, this.shownTasks)) return;
    this.redraw();
  }

  private redraw(): void {
    if (!this.active) return;
    if (!this.controller) this.mount();
    const controller = this.controller;
    if (!controller) return;

    Object.assign(this.viewSettings, this.readSettings());
    controller.refresh();

    this.shownTasks = this.readTasks();
    controller.setTasks(this.shownTasks);
    this.renderBanners(this.shownTasks.length);
  }

  /** The plugin defaults, with the options of this view on top. */
  private readSettings(): GanttSettings {
    const defaults = this.plugin.settings;
    // Bases reserves groupBy for a structured value. Older charts used a string.
    const legacyGroup = this.config?.get('groupBy');
    return {
      ...defaults,
      groupBy: this.option('ganttGroupBy',
        typeof legacyGroup === 'string' ? legacyGroup as GanttSettings['groupBy'] : defaults.groupBy),
      sortKey: this.option('sortKey', defaults.sortKey),
      // Inherited options follow the plugin, but this view's zoom is not replaced mid-gesture.
      zoom: this.controller?.zoomControl.pending ? this.viewSettings.zoom : this.configuredZoom(),
      showDependencies: this.option('showDependencies', defaults.showDependencies),
      showArrowheads: this.option('showArrowheads', defaults.showArrowheads)
    };
  }

  private readTasks(): GanttTask[] {
    return tasksFromEntries(this.data?.data ?? [], {
      calendars: this.plugin.calendars,
      catalog: this.plugin.bridge.catalog,
      resolveLink: this.plugin.bridge.resolveLink,
      getFrontmatter: (path) => {
        const file = this.app.vault.getAbstractFileByPath(path);
        if (!(file instanceof TFile)) return null;
        return this.app.metadataCache.getFileCache(file)?.frontmatter ?? null;
      },
      getChecklist: (path) => {
        const file = this.app.vault.getAbstractFileByPath(path);
        if (!(file instanceof TFile)) return undefined;
        return this.plugin.checklistFor(file);
      }
    });
  }

  private renderBanners(taskCount: number): void {
    for (const el of Array.from(this.bannersEl.querySelectorAll('.tng-banner'))) el.remove();

    const status = this.plugin.bridge.status;
    if (status.mode !== 'api') buildBanner(this.bannersEl, status.reason, 'warn');

    const blocked = this.plugin.writer.blockedReason();
    if (blocked !== null && (status.mode === 'api' || this.plugin.calendarProblem)) buildBanner(this.bannersEl, blocked, 'warn');

    const capacity = this.controller?.capacityResult ?? null;
    if (capacity && capacity.unestimatedTotal > 0) {
      buildBanner(
        this.bannersEl,
        `Load chart: ${capacity.unestimatedTotal} of ${capacity.consideredTasks} tasks have no time estimate and contribute nothing to it.`,
        'warn'
      );
    }
    const notes = this.controller?.loadNotes;
    if (notes) {
      const misfit = !!capacity && (capacity.unallocatedMinutes > 0 || capacity.excessMinutes > 0);
      buildBanner(this.bannersEl, `Load chart: ${notes}`, misfit ? 'warn' : 'info');
    }

    const unsettled = this.controller?.calendarWarning();
    if (unsettled) buildBanner(this.bannersEl, unsettled, 'warn');

    const warning = this.controller?.dependencyWarning();
    if (warning) buildBanner(this.bannersEl, warning.message, 'warn');

    const cycles = this.controller?.cycleReport ?? [];
    if (cycles.length > 0) {
      buildBanner(
        this.bannersEl,
        `${cycles.length} circular dependency chain${cycles.length === 1 ? '' : 's'} excluded from scheduling.`,
        'error'
      );
    }

    if (taskCount === 0) {
      buildBanner(
        this.bannersEl,
        'This Base returned no tasks. Check its filters, or that the notes carry the TaskNotes task tag.',
        'warn'
      );
    }
  }
}

/**
 * Option schema shown in the Bases view-options menu.
 *
 * A factory, so the resource grouping can be labelled after the property the user has
 * actually chosen each time the menu opens.
 */
export function ganttViewOptions(resourceField: () => string) {
  type Options = ReturnType<NonNullable<BasesViewRegistration['options']>>;
  return (): Options => [
    {
      displayName: 'Gantt',
      type: 'group',
      items: [
        {
          key: 'ganttGroupBy',
          displayName: 'Group by',
          type: 'dropdown',
          default: 'project',
          options: {
            project: 'Project',
            status: 'Status',
            priority: 'Priority',
            context: 'Context',
            assignee: resourceGroupLabel(resourceField()),
            none: 'No grouping'
          }
        },
        {
          key: 'sortKey',
          displayName: 'Sort tasks by',
          type: 'dropdown',
          default: 'start',
          options: {
            manual: 'Manual order',
            start: 'Start date',
            due: 'Due date',
            title: 'Title',
            priority: 'Priority',
            status: 'Status'
          }
        },
        {
          key: 'zoom',
          displayName: 'Timescale',
          type: 'dropdown',
          default: 'week',
          options: { hour: 'Hour', day: 'Day', week: 'Week', month: 'Month', quarter: 'Quarter' }
        },
        {
          key: 'showDependencies',
          displayName: 'Show dependency lines',
          type: 'toggle',
          default: true
        },
        {
          key: 'showArrowheads',
          displayName: 'Show arrowheads',
          type: 'toggle',
          default: true
        }
      ]
    }
  ];
}
