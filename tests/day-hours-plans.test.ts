import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { autoschedule } from '../src/agent/autoschedule';
import { renderBrief } from '../src/agent/brief';
import { applyScope, evaluateProposal, scheduleFor, snapshotFor } from '../scripts/cli/session';
import { readVault } from '../scripts/cli/vault';
import { exportCsv } from '../src/export/csv';
import { planConflictFixes } from '../src/model/autofix';
import { computeVariance } from '../src/model/baseline';
import { addWorkMinutes, DEFAULT_CALENDAR, workMinutesBetween, type TaskCalendar, type WorkingCalendar } from '../src/model/calendar';
import { parseWorkingHours } from '../src/model/calendar-input';
import { computeDailyLoad } from '../src/model/capacity';
import { formatTaskDate, parseTaskDate } from '../src/model/dates';
import { computeBars } from '../src/model/geometry';
import { buildAdjacency, buildEdges } from '../src/model/graph';
import { planMove, type MoveContext } from '../src/model/move';
import { automaticExclusions, type DragMode, type ReversiblePatch } from '../src/model/reschedule';
import { computeSchedule, floatDays } from '../src/model/schedule';
import { buildRows, DEFAULT_LAYOUT } from '../src/render/layout';
import { hoursBeside } from '../src/render/daily-time';
import { handoff } from '../src/render/handoff';
import { DEFAULT_SETTINGS } from '../src/settings/defaults';
import type { GanttTask, RelType } from '../src/types';
import { makeTask } from './fixtures/build';
import { connect } from './fixtures/mcp';
import { CATALOG } from './fixtures/tasks';
import { note, removeScratchVaults, scratchVault } from './fixtures/vault';

/**
 * Side projects around a day job. Monday to Wednesday evenings are 3h, Thursday and Friday 6h,
 * Saturday 7h with a long break, Sunday 3h. Monday is 4 January 2027.
 */
const at = (date: string) => parseTaskDate(date)!.ms;
const show = (ms: number) => formatTaskDate(ms, false);
const calendar = (name: string, over: Partial<WorkingCalendar>): TaskCalendar =>
  ({ name, note: `Calendars/${name}.md`, source: 'project', projects: [], calendar: { ...DEFAULT_CALENDAR, ...over } });
const [flexible, saturday, sunday] = [['15:00-21:00'], ['06:00-09:00', '15:00-19:00'], ['06:00-09:00']].map(parseWorkingHours);
const evenings = {
  workdays: Array<boolean>(7).fill(true), intervals: parseWorkingHours(['18:00-21:00']), dayStartMinutes: 1080, dayEndMinutes: 1260,
  hoursByDay: [sunday, undefined, undefined, undefined, flexible, flexible, saturday]
};
const side = calendar('Side projects', evenings);
const job = calendar('Day job', { dayStartMinutes: 360, dayEndMinutes: 840 });
const closed = (...days: string[]) => calendar('Side projects', { ...evenings, holidays: new Set(days) });

const work = (title: string, own: TaskCalendar, start: string, due: string | null, after: [string, string?][] = [], over: Partial<GanttTask> = {}) => makeTask({
  path: title, title, calendar: own, scheduled: parseTaskDate(start), due: parseTaskDate(due), timeEstimate: 180,
  dependencies: after.map(([uid, gap]) => ({ uid, path: uid, reltype: 'FINISHTOSTART' as const, ...(gap ? { gap } : {}) })), ...over
});
const geometry = { calendar: DEFAULT_CALENDAR, dueDateInclusive: true, defaultDurationMinutes: 480, todayMs: at('2027-01-04') };
const context = (tasks: GanttTask[], over: Partial<MoveContext> = {}): MoveContext & typeof geometry => ({
  ...geometry, tasks: new Map(tasks.map(t => [t.path, t])), bars: computeBars(tasks, geometry),
  adjacency: buildAdjacency(tasks.map(t => t.path), buildEdges(tasks).edges), excluded: automaticExclusions([], tasks),
  snapToWorkingDays: true, workingDayScheduling: true, cascadeDependents: true, ...over
});
const dates = (changes: readonly ReversiblePatch[]) => Object.fromEntries(changes.map(({ patch }) => [patch.path, [patch.scheduled, patch.due]]));
const repair = (tasks: GanttTask[]) => dates(planConflictFixes(context(tasks)).changes);
const move = (tasks: GanttTask[], id: string, delta: number, over: Partial<MoveContext> = {}, mode: DragMode = 'move', step: 'day' | 60 = 'day') =>
  planMove({ paths: new Set([id]), anchor: id, mode, delta, step }, context(tasks, over));
const schedule = (tasks: GanttTask[], workingDayScheduling = false) => computeSchedule({
  bars: computeBars(tasks, geometry), edges: buildEdges(tasks).edges, calendar: DEFAULT_CALENDAR, workingDayScheduling,
  calendarFor: id => tasks.find(t => t.path === id)!.calendar!.calendar
});

describe('work that crosses days of different lengths', () => {
  it.each([
    ['the next evening opens three hours earlier', side, '2027-01-06T18:00', '2027-01-06T21:00', undefined, '2027-01-07T15:00'],
    ['a delay runs through the Saturday break', side, '2027-01-08T18:00', '2027-01-08T21:00', 'PT4H', '2027-01-09T16:00'],
    ['the day job hands over on the same Friday', job, '2027-01-08T11:00', '2027-01-08T14:00', undefined, '2027-01-08T15:00'],
    ['Saturday hands over to Sunday', side, '2027-01-09T16:00', '2027-01-09T19:00', undefined, '2027-01-10T06:00']
  ])('%s', (_, own, start, due, gap, expected) => {
    const tasks = [work('First', own, start, due), work('Next', side, '2027-01-04T18:00', '2027-01-04T21:00', [['First', gap]])];
    const [from, to] = repair(tasks)['Next']! as [string, string];
    expect(from).toBe(expected);
    expect(workMinutesBetween(side.calendar, at(from), at(to))).toBe(180);

    const bars = computeBars(tasks, geometry);
    const end = (task: GanttTask) => ({ task, bar: bars.get(task.path)!, label: task.title });
    const [day, time] = expected.split('T') as [string, string];
    expect(handoff(buildEdges(tasks).edges[0]!, end(tasks[0]!), end(tasks[1]!), geometry)).toMatch(new RegExp(`from .*${Number(day.slice(8))}.*${time}`));
  });

  it('keeps the hours of work when a long day moves to short ones', () => {
    const tasks = [work('Build', side, '2027-01-09T06:00', '2027-01-09T19:00')];
    expect(dates(move(tasks, 'Build', 2).changes)).toEqual({ Build: ['2027-01-11T18:00', '2027-01-13T19:00'] });
    expect(dates(move(tasks, 'Build', 7).changes)).toEqual({ Build: ['2027-01-16T06:00', '2027-01-16T19:00'] });
    // Without snapping a drag keeps the clock times, as it always has.
    expect(dates(move(tasks, 'Build', 2, { snapToWorkingDays: false }).changes)).toEqual({ Build: ['2027-01-11T06:00', '2027-01-11T19:00'] });
  });

  it.each([
    ['opens later', '2027-01-09T06:00', 2, '2027-01-11T18:00'], ['is still open', '2027-01-08T16:00', 1, '2027-01-09T16:00'],
    ['has already closed', '2027-01-09T18:00', 1, '2027-01-10T06:00'], ['is on a break', '2027-01-10T08:00', -1, '2027-01-09T08:00'],
    ['is on a break after an open start', '2027-01-07T15:00', 2, '2027-01-09T15:00']
  ])('starts at an open time when the new day %s', (_, from, by, to) => {
    const end = show(addWorkMinutes(side.calendar, at(from), 60));
    const [start, due] = dates(move([work('Build', side, from, end)], 'Build', by).changes)['Build']! as [string, string];
    expect([start, workMinutesBetween(side.calendar, at(start), at(due))]).toEqual([to, 60]);
  });

  it('resizes to the hours of the day it reaches', () => {
    const tasks = [work('Build', side, '2027-01-08T15:00', '2027-01-08T21:00')];
    expect(dates(move(tasks, 'Build', 1, {}, 'resize-end').changes)).toEqual({ Build: [undefined, '2027-01-09T19:00'] });
    expect(dates(move(tasks, 'Build', 2, {}, 'resize-end').changes)).toEqual({ Build: [undefined, '2027-01-10T09:00'] });
    expect(dates(move(tasks, 'Build', -2, {}, 'resize-start').changes)).toEqual({ Build: ['2027-01-06T18:00', undefined] });
  });

  it('keeps an all-day task as many days long, in both directions', () => {
    let task = work('Review', side, '2027-01-04', '2027-01-04');
    for (const day of ['2027-01-09', '2027-01-11', '2027-01-09', '2027-01-10']) {
      const by = Math.round((at(day) - at(task.scheduled!.raw)) / 864e5);
      expect(dates(move([task], 'Review', by).changes)).toEqual({ Review: [day, day] });
      task = work('Review', side, day, day);
    }
    const weekend = work('Fair', side, '2027-01-09', '2027-01-10');
    expect(dates(move([weekend], 'Fair', 2).changes)).toEqual({ Fair: ['2027-01-11', '2027-01-12'] });
  });

  it('pushes, hands over and plans an all-day task by the same number of days', () => {
    const tasks = [work('First', side, '2027-01-10', '2027-01-10'), work('Fair', side, '2027-01-08', '2027-01-09', [['First']])];
    expect(repair(tasks)).toEqual({ Fair: ['2027-01-11', '2027-01-12'] });
    const nodes = schedule(tasks).nodes;
    expect(show(nodes.get('Fair')!.ef)).toBe('2027-01-12T21:00');
    const finish = [tasks[0]!, { ...tasks[1]!, dependencies: [{ uid: 'First', path: 'First', reltype: 'FINISHTOFINISH' as const }] }];
    expect(repair(finish)).toEqual({ Fair: ['2027-01-09', '2027-01-10'] });
    for (const workingDayScheduling of [true, false]) {
      const { spans } = autoschedule({ tasks, settings: { ...DEFAULT_SETTINGS, workingDayScheduling }, catalog: CATALOG, now: at('2027-01-04'), startMs: at('2027-01-08') });
      expect(Object.fromEntries([...spans].map(([id, span]) => [id, span.dates]))).toMatchObject({
        First: { scheduled: '2027-01-08', due: '2027-01-08' }, Fair: { scheduled: '2027-01-09', due: '2027-01-10' } });
    }
  });

  it('carries waiting work along, and can put everything back', () => {
    const tasks = [work('Build', side, '2027-01-08T15:00', '2027-01-08T21:00'), work('Test', side, '2027-01-09T06:00', '2027-01-09T19:00', [['Build']])];
    const { changes } = move(tasks, 'Build', 1);
    expect(dates(changes)).toEqual({ Build: ['2027-01-09T15:00', '2027-01-10T08:00'], Test: ['2027-01-10T08:00', '2027-01-12T21:00'] });
    expect(changes.map(({ inverse }) => [inverse.path, inverse.scheduled, inverse.due])).toEqual(
      tasks.map(task => [task.path, show(task.scheduled!.ms), show(task.due!.ms)]));
  });

  it('skips a Saturday holiday and opens Sunday at its own time', () => {
    const own = closed('2027-01-09');
    expect(repair([work('First', own, '2027-01-08T18:00', '2027-01-08T21:00'), work('Next', own, '2027-01-08T15:00', '2027-01-08T21:00', [['First']])]))
      .toEqual({ Next: ['2027-01-10T06:00', '2027-01-11T21:00'] });
  });

  it.each(['2027-03-12', '2027-03-26', '2027-10-29', '2027-11-05'])('ends on Sunday at 09:00 across the weekend of %s', friday => {
    // These are the clock changes in London and New York. Saturday and Sunday keep their hours.
    const sunday = formatTaskDate(new Date(Number(friday.slice(0, 4)), Number(friday.slice(5, 7)) - 1, Number(friday.slice(8)) + 2).getTime(), true);
    const bar = computeBars([work('Long', side, `${friday}T17:00`, null, [], { timeEstimate: 14 * 60 })], geometry).get('Long')!;
    expect(show(bar.endMs)).toBe(`${sunday}T09:00`);
  });

  it('follows the day job after its calendar is swapped, without moving a saved date', () => {
    const task = work('Report', side, '2027-01-09T06:00', '2027-01-09T19:00');
    const bars = [side, job].map(own => computeBars([{ ...task, calendar: own }], geometry).get('Report')!);
    expect(bars[1]).toEqual(bars[0]);
    expect(dates(move([{ ...task, calendar: job }], 'Report', 2).changes)['Report']![0]).toBe('2027-01-11T06:00');
  });
});

describe('figures for days of different lengths', () => {
  // Plan runs to Sunday morning. Notes can wait from Wednesday evening until Saturday at 16:00.
  const tasks = [
    work('Notes', side, '2027-01-06T18:00', '2027-01-06T21:00'),
    work('Build', side, '2027-01-06T18:00', '2027-01-09T19:00', [], { timeEstimate: 22 * 60 }),
    work('Ship', side, '2027-01-10T06:00', '2027-01-10T09:00', [['Notes'], ['Build']])
  ];

  it('measures float by the days it covers', () => {
    const node = schedule(tasks).nodes.get('Notes')!;
    expect([show(node.es), show(node.ls)]).toEqual(['2027-01-06T18:00', '2027-01-09T16:00']);
    expect(node.totalFloat).toBe((3 + 6 + 6 + 4) * 60);
    expect(floatDays(side.calendar, node)).toBeCloseTo(3 + 4 / 7);
  });

  const after = (uid: string, reltype: RelType = 'FINISHTOSTART', gap?: string) => ({ uid, path: uid, reltype, ...(gap ? { gap } : {}) });
  const linked = (title: string, start: string, due: string | null, timeEstimate: number, ...dependencies: ReturnType<typeof after>[]) =>
    work(title, side, start, due, [], { timeEstimate, dependencies });
  const times = (list: GanttTask[], title: string) => {
    const node = schedule(list, true).nodes.get(title)!;
    return { early: [show(node.es), show(node.ef)], late: [show(node.ls), show(node.lf)], float: node.totalFloat };
  };

  it.each([
    // An hour before Saturday opens is Friday at 20:00. Friday's close and Saturday's opening are one moment.
    ['a lead', '2027-01-09', 'STARTTOSTART', '-PT1H', 900, '2027-01-09T06:00'],
    ['a finish that waits for a start', '2027-01-11', 'STARTTOFINISH', undefined, 180, '2027-01-11T18:00']
  ] as const)('gives an all-day task no negative float through %s', (_, day, reltype, gap, minutes, latest) => {
    const plan = [
      linked('Fair', day, day, 180), linked('Long', '2027-01-04T18:00', null, minutes, after('Fair', reltype, gap)),
      linked('End', '2027-01-04T18:00', null, 900, after('Long', 'FINISHTOSTART', 'PT1H'))
    ];
    expect(times(plan, 'Fair')).toMatchObject({ late: [latest, expect.anything() as string], float: 0 });
  });

  it('starts an all-day task at an opening and ends it at a closing', () => {
    const half = linked('Half', '2027-01-09T06:00', '2027-01-09T08:00', 120);
    // Half of Saturday is gone, so the earliest whole day is Sunday.
    expect(times([half, linked('Fair', '2027-01-07', '2027-01-07', 180, after('Half'))], 'Fair').early).toEqual(['2027-01-10T06:00', '2027-01-10T09:00']);
    // It has to finish after 08:00 on Saturday, and Friday is too early.
    expect(times([half, linked('Fair', '2027-01-07', '2027-01-07', 180, after('Half', 'FINISHTOFINISH'))], 'Fair').early)
      .toEqual(['2027-01-09T06:00', '2027-01-09T19:00']);
    // The plan ends at 08:00 on Saturday, so Friday is the last whole day.
    const first = linked('First', '2027-01-06T18:00', '2027-01-06T21:00', 180);
    expect(times([first, linked('Fair', '2027-01-07', '2027-01-07', 180, after('First')), linked('Long', '2027-01-07T15:00', null, 14 * 60, after('First'))], 'Fair'))
      .toEqual({ early: ['2027-01-07T15:00', '2027-01-07T21:00'], late: ['2027-01-08T15:00', '2027-01-08T21:00'], float: 360 });
    // It may start no later than 08:00 on Saturday, which still allows Saturday.
    const last = linked('Last', '2027-01-09T08:00', '2027-01-09T19:00', 300, after('Half'), after('Fair', 'STARTTOSTART'));
    const end = linked('End', '2027-01-10T06:00', '2027-01-10T09:00', 180, after('Last'));
    expect(times([half, linked('Fair', '2027-01-07', '2027-01-07', 180), last, end], 'Fair').late[0]).toBe('2027-01-09T06:00');
  });

  it('measures an overlap in the days of the task that has to wait', () => {
    const early = work('Early', side, '2027-01-09T06:00', '2027-01-09T19:00', [['Build']]);
    expect(schedule([tasks[1]!, early]).violations).toMatchObject([{ overlapMinutes: 420, overlapDays: 1 }]);
  });

  it('measures a slip from the baseline in whole days', () => {
    const bar = computeBars([work('Late', side, '2027-01-09T06:00', '2027-01-09T19:00')], geometry).get('Late')!;
    const [rawStart, rawEnd] = ['2027-01-08T15:00', '2027-01-08T21:00'] as const;
    const baseline = { start: parseTaskDate(rawStart)!, end: parseTaskDate(rawEnd)!, rawStart, rawEnd };
    expect(computeVariance(bar, baseline, side.calendar)).toMatchObject({ startDays: 1, endDays: 1 });
  });

  it('puts the work on the hours that are open', () => {
    const long = [work('Long', side, '2027-01-08T17:00', null, [], { timeEstimate: 600 })];
    const { days } = computeDailyLoad(long, computeBars(long, geometry), DEFAULT_CALENDAR, 480);
    expect([...days].map(([day, load]) => [new Date(day).getDate(), Math.round(load)])).toEqual([[8, 240], [9, 360]]);
  });

  it('shows hours beside days only when the days differ', () => {
    expect([side, job].map(own => hoursBeside(own.calendar, 390))).toEqual(['6h30', '']);
    expect(hoursBeside(side.calendar, 0)).toBe('');
  });

  it('adds hours to the CSV only for a calendar whose days differ', () => {
    const csv = (own: TaskCalendar) => {
      const list = tasks.map(task => ({ ...task, calendar: own }));
      const bars = computeBars(list, geometry);
      return exportCsv(buildRows(list, bars, { ...DEFAULT_LAYOUT, groupBy: 'none' }, (a, b) => a.title.localeCompare(b.title)).rows, bars, {
        calendar: DEFAULT_CALENDAR, varianceFor: () => null, scheduleFor: id => schedule(list).nodes.get(id) ?? null
      }).split('\n').map(line => line.split(','));
    };
    const [head, ...rows] = csv(side);
    expect(head!.slice(-2)).toEqual(['Duration (hours)', 'Float (hours)']);
    expect(rows.map(row => [row[0], ...row.slice(-2)])).toEqual([['Build', '22.00', '0.00'], ['Notes', '3.00', '19.00'], ['Ship', '3.00', '0.00']]);
    expect(csv(job)[0]).toEqual(head!.slice(0, -2));
  });
});

describe('one calendar note, every way in', () => {
  const SIDE = 'Calendars/Side projects.md';
  const example = fs.readFileSync(new URL('../docs/examples/Side-projects.md', import.meta.url), 'utf8');
  const files = { [SIDE]: example, 'Projects/App.md': '# App\n' };
  const notes = {
    'Build.md': note('BUILD', { status: 'open', scheduled: '2027-01-08T17:00', timeEstimate: '600', projects: '["[[App]]"]' }),
    'Test.md': note('TEST', { status: 'open', scheduled: '2027-01-08T17:00', due: '2027-01-08T20:00', timeEstimate: '180', projects: '["[[App]]"]', blockedBy: '["[[Build]]"]' })
  };
  const assigned = { taskCalendars: true, calendarField: 'calendar', workingDayScheduling: true, projectCalendars: { 'Projects/App.md': SIDE } };
  const look = (root: string) => { const vault = readVault(root); const scope = applyScope(vault, {}); return snapshotFor(vault, scope, scope.tasks, at('2027-01-04')); };
  const plan = (root: string) => { const vault = readVault(root); const scope = applyScope(vault, {}); return scheduleFor(vault, scope, { start: parseTaskDate('2027-01-08T17:00'), deadline: null, level: false }).proposal; };
  const check = (root: string, proposal: unknown) => { const vault = readVault(root); return evaluateProposal(vault, applyScope(vault, {}), proposal).report; };
  const servers: { close: () => Promise<void> }[] = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) await server.close();
    removeScratchVaults();
    vi.restoreAllMocks();
  });
  const week = {
    Sunday: ['06:00-09:00'], Monday: ['18:00-21:00'], Tuesday: ['18:00-21:00'], Wednesday: ['18:00-21:00'],
    Thursday: ['15:00-21:00'], Friday: ['15:00-21:00'], Saturday: ['06:00-09:00', '15:00-19:00']
  };

  it('works as the calendar of a vault, a project or a task', () => {
    const ways: [Record<string, unknown>, Record<string, string>][] = [
      [{ calendarSource: 'note', calendarNote: SIDE, workingDayScheduling: true }, notes], [assigned, notes],
      [{ ...assigned, projectCalendars: {} }, Object.fromEntries(Object.entries(notes).map(([name, text]) => [name, text.replace('tags:', `calendar: "[[${SIDE.slice(0, -3)}]]"\ntags:`)]))]
    ];
    for (const [settings, tasks] of ways) {
      const snapshot = look(scratchVault(tasks, files, settings));
      const build = snapshot.tasks.find(task => task.path.endsWith('Build.md'))!;
      expect(build).toMatchObject({ end: { date: '2027-01-09' }, durationMinutes: 600, durationDays: 1.52 });
      const own = settings['calendarSource'] === 'note' ? snapshot.calendar : snapshot.calendars![0]!;
      expect(own).toMatchObject({ workingHours: ['18:00-21:00'], hoursByDay: week });
      expect(own.hoursPerDay).toBeCloseTo(31 / 7);
    }
  });

  it('describes the week once in the brief, with hours beside float', () => {
    const spare = note('SPARE', { status: 'open', scheduled: '2027-01-08T15:00', due: '2027-01-08T21:00', timeEstimate: '360', projects: '["[[App]]"]' });
    const end = note('END', { status: 'open', scheduled: '2027-01-10T06:00', due: '2027-01-10T09:00', timeEstimate: '180', projects: '["[[App]]"]', blockedBy: '["[[Spare]]", "[[Test]]"]' });
    const root = scratchVault({ ...notes, 'Spare.md': spare, 'End.md': end }, files, assigned);
    const snapshot = look(root);
    const slack = snapshot.tasks.find(task => task.path.endsWith('Spare.md'))!;
    const text = renderBrief(snapshot, { detail: [slack.id] });
    // All of Saturday and all but the end of Friday.
    expect([slack.floatDays, slack.floatMinutes]).toEqual([1.43, 540]);
    expect(text).toContain('| 1.43d (9h) |');
    expect(text).toContain('- float: 1.43 days (9h)');
    expect(text).toContain('Sunday 06:00–09:00; Monday, Tuesday, Wednesday 18:00–21:00; Thursday, Friday 15:00–21:00; Saturday 06:00–09:00, 15:00–19:00 (31h/week)');
    expect(text).not.toMatch(/Side projects.*h\/day/);
  });

  it('gives an agent the same figures', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(at('2027-01-04'));
    const root = scratchVault(notes, files, assigned);
    const mcp = connect(root);
    servers.push(mcp);
    await mcp.open();
    const { text } = await mcp.call('gantt_snapshot', { format: 'json' });
    expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(look(root))));
  });

  it('never moves a saved date, and refuses a plan made for other hours', () => {
    const root = scratchVault(notes, files, assigned);
    const proposal = plan(root);
    expect(check(root, proposal)).toMatchObject({ errors: [] });
    expect(check(root, proposal).changes.map(change => change.fields.map(field => field.after))).toContainEqual(expect.arrayContaining(['2027-01-09 18:00']));
    const saved = look(root).tasks.map(task => [task.id, task.start, task.durationMinutes]);

    const file = path.join(root, SIDE);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('15:00-19:00', '12:00-16:00'));
    expect(look(root).tasks.map(task => [task.id, task.start, task.durationMinutes])).toEqual(saved);
    expect(check(root, proposal).errors.length).toBeGreaterThan(0);
  });
});
