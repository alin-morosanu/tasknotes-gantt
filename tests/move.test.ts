import { it, expect, describe } from 'vitest';
import { work, geometry, at } from './fixtures/workshop';
import { normalizeTask } from '../src/data/normalize';
import { CATALOG } from './fixtures/tasks';
import { DEFAULT_CALENDAR, workMinutesBetween } from '../src/model/calendar';
import { computeBars, barDurationDays } from '../src/model/geometry';
import { planMove, type MoveContext } from '../src/model/move';
import { dragSteps, dragThreshold, editStep, type MinuteStep } from '../src/model/minute-move';
import { buildAdjacency } from '../src/model/graph';
import { formatEditTime, formatTaskDate, MINUTE_MS, parseTaskDate } from '../src/model/dates';
import type { DragMode } from '../src/model/reschedule';
import type { Edge, GanttTask } from '../src/types';

const thu = '2026-12-31', holiday = '2027-01-01', sat = '2027-01-02', mon = '2027-01-04';
const a = work('A', thu, thu);
const b = work('B', sat, sat);
const c = work('C', mon, mon);

// Find the first copy of a repeated local minute. London repeats 01:00,
// Berlin repeats 02:00 and Lord Howe repeats just half an hour.
function repeatedMinute(): number | undefined {
  for (const day of ['2027-10-31', '2027-11-07', '2027-04-04']) {
    const start = at(day);
    const offset = new Date(start).getTimezoneOffset();
    for (let ms = start; ms < start + 6 * 60 * MINUTE_MS; ms += MINUTE_MS) {
      const change = new Date(ms).getTimezoneOffset() - offset;
      if (change > 0) return ms - change * MINUTE_MS;
    }
  }
  return undefined;
}
const repeated = repeatedMinute();

function context(tasks: GanttTask[], edges: Edge[] = [], over: Partial<MoveContext> = {}): MoveContext {
  const bars = computeBars(tasks, { ...geometry, ...over });
  return {
    ...geometry, tasks: new Map(tasks.map(t => [t.path, t])), bars,
    adjacency: buildAdjacency([...bars.keys()], edges), excluded: new Set<string>(),
    snapToWorkingDays: true, workingDayScheduling: true, cascadeDependents: true, ...over
  };
}

function move(tasks: GanttTask[], delta: number, mode: DragMode = 'move', over: Partial<MoveContext> = {}) {
  return planMove({ paths: new Set(tasks.map(t => t.path)), anchor: tasks[0]!.path, mode, delta },
    context(tasks, [], over));
}

describe('hourly edits', () => {
  const timed = work('A', thu + 'T09:10', thu + 'T10:40');
  function hourly(tasks: GanttTask[], delta: number, mode: DragMode = 'move', snap = false, step: MinuteStep = 15) {
    const ctx = context(tasks, [], { hourly: true, snapToWorkingDays: snap });
    return planMove({ paths: new Set(tasks.map(t => t.path)), anchor: tasks[0]!.path, mode, delta, step }, ctx);
  }

  it('rejects inverted source dates even when only a secondary task is inverted', () => {
    const inverted = work('B', thu + 'T16:00', thu + 'T10:00');
    for (const tasks of [[inverted], [timed, inverted]]) {
      const plan = hourly(tasks, 1);
      expect(plan.problem).toMatch(/B.*before/i);
      expect(plan.changes).toEqual([]);
    }
  });

  it('does not overwrite a mapped template value when resizing an inferred finish', () => {
    const catalog = { ...CATALOG, fieldMapping: { ...CATALOG.fieldMapping, due: 'deadline' } };
    const task = normalizeTask({ path: 'A', frontmatter: {
      scheduled: thu + 'T10:00', deadline: '{{deadline}}', timeEstimate: 60
    } }, { catalog, resolveLink: () => null });
    const plan = hourly([task], 1, 'resize-end');
    expect(plan.problem).toMatch(/due/i);
    expect(plan.changes).toEqual([]);
    expect(hourly([task], 1).changes[0]?.patch).toEqual({ path: 'A', scheduled: thu + 'T10:15' });
  });

  it('advances a date-only start to the next representable day for a precise cascade', () => {
    const first = work('A', thu + 'T07:00', thu + 'T08:00');
    const second = work('B', thu, thu + 'T09:00');
    const ctx = context([first, second], [
      { from: 'A', to: 'B', uid: 'A', reltype: 'FINISHTOSTART', gapMinutes: 0 }
    ], { hourly: true, workingDayScheduling: false, snapToWorkingDays: false });
    const plan = planMove({ paths: new Set(['A']), anchor: 'A', mode: 'move', delta: 1, step: 15 }, ctx);
    expect(plan.changes[1]?.patch).toEqual({ path: 'B', scheduled: holiday, due: holiday + 'T09:00' });
    expect(plan.bars.get('B')!.startMs).toBeGreaterThanOrEqual(plan.bars.get('A')!.endMs);
  });

  it('derives the stored deadline from an inferred start when a cascade crosses Friday close', () => {
    const first = work('A', '2027-01-08T15:00', '2027-01-08T16:00');
    const second = work('B', thu, '2027-01-08T17:00', { scheduled: null, timeEstimate: 60 });
    const ctx = context([first, second], [
      { from: 'A', to: 'B', uid: 'A', reltype: 'FINISHTOSTART', gapMinutes: 0 }
    ], { calendar: DEFAULT_CALENDAR, hourly: true, workingDayScheduling: false, snapToWorkingDays: false });
    const plan = planMove({ paths: new Set(['A']), anchor: 'A', mode: 'move', delta: 1, step: 15 }, ctx);
    expect(plan.changes[1]?.patch).toEqual({ path: 'B', due: '2027-01-11T09:15' });
    expect(plan.bars.get('B')!.startMs).toBe(plan.bars.get('A')!.endMs);
  });

  it.each([thu, thu + 'T09:00'])('rounds an exclusive due date only once for a start at %s', start => {
    const task = work('A', start, sat);
    const plan = move([task], 1, 'move', { dueDateInclusive: false });
    expect(plan.changes[0]?.patch.due).toBe(mon);
    expect(plan.bars.get('A')?.endMs).toBe(at(mon + 'T08:00'));
  });

  it.each([[-1, thu], [1, sat]] as const)('keeps the target day and working minutes from a holiday (%i)', (delta, day) => {
    const task = work('A', holiday + 'T09:00', sat);
    const plan = move([task], delta);
    const bar = plan.bars.get('A')!;
    expect(workMinutesBetween(geometry.calendar, bar.startMs, bar.endMs)).toBe(540);
    expect(plan.changes[0]?.patch).toEqual({ path: 'A', scheduled: day + 'T08:00', due: day });
  });

  it.each([
    [DEFAULT_CALENDAR, '2027-01-08T09:00', '2027-01-09T11:00', '2027-01-11T09:00', '2027-01-11T17:00'],
    [geometry.calendar, thu + 'T09:10', holiday + 'T16:15', sat + 'T09:10', sat + 'T18:00']
  ] as const)('keeps open minutes when snapping across a closure', (calendar, start, end, nextStart, nextEnd) => {
    const plan = move([work('A', start, end)], 1, 'move', { calendar });
    expect(plan.changes[0]?.patch).toEqual({ path: 'A', scheduled: nextStart, due: nextEnd });
    const bar = plan.bars.get('A')!;
    expect(workMinutesBetween(calendar, bar.startMs, bar.endMs)).toBe(workMinutesBetween(calendar, at(start), at(end)));
  });

  it('allows one step at the narrow end of Hour during a pinch', () => {
    expect(dragThreshold(278, 15)).toBeLessThanOrEqual(3);
    expect(dragSteps(3, 278, 15)).toBe(1);
    expect(dragThreshold(1152, 15)).toBe(4);
    expect(dragThreshold(1.6, 'day')).toBe(2);
  });

  it.each([15, 30, 60] as const)('rounds the pointer delta at %i minutes and uses the keyboard plan', step => {
    const pixels = step * 0.8;
    expect(dragSteps(-pixels / 2, 1152, step)).toBe(-1);
    expect(dragSteps(pixels * 0.4, 1152, step)).toBe(0);
    const pointer = hourly([timed], dragSteps(pixels * 1.3, 1152, step), 'move', false, step);
    expect(pointer).toEqual(hourly([timed], 1, 'move', false, step));
    expect(pointer.bars.get('A')!.startMs).toBe(at(thu + 'T09:10') + step * 60_000);
    expect(pointer.confirmTimes).toBeUndefined();
    expect(dragSteps(1152, 1152, 'day')).toBe(1);
    expect(editStep(timed, 'move', true, step)).toBe(step);
    expect(editStep(timed, 'move', false, step)).toBe('day');
    expect(editStep(a, 'move', true, step)).toBe('day');
  });

  it('moves over midnight and lunch, and only edits the chosen edge on a resize', () => {
    const night = work('A', thu + 'T23:45', holiday + 'T00:30');
    expect(hourly([night], 1).changes[0]!.patch).toEqual({
      path: 'A', scheduled: holiday + 'T00:00', due: holiday + 'T00:45'
    });
    const lunch = work('A', thu + 'T12:45', thu + 'T15:00');
    expect(hourly([lunch], 1).changes[0]!.patch.scheduled).toBe(thu + 'T13:00');
    expect(hourly([lunch], 1, 'move', true).changes[0]!.patch).toEqual({
      path: 'A', scheduled: thu + 'T14:00', due: thu + 'T15:15'
    });
    expect(hourly([lunch], -1, 'resize-end', true).changes[0]!.patch).toEqual({ path: 'A', due: thu + 'T14:45' });
    expect(hourly([lunch], 1, 'resize-start', true).changes[0]!.patch).toEqual({ path: 'A', scheduled: thu + 'T14:00' });
    expect(hourly([timed], 9, 'resize-start').problem).toContain('start after');
    expect(hourly([timed], -9, 'resize-end').changes).toEqual([]);
  });

  it.each([15, 30, 60] as const)('resizes all-day edges from their visible boundaries by %i minutes', step => {
    for (const mode of ['resize-start', 'resize-end'] as const) {
      const start = mode === 'resize-start';
      const field = start ? 'scheduled' : 'due';
      const increment = editStep(a, mode, true, step);
      expect(increment).toBe(step);
      expect(editStep(a, mode, false, step)).toBe('day');
      const pixels = (start ? 1 : -1) * step * 0.8;
      const plan = hourly([a], dragSteps(pixels, 1152, increment), mode, false, step);
      const target = (start ? at(thu) : at(holiday)) + (start ? step : -step) * MINUTE_MS;
      expect(plan.confirmTimes).toBe(true);
      expect(plan.changes[0]?.patch).toEqual({ path: 'A', [field]: formatTaskDate(target, false) });
      expect(plan.changes[0]?.inverse).toEqual({ path: 'A', [field]: thu });
      expect(plan.bars.get('A')).toMatchObject({
        displayStartMs: start ? target : at(thu), displayEndMs: start ? at(holiday) : target
      });
    }
  });

  it('uses the painted edge of a mixed task and the working boundary on a compact chart', () => {
    const mixed = work('A', thu + 'T11:45', thu);
    expect(hourly([mixed], -1, 'resize-end').changes[0]?.patch).toEqual({ path: 'A', due: thu + 'T23:45' });
    const ctx = context([a], [], { hourly: true, workingHoursOnly: true, snapToWorkingDays: false });
    const request = { paths: new Set(['A']), anchor: 'A', step: 15 } as const;
    const start = planMove({ ...request, mode: 'resize-start', delta: 1 }, ctx);
    const end = planMove({ ...request, mode: 'resize-end', delta: -1 }, ctx);
    expect(start.changes[0]?.patch).toEqual({ path: 'A', scheduled: thu + 'T08:15' });
    expect(end.changes[0]?.patch).toEqual({ path: 'A', due: thu + 'T17:45' });
  });

  it('holds an estimated opposite edge in place on resize and restores its absence on undo', () => {
    const startOnly = { ...timed, due: null, timeEstimate: 90 };
    const endOnly = { ...timed, scheduled: null, timeEstimate: 90 };
    const start = hourly([startOnly], 1, 'resize-start');
    const end = hourly([endOnly], -1, 'resize-end');
    expect(start.changes[0]?.patch).toEqual({ path: 'A', scheduled: thu + 'T09:25', due: thu + 'T10:40' });
    expect(start.changes[0]?.inverse).toEqual({ path: 'A', scheduled: thu + 'T09:10', due: null });
    expect(end.changes[0]?.patch).toEqual({ path: 'A', scheduled: thu + 'T09:10', due: thu + 'T10:25' });
    expect(end.changes[0]?.inverse).toEqual({ path: 'A', scheduled: null, due: thu + 'T10:40' });
    expect(start.confirmTimes && end.confirmTimes).toBe(true);
    expect(hourly([startOnly], 1).changes[0]?.patch).toEqual({ path: 'A', scheduled: thu + 'T09:25' });
  });

  it('keeps the displayed workday anchor when resizing a date-only estimate', () => {
    const startOnly = { ...a, due: null, timeEstimate: 90 };
    const endOnly = { ...a, scheduled: null, timeEstimate: 90 };
    const end = hourly([startOnly], 1, 'resize-end');
    const start = hourly([endOnly], -1, 'resize-start');
    expect(end.bars.get('A')).toMatchObject({
      displayStartMs: at(thu + 'T08:00'), displayEndMs: at(thu + 'T09:45')
    });
    expect(start.bars.get('A')).toMatchObject({
      displayStartMs: at(thu + 'T16:15'), displayEndMs: at(thu + 'T18:00')
    });
    expect(end.confirmTimes && start.confirmTimes).toBe(true);
    expect(end.changes[0]?.inverse).toEqual({ path: 'A', scheduled: thu, due: null });
    expect(start.changes[0]?.inverse).toEqual({ path: 'A', scheduled: null, due: thu });
  });

  it('walks backwards into open time and keeps closing instants valid for finishes', () => {
    const pm = work('A', thu + 'T14:00', thu + 'T16:00');
    expect(hourly([pm], -1, 'move', true).changes[0]!.patch).toEqual({
      path: 'A', scheduled: thu + 'T12:45', due: thu + 'T15:45'
    });
    const am = work('A', thu + 'T10:00', thu + 'T12:45');
    expect(hourly([am], 1, 'resize-end', true).changes[0]!.patch.due).toBe(thu + 'T13:00');
    expect(hourly([am], 2, 'resize-end', true).changes[0]!.patch.due).toBe(thu + 'T14:15');
  });

  it('uses one working offset for the group across both lunch and a holiday', () => {
    const anchor = work('A', thu + 'T12:45', thu + 'T15:00');
    const other = work('B', thu + 'T17:45', thu + 'T18:00');
    const plan = hourly([anchor, other, anchor], 1, 'move', true);
    expect(plan.changes.map(c => c.patch.scheduled)).toEqual([thu + 'T14:00', sat + 'T08:00']);
    expect(plan.changes[1]!.patch.due).toBe(sat + 'T08:15');
    expect(plan.changes[1]!.inverse.due).toBe(thu + 'T18:00');
  });

  it('requests confirmation for converted clock values, preserving dates and absent fields on undo', () => {
    const selection = hourly([timed, b], 1);
    expect(selection.confirmTimes).toBe(true);
    expect(selection.changes[1]!.patch).toEqual({ path: 'B', scheduled: sat + 'T08:15', due: sat + 'T18:15' });
    expect(selection.changes[1]!.inverse).toEqual({ path: 'B', scheduled: sat, due: sat });
    const inferred = { ...timed, timeEstimate: 90, due: null };
    const resize = hourly([inferred], 1, 'resize-end');
    expect(resize.confirmTimes).toBe(true);
    expect(resize.changes[0]!.patch).toEqual({ path: 'A', due: thu + 'T10:55' });
    expect(resize.changes[0]!.inverse).toEqual({ path: 'A', due: null });
    expect(hourly([inferred], 1).changes[0]!.patch).toEqual({ path: 'A', scheduled: thu + 'T09:25' });
    const dueOnly = { ...timed, timeEstimate: 90, scheduled: null };
    expect(hourly([dueOnly], 1).changes[0]!.patch).toEqual({ path: 'A', due: thu + 'T10:55' });
    const milestone = { ...inferred, timeEstimate: 0 };
    expect(hourly([milestone], 1, 'resize-end').changes).toEqual([]);
    expect(hourly([milestone], 1).bars.get('A')!.endMs).toBe(at(thu + 'T09:25'));
  });

  it('cascades once to timed successors and moves selected dependents only once', () => {
    const tasks = [timed, work('B', thu + 'T10:40', thu + 'T11:00'), work('C', thu + 'T11:00', thu + 'T11:30')];
    const edges: Edge[] = [['A', 'B'], ['B', 'C']].map(([from, to]) =>
      ({ from: from!, to: to!, uid: from!, reltype: 'FINISHTOSTART', gapMinutes: 0 }));
    for (const workingDayScheduling of [false, true]) {
      const plan = planMove({ paths: new Set(['A', 'B']), anchor: 'A', mode: 'move', step: 15, delta: 1 },
        context(tasks, edges, { hourly: true, workingDayScheduling }));
      expect(plan.primaryCount).toBe(2);
      expect(plan.changes.map(change => change.patch.scheduled)).toEqual([
        thu + 'T09:25', thu + 'T10:55', thu + 'T11:15'
      ]);
    }
  });

  it('retains milliseconds and offsets, and refuses ambiguous local edits as a batch', () => {
    const start = '2027-10-31T00:55:20.123+01:00';
    const explicit = work('B', start, null, { timeEstimate: 30 });
    const moved = hourly([explicit], 1).changes[0]!;
    expect(moved.patch.scheduled).toBe('2027-10-31T01:10:20.123+01:00');
    expect(moved.inverse.scheduled).toBe(start);
    if (repeated !== undefined) {
      const before = formatTaskDate(repeated - 5 * MINUTE_MS, false);
      const result = hourly([timed, work('B', before, null)], 1);
      expect(result.changes).toEqual([]);
      expect(result.problem).toContain('occurs twice');
    }
  });
});

describe('a shared preview and write plan', () => {
  it('uses the initiating bar to count open dates, in either direction', () => {
    for (const delta of [1, 2]) {
      const result = move([a, b, a], delta);
      expect(result.changes.map(p => p.patch.scheduled)).toEqual([sat, mon]);
      expect(result.tasks.get('A')?.due?.raw).toBe(sat);
      expect(result.bars.get('B')?.startMs).toBe(at(mon + 'T08:00'));
      const undo = move([...result.tasks.values()], -delta);
      expect(undo.changes.map(p => p.patch.due)).toEqual([thu, sat]);
    }
    expect(move([a, b], 0).changes).toEqual([]);
    expect(move([a], 1, 'move', { snapToWorkingDays: false }).changes[0]!.patch.scheduled).toBe(holiday);
  });

  it('preserves working duration and existing times and resizes only the requested edge', () => {
    const timed = work('A', thu + 'T09:10', sat + 'T16:15');
    const plan = move([timed], 1);
    expect(plan.changes[0]!.patch).toEqual({ path: 'A', scheduled: sat + 'T09:10', due: mon + 'T16:15' });
    expect(barDurationDays(plan.bars.get('A')!, geometry.calendar)).toBe(
      barDurationDays(context([timed]).bars.get('A')!, geometry.calendar));
    expect(move([timed], 1, 'resize-start').changes[0]?.patch).toEqual({ path: 'A', scheduled: sat + 'T09:10' });
    expect(move([timed], -1, 'resize-end').changes[0]?.patch).toEqual({ path: 'A', due: thu + 'T16:15' });
    expect(move([timed], 9, 'resize-start').changes).toEqual([]);
    expect(move([a], 1, 'resize-end').changes[0]?.patch).toEqual({ path: 'A', due: sat });
  });

  it('keeps estimates inferred and milestones at one instant', () => {
    const task = work('A', thu + 'T12:00', null, { timeEstimate: 120 });
    const plan = move([task], 1);
    expect(plan.changes[0]?.patch).toEqual({ path: 'A', scheduled: sat + 'T12:00' });
    expect(plan.bars.get('A')!.endMs).toBe(at(sat + 'T15:00'));
    const point = { ...task, timeEstimate: 0 };
    const bar = move([point], -1).bars.get('A')!;
    expect(bar.startMs).toBe(bar.endMs);
    expect(move([point], 1, 'resize-end').changes).toEqual([]);
  });

  it('leaves selected successors in the primary set and previews a downstream push once', () => {
    const edges: Edge[] = [['A', 'B'], ['B', 'C']].map(([from, to]) =>
      ({ from: from!, to: to!, uid: from!, reltype: 'FINISHTOSTART', gapMinutes: 0 }));
    const result = planMove({ paths: new Set(['B', 'A']), anchor: 'A', mode: 'move', delta: 1 },
      context([a, b, c], edges));
    expect(result.primaryCount).toBe(2);
    expect(result.changes.map(p => p.patch.path)).toEqual(['B', 'A', 'C']);
    expect(result.tasks.get('C')?.scheduled?.raw).toBe('2027-01-05');
    expect(result.changes[2]?.inverse.scheduled).toBe(mon);
  });

  it('retains raw offsets and refuses a repeated time without an offset', () => {
    const value = '2027-10-31T01:10:15.222+01:00';
    const original = parseTaskDate(value)!;
    expect(formatEditTime(original.ms, original)).toBe(value);
    if (repeated !== undefined) {
      expect(() => formatEditTime(repeated + 15 * MINUTE_MS)).toThrow('occurs twice');
    }
  });
});
