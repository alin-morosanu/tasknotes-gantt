import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { App, PluginManifest } from 'obsidian';
import TaskNotesGanttPlugin from '../src/main';
import { clearNotices } from './stubs/obsidian';

vi.mock('../CHANGELOG.md', () => ({ default: [] }));

const SIDE = 'Projects/Side project.md';
const EVE = 'Calendars/Evenings.md';
const TASK = 'Tasks/Demo.md';
const evenings = {
  tngantt: 'calendar', description: 'Evenings', pattern: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH', working_hours: ['18:00-21:00']
};

/** Start the plugin on a small vault and hand back the events Obsidian would send. */
async function start(task: Record<string, unknown>, over: Record<string, unknown> = {}) {
  const notes = new Map<string, Record<string, unknown>>([
    [SIDE, {}], [EVE, evenings], [TASK, { tags: ['task'], ...task }]
  ]);
  const handlers = new Map<string, (file: { path: string }, old?: string) => void>();
  const on = (source: string) => (name: string, handler: (file: { path: string }) => void) =>
    handlers.set(`${source}:${name}`, handler);
  const getFrontmatter = vi.fn((path: string) => notes.get(path));
  const getMarkdownFiles = vi.fn(() => [...notes.keys()].map(path => ({ path })));
  const trigger = vi.fn();
  const app = {
    loadLocalStorage: () => '0.0.0', saveLocalStorage() {},
    vault: {
      configDir: '.obsidian', adapter: { exists: async () => false }, on: on('vault'), getMarkdownFiles,
      getFileByPath: (path: string) => notes.has(path) ? { path } : null
    },
    metadataCache: {
      on: on('cache'), getFirstLinkpathDest: () => null, getFileCache: (file: { path: string }) => ({ frontmatter: getFrontmatter(file.path) })
    },
    workspace: { onLayoutReady: (ready: () => void) => ready(), getLeavesOfType: () => [], trigger }
  };
  const plugin = new TaskNotesGanttPlugin(app as unknown as App, { id: 'tng', version: '0.0.0' } as PluginManifest);
  plugin.loadData = async () => ({
    taskCalendars: true, calendarField: 'calendar', projectCalendars: { [SIDE]: EVE }, showChangelogOnUpdate: false, ...over
  });
  await plugin.onload();
  await plugin.whenReady();
  const send = (name: string, path: string, old?: string) => handlers.get(name)!({ path }, old);
  const move = (from: string, to: string) => {
    for (const [path, data] of [...notes]) {
      if (path !== from && !path.startsWith(from + '/')) continue;
      notes.delete(path);
      notes.set(to + path.slice(from.length), data);
    }
    send('vault:rename', to, from);
  };
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  return { plugin, notes, send, move, settle, trigger, getFrontmatter, getMarkdownFiles,
    calendar: () => plugin.readTasks().find(t => t.path === TASK)!.calendar! };
}

beforeEach(() => {
  clearNotices();
  // The plugin looks for TaskNotes on a timer, which these tests have no use for.
  vi.stubGlobal('window', { setInterval: () => 0 });
});

describe('calendar changes in an open vault', () => {
  it('reads assigned calendars without treating them as tasks', async () => {
    const { plugin, calendar } = await start({ projects: ['[[Side project]]'] });
    expect(calendar()).toMatchObject({ source: 'project', note: EVE, name: 'Evenings' });
    expect(plugin.readTasks().map(t => t.path)).toEqual([TASK]);
    expect(plugin.calendarProblem).toBeNull();
  });

  it('follows an edit to the calendar and redraws', async () => {
    const { notes, send, calendar, trigger } = await start({ projects: ['[[Side project]]'] });
    const before = calendar();
    notes.set(EVE, { ...evenings, description: 'Late shift' });
    trigger.mockClear();
    send('cache:changed', EVE);
    expect(trigger).toHaveBeenCalled();
    expect(calendar().name).toBe('Late shift');
    expect(calendar().calendar).not.toBe(before.calendar);
  });

  it.each([
    ['calendar note', EVE, 'Plans/Nights.md', { [SIDE]: 'Plans/Nights.md' }],
    ['calendar folder', 'Calendars', 'Plans/Weeks', { [SIDE]: 'Plans/Weeks/Evenings.md' }],
    ['project folder', 'Projects', 'Work', { 'Work/Side project.md': EVE }]
  ])('keeps an assignment when its %s is renamed', async (_, from, to, expected) => {
    const { plugin, move, settle, calendar } = await start({ projects: ['[[Side project]]'] });
    move(from, to);
    await settle();
    expect(plugin.settings.projectCalendars).toEqual(expected);
    expect((plugin as unknown as { saved: unknown[] }).saved).toEqual([expect.objectContaining({ projectCalendars: expected })]);
    expect(calendar()).toMatchObject({ source: 'project', name: 'Evenings' });
  });

  it('explains a deleted calendar, keeps the assignment and recovers when it returns', async () => {
    const { plugin, notes, send, calendar, trigger } = await start({ projects: ['[[Side project]]'] });
    notes.delete(EVE);
    send('vault:delete', EVE);
    expect(calendar()).toMatchObject({ source: 'default', problem: expect.stringContaining(EVE) as string });
    expect(plugin.settings.projectCalendars).toEqual({ [SIDE]: EVE });
    trigger.mockClear();
    send('cache:resolved', '');
    expect(trigger).not.toHaveBeenCalled();
    notes.set(EVE, evenings);
    send('cache:resolved', '');
    expect(trigger).toHaveBeenCalled();
    expect(calendar().problem).toBeUndefined();
  });

  it('notices a second note with the same name', async () => {
    const { notes, send, calendar } = await start({ calendar: '[[Evenings]]' });
    expect(calendar()).toMatchObject({ source: 'task', note: EVE });
    notes.set('Inbox/Evenings.md', {});
    send('cache:changed', 'Inbox/Evenings.md');
    expect(calendar().problem).toContain('Inbox/Evenings.md');
  });

  it('recalculates when the local hours a note inherits change', async () => {
    const { plugin, notes, calendar } = await start({ projects: ['[[Side project]]'] });
    notes.set(EVE, { tngantt: 'calendar' });
    await plugin.saveSettings();
    expect(calendar().calendar.dayEndMinutes).toBe(17 * 60);
    plugin.settings.dayEndMinutes = 12 * 60;
    await plugin.saveSettings();
    expect(calendar().calendar.dayEndMinutes).toBe(12 * 60);
  });

  it('checks a write against the working day of the task being written', async () => {
    const opens = async (over: Record<string, unknown>) => {
      const { plugin } = await start({ projects: ['[[Side project]]'] }, over);
      const { host } = plugin.writer as unknown as {
        host: { dateOptions: (path: string) => { calendar: { dayStartMinutes: number } } };
      };
      return [TASK, 'Tasks/Missing.md'].map(path => host.dateOptions(path).calendar.dayStartMinutes / 60);
    };
    expect(await opens({})).toEqual([18, 9]);
    expect(await opens({ taskCalendars: false })).toEqual([9, 9]);
  });

  it('shares one lookup between tasks and never looks while assignments are off', async () => {
    const shared = await start({ projects: ['[[Side project]]'] });
    for (let i = 0; i < 20; i++) shared.notes.set(`Tasks/${i}.md`, { tags: ['task'], projects: ['[[Side project]]'] });
    shared.send('cache:changed', TASK);
    shared.getFrontmatter.mockClear();
    shared.getMarkdownFiles.mockClear();
    expect(new Set(shared.plugin.readTasks().map(t => t.calendar?.calendar)).size).toBe(1);
    expect(shared.getFrontmatter.mock.calls.filter(([path]) => path === EVE).length).toBeLessThanOrEqual(1);
    // One for the task list, one to index names for links.
    expect(shared.getMarkdownFiles).toHaveBeenCalledTimes(2);

    const off = await start({ projects: ['[[Side project]]'], calendar: 'Dentist' }, { taskCalendars: false });
    expect('calendar' in off.plugin.readTasks()[0]!).toBe(false);
    off.notes.delete(EVE);
    off.send('vault:delete', EVE);
    expect(off.plugin.writer.blockedReason()).not.toContain('calendar');
  });
});
