import { Notice } from 'obsidian';
import type { TaskPath } from '../types';

export interface WriteResult {
  written: number;
  failed: { path: TaskPath; error: string }[];
  cancelled: boolean;
}

export interface Edit {
  path: TaskPath;
  run: () => Promise<void>;
  revert: () => Promise<void>;
}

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
  private listeners = new Set<() => void>();
  private busy = false;

  get nextLabel(): string | null {
    return this.past[this.past.length - 1]?.label ?? null;
  }

  get nextRedoLabel(): string | null {
    return this.future[this.future.length - 1]?.label ?? null;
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
    const last = this.past[this.past.length - 1];
    return last ? this.execute(last, 'undo') : cancelled();
  }

  async redo(): Promise<WriteResult> {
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
    entry.edits = entry.edits.filter((edit) => entry.applied.has(edit));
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
    let written = 0;
    const failed: WriteResult['failed'] = [];
    let next = 0;
    const worker = async () => {
      while (next < steps.length) {
        const step = steps[next++];
        if (!step) break;
        try {
          if (undo) {
            await step.revert();
            applied.delete(step);
          } else {
            await step.run();
            applied.add(step);
          }
          written++;
        } catch (error) {
          failed.push({ path: step.path, error: error instanceof Error ? error.message : String(error) });
        }
      }
    };

    try {
      this.setBusy(true);
      await Promise.all(Array.from({ length: Math.min(concurrency, steps.length) }, worker));
      if (action === 'apply') {
        if (written) this.record(entry);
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
      if (failed.length) {
        new Notice(`TaskNotes Gantt Planner: ${failed.length} of ${steps.length} changes failed. ${failed[0]?.error ?? ''}`, 8000);
      }
      return { written, failed, cancelled: false };
    } finally {
      this.setBusy(false);
    }
  }
}
