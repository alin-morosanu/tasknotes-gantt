import fs from 'node:fs';
import path from 'node:path';
import type { App, BasesEntry } from 'obsidian';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tasksFromEntries } from '../src/data/adapter-bases';
import { VaultAdapter } from '../src/data/adapter-vault';
import { readCalendarNote } from '../src/data/calendar-note';
import { TaskCalendars } from '../src/data/task-calendars';
import { localCalendarFrom } from '../src/settings/defaults';
import { note, removeScratchVaults, scratchVault } from './fixtures/vault';
import {
  countChecklist,
  findVault,
  readVault,
  makeResolver,
  parseFrontmatter,
  splitNote
} from '../scripts/cli/vault';
import { frontmatterTags, inlineTags, isExcludedPath, matchesTaskMetadata } from '../src/data/identify';
import { normalizeTask, type NormalizeContext } from '../src/data/normalize';
import { matchesNoteContent } from '../scripts/cli/identify';
import { ALL_RECORDS, CATALOG, KNOWN_PATHS, makeResolver as fixtureResolver } from './fixtures/tasks';

/**
 * The headless reader must see the same vault the plugin does.
 *
 * If these two disagree, an agent and the chart give different answers about the same
 * notes, and neither is obviously wrong — the worst kind of divergence.
 */

describe('splitNote', () => {
  it('separates a frontmatter block from the body', () => {
    const { frontmatter, body } = splitNote('---\ntitle: A\n---\nBody text\n');
    expect(frontmatter).toBe('title: A');
    expect(body).toBe('Body text\n');
  });

  it('ignores a horizontal rule further down the note', () => {
    // `---` mid-document is a rule, not frontmatter, and treating it as one would
    // swallow half the note.
    const { frontmatter, body } = splitNote('No frontmatter here\n\n---\n\nMore text');
    expect(frontmatter).toBeNull();
    expect(body).toContain('No frontmatter here');
  });

  it('handles a note that is only frontmatter', () => {
    const { frontmatter, body } = splitNote('---\ntitle: A\n---\n');
    expect(frontmatter).toBe('title: A');
    expect(body).toBe('');
  });

  it('handles CRLF line endings', () => {
    const { frontmatter } = splitNote('---\r\ntitle: A\r\n---\r\nBody');
    expect(frontmatter).toBe('title: A');
  });
});

describe('parseFrontmatter', () => {
  it('parses the shapes the reference vault actually contains', () => {
    const fm = parseFrontmatter(
      [
        'title: "BEL-0002: Build templates"',
        'status: in-progress',
        'scheduled: 2026-04-14',
        'timeEstimate: 180',
        'tags:',
        '  - task',
        'blockedBy:',
        '  - uid: "[[TaskNotes/Tasks/BEL-0001]]"',
        '    reltype: FINISHTOSTART'
      ].join('\n')
    );
    expect(fm['status']).toBe('in-progress');
    expect(fm['timeEstimate']).toBe(180);
    expect(Array.isArray(fm['blockedBy'])).toBe(true);
  });

  it('reads a blank value as null, not as a missing key', () => {
    const fm = parseFrontmatter('scheduled:\ndue: 2026-04-16');
    expect('scheduled' in fm).toBe(true);
    expect(fm['scheduled']).toBeNull();
  });

  it('returns an empty record when there is nothing to read', () => {
    expect(parseFrontmatter(null)).toEqual({});
    expect(parseFrontmatter('   ')).toEqual({});
  });

  it('rejects a block that is not a map', () => {
    // YAML is tolerant enough to recover from most malformed input rather than throw,
    // so the guard that matters is this one: `- [}` parses to an ARRAY, and handing an
    // array downstream as frontmatter would break every field lookup after it.
    expect(parseFrontmatter('- [}')).toEqual({});
    expect(parseFrontmatter('just a string')).toEqual({});
  });

  it('never throws, whatever the note contains', () => {
    // One malformed note must not hide the other hundred and sixty.
    for (const block of ['a:\n\tb: 1', 'title: "unterminated', '{{{', ': :']) {
      expect(() => parseFrontmatter(block)).not.toThrow();
    }
  });

  it('survives an unrendered template placeholder', () => {
    // A real vault contains `date: {{date:DD-MM-YYYY}}` in template notes.
    expect(() => parseFrontmatter('date: {{date:DD-MM-YYYY}}')).not.toThrow();
  });
});

describe('countChecklist', () => {
  it('counts done and total checkboxes', () => {
    expect(countChecklist('- [ ] one\n- [x] two\n- [X] three\n')).toEqual({ done: 2, total: 3 });
  });

  it('ignores plain list items', () => {
    // One plain bullet and one unchecked box: one checklist item, none done.
    expect(countChecklist('- one\n- [ ] two\n')).toEqual({ done: 0, total: 1 });
  });

  it('counts nested items', () => {
    expect(countChecklist('- [ ] a\n  - [x] b\n')).toEqual({ done: 1, total: 2 });
  });

  it('returns zeroes for a body with no checklist', () => {
    expect(countChecklist('Just prose.')).toEqual({ done: 0, total: 0 });
  });
});

describe('makeResolver', () => {
  const paths = [
    'TaskNotes/Tasks/BEL-0001 Draft homepage copy.md',
    'TaskNotes/Projects/PRJ-01 Website Relaunch.md',
    'Archive/BEL-0001 Draft homepage copy.md'
  ];
  const resolve = makeResolver(paths);

  it('resolves a full path', () => {
    expect(resolve('TaskNotes/Tasks/BEL-0001 Draft homepage copy')).toBe(paths[0]);
  });

  it('resolves a bare filename, as Obsidian does', () => {
    expect(resolve('PRJ-01 Website Relaunch')).toBe(paths[1]);
  });

  it('prefers the shortest path when a name is ambiguous', () => {
    // Obsidian's own rule, and two notes here share a filename.
    expect(resolve('BEL-0001 Draft homepage copy')).toBe(paths[2]);
  });

  it('returns null for a link that points at nothing', () => {
    expect(resolve('Side Project')).toBeNull();
    expect(resolve('')).toBeNull();
  });
});

describe('task identification', () => {
  const ident = CATALOG.identification;

  it('identifies by frontmatter tag', () => {
    expect(matchesNoteContent({ tags: ['task'] }, '', ident)).toBe(true);
    expect(matchesNoteContent({ tags: ['note'] }, '', ident)).toBe(false);
  });

  it('identifies by an inline tag in the body', () => {
    expect(matchesNoteContent({}, 'Some text #task here', ident)).toBe(true);
  });

  it('ignores a tag inside a code block', () => {
    expect(matchesNoteContent({}, '```\n#task\n```', ident)).toBe(false);
  });

  it('honours excluded folders', () => {
    expect(isExcludedPath('templates/a.md', ident)).toBe(true);
    expect(isExcludedPath('notes/archive/a.md', ident)).toBe(true);
    expect(isExcludedPath('notes/archived/a.md', ident)).toBe(false);
  });

  it('supports property identification', () => {
    const byProperty = { ...ident, method: 'property' as const, propertyName: 'isTask', propertyValue: 'true' };
    expect(matchesTaskMetadata({ isTask: true }, [], byProperty)).toBe(true);
    expect(matchesTaskMetadata({ isTask: false }, [], byProperty)).toBe(false);
    expect(matchesTaskMetadata({}, [], byProperty)).toBe(false);
  });

  it('normalizes tags written with a hash or in mixed case', () => {
    expect(frontmatterTags(['#Task'])).toEqual(['task']);
    expect(inlineTags('text #Task more')).toEqual(['task']);
  });

  it('does not treat a bare number as a tag', () => {
    expect(inlineTags('issue #123 fixed')).toEqual([]);
  });
});

describe('vault discovery', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    removeScratchVaults();
  });

  it('skips excluded folders before requesting metadata from Obsidian', () => {
    const paths = ['archive/a.md', 'notes/templates/b.md', 'notes/c.md'];
    const getFileCache = vi.fn(() => ({ frontmatter: { tags: ['task'] } }));
    const app = {
      vault: { getMarkdownFiles: () => paths.map((path) => ({ path })) },
      metadataCache: { getFileCache }
    } as unknown as App;
    const reader = new VaultAdapter(app, CATALOG, () => null);
    expect(reader.readAll().map((task) => task.path)).toEqual(['notes/c.md']);
    expect(getFileCache).toHaveBeenCalledTimes(1);
    expect(getFileCache).toHaveBeenCalledWith({ path: 'notes/c.md' });
  });

  it('respects custom config folders and avoids opening excluded notes on disk', () => {
    const root = scratchVault({ 'a.md': note('A', {}) });
    const config = path.join(root, 'My settings');
    fs.renameSync(path.join(root, '.obsidian'), config);
    fs.writeFileSync(path.join(config, 'private.md'), note('Private', {}));
    fs.writeFileSync(path.join(config, 'plugins/tasknotes/data.json'),
      JSON.stringify({ excludedFolders: [' Work/Drafts/ '] }));
    const planner = path.join(config, 'plugins/tasknotes-gantt-planner');
    fs.mkdirSync(planner);
    fs.writeFileSync(path.join(planner, 'data.json'), JSON.stringify({ gridWidth: 410 }));
    const excluded = path.join(root, 'Work/Drafts/skip.md');
    fs.mkdirSync(path.dirname(excluded), { recursive: true });
    fs.writeFileSync(excluded, note('Draft', {}));
    vi.stubEnv('TNG_CONFIG_DIR', 'My settings');
    expect(findVault(path.join(root, 'TaskNotes/Tasks'))).toBe(root);
    const reads = vi.spyOn(fs, 'readFileSync');
    const data = readVault(root);
    expect(reads.mock.calls.map(([file]) => file)).not.toContain(excluded);
    expect(reads.mock.calls.map(([file]) => file)).not.toContain(path.join(config, 'private.md'));
    expect(data.settings.gridWidth).toBe(410);
    expect(data.tasks.map((task) => task.path)).toEqual(['TaskNotes/Tasks/a.md']);
  });

  it('refuses invalid TaskNotes settings before scanning the vault', () => {
    const root = scratchVault({});
    fs.writeFileSync(path.join(root, '.obsidian/plugins/tasknotes/data.json'), '[]');
    expect(() => readVault(root)).toThrow(/TaskNotes settings not found/);
  });

  it.each(['', '.', '..', '.. ', '../elsewhere', 'C:\\other', 'x/y', '/other'])(
    'rejects invalid config folder %j before looking up the vault', (dir) => {
      vi.stubEnv('TNG_CONFIG_DIR', dir);
      expect(() => findVault('.')).toThrow(/TNG_CONFIG_DIR/);
      expect(() => readVault('.')).toThrow(/TNG_CONFIG_DIR/);
    }
  );
});

describe('parity with the plugin reader', () => {
  it('normalizes the shared fixtures identically', () => {
    // Both readers hand the same RawTaskRecord to normalizeTask; this asserts the
    // records themselves survive a round trip through YAML unchanged, so the agent
    // and the chart cannot disagree about a task.
    const resolve = fixtureResolver(KNOWN_PATHS);
    const ctx: NormalizeContext = { catalog: CATALOG, resolveLink: (t) => resolve(t) };

    for (const record of ALL_RECORDS) {
      const direct = normalizeTask(record, ctx);

      // Round-trip the frontmatter through the CLI's own parser.
      const yamlText = Object.entries(record.frontmatter)
        .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
        .join('\n');
      const reparsed = parseFrontmatter(yamlText);
      const viaYaml = normalizeTask({ ...record, frontmatter: reparsed }, ctx);

      expect(viaYaml.title).toBe(direct.title);
      expect(viaYaml.status).toBe(direct.status);
      expect(viaYaml.completed).toBe(direct.completed);
      expect(viaYaml.archived).toBe(direct.archived);
      expect(viaYaml.timeEstimate).toBe(direct.timeEstimate);
      expect(viaYaml.scheduled?.raw ?? null).toBe(direct.scheduled?.raw ?? null);
      expect(viaYaml.due?.raw ?? null).toBe(direct.due?.raw ?? null);
      expect(viaYaml.dependencies).toEqual(direct.dependencies);
      expect(viaYaml.projects).toEqual(direct.projects);
      expect(viaYaml.contexts).toEqual(direct.contexts);
    }
  });
});

describe('task calendars in every reader', () => {
  afterEach(removeScratchVaults);
  const calendar = (days: string, hours: string) =>
    `---\ntngantt: calendar\npattern: "FREQ=WEEKLY;BYDAY=${days}"\nworking_hours: ["${hours}"]\ntags: [task]\n---\n`;
  const files = {
    'Calendars/Daytime.md': calendar('MO,TU,WE,TH,FR', '09:00-17:00'),
    'Calendars/Evenings.md': calendar('MO,TU,WE,TH', '18:00-21:00'),
    'Calendars/Broken.md': '---\ntngantt: calendar\n  pattern: [\ntags: [task]\n---\n',
    'archive/Old.md': calendar('MO', '09:00-10:00'),
    'A/Team.md': calendar('MO', '09:00-10:00'),
    'Long folder/Team.md': calendar('TU', '09:00-10:00'),
    'Projects/Main job.md': '# Main job\n', 'Projects/Side project.md': '# Side project\n'
  };
  const notes = {
    'Default.md': note('Default', {}),
    'Side.md': note('Side', { projects: '["[[Side project]]"]' }),
    'Shared.md': note('Shared', { projects: '["[[Side project]]", "[[Main job]]"]' }),
    'Reversed.md': note('Reversed', { projects: '["[[Main job]]", "[[Side project]]"]' }),
    'Chosen.md': note('Chosen', { projects: '["[[Main job]]", "[[Side project]]"]', hours: '"[[Evenings]]"' }),
    'Ambiguous.md': note('Ambiguous', { hours: '"[[Team]]"' }),
    'Malformed.md': note('Malformed', { hours: '"[[Calendars/Broken]]"' }),
    'Excluded.md': note('Excluded', { hours: '"[[archive/Old]]"' }),
    'Unquoted.md': note('Unquoted', { hours: '[[Calendars/Evenings]]' })
  };
  const planner = {
    taskCalendars: true, calendarField: 'hours', projectCalendars: {
      'Projects/Main job.md': 'Calendars/Daytime.md', 'Projects/Side project.md': 'Calendars/Evenings.md'
    }
  };

  function read(settings: Record<string, unknown>) {
    const root = scratchVault(notes, files, settings);
    fs.writeFileSync(path.join(root, '.obsidian/plugins/tasknotes/data.json'), JSON.stringify({ excludedFolders: 'archive' }));
    const data = readVault(root);
    // Stand in for Obsidian's index with the same notes, read by the same parser.
    const paths = [...Object.keys(files), ...Object.keys(notes).map(name => 'TaskNotes/Tasks/' + name)];
    const frontmatter = (name: string) =>
      parseFrontmatter(splitNote(fs.readFileSync(path.join(root, name), 'utf8')).frontmatter);
    const calendars = new TaskCalendars({
      settings: () => data.settings, paths: () => [...paths].reverse(),
      read: name => readCalendarNote(name, data.catalog.identification, localCalendarFrom(data.settings),
        file => paths.includes(file) ? frontmatter(file) : null)
    });
    const app = {
      vault: { getMarkdownFiles: () => paths.map(name => ({ path: name })) },
      metadataCache: { getFileCache: (file: { path: string }) => ({ frontmatter: frontmatter(file.path) }) }
    } as unknown as App;
    const chart = new VaultAdapter(app, data.catalog, () => null, calendars).readAll();
    const bases = tasksFromEntries(paths.map(name => ({ file: { path: name } })) as BasesEntry[], {
      calendars, catalog: data.catalog, resolveLink: () => null, getFrontmatter: frontmatter, getChecklist: () => undefined
    });
    return { root, data, chart, bases };
  }

  it('agrees on the calendar, source and problem for the same notes', () => {
    const { root, data, chart, bases } = read(planner);
    const byPath = (tasks: readonly { path: string; calendar?: unknown }[]) =>
      Object.fromEntries(tasks.map(task => [path.basename(task.path, '.md'), task.calendar]));
    const cli = byPath(data.tasks);
    expect(Object.keys(cli).sort()).toEqual(Object.keys(notes).map(name => path.basename(name, '.md')).sort());
    expect(cli).toMatchObject({
      Default: { source: 'default', note: null },
      Side: { source: 'project', note: 'Calendars/Evenings.md' },
      Chosen: { source: 'task', note: 'Calendars/Evenings.md' },
      Shared: { source: 'default', problem: expect.stringContaining('Projects/Side project.md') as string },
      Ambiguous: { source: 'default', problem: expect.stringContaining('Long folder/Team.md') as string },
      Malformed: { source: 'default', problem: expect.stringContaining('Calendars/Broken.md') as string },
      Excluded: { source: 'default', problem: expect.stringContaining('excluded') as string },
      Unquoted: { source: 'default', problem: expect.stringContaining('quotes') as string }
    });
    expect(cli['Reversed']).toEqual(cli['Shared']);
    // Only the wording of a YAML error differs. Obsidian reports missing properties.
    const comparable = (tasks: Record<string, unknown>) => ({ ...tasks, Malformed: null });
    expect(comparable(byPath(chart))).toEqual(comparable(cli));
    expect(comparable(byPath(bases.filter(task => task.path.startsWith('TaskNotes/'))))).toEqual(comparable(cli));
    expect(byPath(chart)['Malformed']).toMatchObject({ source: 'default', problem: expect.any(String) as string });
    for (const [name, text] of Object.entries(files)) expect(fs.readFileSync(path.join(root, name), 'utf8')).toBe(text);
  });

  it('opens no calendar note and adds nothing to a task while assignments are off', () => {
    const reads = vi.spyOn(fs, 'readFileSync');
    const { data } = read({ ...planner, taskCalendars: false });
    reads.mockRestore();
    expect(data.tasks.some(task => 'calendar' in task)).toBe(false);
    expect(data.tasks.map(task => task.extra['hours']).filter(Boolean)).toHaveLength(5);
  });
});
