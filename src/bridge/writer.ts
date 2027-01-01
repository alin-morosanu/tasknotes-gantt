import { Notice } from 'obsidian';
import manifest from '../../manifest.json';
import type { RawDependency, RelType, TaskPath } from '../types';
import { sameDependency, sameDependencyList, type DependencyLink } from '../model/dependencies';
import type { TaskDatePatch, ReversiblePatch } from '../model/reschedule';
import { calendarKey } from '../model/calendar';
import { parseTaskDate } from '../model/dates';
import { basename } from '../data/normalize';
import { invertedDates, type GeometryOptions } from '../model/geometry';
import type { TaskNotesBridge } from './tasknotes';
import type { MutationContext, TaskNotesRuntimeApi } from './tasknotes-api';
import { cancelled, UnverifiedWrite, WriteHistory, type Edit, type WriteResult } from './history';

export const WRITE_SOURCE = manifest.id;
const ECHO_WINDOW_MS = 2500;
const CONCURRENCY = 4;

function dateFields(patch: TaskDatePatch): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  // TaskNotes distinguishes omission (keep), undefined (remove) and explicit blanks.
  for (const key of ['scheduled', 'due'] as const) {
    if (patch[key] !== undefined) fields[key] = patch[key] ?? patch.blankDates?.[key];
  }
  return fields;
}

export interface WriteOptions {
  label: string;
  /** The caller has already shown the user a preview and received confirmation. */
  preconfirmed?: boolean;
  /** A sub-day edit adds a time to a date-only or missing field. */
  confirmTimes?: boolean;
  reason?: string;
}

export interface WriterHost {
  bridge: TaskNotesBridge;
  isSafeMode: () => boolean;
  calendarProblem?: () => string | null;
  dateOptions: (path: string) => Pick<GeometryOptions, 'calendar' | 'dueDateInclusive'>;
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
    const calendarProblem = this.host.calendarProblem?.();
    if (calendarProblem) return calendarProblem;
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
    if (options.confirmTimes || (!options.preconfirmed && patches.length > this.host.confirmThreshold())) {
      const label = options.confirmTimes ? 'Add clock times and apply changes?' : options.label;
      // A calendar can be edited or synced while the question is open. The dates in it
      // were worked out from the old hours, so they no longer have the user's approval.
      const hours = () => patches.map(({ patch: { path } }) => {
        const { calendar, dueDateInclusive } = this.host.dateOptions(path);
        return `${calendarKey(calendar)} ${dueDateInclusive}`;
      });
      const shown = hours();
      const approved = await this.host.confirm(label, patches.map(p => options.confirmTimes
        ? `${p.patch.path} — ${p.description}` : p.description));
      if (!approved || this.blocked()) return cancelled();
      const now = hours();
      const moved = patches.filter((_, i) => now[i] !== shown[i]).map(({ patch }) => basename(patch.path));
      if (moved.length) {
        const names = moved.slice(0, 3).join(', ') + (moved.length > 3 ? ` and ${moved.length - 3} more` : '');
        new Notice(`TaskNotes Gantt Planner: nothing was changed. The working calendar for ${names} changed while you were deciding. Check the new dates and try again.`);
        return cancelled();
      }
    }
    const edits = patches
      .filter(({ patch }) => patch.scheduled !== undefined || patch.due !== undefined)
      .map(({ patch, inverse }): Edit => {
        const path = patch.path;
        const before = dateFields(inverse);
        const after = dateFields(patch);
        const preflight = async (undo: boolean) => {
          const current = await this.host.bridge.readDates(path);
          const expected = undo ? after : before;
          for (const key of ['scheduled', 'due'] as const) {
            if ((key in after) !== (key in before) || (key in after && current[key] !== expected[key])) {
              throw new Error(`The ${key} value in ${path} changed. Check the task note and refresh the chart.`);
            }
          }
          const result = { ...current, ...(undo ? before : after) };
          const { calendar, dueDateInclusive } = this.host.dateOptions(path);
          if (invertedDates(parseTaskDate(result.scheduled), parseTaskDate(result.due), calendar, dueDateInclusive)) {
            throw new Error(`${path} would finish before it starts. Check the dates and refresh the chart.`);
          }
        };
        const write = async (undo: boolean) => {
          // A later note may change while earlier members of a large batch are written.
          if (patches.length > 1) await preflight(undo);
          const reason = undo ? `undo ${options.label}` : options.reason ?? options.label;
          await this.mutate(path, reason, (tasks, ctx) => tasks.update(path, undo ? before : after, ctx));
        };
        return { path, preflight, run: () => write(false), revert: () => write(true) };
      });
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

  /** Follow only the proposed predecessor's upstream chain, including notes outside the chart. */
  private async checkNewLink(predecessor: TaskPath, successor: TaskPath): Promise<void> {
    const ancestors = new Set([predecessor]);
    for (const path of ancestors) {
      if (path === successor) throw new Error('This link would create a circular dependency.');
      for (const parent of await this.host.bridge.readPredecessors(path)) ancestors.add(parent);
    }
  }

  /** Both directions re-read the note. A replay can never blindly replace a later edit. */
  private dependencyEdit(
    path: TaskPath, predecessor: TaskPath, before: RawDependency | null, after: RawDependency | null
  ): Edit {
    const { bridge } = this.host;
    let position: number | undefined;
    let unverified: { undo: boolean; previous: RawDependency[]; expected: RawDependency[] } | undefined;
    const change = async (undo: boolean): Promise<void | 'unchanged'> => {
      const from = undo ? after : before;
      const to = undo ? before : after;
      // Revalidate creation on Redo. Undoing a deliberate cycle repair must still be possible.
      if (!from && !before) await this.checkNewLink(predecessor, path);
      const uid = (from ?? to)?.uid;
      const list = await bridge.readDependencies(path);
      if (!uid || bridge.resolveLink(uid, path) !== predecessor) {
        throw new Error('The dependency target changed or no longer exists.');
      }
      if (unverified) {
        // A retry confirms the same operation. Undo of an uncertain first save
        // must instead apply the inverse, but only after confirming the save.
        const retry = undo === unverified.undo;
        const saved = sameDependencyList(list, unverified.expected);
        if (!saved && !sameDependencyList(list, unverified.previous)) {
          throw new Error('The dependency list changed after an unverified save. Check the task note.');
        }
        unverified = undefined;
        if (retry && saved) return;
        if (!retry && !saved) return 'unchanged';
      }
      // An alias of the same predecessor could make a removed link impossible to restore.
      const matches = list.filter(dep => dep.uid === uid || bridge.resolveLink(dep.uid, path) === predecessor);
      const entry = matches[0];
      if (from ? !entry || matches.length !== 1 || !sameDependency(entry, from)
        : matches.length > 0) {
        throw new Error('The dependency changed, is missing or is duplicated. Refresh before trying again.');
      }
      const expected = [...list];
      if (entry) position = list.indexOf(entry);
      const index = Math.min(position ?? list.length, list.length);
      expected.splice(index, from ? 1 : 0, ...(to ? [to] : []));
      if (!to) {
        await this.mutate(path, 'unlink dependency', (tasks, ctx) => tasks.removeDependency(path, uid, ctx));
      } else if (!from && index === list.length) {
        await this.mutate(path, 'link dependency', (tasks, ctx) => tasks.addDependency(path, to, ctx));
      } else {
        // A type/gap edit or restoration in the middle of a list is one write.
        await this.mutate(path, 'update dependency', (tasks, ctx) => tasks.update(path, { blockedBy: expected }, ctx));
      }
      // Retry only the read. Never repeat the mutation on a transient read failure.
      let saved: RawDependency[];
      try {
        saved = await bridge.readDependencies(path).catch(() => bridge.readDependencies(path));
      } catch {
        unverified = { undo, previous: list, expected };
        throw new UnverifiedWrite('Could not read the saved dependencies.');
      }
      if (!sameDependencyList(saved, expected)) {
        throw new Error('Could not verify the saved dependencies. Check the task note.');
      }
    };
    return { path, run: async () => { await change(false); }, revert: () => change(true) };
  }

  async addDependency(successor: TaskPath, predecessor: TaskPath, reltype: RelType): Promise<boolean> {
    if (this.blocked()) return false;
    const uid = predecessor.replace(/\.md$/, '');
    const result = await this.history.apply('Link dependency', [
      this.dependencyEdit(successor, predecessor, null, { uid, reltype })
    ]);
    return result.written === 1;
  }

  async updateDependency(link: DependencyLink, reltype: RelType, gap?: string): Promise<WriteResult> {
    if (this.blocked()) return cancelled();
    const next = { uid: link.dependency.uid, reltype, ...(gap ? { gap } : {}) };
    if (sameDependency(link.dependency, next)) return cancelled();
    return this.history.apply('Edit dependency', [
      this.dependencyEdit(link.successor, link.predecessor, link.dependency, next)
    ]);
  }

  /** Remove one link, or break all confirmed cycles as one operation. */
  async removeDependencies(links: readonly DependencyLink[]): Promise<WriteResult> {
    if (this.blocked()) return cancelled();
    return this.history.apply(links.length === 1 ? 'Remove dependency' : 'Remove dependencies',
      links.map(({ successor, predecessor, dependency }) =>
        this.dependencyEdit(successor, predecessor, dependency, null)));
  }
}
