import { describe, expect, it } from 'vitest';
import { autoschedule } from '../src/agent/autoschedule';
import { renderBrief } from '../src/agent/brief';
import { buildSnapshot } from '../src/agent/snapshot';
import { DEFAULT_CALENDAR, type TaskCalendar } from '../src/model/calendar';
import { computeCapacity, computeDailyLoad, isOver } from '../src/model/capacity';
import { parseTaskDate } from '../src/model/dates';
import { computeBars } from '../src/model/geometry';
import { buildAdjacency, buildEdges } from '../src/model/graph';
import { planLevellingRun, type LevellingRunOptions } from '../src/model/levelling';
import { automaticExclusions, type ReversiblePatch } from '../src/model/reschedule';
import { computeSchedule } from '../src/model/schedule';
import { fitDetail, loadNotes, timeHeading } from '../src/render/daily-time';
import { DEFAULT_SETTINGS } from '../src/settings/defaults';
import type { GanttTask, RelType } from '../src/types';
import { makeTask } from './fixtures/build';
import { CATALOG } from './fixtures/tasks';
import { evenings, shop, studio } from './fixtures/teams';

// 2027-01-04 is a Monday. The studio is shut on Wednesday 6 January, the workshop is not.
const at = (date: string) => parseTaskDate(date)!.ms;
const unsettled: TaskCalendar = { ...studio, source: 'default', note: null, problem: 'Two projects disagree.' };
const geometry = { calendar: DEFAULT_CALENDAR, dueDateInclusive: true, defaultDurationMinutes: 480, todayMs: at('2027-01-04') };
type Link = [string, RelType?, string?];
const work = (
  title: string, calendar: TaskCalendar | undefined, start: string | null, due: string | null, minutes: number | null,
  after: Link[] = [], over: Partial<GanttTask> = {}
) => makeTask({
  path: title, title, ...(calendar && { calendar }), scheduled: parseTaskDate(start), due: parseTaskDate(due), timeEstimate: minutes,
  extra: { assignee: 'Avery' }, ...over,
  dependencies: after.map(([uid, reltype = 'FINISHTOSTART', gap]) => ({ uid, path: uid, reltype, ...(gap ? { gap } : {}) }))
});
const limits = { calendar: DEFAULT_CALENDAR, resourceField: 'assignee', defaultCapacityMinutes: 480, capacityOverrides: {}, includeCompleted: false };
const load = (tasks: GanttTask[], over = {}) => computeCapacity(tasks, computeBars(tasks, geometry), { ...limits, ...over });
const daily = (tasks: GanttTask[]) => computeDailyLoad(tasks, computeBars(tasks, geometry), DEFAULT_CALENDAR, 480);
/** Minutes by day of the month. */
const days = (loads: ReadonlyMap<number, number | { minutes: number }>) => Object.fromEntries(
  [...loads].map(([day, value]) => [new Date(day).getDate(), Math.round(typeof value === 'number' ? value : value.minutes)]));

const level = (tasks: GanttTask[], over: Partial<LevellingRunOptions> = {}) =>
  planLevellingRun(tasks, computeBars(tasks, geometry), {
    ...geometry, ...limits, adjacency: buildAdjacency(tasks.map(t => t.path), buildEdges(tasks).edges),
    excluded: automaticExclusions([], tasks), priorityWeight: t => t.priority === 'high' ? 2 : 1,
    floatMinutes: () => null, maxPushDays: 60, ...over
  });
const dates = (changes: readonly ReversiblePatch[]) =>
  Object.fromEntries(changes.map(({ patch }) => [patch.path, [patch.scheduled, patch.due]]));
const apply = (tasks: GanttTask[], patches: readonly { path: string; scheduled?: string | null; due?: string | null }[]) => tasks.map(task => {
  const patch = patches.find(p => p.path === task.path);
  return { ...task, scheduled: patch?.scheduled === undefined ? task.scheduled : parseTaskDate(patch.scheduled),
    due: patch?.due === undefined ? task.due : parseTaskDate(patch.due) };
});
const conflicts = (tasks: GanttTask[]) => computeSchedule({
  bars: computeBars(tasks, geometry), edges: buildEdges(tasks).edges, calendar: DEFAULT_CALENDAR,
  calendarFor: path => tasks.find(t => t.path === path)!.calendar?.calendar ?? DEFAULT_CALENDAR
}).violations.map(v => v.message);
const high = { priority: 'high' };

describe('one person across two teams', () => {
  const demo = work('Demo', evenings, '2027-01-04T18:00', null, 240);

  it('adds evening work to the day job and applies the limit once', () => {
    const tasks = [work('Job', studio, '2027-01-04', '2027-01-04', 480), demo];
    const avery = load(tasks).resources.get('Avery')!;
    expect(days(avery.days)).toEqual({ 4: 660, 5: 60 });
    expect([...avery.days.values()].map(day => Math.round(day.over))).toEqual([180, 0]);
    expect([avery.overloadedDays, avery.totalMinutes]).toEqual([1, 720]);
    expect(days(daily(tasks).days)).toEqual({ 4: 660, 5: 60 });
  });

  it('counts a task once however often it is listed, and once for each person on it', () => {
    const a = work('A', studio, '2027-01-04', '2027-01-04', 300);
    const b = work('B', shop, '2027-01-04', '2027-01-04', 300, [], { extra: { assignee: ['Avery', 'Blake', 'Avery'] } });
    const { resources } = load([a, b]);
    expect(days(resources.get('Avery')!.days)).toEqual({ 4: 600 });
    expect([...resources.get('Avery')!.days.values()][0]!.over).toBeCloseTo(120);
    expect([resources.get('Avery')!.taskCount, resources.get('Blake')!.totalMinutes]).toEqual([2, 300]);
    expect(days(daily([a, b, b]).days)).toEqual({ 4: 600 });
  });

  it('spreads work over the days its own team is open', () => {
    // Tuesday to Thursday. The studio is shut on Wednesday, so it has two days for 480 minutes.
    const span = (calendar: TaskCalendar | undefined) => days(daily([work('A', calendar, '2027-01-05', '2027-01-07', 480)]).days);
    expect(span(studio)).toEqual({ 5: 240, 7: 240 });
    expect(span(shop)).toEqual({ 5: 160, 6: 160, 7: 160 });
    expect(span(undefined)).toEqual({ 5: 160, 6: 160, 7: 160 });
    // Friday to Monday. Only the workshop opens on Saturday.
    expect(days(daily([work('A', shop, '2027-01-08', '2027-01-11', 480)]).days)).toEqual({ 8: 160, 9: 160, 11: 160 });
  });

  it('keeps overrides and the unlimited pile nobody owns', () => {
    const tasks = [work('A', shop, '2027-01-09', '2027-01-09', 600), work('B', shop, '2027-01-09', '2027-01-09', 600, [], { extra: {} })];
    const { resources } = load(tasks, { capacityOverrides: { Avery: 600 } });
    expect([...resources.values()].map(lane => [lane.label, lane.capacity, lane.overloadedDays]))
      .toEqual([['Avery', 600, 0], ['Unassigned', Infinity, 0]]);
    expect([isOver(480.4, 480), isOver(481, 480), isOver(1e9, Infinity)]).toEqual([false, true, false]);
  });
});

describe('estimates that do not fit', () => {
  const full = work('Full', evenings, '2027-01-04T18:00', '2027-01-04T21:00', 240);
  const shut = work('Shut', studio, '2027-01-06', '2027-01-06', 240, [], { extra: { assignee: ['Avery', 'Blake'] } });
  const bar = (task: GanttTask) => computeBars([task], geometry).get(task.path)!;

  it('keeps all the work and says what the window cannot hold', () => {
    const total = daily([full]);
    expect([days(total.days), total.excessMinutes, total.unallocatedMinutes]).toEqual([{ 4: 240 }, 60, 0]);
    expect(fitDetail(full, bar(full), DEFAULT_CALENDAR)).toBe('Estimate: 4h, but its dates have 3h of working time. 1h does not fit');
    expect(loadNotes(total, false)).toBe('1h of estimates do not fit between their dates. The days still count them.');
    const roomy = work('Roomy', evenings, '2027-01-04T18:00', '2027-01-05T21:00', 240);
    expect(fitDetail(roomy, bar(roomy), DEFAULT_CALENDAR)).toBeNull();
  });

  it('reports work on a closed day instead of inventing a day for it', () => {
    const result = load([shut, work('Unknown', studio, '2027-01-05', '2027-01-05', null)]);
    // Both people owe it. The chart as a whole counts it once. A missing estimate is separate.
    expect([result.unallocatedMinutes, result.unestimatedTotal, result.dayRange]).toEqual([240, 1, []]);
    expect([...result.resources.values()].map(lane => [lane.label, lane.unallocatedMinutes, lane.totalMinutes, lane.days.size]))
      .toEqual([['Avery', 240, 0, 0], ['Blake', 240, 0, 0]]);
    const total = daily([shut]);
    expect(timeHeading(total)).toBe('Planned time · 8h limit · 4h not placed');
    expect(loadNotes(total, true)).toBe('4h of estimates have no working time between their dates, so no day counts them. ' +
      'Only tasks that match the filters are counted.');
    expect(fitDetail(shut, bar(shut), DEFAULT_CALENDAR)).toBe('Estimate: 4h, with no working time between its dates');
    expect(fitDetail({ ...shut, completed: true }, bar(shut), DEFAULT_CALENDAR)).toBeNull();
  });

  it('adds nothing while assignments are off', () => {
    const tasks = [work('Sunday', undefined, '2027-01-10', '2027-01-10', 240), work('Full', undefined, '2027-01-04', '2027-01-04', 600)];
    const result = load(tasks);
    expect([result.unallocatedMinutes, result.excessMinutes]).toEqual([0, 0]);
    expect(timeHeading(daily(tasks))).toBe('Planned time · 8h limit');
    expect(loadNotes(result, false)).toBe('');
  });

  it('tells planning tools the same', () => {
    const snapshot = (tasks: GanttTask[]) => buildSnapshot({
      tasks, settings: DEFAULT_SETTINGS, catalog: CATALOG, now: geometry.todayMs, vaultPath: 'Fictional', scopeDescription: 'all', totalInVault: tasks.length
    });
    const both = snapshot([full, shut]);
    expect(both.resources.map(r => [r.name, r.totalHours, r.unallocatedHours, r.excessHours]))
      .toEqual([['Avery', 4, 4, 1], ['Blake', 0, 4, undefined]]);
    const brief = renderBrief(both);
    expect(brief).toContain('- **Blake**: 4h of estimates have no working time between their dates, so no day counts them.');
    expect(brief).toContain('- **Avery**: 1h of estimates do not fit between their dates. The days still count them.');
    const plain = snapshot([full, shut].map(({ calendar: _, ...task }): GanttTask => task)).resources[0]!;
    expect(Object.keys(plain)).not.toEqual(expect.arrayContaining(['unallocatedHours']));
    expect(Object.keys(plain)).not.toEqual(expect.arrayContaining(['excessHours']));
  });
});

describe('levelling across two teams', () => {
  it.each([false, true])('moves each task to a day its own team works (working time %s)', workingDayScheduling => {
    const pair = (calendar: TaskCalendar, day: string) => level([
      work('Keep', shop, day, day, 300, [], high), work('Move', calendar, day, day, 300)
    ], { workingDayScheduling });
    // From Tuesday the studio skips its closed Wednesday. From Friday only the workshop can use Saturday.
    expect(dates(pair(studio, '2027-01-05').patches)).toEqual({ Move: ['2027-01-07', '2027-01-07'] });
    expect(dates(pair(shop, '2027-01-05').patches)).toEqual({ Move: ['2027-01-06', '2027-01-06'] });
    expect(dates(pair(studio, '2027-01-08').patches)).toEqual({ Move: ['2027-01-11', '2027-01-11'] });
    expect(dates(pair(shop, '2027-01-08').patches)).toEqual({ Move: ['2027-01-09', '2027-01-09'] });
    // The Saturday is free but shut, so the task keeps its time of day on Monday.
    const timed = [work('Keep', shop, '2027-01-08', '2027-01-08', 300, [], high), work('Move', studio, '2027-01-08T10:30', null, 300)];
    expect(dates(level(timed, { workingDayScheduling }).patches)).toEqual({ Move: ['2027-01-11T10:30', undefined] });
    expect(pair(shop, '2027-01-08')).toMatchObject({ settled: true, overloadedDays: 0, waitingFor: [] });
  });

  it('closes a day for one team without overloading the other', () => {
    const tasks = [work('Draw', studio, '2027-01-05', '2027-01-05', 300), work('Cut', shop, '2027-01-05', '2027-01-05', 300, [], high),
      work('Ship', studio, '2027-01-07', '2027-01-07', 120, [['Draw']])];
    const closed = { ...studio, calendar: { ...studio.calendar, holidays: new Set(['2027-01-05', '2027-01-06']) } };
    const shut = tasks.map(task => task.calendar === studio ? { ...task, calendar: closed } : task);
    expect(load(shut).resources.get('Avery')).toMatchObject({ overloadedDays: 0, unallocatedMinutes: 300 });
    expect(level(shut).patches).toEqual([]);

    const run = level(tasks);
    expect(dates(run.patches)).toEqual({ Draw: ['2027-01-07', '2027-01-07'], Ship: ['2027-01-08', '2027-01-08'] });
    expect(run.patches.map(change => change.description)).toEqual([
      'Draw: start 2027-01-05 to 2027-01-07, due 2027-01-05 to 2027-01-07. Avery is over the daily limit on 2027-01-05.',
      'Ship: start 2027-01-07 to 2027-01-08, due 2027-01-07 to 2027-01-08. It must start after Draw. Its calendar is Studio.'
    ]);
    const after = apply(tasks, run.patches.map(change => change.patch));
    expect([conflicts(after), load(after).resources.get('Avery')!.overloadedDays]).toEqual([[], 0]);
    expect(apply(after, run.patches.map(change => change.inverse))).toEqual(tasks);
  });

  it('takes back a push that would break a link it cannot repair', () => {
    const tasks = (calendar: TaskCalendar, over: Partial<GanttTask> = {}, after: Link[] = [['Move']]) => [
      work('Keep', shop, '2027-01-04', '2027-01-04', 300, [], high), work('Move', shop, '2027-01-04', '2027-01-04', 300),
      work('Next', calendar, '2027-01-05', '2027-01-05', 60, after, over)
    ];
    expect(dates(level(tasks(shop)).patches)).toEqual({ Move: ['2027-01-05', '2027-01-05'], Next: ['2027-01-06', '2027-01-06'] });
    // A milestone at Monday's close cannot follow to Tuesday. The other task moves, or neither does.
    const monday = parseTaskDate('2027-01-04');
    const milestone = { extra: { ganttMilestone: true }, scheduled: monday, due: monday };
    const both: Link[] = [['Move'], ['Keep']];
    const result = (plan: GanttTask[]) => {
      const run = level(plan);
      return [dates(run.patches), run.overloadedDays, run.waitingFor.map(task => task.title)];
    };
    expect(result(tasks(shop, milestone))).toEqual([{ Keep: ['2027-01-05', '2027-01-05'] }, 0, []]);
    expect(result(tasks(shop, milestone, both))).toEqual([{}, 1, []]);
    expect(result(tasks(unsettled, {}, both))).toEqual([{}, 1, ['Next']]);
    // On its fallback this link already looks broken. That is a guess, so it still stops the push.
    const late = { scheduled: parseTaskDate('2027-01-01'), due: parseTaskDate('2027-01-01') };
    expect(result(tasks(unsettled, late, both))).toEqual([{}, 1, ['Next']]);
    // A milestone that was missed before is a conflict to settle separately.
    expect(result(tasks(shop, { ...milestone, ...late }, both))).toEqual([{ Move: ['2027-01-05', '2027-01-05'] }, 0, []]);
    expect(result(tasks(shop, { completed: true }))).toEqual([{ Move: ['2027-01-05', '2027-01-05'] }, 0, []]);
  });

  it('reports an overload nothing can clear, and never chases it', () => {
    const big = level([work('Big', shop, '2027-01-04', '2027-01-04', 600)]);
    expect(big).toMatchObject({ patches: [], settled: true, overloadedDays: 1 });
    // Linked finish to finish and finish to finish back in step, these two always share a day.
    const pair = [work('One', shop, '2027-01-04', '2027-01-04', 300), work('Two', shop, '2027-01-04', '2027-01-04', 300, [['One', 'STARTTOSTART'], ['One', 'FINISHTOFINISH']], high)];
    const run = level(pair);
    expect(run).toMatchObject({ patches: [], settled: false, overloadedDays: 1, rounds: 50 });
    // Without assigned calendars the last round still counts, as in 0.3.6.
    expect(level(pair.map(({ calendar: _, ...task }): GanttTask => task)).patches).toHaveLength(2);
  });

  it('does not hide work on a weekend to clear a day', () => {
    // No calendars assigned. Saturday has no load because nobody works, not because there is room.
    const tasks = [work('Keep', undefined, '2027-01-08', '2027-01-08', 300, [], high), work('Move', undefined, '2027-01-08', '2027-01-08', 300)];
    expect(dates(level(tasks).patches)).toEqual({ Move: ['2027-01-11', '2027-01-11'] });
  });

  it('levels a generated plan the same way and names what stays over', () => {
    const plan = (tasks: GanttTask[]) => autoschedule({
      tasks, settings: { ...DEFAULT_SETTINGS, workingDayScheduling: true }, catalog: CATALOG, now: at('2027-01-04'), startMs: at('2027-01-05'), level: true
    });
    const moved = plan([work('Keep', shop, null, null, 300, [], high), work('Move', studio, null, null, 300)]);
    expect([...moved.spans].map(([path, span]) => [path, span.dates?.scheduled])).toEqual([['Keep', '2027-01-05'], ['Move', '2027-01-07']]);
    expect(moved.notes.join('\n')).not.toContain('stay over');
    expect(plan([work('Big', shop, null, null, 600, [], { scheduled: parseTaskDate('2027-01-05'), due: parseTaskDate('2027-01-05') })]).notes.join('\n'))
      .toContain('1 day(s) stay over capacity, because nothing on them can move: Avery on 2027-01-05.');
  });
});

it('keeps the count and every link right when random mixed plans are levelled', () => {
  let seed = 7;
  const random = (below: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
  const one = <T>(values: readonly T[]) => values[random(values.length)]!;
  let moved = 0;
  for (let round = 0; round < 250; round++) {
    const tasks = Array.from({ length: 3 + random(3) }, (_, i) => {
      const day = `2027-03-${22 + random(5)}`;
      const [start, due] = one([[day, day], [day + 'T18:30', null], [day, null], [day, '2027-03-29']] as const);
      const after = Array.from({ length: i }, (_, j) => j).filter(() => !random(3)).map((j): Link =>
        [`t${j}`, one(['FINISHTOSTART', 'STARTTOSTART', 'FINISHTOFINISH'] as const), one([undefined, 'PT2H', '-PT1H'])]);
      return work(`t${i}`, one([studio, shop, evenings]), start, due, one([60, 180, 300, 480]), after);
    });
    const estimates = tasks.reduce((sum, task) => sum + task.timeEstimate!, 0);
    const total = daily(tasks);
    expect([...total.days.values()].reduce((sum, minutes) => sum + minutes, total.unallocatedMinutes)).toBeCloseTo(estimates);

    const before = new Set(conflicts(tasks));
    const run = level(tasks, { workingDayScheduling: !random(2) });
    const after = apply(tasks, run.patches.map(change => change.patch));
    const bars = computeBars(after, geometry);
    expect(conflicts(after).filter(message => !before.has(message))).toEqual([]);
    expect(load(after).resources.get('Avery')!.overloadedDays).toBe(run.overloadedDays);
    expect(new Set(run.patches.map(change => change.patch.path)).size).toBe(run.patches.length);
    for (const { patch } of run.patches) {
      moved += 1;
      const task = after.find(t => t.path === patch.path)!;
      const calendar = task.calendar!.calendar;
      const start = new Date(bars.get(patch.path)!.startMs);
      expect(calendar.workdays[start.getDay()]).toBe(true);
    }
  }
  expect(moved).toBeGreaterThan(50);
});
