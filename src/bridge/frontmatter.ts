import { Notice, TFile, type App } from 'obsidian';
import { cancelled, WriteHistory, type WriteResult } from './history';
import { DEFAULT_FIELD_MAPPING } from './catalog';
import type { TaskNotesCatalog } from '../types';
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

export interface FrontmatterWriterHost {
  app: App;
  blockedReason: () => string | null;
  catalog: () => TaskNotesCatalog | null;
  confirmThreshold: () => number;
  confirm: (label: string, descriptions: string[]) => Promise<boolean>;
}

/** Settings can repair one legacy name at a time. Writes always validate both. */
export function baselineFieldError(
  fields: BaselineFields, catalog: TaskNotesCatalog, editing?: keyof BaselineFields
): string | null {
  const names = editing ? [fields[editing]] : [fields.start, fields.end];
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
    'ganttMilestone', '__proto__', 'prototype', 'constructor'
  ].map(key));
  const collision = names.find((name) => reserved.has(key(name)));
  return collision ? 'The property “' + collision + '” is reserved. Choose a different baseline property.' : null;
}

export class BaselineWriter {
  constructor(private host: FrontmatterWriterHost, private history: WriteHistory) {}

  private blocked(fields: BaselineFields): string | null {
    const reason = this.host.blockedReason();
    if (reason) return reason;
    const catalog = this.host.catalog();
    return catalog ? baselineFieldError(fields, catalog) : 'Could not verify the current TaskNotes properties.';
  }

  async apply(
    patches: readonly BaselinePatch[], names: BaselineFields, label: string
  ): Promise<WriteResult> {
    const fields = { ...names };
    const reason = this.blocked(fields);
    if (reason) {
      new Notice(reason);
      return cancelled();
    }
    if (patches.length > this.host.confirmThreshold()) {
      const approved = await this.host.confirm(label, patches.map((p) => p.description));
      if (!approved) return cancelled();
    }

    return this.history.apply(label, patches.map((patch) => ({
      path: patch.path,
      run: () => this.write(patch, fields),
      revert: () => this.write({
        ...patch,
        start: patch.previousStart,
        end: patch.previousEnd,
        previousStart: patch.start,
        previousEnd: patch.end
      }, fields)
    })));
  }

  private async write(patch: BaselinePatch, fields: BaselineFields): Promise<void> {
    const blocked = this.host.blockedReason();
    if (blocked) throw new Error(blocked);
    const file = this.host.app.vault.getAbstractFileByPath(patch.path);
    if (!(file instanceof TFile)) throw new Error('File not found');
    await this.host.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
      const reason = this.blocked(fields);
      if (reason) throw new Error(reason);
      // A partial baseline or a later user edit must never be mistaken for absent fields.
      if (fm[fields.start] !== (patch.previousStart ?? undefined) ||
          fm[fields.end] !== (patch.previousEnd ?? undefined)) {
        throw new Error('Baseline properties have changed or contain unrelated data.');
      }
      if (patch.start === null) delete fm[fields.start];
      else fm[fields.start] = patch.start;
      if (patch.end === null) delete fm[fields.end];
      else fm[fields.end] = patch.end;
    });
  }
}
