import { MarkdownRenderChild, TFile } from 'obsidian';
import type TaskNotesGanttPlugin from '../main';
import { buildBanner } from './toolbar';
import { GanttController } from './controller';
import { buildFacets } from '../model/filter';
import { parseBlockConfig, resolveSelectors } from '../settings/block-config';
import type { GanttSettings } from '../settings/defaults';

/**
 * A chart embedded in a note by a ```tngantt``` block.
 *
 * The point of this is the project notes it was built for: several of them carry
 * hand-drawn ASCII timelines, and this puts the real plan where the drawing was.
 *
 * Read-only unless the block asks otherwise. An embedded chart is read while
 * scrolling past it, and a stray drag that silently rewrote a date in a note the
 * reader was not even editing would be indefensible.
 */

/** Long enough that typing in a note does not redraw on every keystroke. */
const REFRESH_DEBOUNCE_MS = 400;

export class GanttEmbed extends MarkdownRenderChild {
  private controller: GanttController | null = null;
  private settings: GanttSettings;
  private timer: number | null = null;

  constructor(
    containerEl: HTMLElement,
    private plugin: TaskNotesGanttPlugin,
    private source: string
  ) {
    super(containerEl);
    // Its own object, never the plugin's. Sharing one was a real bug: opening a second
    // chart silently reconfigured the first.
    this.settings = { ...plugin.settings };
  }

  onload(): void {
    this.containerEl.addClass('tng-embed');
    this.render();

    const onChange = () => this.scheduleRefresh();
    this.registerEvent(this.plugin.app.metadataCache.on('changed', onChange));
    this.registerEvent(this.plugin.app.vault.on('delete', onChange));
    this.registerEvent(this.plugin.app.vault.on('rename', onChange));
    this.register(this.plugin.onSettingsChange(onChange));
    this.registerEvent(
      this.plugin.app.workspace.on('resize', () => this.controller?.requestRender())
    );
  }

  onunload(): void {
    if (this.timer !== null) this.containerEl.win.clearTimeout(this.timer);
    this.controller?.dispose();
    this.controller = null;
    this.containerEl.empty();
  }

  /**
   * Redraw after the vault settles.
   *
   * Every metadata change fires this, including changes to the very note the block
   * lives in. Debouncing is what keeps a block in a note being edited from rebuilding
   * the whole chart on each keystroke.
   */
  private scheduleRefresh(): void {
    if (this.timer !== null) this.containerEl.win.clearTimeout(this.timer);
    this.timer = this.containerEl.win.setTimeout(() => {
      this.timer = null;
      this.render();
    }, REFRESH_DEBOUNCE_MS);
  }

  private render(): void {
    const catalog = this.plugin.bridge.catalog;
    const config = parseBlockConfig(this.source, catalog, this.plugin.settings.resourceField);

    const tasks = this.plugin.readTasks();
    const facets = buildFacets(catalog, this.plugin.settings.resourceField);
    const resolved = resolveSelectors(config.selectors, facets, tasks, config.text);

    const problems = [...config.errors, ...resolved.errors];
    if (problems.length > 0) {
      this.renderProblems(problems);
      return;
    }

    // Inherit the user's calendar and display preferences, but not the main view's
    // state. Groups switched off there are not switched off here: with `groupBy: none`
    // every task sits in the ungrouped bucket, and a block in a vault whose main view
    // had hidden that bucket rendered an empty chart with no explanation.
    this.settings = {
      ...this.plugin.settings,
      ...config.settings,
      zoom: this.controller?.zoom ?? config.settings.zoom ?? this.plugin.settings.zoom,
      filter: resolved.filter,
      hiddenGroups: []
    };

    const compact = this.controller?.workingHoursOnly;
    // Rebuilt rather than reused: the block body may have changed the grouping, the
    // filter or whether editing is allowed, and those are read at construction.
    this.controller?.dispose();
    this.controller = null;
    this.containerEl.empty();

    if (this.plugin.calendarProblem) buildBanner(this.containerEl, this.plugin.calendarProblem, 'warn');
    const { status } = this.plugin.bridge;
    if (config.editable && status.mode !== 'api') buildBanner(this.containerEl, status.reason, 'warn');
    const editable = config.editable && this.plugin.writer.blockedReason() === null;
    const controls = this.containerEl.createDiv({ cls: 'tng-toolbar' });
    const chartEl = this.containerEl.createDiv({ cls: 'tng-embed-chart' });
    chartEl.style.height = `${config.height}px`;

    this.controller = new GanttController(
      {
        app: this.plugin.app,
        settings: this.settings,
        catalog: () => this.plugin.bridge.catalog,
        onOpenTask: (path) => void this.openTask(path),
        // Absent means read-only: the controller disables every editing gesture.
        ...(editable ? { writer: this.plugin.writer } : {}),
        ...(editable ? { onChanged: () => this.scheduleRefresh() } : {})
      },
      chartEl
    );
    if (editable) this.controller.mountHistory(controls);
    this.controller.mountHours(controls);
    this.controller.setTasks(tasks);
    if (compact) this.controller.setWorkingHoursOnly(true);
    const unsettled = this.controller.calendarWarning();
    if (unsettled) this.containerEl.prepend(buildBanner(this.containerEl, unsettled, 'warn'));

    if (this.controller.taskCount === 0) {
      this.containerEl
        .createDiv({ cls: 'tng-embed-empty' })
        .setText('No tasks match this block.');
    }
  }

  /**
   * Show what is wrong instead of the chart.
   *
   * An empty box tells the author nothing, and a block that quietly renders the whole
   * vault because one line was misspelt is worse than one that refuses.
   */
  private renderProblems(problems: readonly string[]): void {
    this.controller?.dispose();
    this.controller = null;
    this.containerEl.empty();

    const box = this.containerEl.createDiv({ cls: 'tng-embed-error' });
    box.createDiv({ cls: 'tng-embed-error-title', text: 'Gantt block' });
    const list = box.createEl('ul');
    for (const problem of problems) {
      // The messages are shared with the CLI, where `backticks` read as code. Rendered
      // literally here they were noise, so each quoted span becomes a code element.
      const item = list.createEl('li');
      problem.split('`').forEach((part, i) => {
        if (part === '') return;
        if (i % 2 === 1) item.createEl('code', { text: part });
        else item.appendText(part);
      });
    }
  }

  private async openTask(path: string): Promise<void> {
    const file = this.plugin.app.vault.getAbstractFileByPath(path);
    if (file instanceof TFile) await this.plugin.app.workspace.getLeaf('tab').openFile(file);
  }
}
