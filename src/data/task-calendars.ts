import type { LinkRef, TaskPath } from '../types';
import type { TaskCalendar } from '../model/calendar';
import { calendarFrom, type GanttSettings } from '../settings/defaults';
import type { CalendarNote } from './calendar-note';
import { basename, parseLink } from './normalize';

/**
 * Which calendar each task follows: its own choice, then its project's, then the vault
 * default.
 *
 * Both readers ask this while normalizing a task, before anything filters or groups it.
 * A task drawn in two project rows, or read by the CLI, therefore has one answer. When
 * the links do not settle on one usable calendar the default is returned for display
 * together with the problem, and no automatic edit may rely on it.
 */

export type NoteIndex = ReadonlyMap<string, readonly string[]>;

function fileName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1).toLowerCase();
}

export function noteIndex(paths: Iterable<string>): NoteIndex {
  const index = new Map<string, string[]>();
  for (const path of paths) {
    const name = fileName(path);
    const list = index.get(name);
    if (list) list.push(path);
    else index.set(name, [path]);
  }
  return index;
}

/**
 * Every note a link could mean.
 *
 * Obsidian picks the nearest of several notes with the same name and the CLI picks the
 * shortest path. Either is fine for drawing an arrow. A guess here would choose the
 * hours a task is scheduled in, so all the candidates are returned instead. A full
 * path, or one relative to the source note, is exact.
 */
export function linkMatches(target: string, sourcePath: string, notes: NoteIndex): readonly string[] {
  let link = (target.replace(/\\/g, '/').split('#')[0] ?? '').trim();
  if (!link) return [];
  let anchored = link.startsWith('/');
  if (anchored) link = link.slice(1);
  if (/^\.\.?\//.test(link)) {
    anchored = true;
    const parts = sourcePath.split('/').slice(0, -1);
    for (const part of link.split('/')) {
      if (part === '.') continue;
      if (part !== '..') parts.push(part);
      else if (parts.pop() === undefined) return [];
    }
    link = parts.join('/');
  }
  if (!link.toLowerCase().endsWith('.md')) link += '.md';
  const candidates = notes.get(fileName(link)) ?? [];
  if (candidates.includes(link)) return [link];
  const key = link.toLowerCase();
  const exact = candidates.filter(path => path.toLowerCase() === key);
  if (exact.length || anchored) return exact;
  return candidates.filter(path => path.toLowerCase().endsWith('/' + key));
}

/** Keep assignments attached when Obsidian moves a note or its folder. */
export function renameCalendarPaths(settings: GanttSettings, from: string, to: string): boolean {
  const moved = (path: string) =>
    path === from || path.startsWith(from + '/') ? to + path.slice(from.length) : path;
  const note = moved(settings.calendarNote);
  const before = Object.entries(settings.projectCalendars);
  const after = before.map(([project, calendar]) => [moved(project), moved(calendar)] as const);
  if (note === settings.calendarNote &&
    after.every(([project, calendar], i) => project === before[i]![0] && calendar === before[i]![1])) return false;
  settings.calendarNote = note;
  settings.projectCalendars = Object.fromEntries(after);
  return true;
}

export interface CalendarHost {
  settings: () => GanttSettings;
  /** Every Markdown path in the vault. Only asked for when a link needs resolving. */
  paths: () => Iterable<string>;
  /** Read and validate one calendar, or throw with the reason. */
  read: (path: string) => CalendarNote;
}

/** What a reader needs. Tests and callers without assignments can omit it altogether. */
export type CalendarResolver = Pick<TaskCalendars, 'isCalendar' | 'resolve'>;

export class TaskCalendars {
  private sources = new Map<string, CalendarNote | Error>();
  private index: NoteIndex | null = null;
  private standard: TaskCalendar | null = null;

  constructor(private host: CalendarHost) {}

  /** Settings, exclusions or file locations changed, so nothing cached can be trusted. */
  clear(): void {
    this.sources.clear();
    this.index = null;
    this.standard = null;
  }

  /** One note changed. It may be new, and share its name with another. */
  forget(path: string): void {
    this.sources.delete(path);
    this.index = null;
  }

  /** Obsidian can report a file before its properties. Returns true if a source now works. */
  recover(): boolean {
    let recovered = false;
    // A copy, because a source that fails again is put back into the map being walked.
    for (const [path, source] of [...this.sources]) {
      if (!(source instanceof Error)) continue;
      this.sources.delete(path);
      if (!(this.load(path) instanceof Error)) recovered = true;
    }
    return recovered;
  }

  /** An assigned calendar is never a task, even while its frontmatter is broken. */
  isCalendar(path: string): boolean {
    const settings = this.host.settings();
    return (settings.calendarSource === 'note' && path === settings.calendarNote) ||
      (settings.taskCalendars && Object.values(settings.projectCalendars).includes(path));
  }

  /** Undefined while assignments are off, leaving the task exactly as it was. */
  resolve(
    path: TaskPath, frontmatter: Record<string, unknown>, projects: readonly LinkRef[]
  ): TaskCalendar | undefined {
    const settings = this.host.settings();
    if (!settings.taskCalendars) return undefined;
    try {
      return this.fromTask(path, frontmatter, settings) ?? this.fromProjects(path, projects, settings) ??
        this.fallback(settings);
    } catch (error) {
      return { ...this.fallback(settings), problem: error instanceof Error ? error.message : String(error) };
    }
  }

  private fromTask(
    path: TaskPath, frontmatter: Record<string, unknown>, settings: GanttSettings
  ): TaskCalendar | null {
    const field = settings.calendarField;
    if (!field) return null;
    const link = overrideLink(field, frontmatter[field]);
    if (link === null) return null;
    const matches = linkMatches(link, path, this.notes());
    if (!matches.length) {
      throw new Error(`${field}: no note matches “${link}”. Link an existing calendar note or clear the property.`);
    }
    if (matches.length > 1) throw new Error(`${field}: ${ambiguous(link, matches)}`);
    return this.use(matches[0]!, 'task', []);
  }

  /** Consider every project link, so neither their order nor a hidden row can matter. */
  private fromProjects(path: TaskPath, projects: readonly LinkRef[], settings: GanttSettings): TaskCalendar | null {
    const assigned = settings.projectCalendars;
    if (!projects.length || !Object.keys(assigned).length) return null;
    const choices = new Map<string, string>();
    const problems = new Set<string>();
    for (const { target } of projects) {
      const matches = linkMatches(target, path, this.notes());
      if (new Set(matches.map(project => assigned[project])).size > 1) {
        problems.add(ambiguous(target, matches));
        continue;
      }
      for (const project of matches) if (assigned[project]) choices.set(project, assigned[project]);
      if (matches.length) continue;
      // An unassigned link may dangle freely. This one still has a calendar waiting for it.
      const [missing] = linkMatches(target, path, noteIndex(Object.keys(assigned)));
      if (missing) {
        problems.add(`${missing} has a calendar but the project note is missing. ` +
          'Restore the note, update the link or remove the assignment in settings.');
      }
    }
    if (problems.size) throw new Error([...problems].sort().join(' '));
    const names = [...choices.keys()].sort();
    const notes = new Set(choices.values());
    if (notes.size > 1) {
      throw new Error(`${names.map(project => `${project} uses ${choices.get(project)}`).join('. ')}. ${
        settings.calendarField ? `Link one calendar from the task’s "${settings.calendarField}" property.`
          : 'Turn on a Task calendar property in settings to choose one for this task.'}`);
    }
    const [note] = notes;
    return note ? this.use(note, 'project', names) : null;
  }

  private use(path: string, source: 'task' | 'project', projects: string[]): TaskCalendar {
    const note = this.load(path);
    if (note instanceof Error) throw note;
    return { calendar: note.calendar, source, note: path, name: note.description || basename(path), projects };
  }

  private load(path: string): CalendarNote | Error {
    let source = this.sources.get(path);
    if (!source) {
      try {
        source = this.host.read(path);
      } catch (error) {
        source = error instanceof Error ? error : new Error(String(error));
      }
      this.sources.set(path, source);
    }
    return source;
  }

  private notes(): NoteIndex {
    return this.index ??= noteIndex(this.host.paths());
  }

  private fallback(settings: GanttSettings): TaskCalendar {
    const note = settings.calendarSource === 'note' ? settings.calendarNote : null;
    return this.standard ??= {
      calendar: calendarFrom(settings), source: 'default', note,
      name: note === null ? 'Local settings' : basename(note), projects: []
    };
  }
}

function ambiguous(link: string, matches: readonly string[]): string {
  return `“${link}” could mean ${[...matches].sort().join(' or ')}. Use the full path in the link.`;
}

/** Null when the property is blank, which restores the project's calendar. */
function overrideLink(field: string, value: unknown): string | null {
  const values: unknown[] = (Array.isArray(value) ? value : [value])
    .filter(item => item != null && !(typeof item === 'string' && !item.trim()));
  if (!values.length) return null;
  if (values.length > 1) throw new Error(`${field}: link one calendar, or clear the property to use the project’s.`);
  const only = values[0];
  // YAML reads an unquoted [[link]] as a list inside a list.
  if (Array.isArray(only)) throw new Error(`${field}: put quotes around the link, as in "[[Calendars/Evenings]]".`);
  if (typeof only !== 'string') throw new Error(`${field}: expected a link such as "[[Calendars/Evenings]]".`);
  let link: ReturnType<typeof parseLink>;
  try {
    link = parseLink(only);
  } catch {
    link = null;
  }
  if (!link?.target) throw new Error(`${field}: could not read the link “${only}”.`);
  return link.target;
}
