import { describe, it, expect } from 'vitest';
import { at, calendar, geometry, work, workshop } from './fixtures/workshop';
import { computeBar, computeBars, barDurationDays } from '../src/model/geometry';
import { workMinutesBetween } from '../src/model/calendar';
import { computeCapacity, computeDailyLoad, spanByDay, UNASSIGNED } from '../src/model/capacity';
import { buildAdjacency } from '../src/model/graph';
import { computeSchedule } from '../src/model/schedule';
import { planLevellingRun } from '../src/model/levelling';
import { planConflictFixes } from '../src/model/autofix';
import { barAfterPatch, planCascade, planDrag, planPush } from '../src/model/reschedule';
import { computeVariance } from '../src/model/baseline';
import { parseTaskDate, parseDurationMinutes } from '../src/model/dates';
import { buildSnapshot } from '../src/agent/snapshot';
import { renderBrief } from '../src/agent/brief';
import { autoschedule, buildScheduleProposal } from '../src/agent/autoschedule';
import { buildIdMap } from '../src/agent/ids';
import { CATALOG } from './fixtures/tasks';
import type { Edge, GanttTask } from '../src/types';

const thu = '2026-12-31';
const sat = '2027-01-02';
const mon = '2027-01-04';
const day = (id: string, date = thu) => work(id, date, date);
const fs: Edge = { from: 'A', to: 'B', uid: 'A', reltype: 'FINISHTOSTART', gapMinutes: 0 };
const capacity = {
  calendar, resourceField: 'assignee', defaultCapacityMinutes: 480,
  capacityOverrides: { Alex: 540 }, includeCompleted: false
};

function context(tasks: GanttTask[], edges = [fs], inclusive = true) {
  const bars = computeBars(tasks, { ...geometry, dueDateInclusive: inclusive });
  return {
    tasks: new Map(tasks.map(t => [t.path, t])), bars,
    adjacency: buildAdjacency([...bars.keys()], edges), excluded: new Set<string>(),
    workingDayScheduling: true, calendar, dueDateInclusive: inclusive
  };
}

describe('workshop calendar across scheduling and workload', () => {
  it('uses only open minutes for an inferred end, duration and baseline variance', () => {
    const task = work('A', thu + 'T12:00', null, { timeEstimate: 120 });
    const bar = computeBar(task, geometry);
    expect(bar.endMs).toBe(at(thu + 'T15:00'));
    expect(barDurationDays(bar, calendar)).toBeCloseTo(120 / 540);
    expect([...spanByDay(bar, calendar)]).toEqual([[at(thu), 120]]);
    expect(computeVariance(bar, {
      rawStart: thu + 'T12:00', rawEnd: thu + 'T13:00',
      start: parseTaskDate(thu + 'T12:00')!, end: parseTaskDate(thu + 'T13:00')!
    }, calendar).endDays).toBeCloseTo(60 / 540);
  });

  it('divides an estimate by open overlap and preserves independent capacity limits', () => {
    const task = work('A', thu + 'T12:00', sat + 'T10:00', { timeEstimate: 420, extra: { assignee: 'Alex' } });
    const tasks = [task, day('Unassigned', sat)];
    const bars = computeBars(tasks, geometry);
    expect([...spanByDay(bars.get('A')!, calendar)]).toEqual([[at(thu), 300], [at(sat), 120]]);
    expect([...computeDailyLoad(tasks, bars, calendar, 480).days]).toEqual([[at(thu), 300], [at(sat), 660]]);
    const lanes = computeCapacity(tasks, bars, capacity).resources;
    expect(lanes.get('Alex')!.capacity).toBe(540);
    expect(lanes.get(UNASSIGNED)!.unlimited).toBe(true);
  });

  it('reports the same split shifts and durations in the agent snapshot and brief', () => {
    const task = work('A', thu + 'T12:00', thu + 'T15:00', { timeEstimate: 120 });
    const snapshot = buildSnapshot({ tasks: [task], catalog: CATALOG, settings: workshop, now: at(thu),
      totalInVault: 1, scopeDescription: 'test', vaultPath: '/vault' });
    expect(snapshot.tasks[0]!.durationDays).toBeCloseTo(0.22);
    expect(snapshot.calendar.hoursPerDay).toBe(9);
    expect(snapshot.calendar.holidayNames['2027-01-01']).toBe('New Year');
    expect(renderBrief(snapshot)).toContain('08:00–13:00, 14:00–18:00');
  });

  it('skips Friday in early, late and float passes, keeping the existing duration unit for P2D', () => {
    const { bars } = context([day('A'), day('B')]);
    const schedule = computeSchedule({ calendar, bars, edges: [fs], workingDayScheduling: true });
    expect(schedule.nodes.get('B')).toMatchObject({ es: at(sat + 'T08:00'), totalFloat: 0 });
    expect(schedule.nodes.get('A')?.lf).toBe(at(thu + 'T18:00'));
    expect(parseDurationMinutes('P2D')).toBe(2880);
    const lag = computeSchedule({ calendar, bars, edges: [{ ...fs, gapMinutes: 2880 }], workingDayScheduling: true });
    expect(workMinutesBetween(calendar, at(thu + 'T18:00'), lag.nodes.get('B')!.es)).toBe(2880);
  });

  it('repairs only affected tasks and pushes a timed successor to the next shift', () => {
    const a = work('A', thu + 'T12:00', thu + 'T13:00');
    const b = work('B', thu + 'T11:00', thu + 'T12:00');
    const fixes = planConflictFixes(context([a, b, day('C')]));
    expect(fixes.map(f => f.patch)).toEqual([{ path: 'B', scheduled: thu + 'T14:00', due: thu + 'T15:00' }]);
    expect(planConflictFixes(context([a, { ...b, completed: true }]))).toEqual([]);
    expect(planConflictFixes(context([a, { ...b, timeEstimate: 0 }]))).toEqual([]);
  });

  it('uses the same open day for cascading and levelling and keeps the original inverse', () => {
    const a = day('A', '2026-12-30');
    const b = day('B');
    const ctx = context([a, b, day('C')]);
    const move = planDrag(a, ctx.bars.get('A')!, 'move', 1)!;
    const cascade = planCascade(move, ctx);
    expect(cascade[1]!.patch).toEqual({ path: 'B', scheduled: sat, due: sat });
    expect(cascade[1]!.inverse.scheduled).toBe(thu);
    const tasks = ['A', 'B'].map(id => ({ ...day(id), extra: { assignee: 'Alex' } }));
    const level = context(tasks, []);
    const result = planLevellingRun(tasks, level.bars, {
      ...capacity, ...level, maxPushDays: 30, priorityWeight: () => 1, floatMinutes: () => null
    });
    expect(result.settled).toBe(true);
    expect(result.patches.map(p => p.patch)).toEqual([{ path: 'A', scheduled: sat, due: sat }]);
  });

  it.each([true, false])('checks final all-day dates after rounding (inclusive %s)', inclusive => {
    const task = work('B', thu, inclusive ? thu : sat);
    const ctx = context([task], [], inclusive);
    const result = planPush(task, ctx.bars.get('B')!, [{ field: 'start', ms: at(thu + 'T12:00') }], ctx)!;
    expect(result.change.patch.scheduled).toBe(sat);
    expect(result.change.patch.due).toBe(inclusive ? sat : mon);
    expect(barDurationDays(result.bar, calendar)).toBe(1);
  });

  it.each(['scheduled', 'due'] as const)('keeps the estimate for a timed %s with one inferred edge', field => {
    const date = parseTaskDate('2026-12-28T12:00')!;
    const task = work('A', thu, null, { scheduled: null, [field]: date, timeEstimate: 120 });
    const tasks = [task];
    for (const limits of [{ startMs: at(thu + 'T12:00') }, { deadlineMs: at(sat) }]) {
      const result = autoschedule({ tasks, catalog: CATALOG, settings: workshop, now: at(thu), ...limits });
      const [op] = buildScheduleProposal(tasks, result, buildIdMap(tasks), workshop);
      if (op?.op !== 'set_dates') throw new Error('Expected proposed dates');
      expect(op).not.toHaveProperty(field === 'scheduled' ? 'due' : 'scheduled');
      const read = barAfterPatch(task, { path: task.path, ...op }, geometry, at(thu));
      expect(result.spans.get(task.path)).toEqual({ startMs: read.startMs, endMs: read.endMs });
      expect(workMinutesBetween(calendar, read.startMs, read.endMs)).toBe(120);
      expect(read.startMs).toBe('startMs' in limits ? at(thu + 'T12:00') : at(sat + 'T16:00'));
      expect(read.endMs).toBe('startMs' in limits ? at(thu + 'T15:00') : at(sat + 'T18:00'));
      expect(buildScheduleProposal([{ ...task, [field]: parseTaskDate(op[field]) }],
        result, buildIdMap(tasks), workshop)).toEqual([]);
    }
  });

  it('retains explicit offsets and clock precision in a working-time proposal', () => {
    const task = work('A', '2026-12-30T10:00+01:00', '2026-12-30T11:00+01:00', { timeEstimate: 60 });
    const tasks = [task];
    const result = autoschedule({
      tasks, catalog: CATALOG, settings: workshop, now: at(thu), startMs: at(thu + 'T09:15:28.123')
    });
    const [op] = buildScheduleProposal(tasks, result, buildIdMap(tasks), workshop);
    if (op?.op !== 'set_dates') throw new Error('Expected proposed dates');
    expect(op.scheduled).toMatch(/:28\.123\+01:00$/);
    expect(op.due).toMatch(/:28\.123\+01:00$/);
    const read = barAfterPatch(task, { path: task.path, ...op }, geometry, at(thu));
    expect(read.startMs).toBe(at(thu + 'T09:15:28.123'));
    expect(result.spans.get(task.path)).toEqual({ startMs: read.startMs, endMs: read.endMs });
  });

  it.each([true, false])('round trips forward and backward schedule proposals (inclusive %s)', inclusive => {
    const settings = { ...workshop, dueDateInclusive: inclusive };
    const a = work('A', '2026-12-28', inclusive ? '2026-12-28' : '2026-12-29');
    const b = { ...a, path: 'B', title: 'B', dependencies: [{ path: 'A', uid: 'A', reltype: fs.reltype }] };
    const tasks = [a, b];
    for (const limits of [{ startMs: at(thu) }, { deadlineMs: at(inclusive ? sat : mon) }]) {
      const result = autoschedule({ tasks, catalog: CATALOG, settings, now: at(thu), ...limits });
      const ops = buildScheduleProposal(tasks, result, buildIdMap(tasks), settings);
      expect(ops).toHaveLength(2);
      for (const task of tasks) {
        const op = ops.find(o => o.id === task.title);
        if (op?.op !== 'set_dates') throw new Error('Expected proposed dates');
        const read = barAfterPatch(task, { path: task.path, scheduled: op.scheduled, due: op.due },
          { calendar, dueDateInclusive: inclusive }, at(thu));
        expect(result.spans.get(task.path)).toEqual({ startMs: read.startMs, endMs: read.endMs });
        expect(barDurationDays(read, calendar)).toBe(1);
      }
      expect(result.spans.get('A')!.endMs).toBeLessThanOrEqual(result.spans.get('B')!.startMs);
    }
  });
});
