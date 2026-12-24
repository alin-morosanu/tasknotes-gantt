import { Notice } from 'obsidian';
import manifest from '../../manifest.json';
import type { RawDependency, RelType, TaskPath } from '../types';
import type { TaskDatePatch, ReversiblePatch } from '../model/reschedule';
import type { TaskNotesBridge } from './tasknotes';
import type { MutationContext, TaskNotesRuntimeApi } from './tasknotes-api';
import { cancelled, WriteHistory, type WriteResult } from './history';

export const WRITE_SOURCE = manifest.id;
const ECHO_WINDOW_MS = 2500;
const CONCURRENCY = 4;

export interface WriteOptions {
  label: string;
  /** The caller has already shown the user a preview and received confirmation. */
  preconfirmed?: boolean;
  reason?: string;
}

export interface WriterHost {
  bridge: TaskNotesBridge;
  isSafeMode: () => boolean;
  confirmThreshold: () => number;
  confirm: (label: string, descriptions: string[]) => Promise<boolean>;
}

export class GanttWriter {
  readonly history = new WriteHistory();
  private inFlight = new Set<string>();
  private recent = new Map<string, number>();
  private sequence = 0;

  constructor(private host: WriterHost) {}

  get canUndo(): boolean {
    return this.history.nextLabel !== null;
  }

  get nextUndoLabel(): string | null {
    return this.history.nextLabel;
  }

  get canRedo(): boolean {
    return this.history.nextRedoLabel !== null;
  }

  get nextRedoLabel(): string | null {
    return this.history.nextRedoLabel;
  }

  /** Expire echo markers on use so a disabled plugin holds no cleanup timers. */
  isOwnEcho(correlationId: string | undefined, path: string | undefined): boolean {
    const now = Date.now();
    return (correlationId !== undefined && (this.inFlight.has(correlationId) ||
      (this.recent.get(correlationId) ?? 0) > now)) ||
      (path !== undefined && (this.recent.get(path) ?? 0) > now);
  }

  blockedReason(): string | null {
    if (this.host.isSafeMode()) return 'Safe mode is on — the Gantt is read-only.';
    if (!this.host.bridge.isWritable || !this.host.bridge.api) return this.host.bridge.status.reason;
    return null;
  }

  private blocked(): boolean {
    const reason = this.blockedReason();
    if (reason !== null) new Notice(`TaskNotes Gantt Planner: ${reason}`);
    return reason !== null;
  }

  async apply(patches: readonly ReversiblePatch[], options: WriteOptions): Promise<WriteResult> {
    if (!patches.length) return { written: 0, failed: [], cancelled: false };
    if (this.blocked()) return cancelled();
    if (!options.preconfirmed && patches.length > this.host.confirmThreshold()) {
      const approved = await this.host.confirm(options.label, patches.map((p) => p.description));
      if (!approved || this.blocked()) return cancelled();
    }
    const edits = patches
      .filter(({ patch }) => patch.scheduled !== undefined || patch.due !== undefined)
      .map(({ patch, inverse }) => ({
        path: patch.path,
        run: () => this.writeDate(patch, options.reason ?? options.label),
        revert: () => this.writeDate(inverse, `undo ${options.label}`)
      }));
    return this.history.apply(options.label, edits, CONCURRENCY);
  }

  async undo(): Promise<WriteResult> {
    if (this.blocked()) return cancelled();
    return this.history.undo();
  }

  async redo(): Promise<WriteResult> {
    if (this.blocked()) return cancelled();
    return this.history.redo();
  }

  private async mutate(
    path: TaskPath, reason: string,
    change: (tasks: TaskNotesRuntimeApi['tasks'], context: MutationContext) => Promise<unknown>
  ): Promise<void> {
    const api = this.host.bridge.api;
    const blocked = this.blockedReason();
    if (!api || blocked) throw new Error(blocked ?? 'TaskNotes is unavailable.');
    const now = Date.now();
    const correlationId = `${WRITE_SOURCE}-${now}-${++this.sequence}`;
    for (const [key, until] of this.recent) if (until <= now) this.recent.delete(key);
    this.inFlight.add(correlationId);
    this.recent.set(path, now + ECHO_WINDOW_MS);
    try {
      await change(api.tasks, { source: WRITE_SOURCE, correlationId, reason });
    } finally {
      this.inFlight.delete(correlationId);
      this.recent.set(correlationId, Date.now() + ECHO_WINDOW_MS);
    }
  }

  private writeDate(patch: TaskDatePatch, reason: string): Promise<void> {
    const fields: Record<string, unknown> = {};
    if (patch.scheduled !== undefined) fields['scheduled'] = patch.scheduled;
    if (patch.due !== undefined) fields['due'] = patch.due;
    return this.mutate(patch.path, reason, (tasks, ctx) => tasks.update(patch.path, fields, ctx));
  }

  private link(path: TaskPath, dependency: RawDependency): Promise<void> {
    return this.mutate(path, 'link dependency', (tasks, ctx) => tasks.addDependency(path, dependency, ctx));
  }

  private unlink(path: TaskPath, uid: string): Promise<void> {
    return this.mutate(path, 'unlink dependency', (tasks, ctx) => tasks.removeDependency(path, uid, ctx));
  }

  async addDependency(successor: TaskPath, predecessor: TaskPath, reltype: RelType): Promise<boolean> {
    if (this.blocked()) return false;
    const uid = predecessor.replace(/\.md$/, '');
    const result = await this.history.apply('Link dependency', [{
      path: successor,
      run: () => this.link(successor, { uid, reltype }),
      revert: () => this.unlink(successor, uid)
    }]);
    return result.written === 1;
  }

  /** Break all confirmed cycles as one operation, retaining the authored UID and lag. */
  async removeDependencies(links: { successor: TaskPath; dependency: RawDependency }[]): Promise<WriteResult> {
    if (this.blocked()) return cancelled();
    return this.history.apply('Remove dependencies', links.map(({ successor, dependency }) => ({
      path: successor,
      run: () => this.unlink(successor, dependency.uid),
      revert: () => this.link(successor, dependency)
    })));
  }
}
