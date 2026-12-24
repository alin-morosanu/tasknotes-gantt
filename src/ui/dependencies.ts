import { Modal, Setting, type App } from 'obsidian';
import type { Edge, GanttTask, RelType } from '../types';

const relation: Record<RelType, string> = {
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

function relationship(edge: Edge): string {
  const gap = edge.gapMinutes;
  return relation[edge.reltype] + (gap ? ` · ${gap > 0 ? '+' : ''}${gap} min` : '');
}

/** The hover card is non-interactive. Clicking the line opens the complete list. */
export class DependencyInspector {
  private card: HTMLElement;
  private labels = new Map<string, string>();
  readonly active = new Set<Edge>();

  constructor(private root: HTMLElement, private highlight: (paths: Set<string>) => void) {
    this.card = root.createDiv({ cls: 'tng-dependency-card', attr: { role: 'tooltip' } });
    this.card.hide();
  }

  setTasks(tasks: readonly GanttTask[]): void {
    this.clear();
    this.labels = taskLabels(tasks);
  }

  clear(): void {
    if (!this.active.size) return;
    this.active.clear();
    this.card.hide();
    this.highlight(new Set());
  }

  names(edges: readonly Edge[], end: 'from' | 'to'): string {
    const names = edges.slice(0, 3).map(edge => this.labels.get(edge[end]) ?? edge[end]);
    if (edges.length > 3) names.push(`and ${edges.length - 3} more`);
    return names.join(', ');
  }

  show(edges: readonly Edge[], event: MouseEvent, selecting: boolean): void {
    if (!edges.length) return this.clear();
    if (edges.length !== this.active.size || edges.some(edge => !this.active.has(edge))) {
      this.active.clear();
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
        row.createDiv({ cls: 'tng-dependency-kind', text: relationship(edge) });
      }
      if (edges.length > 3) {
        const action = selecting ? 'Exit Select and click' : 'Click';
        this.card.createDiv({ text: `${action} to see all ${edges.length} connections` });
      }
      this.highlight(paths);
      this.card.show();
    }
    const rect = this.root.getBoundingClientRect();
    const left = Math.min(event.clientX - rect.left + 14, rect.width - this.card.offsetWidth - 6);
    const y = event.clientY - rect.top;
    const top = y + this.card.offsetHeight + 14 < rect.height ? y + 12 : y - this.card.offsetHeight - 12;
    this.card.setCssStyles({ left: `${Math.max(6, left)}px`, top: `${Math.max(6, top)}px` });
  }

  inspect(app: App, edges: readonly Edge[], open: (path: string) => void): void {
    const modal = new Modal(app);
    modal.setTitle('Task dependencies');
    for (const edge of edges) {
      const row = new Setting(modal.contentEl)
        .setName(connectionText(edge, this.labels))
        .setDesc(relationship(edge));
      for (const [path, label] of [[edge.from, 'Open predecessor'], [edge.to, 'Open successor']] as const) {
        row.addButton(button => button.setIcon(path === edge.from ? 'arrow-left' : 'arrow-right')
          .setTooltip(label).onClick(() => { modal.close(); open(path); }));
      }
    }
    modal.open();
  }
}
