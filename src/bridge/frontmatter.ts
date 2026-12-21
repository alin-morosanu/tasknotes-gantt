import { Notice, TFile, type App } from 'obsidian';
import { DEFAULT_FIELD_MAPPING } from './catalog';
import type { TaskNotesCatalog, TaskPath } from '../types';
import type { BaselineFields, BaselinePatch } from '../model/baseline';

/**
 * Writes the fields this plugin owns, directly to task frontmatter.
 *
 * The split matters. Fields TaskNotes owns — scheduled, due, status, blockedBy — go
 * through its API so its caches, `dateModified` and events all stay correct. Fields
 * this plugin invents, like baselines, are not in TaskNotes' field mapping, so its API
 * has nothing to do with them and `processFrontMatter` is the right tool: it edits the
 * YAML in place without disturbing anything else in the note.
 */

export interface BaselineWriteResult {
  written: number;
  failed: { path: TaskPath; error: string }[];
  cancelled: boolean;
}

export interface FrontmatterWriterHost {
  app: App;
  blockedReason: () => string | null;
  catalog: () => TaskNotesCatalog;
  confirmThreshold: () => number;
  confirm: (label: string, descriptions: string[]) => Promise<boolean>;
}

/** Check both the shipped names and the vault's live TaskNotes mapping. */
export function baselineFieldError(fields: BaselineFields, catalog: TaskNotesCatalog): string | null {
  const names = [fields.start, fields.end];
  if (names.some((name) => !name || name !== name.trim() ||
    /[:#[\]{}]/.test(name) || Array.from(name).some((ch) => ch.charCodeAt(0) < 32))) {
    return 'Choose two non-empty, plain property names for baselines.';
  }
  const key = (name: string) => name.normalize().toLowerCase();
  if (key(fields.start) === key(fields.end)) return 'Use different start and end properties.';
  const reserved = new Set([
    ...Object.keys(DEFAULT_FIELD_MAPPING), ...Object.values(DEFAULT_FIELD_MAPPING),
    ...Object.keys(catalog.fieldMapping), ...Object.values(catalog.fieldMapping),
    ...catalog.userFields.map((field) => field.key), catalog.identification.propertyName,
    'tags', 'tag', 'aliases', 'alias', 'cssclasses', 'cssclass', 'position',
    '__proto__', 'prototype', 'constructor'
  ].map(key));
  const collision = names.find((name) => reserved.has(key(name)));
  return collision ? 'The property “' + collision + '” is reserved. Choose a different baseline property.' : null;
}

interface UndoEntry {
  label: string;
  patches: BaselinePatch[];
}

export class BaselineWriter {
  private undoStack: UndoEntry[] = [];

  constructor(private host: FrontmatterWriterHost) {}

  private blocked(fields: BaselineFields): string | null {
    return this.host.blockedReason() ?? baselineFieldError(fields, this.host.catalog());
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get nextUndoLabel(): string | null {
    return this.undoStack[this.undoStack.length - 1]?.label ?? null;
  }

  /**
   * Apply baseline patches, with the same gates as every other write path.
   *
   * Taking a baseline across a project touches every task in it, which is exactly the
   * kind of change that should be confirmed rather than assumed.
   */
  async apply(
    patches: readonly BaselinePatch[],
    fields: { start: string; end: string },
    label: string
  ): Promise<BaselineWriteResult> {
    if (patches.length === 0) return { written: 0, failed: [], cancelled: false };

    const blocked = this.blocked(fields);
    if (blocked) {
      new Notice(blocked);
      return { written: 0, failed: [], cancelled: true };
    }

    if (patches.length > this.host.confirmThreshold()) {
      const approved = await this.host.confirm(
        label,
        patches.map((p) => p.description)
      );
      if (!approved) return { written: 0, failed: [], cancelled: true };
    }

    const result = await this.write(patches, fields);
    if (result.written > 0) {
      this.undoStack.push({
        label,
        // The inverse restores whatever was there before, including nothing.
        patches: patches.map((p) => ({
          ...p,
          start: p.previousStart,
          end: p.previousEnd,
          previousStart: p.start,
          previousEnd: p.end
        }))
      });
      if (this.undoStack.length > 50) this.undoStack.shift();
    }
    return result;
  }

  async undo(fields: { start: string; end: string }): Promise<BaselineWriteResult> {
    const entry = this.undoStack.pop();
    if (!entry) return { written: 0, failed: [], cancelled: true };
    const blocked = this.blocked(fields);
    if (blocked) {
      this.undoStack.push(entry);
      new Notice(blocked);
      return { written: 0, failed: [], cancelled: true };
    }
    const result = await this.write(entry.patches, fields);
    if (result.written > 0) new Notice(`Undid: ${entry.label}`);
    return result;
  }

  private async write(
    patches: readonly BaselinePatch[],
    fields: { start: string; end: string }
  ): Promise<BaselineWriteResult> {
    const failed: BaselineWriteResult['failed'] = [];
    let written = 0;

    for (const patch of patches) {
      const blocked = this.blocked(fields);
      if (blocked) {
        new Notice(blocked);
        return { written, failed, cancelled: true };
      }
      const file = this.host.app.vault.getAbstractFileByPath(patch.path);
      if (!(file instanceof TFile)) {
        failed.push({ path: patch.path, error: 'File not found' });
        continue;
      }
      try {
        await this.host.app.fileManager.processFrontMatter(file, (frontmatter: Record<string, unknown>) => {
          // Check inside the atomic edit. A partial baseline or a later user edit
          // must never be mistaken for two absent fields.
          const reason = this.blocked(fields);
          if (reason) throw new Error(reason);
          if (frontmatter[fields.start] !== (patch.previousStart ?? undefined) ||
              frontmatter[fields.end] !== (patch.previousEnd ?? undefined)) {
            throw new Error('Baseline properties have changed or contain unrelated data.');
          }
          // Deleting rather than writing null keeps the YAML clean: a `key:` with no
          // value would read back as a present-but-empty field.
          if (patch.start === null) delete frontmatter[fields.start];
          else frontmatter[fields.start] = patch.start;
          if (patch.end === null) delete frontmatter[fields.end];
          else frontmatter[fields.end] = patch.end;
        });
        written += 1;
      } catch (error) {
        failed.push({
          path: patch.path,
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }

    if (failed.length > 0) {
      new Notice(
        `TaskNotes Gantt: ${failed.length} of ${patches.length} baseline writes failed. ${
          failed[0]?.error ?? ''
        }`,
        8000
      );
    }

    return { written, failed, cancelled: false };
  }
}
