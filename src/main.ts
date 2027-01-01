import { Notice, Plugin, TFile, WorkspaceLeaf } from 'obsidian';
import { TaskNotesBridge } from './bridge/tasknotes';
import { VaultAdapter, countChecklist } from './data/adapter-vault';
import { saveTextExport } from './export';
import { buildDiagnosticsReport } from './diagnostics';
import { DEFAULT_SETTINGS, mergeSettings, type GanttSettings } from './settings/defaults';
import { GANTT_VIEW_TYPE, GanttStandaloneView } from './ui/view-standalone';
import { GanttEmbed } from './ui/view-embed';
import { GANTT_BASES_VIEW_TYPE, GanttBasesView, ganttViewOptions } from './ui/view-bases';
import type { GanttTask } from './types';
import { GanttWriter } from './bridge/writer';
import type { HistoryAction } from './bridge/history';
import { TaskNotesEvents } from './bridge/events';
import { confirmChanges } from './ui/confirm-modal';
import { GanttSettingTab } from './settings/settings-tab';
import { BaselineWriter } from './bridge/frontmatter';
import { planBaseline, planClearBaseline, summariseSlippage } from './model/baseline';
import { computeBars } from './model/geometry';
import { calendarOf, type WorkingCalendar } from './model/calendar';
import { calendarFrom, localCalendarFrom, NOTE_CALENDAR } from './settings/defaults';
import { readCalendarNote, type CalendarNote } from './data/calendar-note';
import { renameCalendarPaths, TaskCalendars } from './data/task-calendars';
import releases from '../CHANGELOG.md';
import { updateNotes, type Release } from './model/changelog';
import { ChangelogModal } from './ui/changelog';

const REPORT_PATH = 'TaskNotes Gantt Planner report.md';

/** Obsidian's Bases plugin may not be loaded when we are; retry rather than give up. */
const BASES_RETRY_MS = 2000;
const BASES_MAX_ATTEMPTS = 15;

/** How often to look whether TaskNotes was reloaded. */
const TASKNOTES_CHECK_MS = 1000;

export default class TaskNotesGanttPlugin extends Plugin {
  bridge!: TaskNotesBridge;
  vaultAdapter!: VaultAdapter;
  writer!: GanttWriter;
  baselineWriter!: BaselineWriter;
  settings: GanttSettings = { ...DEFAULT_SETTINGS };

  calendarProblem: string | null = null;
  readonly calendars = new TaskCalendars({
    settings: () => this.settings,
    paths: () => this.app.vault.getMarkdownFiles().map(file => file.path),
    read: path => this.previewCalendar(path)
  });
  private unloaded = false;
  private events: TaskNotesEvents | null = null;
  private changelog?: ChangelogModal;
  private settingsListeners = new Set<() => void>();

  /**
   * Resolves once the bridge has connected and the catalog is loaded.
   *
   * Connecting cannot block `onload`, but reading a half-initialized catalog would
   * silently produce a chart built on TaskNotes' shipped defaults instead of the
   * user's real statuses — so every entry point awaits this rather than assuming.
   */
  private ready: Promise<void> = Promise.resolve();

  async onload(): Promise<void> {
    const stored: unknown = await this.loadData();
    this.settings = mergeSettings(stored);

    if (this.unloaded) return;
    this.bridge = new TaskNotesBridge(this.app, this.manifest.version);
    this.vaultAdapter = new VaultAdapter(this.app, this.bridge.catalog, this.bridge.resolveLink, this.calendars);
    this.syncCalendar();
    this.writer = new GanttWriter({
      bridge: this.bridge,
      isSafeMode: () => this.settings.safeMode,
      calendarProblem: () => this.calendarProblem,
      dateOptions: path => ({ calendar: this.calendarFor(path), dueDateInclusive: this.settings.dueDateInclusive }),
      confirmThreshold: () => this.settings.confirmThreshold,
      confirm: (label, descriptions) => confirmChanges(this.app, label, descriptions)
    });

    this.baselineWriter = new BaselineWriter({
      app: this.app,
      blockedReason: () => this.writer.blockedReason(),
      catalog: () => this.bridge.baselineCatalog,
      confirmThreshold: () => this.settings.confirmThreshold,
      confirm: (label, descriptions) => confirmChanges(this.app, label, descriptions)
    }, this.writer.history);

    this.addSettingTab(new GanttSettingTab(this.app, this));

    this.registerView(GANTT_VIEW_TYPE, (leaf) => new GanttStandaloneView(leaf, this));

    // A chart inside a note. Awaits the same `ready` every other entry point does, or
    // a block rendered during startup would draw against TaskNotes' shipped defaults
    // instead of the user's real statuses.
    this.registerMarkdownCodeBlockProcessor('tngantt', async (source, el, ctx) => {
      await this.ready;
      if (this.unloaded) return;
      ctx.addChild(new GanttEmbed(el, this, source));
    });

    this.addRibbonIcon('chart-gantt', 'Open Gantt', () => void this.activateView());

    this.addCommand({
      id: 'open-gantt-view',
      name: 'Open chart',
      callback: () => void this.activateView()
    });

    this.addCommand({
      id: 'show-changelog',
      name: 'Show changelog',
      callback: () => this.showChangelog()
    });

    this.addCommand({
      id: 'export-chart',
      name: 'Export chart',
      checkCallback: (checking) => {
        const view = this.activeGanttView();
        if (!view) return false;
        if (!checking) void view.exportChart();
        return true;
      }
    });

    this.addCommand({
      id: 'set-baseline',
      name: 'Set baseline for all tasks',
      callback: () => void this.setBaseline()
    });

    this.addCommand({
      id: 'clear-baseline',
      name: 'Clear baseline from all tasks',
      callback: () => void this.clearBaseline()
    });

    this.addCommand({
      id: 'undo-last-change',
      name: 'Undo last change',
      callback: () => void this.replayChange('undo')
    });

    this.addCommand({
      id: 'redo-last-change',
      name: 'Redo last change',
      callback: () => void this.replayChange('redo')
    });

    this.addCommand({
      id: 'toggle-safe-mode',
      name: 'Toggle safe mode (read-only)',
      callback: () => void this.toggleSafeMode()
    });

    this.addCommand({
      id: 'write-data-report',
      name: 'Write data report',
      callback: () => void this.writeReport()
    });

    this.ready = new Promise<void>((resolve) => {
      this.register(resolve);
      this.app.workspace.onLayoutReady(() => {
        if (this.unloaded) return;
        const connect = (first: boolean) => void this.connect(first).catch(() => {
          if (!this.unloaded) new Notice('TaskNotes Gantt Planner: could not connect to TaskNotes.');
        }).finally(resolve);
        connect(true);
        // Obsidian does not tell one plugin that another was updated or switched on again,
        // and the old connection is dead by then. Comparing one object is cheap enough to repeat.
        this.registerInterval(window.setInterval(() => {
          if (this.bridge.isOutdated) connect(false);
        }, TASKNOTES_CHECK_MS));
        this.showUpdateNotes(stored);
      });
    });

    this.registerBasesViewWithRetry();
    this.registerVaultListeners();
  }

  /** Record updates locally even when automatic display is disabled. No
   * settings rewrite on startup and no synced version changes across devices. */
  private showUpdateNotes(stored: unknown): void {
    const key = `${this.manifest.id}:last-version`;
    let notes: readonly Release[] | null;
    try {
      notes = updateNotes(releases, this.manifest.version, this.app.loadLocalStorage(key), stored);
      if (!notes) return;
      this.app.saveLocalStorage(key, this.manifest.version);
    } catch {
      // Without a durable marker, leave the changelog available on demand.
      return;
    }
    if (notes.length && this.settings.showChangelogOnUpdate) this.showChangelog(notes);
  }

  showChangelog(updates?: readonly Release[]): void {
    if (this.unloaded) return;
    this.changelog?.close();
    this.changelog = new ChangelogModal(this.app, updates ?? releases, () => {
      this.changelog = undefined;
    }, updates ? this : undefined);
    this.changelog.open();
  }

  /** Await bridge readiness. Views call this before their first read. */
  whenReady(): Promise<void> {
    return this.ready;
  }

  private async connect(first: boolean): Promise<void> {
    const status = await this.bridge.connect();
    if (this.unloaded) return;
    this.vaultAdapter.setCatalog(this.bridge.catalog);
    this.syncCalendar();
    // After startup the charts say it themselves. An update passes through here while
    // TaskNotes is off, and a notice then would report a problem that is about to end.
    if (first && status.mode !== 'api') new Notice(`TaskNotes Gantt Planner: ${status.reason}`, 8000);

    // Listen for changes made anywhere else in Obsidian. The writer filters out the
    // echo of our own writes, so a drag does not re-render on top of itself.
    this.events?.stop();
    this.events = new TaskNotesEvents(this.bridge, this.writer, () => this.refreshViews());
    this.events.start();

    this.refreshAllViews();
  }

  /** The Gantt view the user is looking at, if any. */
  private activeGanttView(): GanttStandaloneView | null {
    const active = this.app.workspace.getActiveViewOfType(GanttStandaloneView);
    if (active) return active;
    const leaf = this.app.workspace.getLeavesOfType(GANTT_VIEW_TYPE)[0];
    return leaf?.view instanceof GanttStandaloneView ? leaf.view : null;
  }

  /** The fields this plugin owns for baselines. */
  private get baselineFields(): { start: string; end: string } {
    return { start: this.settings.baselineStartField, end: this.settings.baselineEndField };
  }

  /**
   * Snapshot every task's current dates as its baseline.
   *
   * Explicit and never automatic: a baseline is a claim about what was agreed, and
   * silently re-taking one on every edit would destroy the thing it exists to measure.
   */
  private async setBaseline(): Promise<void> {
    await this.ready;
    if (this.unloaded) return;
    const current = this.readTasks().filter((t) => !t.archived);
    // A baseline can record dates the calendar worked out. Leave a task alone until its
    // calendar is settled, so a fallback never becomes what was agreed.
    const tasks = current.filter((t) => !t.calendar?.problem);
    if (tasks.length < current.length) {
      new Notice(`TaskNotes Gantt Planner: no baseline for ${current.length - tasks.length} tasks that need a calendar.`);
    }
    const bars = computeBars(tasks, {
      calendar: calendarFrom(this.settings),
      dueDateInclusive: this.settings.dueDateInclusive,
      defaultDurationMinutes: this.settings.defaultDurationMinutes,
      todayMs: Date.now()
    });

    const patches = tasks
      .map((task) => {
        const bar = bars.get(task.path);
        return bar ? planBaseline(task, bar, this.baselineFields) : null;
      })
      .filter((p): p is NonNullable<typeof p> => p !== null);

    const result = await this.baselineWriter.apply(
      patches,
      this.baselineFields,
      `Set baseline for ${patches.length} tasks`
    );
    if (result.written > 0) {
      new Notice(`TaskNotes Gantt Planner: baseline set for ${result.written} tasks.`);
      this.refreshViews();
    }
  }

  private async clearBaseline(): Promise<void> {
    await this.ready;
    if (this.unloaded) return;
    const patches = this.readTasks()
      .map((task) => planClearBaseline(task, this.baselineFields))
      .filter((p): p is NonNullable<typeof p> => p !== null);

    if (patches.length === 0) {
      new Notice('TaskNotes Gantt Planner: no task has a baseline.');
      return;
    }

    const result = await this.baselineWriter.apply(
      patches,
      this.baselineFields,
      `Clear baseline from ${patches.length} tasks`
    );
    if (result.written > 0) {
      new Notice(`TaskNotes Gantt Planner: baseline cleared from ${result.written} tasks.`);
      this.refreshViews();
    }
  }

  private async replayChange(action: HistoryAction): Promise<void> {
    if (!(action === 'undo' ? this.writer.canUndo : this.writer.canRedo)) {
      new Notice(`TaskNotes Gantt Planner: nothing to ${action}.`);
      return;
    }
    const result = await this.writer[action]();
    if (result.written > 0) this.refreshViews();
  }

  private async toggleSafeMode(): Promise<void> {
    this.settings.safeMode = !this.settings.safeMode;
    await this.saveSettings();
    new Notice(
      this.settings.safeMode
        ? 'TaskNotes Gantt Planner: safe mode ON — the chart is read-only.'
        : 'TaskNotes Gantt Planner: safe mode OFF — dragging will edit your notes.'
    );
    this.refreshViews();
  }

  /**
   * Register the Bases view type, retrying while the core Bases plugin loads.
   *
   * `registerBasesView` returns false when Bases is not ready yet, and TaskNotes solves
   * the same race the same way. Giving up silently would leave the user with a view
   * type that never appears in the switcher.
   */
  private registerBasesViewWithRetry(attempt = 0): void {
    if (this.unloaded) return;
    const registered = this.registerBasesView(GANTT_BASES_VIEW_TYPE, {
      name: 'Gantt',
      icon: 'chart-gantt',
      factory: (controller, containerEl) => new GanttBasesView(controller, containerEl, this),
      options: ganttViewOptions(() => this.settings.resourceField)
    });

    if (registered || attempt >= BASES_MAX_ATTEMPTS) return;
    const timer = window.setTimeout(() => this.registerBasesViewWithRetry(attempt + 1), BASES_RETRY_MS);
    this.register(() => window.clearTimeout(timer));
  }

  previewCalendar(path: string): CalendarNote {
    return readCalendarNote(path, this.bridge.catalog.identification, localCalendarFrom(this.settings), name => {
      const file = this.app.vault.getFileByPath(name);
      if (!file || file.path !== name) return null;
      return this.app.metadataCache.getFileCache(file)?.frontmatter ?? {};
    });
  }

  /** An all-day date starts and ends with the task's own working day. */
  private calendarFor(path: string): WorkingCalendar {
    const file = this.settings.taskCalendars ? this.app.vault.getFileByPath(path) : null;
    return calendarOf((file && this.vaultAdapter.readTask(file)) ?? undefined, calendarFrom(this.settings));
  }

  private syncCalendar(): void {
    this.calendars.clear();
    this.calendarProblem = null;
    this.settings[NOTE_CALENDAR] = undefined;
    if (this.settings.calendarSource !== 'note') return;
    try {
      this.settings[NOTE_CALENDAR] = this.previewCalendar(this.settings.calendarNote).calendar;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.calendarProblem = `${reason} Showing local settings read-only until the calendar is fixed.`;
    }
  }

  /** Only look up a calendar again when it changes. Keep assignments across renames. */
  private registerVaultListeners(): void {
    const onChange = (file: { path: string }) => {
      if (this.settings.calendarSource === 'note' && file.path === this.settings.calendarNote) this.syncCalendar();
      else this.calendars.forget(file.path);
      this.refreshViews();
    };
    // A folder can take several calendars with it, so drop everything that was cached.
    const onMove = (file: { path: string }) => {
      this.calendars.clear();
      onChange(file);
    };
    this.registerEvent(this.app.metadataCache.on('changed', onChange));
    this.registerEvent(this.app.vault.on('delete', onMove));
    this.registerEvent(this.app.metadataCache.on('resolved', () => {
      let recovered = this.calendars.recover();
      if (this.calendarProblem) {
        this.syncCalendar();
        recovered ||= !this.calendarProblem;
      }
      if (recovered) this.refreshAllViews();
    }));
    this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
      if (renameCalendarPaths(this.settings, oldPath, file.path)) {
        // The metadata cache still has the old key during a rename event. Temporarily
        // block writes, then resolve again after Obsidian finishes moving the cache.
        void this.saveSettings().catch(() => {
          new Notice('Could not save the new calendar path. Check the working calendar settings.');
        }).finally(() => {
          if (!this.unloaded) {
            this.syncCalendar();
            this.refreshAllViews();
          }
        });
        return;
      }
      onMove(file);
    }));
  }

  private refreshViews(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(GANTT_VIEW_TYPE)) {
      const view = leaf.view;
      if (view instanceof GanttStandaloneView) void view.reload();
    }
    // A Bases view redraws from its own query; nudging Bases re-runs it, which also
    // picks up whatever we just wrote.
    this.app.workspace.trigger('bases:refresh-views');
  }

  /** Public entry point for the settings tab. */
  refreshAllViews(): void {
    this.refreshViews();
    for (const refresh of this.settingsListeners) refresh();
  }

  onSettingsChange(refresh: () => void): () => void {
    this.settingsListeners.add(refresh);
    return () => this.settingsListeners.delete(refresh);
  }

  /** Read every task in the vault, normalized. */
  readTasks(): GanttTask[] {
    return this.vaultAdapter.readAll();
  }

  /** Body checkbox counts for a file, used as the progress signal. */
  checklistFor(file: TFile): { done: number; total: number } {
    return countChecklist(this.app.metadataCache.getFileCache(file));
  }

  async saveSettings(): Promise<void> {
    this.syncCalendar();
    await this.saveData(this.settings);
  }

  private async activateView(): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(GANTT_VIEW_TYPE);
    const leaf: WorkspaceLeaf | null =
      existing[0] ?? this.app.workspace.getLeaf('tab');
    if (!leaf) return;
    await leaf.setViewState({ type: GANTT_VIEW_TYPE, active: true });
    await this.app.workspace.revealLeaf(leaf);
  }

  /**
   * Write a report of everything the plugin can see, into a note in the vault.
   *
   * Deliberately a note rather than a console dump: it is the artifact a user can send
   * back when a task does not appear where they expect.
   */
  private async writeReport(): Promise<void> {
    await this.ready;
    if (this.unloaded) return;
    const tasks = this.readTasks();
    const bars = computeBars(tasks, {
      calendar: calendarFrom(this.settings),
      dueDateInclusive: this.settings.dueDateInclusive,
      defaultDurationMinutes: this.settings.defaultDurationMinutes,
      todayMs: Date.now()
    });
    const slippage = summariseSlippage(
      tasks,
      bars,
      calendarFrom(this.settings),
      this.baselineFields,
      this.settings.dueDateInclusive
    );
    const report = buildDiagnosticsReport(
      tasks,
      this.bridge.catalog,
      this.bridge.status,
      slippage,
      this.settings.resourceField
    );

    const file = await saveTextExport(this.app, REPORT_PATH, report);
    if (!file) return;
    new Notice(`TaskNotes Gantt Planner: report written to ${file.path}.`);
    await this.app.workspace.getLeaf(true).openFile(file);
  }

  onunload(): void {
    this.unloaded = true;
    this.changelog?.close();
    this.events?.stop();
    this.events = null;
    this.bridge?.unload();
  }
}
