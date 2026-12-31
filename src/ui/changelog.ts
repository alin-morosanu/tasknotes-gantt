import { App, Component, MarkdownRenderer, Modal, Notice, Setting } from 'obsidian';
import type TaskNotesGanttPlugin from '../main';
import { changelogMarkdown, type Release } from '../model/changelog';

type Preferences = Pick<TaskNotesGanttPlugin, 'settings' | 'saveSettings'>;

/** The dialog and settings tab share the same preference and save behaviour. */
export function addChangelogToggle(setting: Setting, plugin: Preferences): void {
  const { settings } = plugin;
  setting.addToggle(toggle => toggle.setValue(settings.showChangelogOnUpdate).onChange(async enabled => {
    const previous = settings.showChangelogOnUpdate;
    // Obsidian also fires onChange when setValue restores a failed save.
    if (enabled === previous) return;
    toggle.setDisabled(true);
    settings.showChangelogOnUpdate = enabled;
    try {
      await plugin.saveSettings();
    } catch {
      settings.showChangelogOnUpdate = previous;
      toggle.setValue(previous);
      new Notice('Could not save the changelog preference. Please try again.');
    } finally {
      toggle.setDisabled(false);
    }
  }));
}

/** The bundled Markdown uses the same sections as the GitHub release notes. */
export class ChangelogModal extends Modal {
  private readonly rendering = new Component();

  constructor(
    app: App,
    private releases: readonly Release[],
    private onDismiss: () => void,
    private preferences?: Preferences
  ) {
    super(app);
  }

  onOpen(): void {
    this.setTitle(this.preferences ? 'What’s new in TaskNotes Gantt Planner' : 'TaskNotes Gantt Planner changelog');
    const notes = this.contentEl.createDiv({
      cls: 'tng-changelog markdown-rendered',
      attr: { tabindex: '0', role: 'region', 'aria-label': 'Release notes' }
    });
    const markdown = changelogMarkdown(this.releases);
    this.rendering.load();
    void MarkdownRenderer.render(this.app, markdown, notes, '', this.rendering).catch(() => {
      notes.empty();
      notes.createEl('pre', { text: markdown });
    });

    const footer = new Setting(this.contentEl);
    if (this.preferences) addChangelogToggle(footer.setName('Show after updates'), this.preferences);
    footer.addButton(button => button.setButtonText('Done').setCta().onClick(() => this.close()));
  }

  onClose(): void {
    this.rendering.unload();
    this.contentEl.empty();
    this.onDismiss();
  }
}
