import { Notice } from 'obsidian';
import type { TaskPath } from '../types';

export interface WriteResult {
  written: number;
  failed: { path: TaskPath; error: string }[];
  cancelled: boolean;
}

interface Step {
  path: TaskPath;
  run: () => Promise<void>;
}

export interface Edit extends Step {
  revert: () => Promise<void>;
}

interface Entry {
  label: string;
  steps: Step[];
  concurrency: number;
}

export function cancelled(): WriteResult {
  return { written: 0, failed: [], cancelled: true };
}

/** One timeline across task edits and baselines. Keep only successful inverses. */
export class WriteHistory {
  private entries: Entry[] = [];
  private busy = false;

  get nextLabel(): string | null {
    return this.entries[this.entries.length - 1]?.label ?? null;
  }

  async apply(label: string, edits: Edit[], concurrency = 1): Promise<WriteResult> {
    return this.execute({ label, steps: edits, concurrency }, edits);
  }

  async undo(): Promise<WriteResult> {
    const last = this.entries[this.entries.length - 1];
    return last ? this.execute(last) : cancelled();
  }

  private async execute(entry: Entry, edits?: Edit[]): Promise<WriteResult> {
    // Don't let two overlapping commands race to change the same notes or journal.
    if (this.busy) {
      new Notice('TaskNotes Gantt Planner: wait for the current change to finish.');
      return cancelled();
    }
    this.busy = true;
    const { steps, label, concurrency } = entry;
    const done = new Set<Step>();
    const failed: WriteResult['failed'] = [];
    let next = 0;
    const worker = async () => {
      while (next < steps.length) {
        const step = steps[next++];
        if (!step) break;
        try {
          await step.run();
          done.add(step);
        } catch (error) {
          failed.push({ path: step.path, error: error instanceof Error ? error.message : String(error) });
        }
      }
    };

    try {
      await Promise.all(Array.from({ length: Math.min(concurrency, steps.length) }, worker));
      if (edits) {
        const inverses = edits.filter((edit) => done.has(edit)).reverse()
          .map(({ path, revert }) => ({ path, run: revert }));
        if (inverses.length) {
          this.entries.push({ label, steps: inverses, concurrency });
          if (this.entries.length > 50) this.entries.shift();
        }
      } else {
        // Leave failed inverses on top for retry, without replaying successful ones.
        entry.steps = steps.filter((step) => !done.has(step));
        if (!entry.steps.length) {
          this.entries.pop();
          new Notice(`Undid: ${label}`);
        }
      }
      if (failed.length) {
        new Notice(`TaskNotes Gantt Planner: ${failed.length} of ${steps.length} changes failed. ${failed[0]?.error ?? ''}`, 8000);
      }
      return { written: done.size, failed, cancelled: false };
    } finally {
      this.busy = false;
    }
  }
}
