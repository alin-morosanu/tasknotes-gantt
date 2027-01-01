import { describe, expect, it, vi } from 'vitest';
import { readCalendarNote } from '../src/data/calendar-note';
import { normalizeTask } from '../src/data/normalize';
import { linkMatches, noteIndex, renameCalendarPaths, TaskCalendars } from '../src/data/task-calendars';
import { minutesPerDay } from '../src/model/calendar';
import { DEFAULT_SETTINGS, localCalendarFrom, mergeSettings, type GanttSettings } from '../src/settings/defaults';
import { CATALOG } from './fixtures/tasks';

const week = (description: string, days: string, hours: string) => ({
  tngantt: 'calendar', description, pattern: `FREQ=WEEKLY;BYDAY=${days}`, working_hours: [hours]
});
const DAY = 'Calendars/Daytime.md';
const EVE = 'Calendars/Evenings.md';
const JOB = 'Projects/Main job.md';
const SIDE = 'Projects/Side project.md';
const BLOG = 'Projects/Blog.md';
const PLAIN = 'Projects/Unmapped.md';
const TASK = 'TaskNotes/Tasks/Demo.md';

const NOTES: Record<string, Record<string, unknown>> = {
  [DAY]: week('Daytime', 'MO,TU,WE,TH,FR', '09:00-17:00'),
  [EVE]: week('Evenings', 'MO,TU,WE,TH', '18:00-21:00'),
  'Calendars/Team.md': week('Team A', 'MO', '09:00-10:00'),
  'Old/Team.md': week('Team B', 'TU', '09:00-10:00'),
  'archive/Gone.md': week('Archived', 'MO', '09:00-10:00'),
  'Calendars/Hours.md': { ...week('Hours', 'MO', '09:00-10:00'), working_hours: ['25:00-26:00'] },
  'Calendars/Empty.md': { ...week('Empty', 'MO', '09:00-10:00'), pattern: 'FREQ=WEEKLY;BYDAY=' },
  'Calendars/Prose.md': { title: 'Not a calendar' },
  [JOB]: {}, [SIDE]: {}, [BLOG]: {}, [PLAIN]: {}, 'Work/Alpha.md': {}, 'Home/Alpha.md': {}
};
const MAPPED = { [JOB]: DAY, [SIDE]: EVE, [BLOG]: EVE };

function setup(over: Partial<GanttSettings> = {}, notes = { ...NOTES }) {
  const settings = mergeSettings({
    taskCalendars: true, projectCalendars: MAPPED, calendarField: 'calendar', ...over
  });
  const read = vi.fn((path: string) => readCalendarNote(path, CATALOG.identification,
    localCalendarFrom(settings), name => notes[name] ?? null));
  const paths = vi.fn(() => Object.keys(notes));
  const calendars = new TaskCalendars({ settings: () => settings, paths, read });
  const task = (frontmatter: Record<string, unknown>, catalog = CATALOG, path = TASK) =>
    normalizeTask({ path, frontmatter }, { catalog, resolveLink: () => null, calendars });
  return { settings, notes, read, paths, calendars, task,
    pick: (projects: unknown, calendar?: unknown) =>
      task({ projects, ...(calendar !== undefined && { calendar }) }).calendar! };
}

describe('one calendar per task', () => {
  it.each([
    ['no project', [], undefined, 'default', null],
    ['an unmapped project', ['[[Unmapped]]'], undefined, 'default', null],
    ['a dangling, unmapped project', ['[[Nowhere]]'], undefined, 'default', null],
    ['a mapped project', ['[[Side project]]'], undefined, 'project', EVE],
    ['an alias', ['[[Projects/Side project|Demo work]]'], undefined, 'project', EVE],
    ['a Markdown link', ['[Side](../../Projects/Side%20project.md)'], undefined, 'project', EVE],
    ['mapped beside unmapped', ['[[Unmapped]]', '[[Side project]]'], undefined, 'project', EVE],
    ['two projects sharing one calendar', ['[[Blog]]', '[[Side project]]'], undefined, 'project', EVE],
    ['a repeated project', ['[[Blog]]', '[[Projects/Blog]]'], undefined, 'project', EVE],
    ['a task override', ['[[Side project]]'], '[[Calendars/Daytime]]', 'task', DAY],
    ['an override with an alias and heading', [], '[[Evenings#Hours|After work]]', 'task', EVE],
    ['a list with one override', [], ['[[Evenings]]'], 'task', EVE],
    ['a plain path', [], 'Calendars/Evenings.md', 'task', EVE],
    ['an override that settles a disagreement', ['[[Main job]]', '[[Side project]]'], '[[Evenings]]', 'task', EVE],
    ['a cleared override', ['[[Side project]]'], null, 'project', EVE],
    ['a blank override', ['[[Side project]]'], '  ', 'project', EVE],
    ['an empty list', ['[[Side project]]'], [], 'project', EVE]
  ])('uses the right source for %s', (_, projects, override, source, note) => {
    const { pick, settings } = setup();
    for (const order of [projects, [...projects].reverse()]) {
      const result = pick(order, override);
      expect(result).toMatchObject({ source, note });
      expect(result.problem).toBeUndefined();
      expect(minutesPerDay(result.calendar)).toBe(note === EVE ? 180 : 480);
    }
    expect(settings.calendarNote).toBe('');
  });

  it('lists the projects behind an inherited calendar in a stable order', () => {
    const { pick } = setup();
    expect(pick(['[[Side project]]', '[[Blog]]'])).toEqual(pick(['[[Blog]]', '[[Side project]]']));
    expect(pick(['[[Side project]]', '[[Blog]]'])).toMatchObject({ name: 'Evenings', projects: [BLOG, SIDE] });
  });

  it.each([
    ['disagreeing projects', ['[[Main job]]', '[[Side project]]'], undefined, [JOB, DAY, SIDE, EVE, '"calendar"']],
    ['a broken override', ['[[Side project]]'], '[[Calendars/Evenigs]]', ['Calendars/Evenigs', 'calendar']],
    ['a link to a moved folder', [], '[[Elsewhere/Evenings]]', ['Elsewhere/Evenings']],
    ['a duplicate name', [], '[[Team]]', ['Calendars/Team.md', 'Old/Team.md', 'full path']],
    ['an excluded note', [], '[[archive/Gone]]', ['archive/Gone.md', 'excluded']],
    ['malformed hours', [], '[[Hours]]', ['Calendars/Hours.md', 'working_hours']],
    ['an empty week', [], '[[Empty]]', ['Calendars/Empty.md', 'pattern']],
    ['an ordinary note', [], '[[Prose]]', ['Calendars/Prose.md', 'tngantt']],
    ['two overrides', [], ['[[Evenings]]', '[[Daytime]]'], ['one calendar']],
    ['an unquoted link', [], [['Calendars/Evenings']], ['quotes']],
    ['a number', [], 7, ['link']],
    ['a malformed Markdown link', [], '[Evenings](Calendars/%E0%A4%A.md)', ['calendar']]
  ])('keeps a labelled fallback but explains %s', (_, projects, override, parts) => {
    const { pick } = setup();
    const result = pick(projects, override);
    for (const part of parts) expect(result.problem).toContain(part);
    expect(result).toMatchObject({ source: 'default', note: null, projects: [] });
    expect(minutesPerDay(result.calendar)).toBe(480);
    expect(pick([...projects].reverse(), override)).toEqual(result);
  });

  it('never lets an invalid override fall through to its project', () => {
    const { pick } = setup();
    expect(pick(['[[Side project]]'], '[[Missing]]').source).toBe('default');
  });

  it('flags an ambiguous project only when the matches would choose different calendars', () => {
    const shared = setup({ projectCalendars: { 'Work/Alpha.md': EVE, 'Home/Alpha.md': EVE } });
    expect(shared.pick(['[[Alpha]]'])).toMatchObject({ source: 'project', note: EVE });
    const split = setup({ projectCalendars: { 'Work/Alpha.md': EVE } });
    expect(split.pick(['[[Alpha]]']).problem).toMatch(/Home\/Alpha\.md.*Work\/Alpha\.md/);
    expect(split.pick(['[[Work/Alpha]]'])).toMatchObject({ note: EVE });
    expect(split.pick(['[[Home/Alpha]]'])).toMatchObject({ source: 'default' });
    expect(split.pick(['[[Home/Alpha]]']).problem).toBeUndefined();
    expect(setup().pick(['[[Alpha]]']).problem).toBeUndefined();
  });

  it('explains a mapped project or calendar that no longer exists', () => {
    const notes = { ...NOTES };
    delete notes[SIDE];
    const { pick, settings, calendars } = setup({}, notes);
    expect(pick(['[[Side project]]']).problem).toContain(SIDE);
    settings.projectCalendars = { [JOB]: 'Calendars/Lost.md' };
    calendars.clear();
    expect(pick(['[[Main job]]']).problem).toContain('Calendars/Lost.md');
  });

  it('offers a remedy that works when the task property is off', () => {
    const result = setup({ calendarField: '' }).pick(['[[Main job]]', '[[Side project]]'], '[[Evenings]]');
    expect(result.problem).toContain('Task calendar property');
  });

  it('follows renamed properties on both sides', () => {
    const { task } = setup({ calendarField: 'hours' });
    const catalog = { ...CATALOG, fieldMapping: { ...CATALOG.fieldMapping, projects: 'area' } };
    expect(task({ area: ['[[Side project]]'], projects: ['[[Main job]]'] }, catalog).calendar)
      .toMatchObject({ note: EVE, projects: [SIDE] });
    expect(task({ hours: '[[Daytime]]', calendar: '[[Evenings]]' }, catalog).calendar).toMatchObject({ note: DAY });
  });

  it('matches 0.3.6 exactly while assignments are off', () => {
    const { task, read, paths } = setup({ taskCalendars: false });
    const fm = { projects: ['[[Main job]]', '[[Side project]]'], calendar: 'Dentist' };
    const plain = normalizeTask({ path: TASK, frontmatter: fm }, { catalog: CATALOG, resolveLink: () => null });
    expect(task(fm)).toEqual(plain);
    expect('calendar' in task(fm)).toBe(false);
    expect(read).not.toHaveBeenCalled();
    expect(paths).not.toHaveBeenCalled();
    expect(DEFAULT_SETTINGS).toMatchObject({ taskCalendars: false, projectCalendars: {}, calendarField: '' });
  });
});

describe('links to calendars and projects', () => {
  const index = ['Team.md', 'Calendars/Team.md', 'a/Calendars/Team.md', 'b/Only.md', 'Tasks/Near.md', 'v1.2.md'];
  it.each([
    ['Team', ['Team.md']], ['team', ['Team.md']], ['Calendars/Team', ['Calendars/Team.md']],
    ['/Calendars/Team.md', ['Calendars/Team.md']], ['a/calendars/team', ['a/Calendars/Team.md']],
    ['Only', ['b/Only.md']], ['x/Only', []], ['nly', []], ['./Near', ['Tasks/Near.md']],
    ['../Calendars/Team', ['Calendars/Team.md']], ['../../Team', []], ['./Team', []],
    ['v1.2', ['v1.2.md']], ['', []], ['#Heading', []], ['https://example.com/Team.md', []]
  ])('resolves %s', (target, expected) => {
    expect(linkMatches(target, 'Tasks/Task.md', noteIndex(index))).toEqual(expected);
  });

  it('returns every note that an abbreviated link could mean', () => {
    expect(linkMatches('Team', 'Tasks/Task.md', noteIndex(index.slice(1)))).toEqual(['Calendars/Team.md', 'a/Calendars/Team.md']);
  });
});

describe('cached calendar sources', () => {
  it('reads each source once and shares one calendar between its tasks', () => {
    const { pick, read, paths } = setup();
    const results = Array.from({ length: 50 }, () => pick(['[[Side project]]']));
    expect(read).toHaveBeenCalledTimes(1);
    expect(paths).toHaveBeenCalledTimes(1);
    expect(new Set(results.map(r => r.calendar)).size).toBe(1);
    expect(new Set(Array.from({ length: 5 }, () => pick([]).calendar)).size).toBe(1);
  });

  it('drops only the edited calendar and notices new duplicates', () => {
    const { pick, notes, read, calendars } = setup();
    pick(['[[Side project]]']);
    pick(['[[Main job]]']);
    notes[EVE] = week('Evenings', 'MO', '18:00-19:00');
    calendars.forget(EVE);
    expect(minutesPerDay(pick(['[[Side project]]']).calendar)).toBe(60);
    pick(['[[Main job]]']);
    expect(read).toHaveBeenCalledTimes(3);
    notes['Inbox/Evenings.md'] = {};
    calendars.forget('Inbox/Evenings.md');
    expect(pick([], '[[Evenings]]').problem).toContain('Inbox/Evenings.md');
  });

  it('retries a failed source once the vault settles, without rereading healthy ones', () => {
    const { pick, notes, read, calendars } = setup();
    pick(['[[Main job]]']);
    expect(calendars.recover()).toBe(false);
    const saved = notes[EVE]!;
    delete notes[EVE];
    expect(pick(['[[Side project]]']).problem).toContain(EVE);
    expect(calendars.recover()).toBe(false);
    notes[EVE] = saved;
    read.mockClear();
    expect(calendars.recover()).toBe(true);
    expect(pick(['[[Side project]]']).problem).toBeUndefined();
    expect(read.mock.calls.map(([path]) => path)).not.toContain(DAY);
  });

  it('recognises every assigned calendar, even while its frontmatter is broken', () => {
    const { calendars, settings } = setup({ calendarSource: 'note', calendarNote: 'Calendars/Team.md' });
    expect([DAY, EVE, 'Calendars/Team.md', JOB].map(path => calendars.isCalendar(path)))
      .toEqual([true, true, true, false]);
    settings.taskCalendars = false;
    settings.calendarSource = 'local';
    expect(calendars.isCalendar(EVE)).toBe(false);
  });
});

describe('saved calendar assignments', () => {
  it('drops malformed mappings and round-trips valid ones', () => {
    const settings = mergeSettings({ taskCalendars: 'yes', calendarField: ' calendar ',
      projectCalendars: { [SIDE]: EVE, [JOB]: 3, 'Projects/Blank.md': ' ' } });
    expect(settings).toMatchObject({ taskCalendars: false, calendarField: 'calendar', projectCalendars: { [SIDE]: EVE } });
    expect(mergeSettings(JSON.parse(JSON.stringify(settings)))).toEqual(settings);
    for (const projectCalendars of [[], null, 'x']) {
      expect(mergeSettings({ projectCalendars }).projectCalendars).toEqual({});
    }
    expect(mergeSettings({}).projectCalendars).not.toBe(DEFAULT_SETTINGS.projectCalendars);
  });

  it('follows renamed files and folders on either side of a mapping', () => {
    const { settings } = setup({ calendarNote: DAY });
    expect(renameCalendarPaths(settings, SIDE, 'Projects/Demo.md')).toBe(true);
    expect(renameCalendarPaths(settings, 'Calendars', 'Plans/Weeks')).toBe(true);
    expect(settings.calendarNote).toBe('Plans/Weeks/Daytime.md');
    expect(settings.projectCalendars).toEqual({
      [JOB]: 'Plans/Weeks/Daytime.md', 'Projects/Demo.md': 'Plans/Weeks/Evenings.md', [BLOG]: 'Plans/Weeks/Evenings.md'
    });
    expect(renameCalendarPaths(settings, 'Plan', 'Elsewhere')).toBe(false);
    expect(MAPPED[SIDE]).toBe(EVE);
  });
});
