import { basename, normalizeDependency, parseLink } from '../data/normalize';
import { sameDependency } from '../model/dependencies';
import type { RawDependency } from '../types';

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A tolerant drawing fallback must never turn into a lossy rewrite of the list. */
function readEntry(entry: unknown): RawDependency {
  const dep = normalizeDependency(entry);
  const uid = record(entry) ? entry['uid'] : entry;
  const raw = typeof uid === 'string' ? uid.trim() : '';
  const parsed = parseLink(raw);
  // TaskNotes serializes the whole list without aliases, even on a one-link edit.
  if (parsed?.alias && (raw.startsWith('[[') || parsed.alias !== basename(parsed.target))) {
    throw new Error('Editing this list would discard a custom dependency label. Check the task note.');
  }
  if (!dep?.uid || !parsed ||
    (record(entry) && (
      Object.keys(entry).some(k => !['uid', 'reltype', 'gap'].includes(k)) ||
      (entry['reltype'] != null && entry['reltype'] !== dep.reltype) ||
      (entry['gap'] != null && entry['gap'] !== dep.gap)
    ))) {
    throw new Error('This note contains an unsupported dependency. Check its properties before editing.');
  }
  return dep;
}

/** TaskNotes returns canonical task fields, even when the vault remaps the YAML key. */
export function checkedDependencies(
  path: string, task: unknown, frontmatter: unknown, field: string
): RawDependency[] {
  if (!record(task) || task['path'] !== path || !record(frontmatter)) {
    throw new Error('Could not verify the task. Refresh the chart before editing.');
  }
  const stored: unknown = frontmatter[field] ?? [];
  const current: unknown = task['blockedBy'] ?? [];
  if (Array.isArray(stored) && Array.isArray(current)) {
    const entries = stored.map(readEntry);
    if (entries.length === current.length && entries.every((dep, i) => {
      const item: unknown = current[i];
      return record(item) && item['uid'] === dep.uid && sameDependency(dep, readEntry(item));
    })) return entries;
  }
  throw new Error('The dependency list differs from TaskNotes. Refresh the chart before editing.');
}
