import { Notice } from 'obsidian';
import type { TaskPath } from '../types';

export interface WriteResult {
  written: number;
  failed: { path: TaskPath; error: string }[];
  cancelled: boolean;
}

export interface Edit {
  path: TaskPath;
  /** Validate the entire pending batch before the first mutation, including replays. */
  preflight?: (undo: boolean) => Promise<void>;
  run: () => Promise<void>;
  /** An uncertain first write may turn out to have changed nothing. */
  revert: () => Promise<void | 'unchanged'>;
}

/** The mutation resolved but its result could not be read. Keep the inverse reachable. */
export class UnverifiedWrite extends Error {}

interface Entry {
  label: string;
  edits: Edit[];
  /** A partially undone batch can be retried or redone without repeating writes. */
  applied: Set<Edit>;
  concurrency: number;
}

export type HistoryAction = 'undo' | 'redo';

export function cancelled(): WriteResult {
  return { written: 0, failed: [], cancelled: true };
}

/** One session history across task edits, dependencies and baselines. */
export class WriteHistory {
  private past: Entry[] = [];
  private future: Entry[] = [];
  /** Keep an unconfirmed first write ahead of Undo without discarding Redo on a no-op. */
  private pending: Entry | null = null;
  private listeners = new Set<() => void>();
  private busy = false;

  get nextLabel(): string | null {
    return this.pending?.label ?? this.past[this.past.length - 1]?.label ?? null;
  }

  get nextRedoLabel(): string | null {
    return this.pending ? null : this.future[this.future.length - 1]?.label ?? null;
  }

  get isBusy(): boolean {
    return this.busy;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private setBusy(value: boolean): void {
    this.busy = value;
    for (const listener of this.listeners) listener();
  }

  async apply(label: string, edits: Edit[], concurrency = 1): Promise<WriteResult> {
    return this.execute({ label, edits, concurrency, applied: new Set() }, 'apply');
  }

  async undo(): Promise<WriteResult> {
    const last = this.pending ?? this.past[this.past.length - 1];
    return last ? this.execute(last, 'undo') : cancelled();
  }

  async redo(): Promise<WriteResult> {
    if (this.pending) return cancelled();
    const next = this.future[this.future.length - 1];
    return next ? this.execute(next, 'redo') : cancelled();
  }

  private record(entry: Entry): void {
    // A new successful change discards even the undone part of a split batch.
    const previous = this.past[this.past.length - 1];
    if (previous && previous.applied.size < previous.edits.length) {
      previous.edits = previous.edits.filter((edit) => previous.applied.has(edit));
    }
    this.future = [];
    this.past.push(entry);
    if (this.past.length > 50) this.past.shift();
  }

  private async execute(entry: Entry, action: 'apply' | HistoryAction): Promise<WriteResult> {
    // Don't let two overlapping commands race to change the same notes or journal.
    if (this.busy) {
      new Notice('TaskNotes Gantt Planner: wait for the current change to finish.');
      return cancelled();
    }
    const { edits, label, concurrency, applied } = entry;
    const undo = action === 'undo';
    const steps = edits.filter((edit) => applied.has(edit) === undo);
    if (undo) steps.reverse();
    const unchanged = new Set<Edit>();
    let written = 0;
    let unverified = 0;
    let firstFailure: string | undefined;
    const failed: WriteResult['failed'] = [];
    let next = 0;
    const worker = async (checking: boolean) => {
      while (next < steps.length) {
        const step = steps[next++];
        if (!step) break;
        try {
          if (checking) {
            await step.preflight?.(undo);
            continue;
          }
          if (undo) {
            const result = await step.revert();
            applied.delete(step);
            if (result === 'unchanged') {
              unchanged.add(step);
              continue;
            }
          } else {
            await step.run();
            applied.add(step);
          }
          written++;
        } catch (error) {
          // A first write with an unknown outcome needs an Undo slot, but is
          // not a verified success. Replays already have a slot to retry.
          const message = error instanceof Error ? error.message : String(error);
          if (error instanceof UnverifiedWrite) {
            unverified++;
            if (action === 'apply') applied.add(step);
          } else firstFailure ??= message;
          failed.push({ path: step.path, error: message });
        }
      }
    };

    try {
      this.setBusy(true);
      const run = (checking: boolean) => {
        next = 0;
        return Promise.all(Array.from({ length: Math.min(concurrency, steps.length) }, () => worker(checking)));
      };
      if (steps.some(edit => edit.preflight)) {
        await run(true);
        if (failed.length) {
          new Notice(`TaskNotes Gantt Planner: nothing changed. ${firstFailure}`, 8000);
          return { written, failed, cancelled: false };
        }
      }
      await run(false);
      if (unchanged.size) entry.edits = edits.filter(edit => !unchanged.has(edit));
      // Give the pending action its place in history if Undo confirmed it, or
      // before putting another edit on top. Failed reads leave it pending.
      if (this.pending && (written || (action === 'apply' && applied.size))) {
        this.record(this.pending);
        this.pending = null;
      }
      if (action === 'apply') {
        entry.edits = edits.filter(edit => applied.has(edit));
        if (written) this.record(entry);
        else if (applied.size) this.pending = entry;
      } else if (unchanged.size && !written && !failed.length) {
        if (this.pending === entry) this.pending = null;
        else this.past.pop();
        new Notice('The original values are already in place. Nothing to undo.');
      } else if (written) {
        // A partly completed action stays on both stacks until it finishes.
        const source = undo ? this.past : this.future;
        const target = undo ? this.future : this.past;
        if (target[target.length - 1] !== entry) target.push(entry);
        if (!failed.length) {
          source.pop();
          new Notice(`${undo ? 'Undid' : 'Redid'}: ${label}`);
        }
      }
      if (unverified) {
        const recovery = action === 'apply' ? 'Use Undo to check and reverse any saved changes'
          : action === 'undo' ? 'Retry Undo' : 'Retry Redo';
        new Notice(`TaskNotes Gantt Planner: could not verify the dependency changes. ${recovery} once the note is readable.`, 8000);
      }
      if (firstFailure !== undefined) {
        new Notice(`TaskNotes Gantt Planner: ${failed.length - unverified} of ${steps.length} changes failed. ${firstFailure}`, 8000);
      }
      return { written, failed, cancelled: false };
    } finally {
      this.setBusy(false);
    }
  }
}
