import { ButtonComponent, Modal, Setting, type App } from 'obsidian';
import { REL_TYPES, type Edge, type GanttTask, type RelType } from '../types';
import { editedGap, gapInput, sameEdge } from '../model/dependencies';
import { parseDurationMinutes } from '../model/dates';

export const relation: Record<RelType, string> = {
  FINISHTOSTART: 'Finish to start',
  FINISHTOFINISH: 'Finish to finish',
  STARTTOSTART: 'Start to start',
  STARTTOFINISH: 'Start to finish'
};

/** A repeated title alone does not identify the note at an endpoint. */
export function taskLabels(tasks: readonly GanttTask[]): Map<string, string> {
  const counts = new Map<string, number>();
  for (const task of tasks) counts.set(task.title, (counts.get(task.title) ?? 0) + 1);
  return new Map(tasks.map(({ path, title }) =>
    [path, counts.get(title) === 1 ? title : `${title} (${path})`]));
}

export function connectionText(edge: Edge, labels: ReadonlyMap<string, string>): string {
  return `${labels.get(edge.from) ?? edge.from} → ${labels.get(edge.to) ?? edge.to}`;
}

function relationship(type: RelType, gap?: string): string {
  const minutes = parseDurationMinutes(gap);
  if (minutes === null) return gap ? `${relation[type]} · ${gap}` : relation[type];
  if (!minutes) return relation[type];
  const hours = Math.abs(minutes) / 60;
  const duration = Number.isInteger(hours) ? `${hours} h` : `${Math.abs(minutes)} min`;
  return `${relation[type]} · ${duration} ${minutes > 0 ? 'lag' : 'lead'}`;
}

interface InspectorActions {
  open: (path: string) => void;
  select: (edge: Edge) => void;
  edit?: (edge: Edge) => void;
  remove?: (edge: Edge) => void;
}

/** A single click pins one connection or opens a chooser for shared segments. */
export class DependencyInspector {
  private card: HTMLElement;
  private labels = new Map<string, string>();
  readonly active = new Set<Edge>();
  selected: Edge | null = null;

  constructor(
    private root: HTMLElement, private highlight: (paths: Set<string>) => void,
    private explain: (edge: Edge, labels: ReadonlyMap<string, string>) => string | null = () => null
  ) {
    this.card = root.createDiv({ cls: 'tng-dependency-card', attr: { role: 'tooltip' } });
    this.card.hide();
  }

  setTasks(tasks: readonly GanttTask[], edges: readonly Edge[]): void {
    const selected = this.selected;
    this.clear(true);
    this.labels = taskLabels(tasks);
    const current = selected && edges.find(e => sameEdge(e, selected));
    if (current) this.pin(current);
  }

  clear(deselect = false): void {
    if (this.selected && !deselect) return;
    this.card.hide();
    if (!this.active.size) return;
    this.selected = null;
    this.active.clear();
    this.highlight(new Set());
  }

  describe(edge: Edge): string {
    return `${connectionText(edge, this.labels)} · ${relationship(edge.reltype, edge.gap)}`;
  }

  /** When calendars are assigned, which hours the link is counted in and where that leads. */
  reason(edge: Edge): string | null {
    return this.explain(edge, this.labels);
  }

  pin(edge: Edge): void {
    this.clear(true);
    this.selected = edge;
    this.active.add(edge);
    this.highlight(new Set([edge.from, edge.to]));
    this.card.empty();
    this.card.addClass('is-pinned');
    this.card.setCssStyles({ left: '', top: '' });
    this.card.createDiv({ cls: 'tng-dependency-names', text: connectionText(edge, this.labels) });
    this.card.createDiv({ cls: 'tng-dependency-kind',
      text: `${relationship(edge.reltype, edge.gap)} · Enter for details · Esc to clear` });
    const reason = this.reason(edge);
    if (reason) this.card.createDiv({ cls: 'tng-dependency-reason', text: reason });
    this.card.show();
  }

  names(edges: readonly Edge[], end: 'from' | 'to'): string {
    const names = edges.slice(0, 3).map(edge => this.labels.get(edge[end]) ?? edge[end]);
    if (edges.length > 3) names.push(`and ${edges.length - 3} more`);
    return names.join(', ');
  }

  show(edges: readonly Edge[], event: MouseEvent, selecting: boolean): void {
    if (this.selected) return;
    if (!edges.length) return this.clear();
    if (edges.length !== this.active.size || edges.some(edge => !this.active.has(edge))) {
      this.active.clear();
      this.card.removeClass('is-pinned');
      this.card.empty();
      const paths = new Set<string>();
      for (const edge of edges) {
        this.active.add(edge);
        paths.add(edge.from);
        paths.add(edge.to);
      }
      for (const edge of edges.slice(0, 3)) {
        const row = this.card.createDiv();
        row.createDiv({ cls: 'tng-dependency-names', text: connectionText(edge, this.labels) });
        row.createDiv({ cls: 'tng-dependency-kind', text: relationship(edge.reltype, edge.gap) });
      }
      if (edges.length > 3) {
        const action = selecting ? 'Exit Select and click' : 'Click';
        this.card.createDiv({ text: `${action} to see all ${edges.length} connections` });
      }
      this.highlight(paths);
      this.card.show();
    }
    this.position(event);
  }

  previewLink(from: string, to: string | null, type: RelType, valid: boolean, event: MouseEvent): void {
    this.card.removeClass('is-pinned');
    const text = to
      ? `${this.labels.get(from) ?? from} → ${this.labels.get(to) ?? to} · ${valid ? relation[type] : 'Cannot link these tasks'}`
      : 'Drag to the start or finish of another task';
    if (this.card.textContent !== text) this.card.setText(text);
    this.card.show();
    this.position(event);
  }

  private position(event: MouseEvent): void {
    const rect = this.root.getBoundingClientRect();
    const left = Math.min(event.clientX - rect.left + 14, rect.width - this.card.offsetWidth - 6);
    const y = event.clientY - rect.top;
    const top = y + this.card.offsetHeight + 14 < rect.height ? y + 12 : y - this.card.offsetHeight - 12;
    this.card.setCssStyles({ left: `${Math.max(6, left)}px`, top: `${Math.max(6, top)}px` });
  }

  inspect(app: App, edges: readonly Edge[], actions: InspectorActions): void {
    const modal = new Modal(app);
    modal.setTitle('Task dependencies');
    modal.contentEl.addClass('tng-dependency-inspector');
    for (const edge of edges) {
      const row = new Setting(modal.contentEl)
        .setName(connectionText(edge, this.labels))
        .setDesc(relationship(edge.reltype, edge.gap));
      const reason = this.reason(edge);
      if (reason) row.descEl.createDiv({ cls: 'tng-dependency-reason', text: reason });
      row.addButton(button => button.setButtonText('Select').onClick(() => {
        modal.close();
        actions.select(edge);
      }));
      for (const [path, label] of [[edge.from, 'Open predecessor'], [edge.to, 'Open successor']] as const) {
        row.addButton(button => button.setIcon(path === edge.from ? 'arrow-left' : 'arrow-right')
          .setTooltip(label).onClick(() => { modal.close(); actions.open(path); }));
      }
      for (const [action, label, icon] of [
        [actions.edit, 'Edit dependency', 'pencil'],
        [actions.remove, 'Remove dependency', 'unlink']
      ] as const) {
        if (action) row.addButton(button => button.setIcon(icon).setTooltip(label)
          .onClick(() => { modal.close(); action(edge); }));
      }
    }
    modal.open();
  }

  edit(app: App, edge: Edge, save: (type: RelType, gap?: string) => void): void {
    const modal = new Modal(app);
    modal.setTitle('Edit dependency');
    const el = modal.contentEl;
    el.createEl('p', { text: connectionText(edge, this.labels) });
    let type = edge.reltype;
    let input = gapInput(edge.gap);
    let gap = edge.gap;
    const preview = el.createDiv({ attr: { role: 'status' } });
    const refresh = () => {
      try {
        gap = editedGap(input, edge.gap);
        preview.setText(relationship(type, gap));
        preview.removeClass('mod-warning');
        submit.setDisabled(type === edge.reltype && gap === edge.gap);
      } catch (error) {
        preview.setText(error instanceof Error ? error.message : 'Invalid offset.');
        preview.addClass('mod-warning');
        submit.setDisabled(true);
      }
    };
    new Setting(el).setName('Relationship').addDropdown(dropdown => {
      for (const value of REL_TYPES) dropdown.addOption(value, relation[value]);
      dropdown.setValue(type).onChange(value => {
        type = value as RelType;
        refresh();
      });
    });
    new Setting(el).setName('Lead or lag').setDesc('Use +2h for a delay or -30m for a lead. Clear to remove.')
      .addText(text => text.setValue(input).setPlaceholder('0m').onChange(value => {
        input = value;
        refresh();
      }));
    const footer = new Setting(el).addButton(button => button.setButtonText('Cancel').onClick(() => modal.close()));
    const submit = new ButtonComponent(footer.controlEl).setButtonText('Save').setCta().onClick(() => {
      modal.close();
      save(type, gap);
    });
    refresh();
    modal.open();
  }
}
