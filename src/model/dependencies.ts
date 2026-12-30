import type { Edge, GanttTask, RawDependency, TaskPath } from '../types';
import { formatDurationMinutes, parseDurationMinutes } from './dates';

export interface DependencyLink {
  predecessor: TaskPath;
  successor: TaskPath;
  dependency: RawDependency;
}

export function sameDependency(a: RawDependency, b: RawDependency): boolean {
  return a.uid === b.uid && a.reltype === b.reltype && a.gap === b.gap;
}

export function sameDependencyList(a: readonly RawDependency[], b: readonly RawDependency[]): boolean {
  return a.length === b.length && a.every((entry, index) => {
    const other = b[index];
    return other !== undefined && sameDependency(entry, other);
  });
}

export function sameEdge(a: Edge, b: Edge): boolean {
  return a.from === b.from && a.to === b.to && sameDependency(a, b);
}

/** Drawing can collapse duplicates. A write must still match exactly one stored entry. */
export function dependencyLink(edge: Edge, tasks: readonly GanttTask[]): DependencyLink | null {
  const task = tasks.find(t => t.path === edge.to);
  const matches = task?.dependencies.filter(d => d.uid === edge.uid);
  const dep = matches?.[0];
  if (!dep || matches?.length !== 1 || dep.path !== edge.from || !sameDependency(dep, edge)) return null;
  const { uid, reltype, gap } = dep;
  return { predecessor: edge.from, successor: edge.to, dependency: { uid, reltype, ...(gap ? { gap } : {}) } };
}

/** Keep the exact original string on a type-only edit, including day-valued gaps. */
export function gapInput(gap?: string): string {
  if (!gap) return '';
  const minutes = parseDurationMinutes(gap);
  return minutes === null ? gap : `${minutes}m`;
}

export function editedGap(input: string, original?: string): string | undefined {
  const text = input.trim();
  if (text === gapInput(original)) return original;
  if (!text) return undefined;
  // A finite decimal hour can give whole minutes only in multiples of 0.05.
  // Scale before dividing so 2.05h produces exactly 123 minutes.
  const match = /^([+-]?\d+)(?:\.(\d{1,2})0*)?\s*(h|m)?$/i.exec(text);
  const hundredths = match ? Number(match[1] + (match[2] ?? '').padEnd(2, '0')) : NaN;
  const minutes = hundredths * (match?.[3]?.toLowerCase() === 'h' ? 60 : 1) / 100;
  if (!Number.isSafeInteger(minutes) || !Number.isFinite(new Date(minutes * 60_000).getTime())) {
    throw new Error('Enter an offset in whole minutes or hours, e.g. +2h or -30m.');
  }
  if (minutes === parseDurationMinutes(original)) return original;
  return minutes === 0 ? undefined : formatDurationMinutes(minutes);
}
