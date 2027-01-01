import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { run } from '../scripts/cli';
import { applyScope, evaluateProposal, scheduleFor, snapshotFor } from '../scripts/cli/session';
import { readVault } from '../scripts/cli/vault';
import { GanttWriter, type WriterHost } from '../src/bridge/writer';
import type { PlanBasis } from '../src/agent/basis';
import type { AgentSnapshot } from '../src/agent/snapshot';
import type { ValidationReport } from '../src/agent/diff';
import { calendarKey, calendarOf } from '../src/model/calendar';
import { computeCapacity } from '../src/model/capacity';
import { formatTaskDate, parseTaskDate } from '../src/model/dates';
import { computeBars } from '../src/model/geometry';
import { buildEdges } from '../src/model/graph';
import { computeSchedule } from '../src/model/schedule';
import { calendarFrom } from '../src/settings/defaults';
import { connect } from './fixtures/mcp';
import { shop, studio } from './fixtures/teams';
import { note as noteFor, removeScratchVaults, scratchVault } from './fixtures/vault';
import { clearNotices, notices } from './stubs/obsidian';
import manifest from '../manifest.json';

/** One fictional vault through every way in. Monday is 4 January 2027. */
const EVENINGS = 'Calendars/Evenings.md';
const note = (id: string, body: Record<string, string>) => noteFor(id, body).replace(`"${id}: Something"`, id);
const calendar = (days: string, hours: string, off = '2027-01-01', name = 'New Year') =>
  `---\ntngantt: calendar\npattern: "FREQ=WEEKLY;BYDAY=${days}"\nworking_hours: ["${hours}"]\nnon_working:\n  - date: "${off}"\n    name: ${name}\n---\n`;
const evenings = (days = 'MO,TU,WE,TH', off?: string, name?: string) => calendar(days, '18:00-21:00', off, name);
const files = {
  'Calendars/Studio.md': calendar('MO,TU,WE,TH,FR', '09:00-17:00'), 'Calendars/Workshop.md': calendar('MO,TU,WE,TH,FR,SA', '09:00-17:00'),
  [EVENINGS]: evenings(),
  'Projects/Studio work.md': '# Studio work\n', 'Projects/Workshop work.md': '# Workshop work\n', 'Projects/Side project.md': '# Side project\n'
};
const work = (id: string, project: string, scheduled: string, due: string | null, minutes: number, more: Record<string, string> = {}) => note(id, {
  status: 'open', priority: 'normal', scheduled, ...(due === null ? {} : { due }), timeEstimate: String(minutes),
  projects: `["[[${project}]]"]`, contexts: '[Avery]', ...more
});
const after = (id: string) => ({ blockedBy: `["[[${id}]]"]` });
const notes = {
  'DEMO.md': work('DEMO', 'Side project', '2027-01-04T18:00', null, 240),
  'DRAW.md': work('DRAW', 'Studio work', '2027-01-08', '2027-01-08', 480),
  'CUT.md': work('CUT', 'Workshop work', '2027-01-08', '2027-01-08', 480, after('DRAW')),
  'FULL.md': work('FULL', 'Side project', '2027-01-06T18:00', '2027-01-06T21:00', 240),
  'SHUT.md': work('SHUT', 'Studio work', '2027-01-09', '2027-01-09', 120),
  'LOST.md': work('LOST', 'Studio work', '2027-01-12', '2027-01-12', 60, { calendar: '"[[Nowhere]]"' })
};
const planner = {
  taskCalendars: true, calendarField: 'calendar', resourceField: 'contexts', projectCalendars: {
    'Projects/Studio work.md': 'Calendars/Studio.md', 'Projects/Workshop work.md': 'Calendars/Workshop.md', 'Projects/Side project.md': EVENINGS
  }
};
const SETTINGS = `.obsidian/plugins/${manifest.id}/data.json`;
const make = (settings: Record<string, unknown> = planner) => scratchVault(notes, files, settings);
const at = (root: string, file: string) => path.join(root, file);
const edit = (root: string, file: string, change: (text: string) => string) =>
  fs.writeFileSync(at(root, file), change(fs.readFileSync(at(root, file), 'utf8')));
const configure = (root: string, over: Record<string, unknown>) => edit(root, SETTINGS, text => JSON.stringify({ ...JSON.parse(text), ...over }));
/** Every file in the vault, so a stray write to a calendar or project would show. */
const everything = (root: string) => Object.fromEntries((fs.readdirSync(root, { recursive: true }) as string[]).sort()
  .filter(file => fs.statSync(at(root, file)).isFile()).map(file => [file, fs.readFileSync(at(root, file), 'utf8')]));

const temporary: string[] = [];
const scratch = (name: string, value?: unknown) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tng-plan-'));
  temporary.push(dir);
  const file = path.join(dir, name);
  if (value !== undefined) fs.writeFileSync(file, JSON.stringify(value));
  return file;
};
const load = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown> & { basis?: PlanBasis };
function cli(root: string, ...args: string[]) {
  let text = '';
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { text += String(chunk); return true; });
  const fail = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { text += String(chunk); return true; });
  try { return { code: run([...args, '--vault', root]), get text() { return text; } }; }
  finally { write.mockRestore(); fail.mockRestore(); }
}
const servers: { close: () => Promise<void> }[] = [];
async function agent(root: string) {
  const mcp = connect(root);
  servers.push(mcp);
  await mcp.open();
  return mcp;
}
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true });
  removeScratchVaults();
  vi.restoreAllMocks();
});
const plan = (...operations: Record<string, unknown>[]) => ({ version: 1, operations });
const evaluate = (root: string, proposal: unknown) => { const vault = readVault(root); return evaluateProposal(vault, applyScope(vault, {}), proposal); };
const byId = (snapshot: AgentSnapshot) => Object.fromEntries(snapshot.tasks.map(task => [task.id, task]));
const parsed = <T>(text: string) => JSON.parse(text) as T;

describe('one plan, every way in', () => {
  it.each([{}, { project: ['Side', 'Workshop'] }])('gives the chart, CLI and MCP the same figures for %o', async scope => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2027, 0, 4, 12));
    const root = make();
    const mcp = await agent(root);
    const fromMcp = parsed<AgentSnapshot>((await mcp.call('gantt_snapshot', { ...scope, format: 'json' })).text);
    const flags = scope.project ? ['--project', scope.project.join(',')] : [];
    expect(parsed(cli(root, 'snapshot', '--format', 'json', ...flags).text)).toEqual(fromMcp);

    // What the chart draws from: the same tasks, through the functions its controller calls.
    const { tasks, settings } = readVault(root);
    const wanted = tasks.filter(task => !scope.project || task.projects.some(p => !p.target.startsWith('Studio')));
    const standard = calendarFrom(settings);
    const bars = computeBars(wanted, { calendar: standard, dueDateInclusive: true, defaultDurationMinutes: settings.defaultDurationMinutes, todayMs: Date.now() });
    const schedule = computeSchedule({
      bars, edges: buildEdges(wanted).edges, calendar: standard, workingDayScheduling: settings.workingDayScheduling,
      calendarFor: file => calendarOf(wanted.find(task => task.path === file), standard),
      labelFor: file => path.basename(file, '.md')
    });
    const capacity = computeCapacity(wanted, bars, {
      calendar: standard, resourceField: 'contexts', defaultCapacityMinutes: 480, capacityOverrides: {}, includeCompleted: false
    });
    expect(fromMcp.tasks).toHaveLength(wanted.length);
    expect(fromMcp.problems.conflicts.map(c => c.message)).toEqual(schedule.violations.map(v => v.message));
    for (const task of fromMcp.tasks) {
      const own = wanted.find(t => t.path === task.path)!;
      const bar = bars.get(task.path)!;
      expect(task.critical).toBe(schedule.nodes.get(task.path)!.critical);
      expect(task.calendar).toMatchObject({ name: own.calendar!.name, note: own.calendar!.note, source: own.calendar!.source });
      if (task.end.time) expect(`${task.end.date}T${task.end.time}`).toBe(formatTaskDate(bar.endMs, false));
    }
    const avery = capacity.resources.get('Avery')!;
    expect(fromMcp.resources).toMatchObject([{ name: 'Avery', totalHours: avery.totalMinutes / 60, overloadedDays: avery.overloadedDays }]);
    expect(fromMcp.resources[0]!.unallocatedHours ?? 0).toBe(avery.unallocatedMinutes / 60);
  });

  it('says which calendar a task follows, where it came from and what does not fit', () => {
    const root = make();
    const vault = readVault(root);
    const snapshot = snapshotFor(vault, applyScope(vault, {}));
    const tasks = byId(snapshot);
    expect(tasks['DEMO']).toMatchObject({
      calendar: { name: 'Evenings', note: EVENINGS, source: 'project', projects: ['Projects/Side project.md'] },
      start: { date: '2027-01-04', time: '18:00', origin: 'authored' }, end: { date: '2027-01-05', time: '19:00', origin: 'inferred' }, durationMinutes: 240
    });
    expect(tasks['DRAW']!.start).toEqual({ date: '2027-01-08', origin: 'authored' });
    edit(root, 'TaskNotes/Tasks/DRAW.md', text => text.replace('due: 2027-01-08', 'due: 2027-01-08T12:00'));
    const half = byId(parsed<AgentSnapshot>(cli(root, 'snapshot', '--format', 'json').text))['DRAW']!;
    expect([half.start.time, half.end.time]).toEqual([undefined, '12:00']);
    edit(root, 'TaskNotes/Tasks/DRAW.md', text => text.replace('T12:00', ''));
    expect([tasks['FULL']!.excessMinutes, tasks['SHUT']!.unallocatedMinutes]).toEqual([60, 120]);
    expect(tasks['LOST']!.calendar).toMatchObject({ source: 'default', note: null, problem: expect.stringContaining('Nowhere') as string });
    expect(snapshot.unknowns.unsettledCalendars).toEqual([{ task: 'LOST', problem: tasks['LOST']!.calendar!.problem }]);
    expect(snapshot.calendars!.map(c => [c.name, c.taskCount, c.workingHours, c.hoursPerDay, c.holidays])).toEqual([
      ['Evenings', 2, ['18:00-21:00'], 3, ['2027-01-01']], ['Studio', 2, ['09:00-17:00'], 8, ['2027-01-01']], ['Workshop', 1, ['09:00-17:00'], 8, ['2027-01-01']]
    ]);
    const { text } = cli(root, 'snapshot', '--detail', 'DEMO,FULL,SHUT');
    for (const part of [
      '- **Evenings** (`Calendars/Evenings.md`): Monday, Tuesday, Wednesday, Thursday, 18:00–21:00 (3h/day), 1 day(s) off. 2 task(s).',
      '| blocked by | calendar |', '| 2027-01-04 18:00 | ~2027-01-05 19:00 | 4h |', 'LOST needs a calendar.', 'no note matches “Nowhere”',
      '- calendar: Evenings, from Projects/Side project.md', '- 60 minutes do not fit between its dates', '- no working time between its dates for 120 minutes'
    ]) expect(text).toContain(part);
    expect(text).toMatch(/\| LOST \|.*\| \? \|/);
  });

  it('adds nothing while assignments are off', async () => {
    const root = make({ ...planner, taskCalendars: false });
    const { text } = cli(root, 'snapshot', '--format', 'json');
    const snapshot = parsed<AgentSnapshot>(text);
    expect(snapshot).not.toHaveProperty('calendars');
    expect(snapshot.unknowns).not.toHaveProperty('unsettledCalendars');
    for (const task of snapshot.tasks) {
      for (const key of ['calendar', 'unallocatedMinutes', 'excessMinutes']) expect(task).not.toHaveProperty(key);
      expect([...Object.keys(task.start), ...Object.keys(task.end)]).not.toContain('time');
    }
    expect(cli(root, 'snapshot').text).not.toMatch(/follow their own calendars|needs a calendar|\| calendar \|/);
    const file = scratch('plan.json', plan({ op: 'shift', id: 'DRAW', days: 3 }));
    expect(cli(root, 'validate', '--file', file).text).not.toMatch(/--out|calendar|no working time/);
    expect(cli(root, 'schedule', '--start', '2027-01-04', '--format', 'json').text).not.toContain('basis');
    const report = parsed<ValidationReport>(cli(root, 'validate', '--file', file, '--format', 'json').text);
    expect(report).not.toHaveProperty('basis');
    expect(report.summary).not.toHaveProperty('unallocatedHours');
    // A calendar note changes no result here, so nothing can be out of date.
    const mcp = await agent(root);
    const proposal = plan({ op: 'shift', id: 'DRAW', days: 3 });
    await mcp.call('gantt_validate', { proposal });
    edit(root, EVENINGS, () => evenings('MO'));
    expect((await mcp.call('gantt_apply', { proposal, write: true })).text).toContain('Wrote 1 note');
  });

  it('uses one instant for the whole check', () => {
    // Midnight passes between any two looks at the clock. A task without dates sits on today.
    let day = 0;
    const root = scratchVault({ ...notes, 'FREE.md': note('FREE', { status: 'open', projects: '["[[Studio work]]"]', timeEstimate: '60' }) }, files, planner);
    vi.spyOn(Date, 'now').mockImplementation(() => new Date(2027, 0, 4 + day++, 23, 59).getTime());
    expect(evaluate(root, plan()).report.changes).toEqual([]);
    const [moved] = evaluate(root, plan({ op: 'shift', id: 'FREE', days: 1 })).report.changes;
    const start = moved!.fields.find(field => field.field === 'start')!;
    expect(new Date(start.after).getTime() - new Date(start.before.slice(1)).getTime()).toBe(864e5);
    // Its place on the chart means nothing tomorrow, so a plan does not depend on it.
    expect(evaluate(root, plan({ op: 'set_estimate', id: 'FREE', minutes: 30 })).basis).toBeUndefined();
  });
});

describe('a proposal that changes a calendar link', () => {
  const link = (id: string, value: string | null) => ({ op: 'set_field', id, field: 'calendar', value });

  it('is judged on the new calendar', () => {
    const root = make();
    const { report, applied } = evaluate(root, plan(link('DRAW', '[[Evenings]]')));
    expect(applied.tasks.find(t => t.path.endsWith('DRAW.md'))!.calendar).toMatchObject({ source: 'task', note: EVENINGS });
    expect(report.changes).toEqual([{ id: 'DRAW', title: 'DRAW', fields: [{ field: 'working calendar', before: 'Studio', after: 'Evenings' }] }]);
    // Friday is closed on Evenings.
    expect(report.summary.unallocatedHours).toEqual({ before: 2, after: 10 });
    expect(report.regressions.join()).toContain('Leaves 10h of estimates with no working time between their dates, up from 2h.');
    expect(evaluate(root, plan({ op: 'shift', id: 'SHUT', days: 2 })).report.improvements.join()).toContain('Finds working time for 2h of estimates that had none.');
  });

  it('works through whichever property the settings name', () => {
    const root = make({ ...planner, calendarField: 'hours' });
    const change = plan({ op: 'set_field', id: 'DRAW', field: 'hours', value: '[[Workshop]]' });
    const { report, basis } = evaluate(root, change);
    expect(report.changes[0]!.fields).toEqual([{ field: 'working calendar', before: 'Studio', after: 'Workshop' }]);
    // The new link decides the hours, so this plan depends on them too.
    expect(basis!.tasks['DRAW']).toMatchObject({ calendar: 'Workshop', minutes: 480 });
    edit(root, 'Calendars/Workshop.md', () => calendar('FR', '09:00-12:00'));
    expect(evaluate(root, { ...change, basis }).report.errors[0]!.message).toContain('DRAW would now finish 2027-01-08 12:00 instead of 2027-01-08 17:00. Workshop changed');
    expect(evaluate(root, plan({ op: 'set_field', id: 'DRAW', field: 'calendar', value: '[[Workshop]]' })).report.changes).toEqual([]);
  });

  it('counts before a shift saves a date, in either order', () => {
    const root = make();
    // Six hours from Monday take two evenings, or less than one day in the workshop.
    edit(root, 'TaskNotes/Tasks/DEMO.md', text => text.replace('2027-01-04T18:00', '2027-01-04').replace('240', '360'));
    const shift = { op: 'shift', id: 'DEMO', days: 7 };
    const due = (...operations: Record<string, unknown>[]) =>
      evaluate(root, plan(...operations)).applied.tasks.find(t => t.path.endsWith('DEMO.md'))!.due?.raw;
    expect(due(shift)).toBe('2027-01-12');
    expect(due(link('DEMO', '[[Workshop]]'), shift)).toBe('2027-01-11');
    expect(due(shift, link('DEMO', '[[Workshop]]'))).toBe('2027-01-11');
    // LOST has both dates. Without one, a shift would save a guess unless the link is mended too.
    edit(root, 'TaskNotes/Tasks/LOST.md', text => text.replace('due: 2027-01-12\n', ''));
    const move = { op: 'shift', id: 'LOST', days: 1 };
    expect(evaluate(root, plan(move)).report.errors[0]!.message).toContain('Choose a calendar for LOST');
    expect(evaluate(root, plan(move, link('LOST', null))).report.errors).toEqual([]);
  });

  it('warns about a broken link, and can always be undone byte for byte', () => {
    const root = make();
    const before = everything(root);
    const { report } = evaluate(root, plan(link('DRAW', '[[Missing]]')));
    expect(report.ok).toBe(true);
    expect(report.regressions.join()).toContain('Leaves DRAW without a calendar. calendar: no note matches “Missing”');
    const lost = evaluate(root, plan({ op: 'shift', id: 'LOST', days: 1 })).report;
    expect(lost.neutral.join()).toContain('LOST needs a calendar, so its working time is a guess.');
    expect(lost.regressions.join()).not.toContain('LOST without a calendar');

    const undo = scratch('undo.json');
    const file = scratch('plan.json', plan(link('LOST', null), link('DRAW', '[[Workshop]]'), { op: 'set_dates', id: 'DEMO', due: '2027-01-06T19:00' }));
    expect(cli(root, 'apply', '--file', file, '--write', '--undo-out', undo).code).toBe(0);
    expect(load(undo)).not.toHaveProperty('basis');
    const changed = everything(root);
    expect(Object.keys(changed).filter(name => changed[name] !== before[name]).sort())
      .toEqual(['TaskNotes/Tasks/DEMO.md', 'TaskNotes/Tasks/DRAW.md', 'TaskNotes/Tasks/LOST.md']);
    // The calendars move on. Undo still puts every saved value back.
    edit(root, EVENINGS, () => evenings('MO,WE'));
    expect(cli(root, 'apply', '--file', undo, '--write').code).toBe(0);
    const restored = readVault(root).tasks.map(t => [t.path, t.scheduled?.raw, t.due?.raw, t.extra['calendar'] ?? null]);
    fs.writeFileSync(at(root, EVENINGS), before[EVENINGS]!);
    for (const [name, text] of Object.entries(before)) fs.writeFileSync(at(root, name), text);
    expect(restored).toEqual(readVault(root).tasks.map(t => [t.path, t.scheduled?.raw, t.due?.raw, t.extra['calendar'] ?? null]));
  });
});

describe('a calendar that changes after the preview', () => {
  const proposal = plan({ op: 'set_dates', id: 'DEMO', scheduled: '2027-01-04T18:00' });
  const closeTuesday = (root: string) => edit(root, EVENINGS, () => evenings('MO,WE,TH'));
  const changes: [string, (root: string) => void, string][] = [
    ['closes Tuesday', closeTuesday, 'DEMO would now finish 2027-01-06 19:00 instead of 2027-01-05 19:00. Evenings changed since this plan was checked.'],
    ['is renamed outside Obsidian', root => fs.renameSync(at(root, EVENINGS), at(root, 'Calendars/Nights.md')), 'DEMO would now finish 2027-01-05 13:00 instead'],
    ['is deleted', root => fs.rmSync(at(root, EVENINGS)), 'Calendars/Evenings.md'],
    ['is no longer assigned to the project', root => configure(root, { projectCalendars: { 'Projects/Side project.md': 'Calendars/Workshop.md' } }), 'It now follows Workshop instead of Evenings.'],
    ['loses to a second project', root => edit(root, 'TaskNotes/Tasks/DEMO.md', text => text.replace('["[[Side project]]"]', '["[[Side project]]", "[[Studio work]]"]')), 'Projects/Studio work.md uses Calendars/Studio.md'],
    ['loses to a remapped property', root => { configure(root, { calendarField: 'hours' }); edit(root, 'TaskNotes/Tasks/DEMO.md', text => text.replace('status:', 'hours: "[[Workshop]]"\nstatus:')); }, 'It now follows Workshop instead of Evenings.'],
    ['is switched off', root => configure(root, { taskCalendars: false }), 'It now follows the vault default instead of Evenings.']
  ];

  it.each(changes)('refuses the old plan when it %s', async (_, change, message) => {
    const root = make();
    const mcp = await agent(root);
    const before = everything(root);
    expect((await mcp.call('gantt_validate', { proposal })).isError).toBe(false);
    const checked = scratch('checked.json');
    const source = scratch('plan.json', proposal);
    expect(cli(root, 'validate', '--file', source, '--out', checked).code).toBe(0);
    expect(load(checked).basis!.tasks['DEMO']).toMatchObject({ calendar: 'Evenings', end: '2027-01-05T19:00', minutes: 240 });
    expect(everything(root)).toEqual(before);

    change(root);
    const changed = everything(root);
    const refused = await mcp.call('gantt_apply', { proposal, write: true });
    const command = cli(root, 'apply', '--file', checked, '--write');
    for (const text of [refused.text, command.text]) {
      expect(text).toContain(message);
      expect(text).toContain('Nothing was written');
      expect(text).toContain('The plan is not what was checked any more.');
    }
    expect([refused.isError, command.code]).toEqual([true, 3]);
    // Asking again changes nothing. Only a new check does.
    expect((await mcp.call('gantt_apply', { proposal, write: true })).isError).toBe(true);
    expect(cli(root, 'validate', '--file', checked).code).toBe(3);
    expect(everything(root)).toEqual(changed);

    expect(cli(root, 'validate', '--file', checked, '--out', checked).text).toContain(message);
    expect(cli(root, 'apply', '--file', checked).code).toBe(0);
    expect((await mcp.call('gantt_validate', { proposal })).isError).toBe(false);
    expect((await mcp.call('gantt_apply', { proposal, write: true })).isError).toBe(false);
  });

  it('refuses a generated plan through either door, and a dry run counts as a check', async () => {
    const root = make();
    const mcp = await agent(root);
    const made = parsed<Record<string, unknown>>((await mcp.call('gantt_schedule', { start: '2027-01-04' })).text.split('```json\n')[1]!.split('```')[0]!);
    const file = scratch('schedule.json');
    cli(root, 'schedule', '--start', '2027-01-04', '--out', file);
    expect(load(file)).toEqual(made);
    const move = plan({ op: 'shift', id: 'DEMO', days: 7 });
    expect((await mcp.call('gantt_apply', { proposal: move })).text).toContain('Dry run.');

    edit(root, EVENINGS, () => evenings('MO,WE,TH'));
    const before = everything(root);
    // A new server has no memory of the plan. The plan carries its own.
    for (const session of [mcp, await agent(root)]) {
      const answer = await session.call('gantt_apply', { proposal: made, write: true });
      expect([answer.isError, answer.text.includes('Evenings changed since this plan was checked.')]).toEqual([true, true]);
    }
    expect(cli(root, 'apply', '--file', file, '--write').code).toBe(3);
    expect((await mcp.call('gantt_apply', { proposal: move, write: true })).text).toContain('instead of 2027-01-12 19:00');
    expect(everything(root)).toEqual(before);
    await mcp.call('gantt_apply', { proposal: move });
    expect((await mcp.call('gantt_apply', { proposal: move, write: true })).text).toContain('Wrote 1 note');
  });

  it('notices a new conflict with a task the plan does not move', () => {
    const root = scratchVault({ ...notes, 'NEXT.md': work('NEXT', 'Studio work', '2027-01-11', '2027-01-11', 60, after('DEMO')) }, files, planner);
    const { basis } = evaluate(root, plan({ op: 'set_dates', id: 'NEXT', scheduled: '2027-01-06', due: '2027-01-06' }));
    expect(basis).toMatchObject({ conflicts: 0, tasks: { NEXT: { calendar: 'Studio' } } });
    closeTuesday(root);
    const { report } = evaluate(root, { ...plan({ op: 'set_dates', id: 'NEXT', scheduled: '2027-01-06', due: '2027-01-06' }), basis });
    expect(report.errors.map(e => [e.kind, e.message])).toEqual([['stale', 'This plan would now leave 1 dependency conflict(s). It left 0 when it was checked.']]);
  });

  it('notices a start worked back from the due date, and a link that breaks without moving anything', () => {
    const root = make();
    const back = plan({ op: 'set_dates', id: 'DEMO', scheduled: null, due: '2027-01-05T19:00' });
    const { basis } = evaluate(root, back);
    expect(basis!.tasks['DEMO']!.start).toBe('2027-01-04T18:00');
    edit(root, EVENINGS, () => evenings('SU,TU'));
    expect(evaluate(root, { ...back, basis }).report.errors[0]!.message).toContain('DEMO would now start 2027-01-03 18:00 instead of 2027-01-04 18:00.');

    // This calendar has the vault default's own hours. Without the link the dates hold, but only by chance.
    fs.writeFileSync(at(root, 'Calendars/Plain.md'), calendar('MO,TU,WE,TH,FR', '09:00-17:00').replace(/non_working:[^]*?---/, '---'));
    edit(root, 'TaskNotes/Tasks/DRAW.md', text => text.replace('status:', 'calendar: "[[Plain]]"\nstatus:'));
    const same = plan({ op: 'set_dates', id: 'DRAW', due: '2027-01-08' });
    const checked = evaluate(root, same).basis;
    fs.rmSync(at(root, 'Calendars/Plain.md'));
    expect(evaluate(root, { ...same, basis: checked }).report.errors[0]!.message).toBe(
      'DRAW needs a calendar again. calendar: no note matches “Plain”. Link an existing calendar note or clear the property.');
  });

  it('keeps the checks of two vaults apart, and saves no plan that has errors', async () => {
    const open = make();
    const closed = make();
    closeTuesday(closed);
    const mcp = connect(null);
    servers.push(mcp);
    await mcp.open();
    await mcp.call('gantt_validate', { vault: open, proposal });
    const move = { vault: closed, proposal: plan({ op: 'set_dates', id: 'DEMO', scheduled: '2027-01-04T18:00', due: '2027-01-06T19:00' }) };
    await mcp.call('gantt_validate', { ...move, vault: open });
    expect((await mcp.call('gantt_apply', { ...move, write: true })).text).toContain('Wrote 1 note');

    const out = scratch('out.json');
    const { code, text } = cli(open, 'validate', '--file', scratch('bad.json', plan({ op: 'shift', id: 'NOPE', days: 1 })), '--out', out);
    expect([code, fs.existsSync(out), text.includes('The proposal was not saved')]).toEqual([3, false, true]);
  });

  it('only mentions a change that moves nothing in the plan', () => {
    const root = make();
    const checked = scratch('checked.json');
    cli(root, 'validate', '--file', scratch('plan.json', plan(...proposal.operations, { op: 'set_status', id: 'CUT', status: 'done' })), '--out', checked);
    expect(Object.keys(load(checked).basis!.tasks)).toEqual(['DEMO']);
    // A holiday gets another name, and the workshop's hours change. Neither decides a date here.
    edit(root, EVENINGS, () => evenings(undefined, undefined, 'Holiday'));
    edit(root, 'Calendars/Workshop.md', () => calendar('MO', '09:00-10:00'));
    expect(cli(root, 'validate', '--file', checked).text).not.toContain('since this plan');
    edit(root, EVENINGS, () => evenings(undefined, '2028-01-03'));
    const { code, text } = cli(root, 'apply', '--file', checked, '--write');
    expect([code, text.includes('Evenings changed since this plan was checked. The dates of DEMO still hold.')]).toEqual([0, true]);
  });

  it('compares an edited plan with its own check, and refuses a damaged one', () => {
    const root = make();
    const vault = readVault(root);
    const { proposal: made } = scheduleFor(vault, applyScope(vault, {}), { start: parseTaskDate('2027-01-04'), deadline: null, level: false });
    const operations = made.operations.map(op => op.op === 'set_dates' && op.id === 'DRAW' ? { ...op, scheduled: '2027-01-11', due: '2027-01-11' } : op);
    expect(evaluate(root, made).report.ok).toBe(true);
    expect(evaluate(root, { ...made, operations }).report.errors.map(e => e.message).join()).toContain('Its dates or estimate changed since this plan was checked.');
    expect(evaluate(root, { ...made, operations, basis: undefined }).report.ok).toBe(true);
    for (const basis of [null, 'yes', {}, { conflicts: 0 }, { conflicts: 0, tasks: { DEMO: {} } }, { conflicts: 0, tasks: { DEMO: null } }]) {
      const { errors } = evaluate(root, { ...proposal, basis }).report;
      expect(errors.map(e => e.message).join()).toContain('`basis` cannot be read');
    }
  });

  it('writes nothing outside the notes a plan names', async () => {
    const root = make();
    const before = everything(root);
    const mcp = await agent(root);
    await mcp.call('gantt_snapshot', {});
    await mcp.call('gantt_validate', { proposal });
    await mcp.call('gantt_schedule', { start: '2027-01-04', level: true });
    await mcp.call('gantt_apply', { proposal });
    cli(root, 'validate', '--file', scratch('plan.json', proposal), '--out', scratch('out.json'));
    expect(everything(root)).toEqual(before);
    await mcp.call('gantt_apply', { proposal: plan({ op: 'shift', id: 'CUT', days: 3 }), write: true });
    const now = everything(root);
    expect(Object.keys(now).filter(name => now[name] !== before[name])).toEqual(['TaskNotes/Tasks/CUT.md']);
  });
});

describe('the chart’s own confirmation', () => {
  it('compares hours and days off, not names', () => {
    const base = studio.calendar;
    expect(calendarKey({ ...base, holidayNames: new Map([['2027-01-01', 'Other']]) })).toBe(calendarKey(base));
    expect(calendarKey({ ...base, holidays: new Set([...base.holidays].reverse()) })).toBe(calendarKey(base));
    expect(calendarKey({ ...base, intervals: [{ start: 540, end: 1020 }] })).toBe(calendarKey(base));
    const others = [shop.calendar, { ...base, dayEndMinutes: 1080 }, { ...base, holidays: new Set<string>() }, { ...base, intervals: [{ start: 540, end: 720 }, { start: 780, end: 1020 }] }];
    expect(new Set([base, ...others].map(calendarKey)).size).toBe(5);
  });

  it.each([true, false])('stops if a calendar changes while it is open (%s)', async changes => {
    clearNotices();
    let own = studio.calendar;
    const update = vi.fn(async () => {});
    const host = {
      bridge: { api: { tasks: { update } }, isWritable: true, readDates: async () => ({ scheduled: '2027-01-08' }) },
      isSafeMode: () => false, confirmThreshold: () => 0,
      dateOptions: (file: string) => ({ calendar: file === 'Tasks/Draw.md' ? own : shop.calendar, dueDateInclusive: true }),
      confirm: async () => { own = changes ? shop.calendar : { ...own }; return true; }
    } as unknown as WriterHost;
    const change = (file: string) => ({
      patch: { path: file, scheduled: '2027-01-11' }, inverse: { path: file, scheduled: '2027-01-08' }, description: file
    });
    const result = await new GanttWriter(host).apply([change('Tasks/Draw.md'), change('Tasks/Cut.md')], { label: 'Move' });
    expect([result.cancelled, result.written, update.mock.calls.length]).toEqual(changes ? [true, 0, 0] : [false, 2, 2]);
    expect(notices.join()).toBe(changes ? 'TaskNotes Gantt Planner: nothing was changed. The working calendar for Draw changed while you were deciding. Check the new dates and try again.' : '');
  });
});
