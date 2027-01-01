import { describe, expect, it, vi } from 'vitest';
import { autoschedule, buildScheduleProposal } from '../src/agent/autoschedule';
import { buildIdMap } from '../src/agent/ids';
import { simulate } from '../src/agent/simulate';
import { planConflictFixes } from '../src/model/autofix';
import { DEFAULT_CALENDAR, workMinutesBetween, type TaskCalendar, type WorkingCalendar } from '../src/model/calendar';
import { parseTaskDate } from '../src/model/dates';
import { computeBars, type GeometryOptions } from '../src/model/geometry';
import { buildAdjacency, buildEdges } from '../src/model/graph';
import { planLevellingRun } from '../src/model/levelling';
import { planMove, type MoveContext } from '../src/model/move';
import { automaticExclusions, type DragMode, type ReversiblePatch } from '../src/model/reschedule';
import { computeSchedule } from '../src/model/schedule';
import { DEFAULT_SETTINGS } from '../src/settings/defaults';
import { conflictBanner, openConflicts } from '../src/ui/conflicts';
import type { GanttTask, RelType } from '../src/types';
import { makeTask } from './fixtures/build';
import { CATALOG } from './fixtures/tasks';
import { evenings, shop, studio } from './fixtures/teams';

// 2027-01-04 is a Monday. Studio and Workshop close on Friday 1 January. Workshop opens on Saturdays.
const at = (date: string) => parseTaskDate(date)!.ms;
const hours = (name: string, over: Partial<WorkingCalendar>): TaskCalendar => ({ ...studio, name, calendar: { ...DEFAULT_CALENDAR, ...over } });
const split = hours('Split', { intervals: [{ start: 540, end: 720 }, { start: 780, end: 1020 }] });
const night = hours('Night', { dayStartMinutes: 1080, dayEndMinutes: 1440 });
const unsettled: TaskCalendar = { ...studio, source: 'default', note: null, problem: 'Two projects disagree.' };
type Link = [string, RelType?, string?];
const work = (
  title: string, calendar: TaskCalendar, start: string | null, due: string | null, after: Link[] = [], over: Partial<GanttTask> = {}
) => makeTask({
  path: title, title, calendar, scheduled: parseTaskDate(start), due: parseTaskDate(due), timeEstimate: 480,
  dependencies: after.map(([uid, reltype = 'FINISHTOSTART', gap]) => ({ uid, path: uid, reltype, ...(gap ? { gap } : {}) })), ...over
});

type Context = MoveContext & GeometryOptions;
function context(tasks: GanttTask[], over: Partial<Context> = {}): Context {
  const geometry = { calendar: DEFAULT_CALENDAR, dueDateInclusive: true, defaultDurationMinutes: 480, todayMs: at('2027-01-04') };
  return {
    ...geometry, tasks: new Map(tasks.map(t => [t.path, t])), bars: computeBars(tasks, { ...geometry, ...over }),
    adjacency: buildAdjacency(tasks.map(t => t.path), buildEdges(tasks).edges), excluded: automaticExclusions([], tasks),
    snapToWorkingDays: false, workingDayScheduling: true, cascadeDependents: true, ...over
  };
}
const dates = (changes: readonly ReversiblePatch[]) =>
  Object.fromEntries(changes.map(({ patch }) => [patch.path, [patch.scheduled, patch.due]]));
const repair = (tasks: GanttTask[], over: Partial<Context> = {}) => planConflictFixes(context(tasks, over));
function move(tasks: GanttTask[], ids: string[], delta: number, over: Partial<MoveContext> = {}, mode: DragMode = 'move', step: 'day' | 60 = 'day') {
  return planMove({ paths: new Set(ids), anchor: ids[0]!, mode, delta, step }, context(tasks, over));
}

describe('repairing a handoff between teams', () => {
  const handoff = (build: TaskCalendar) => [
    work('Design', studio, '2026-12-31', '2026-12-31'),
    work('Build', build, '2026-12-31', '2026-12-31', [['Design']]),
    work('Review', studio, '2026-12-31', '2026-12-31', [['Build']])
  ];

  it('uses the Saturday the workshop is open and the Monday the studio returns', () => {
    expect(dates(repair(handoff(shop)).changes)).toEqual({
      Build: ['2027-01-02', '2027-01-02'], Review: ['2027-01-04', '2027-01-04']
    });
    expect(dates(repair(handoff(studio)).changes)).toEqual({
      Build: ['2027-01-04', '2027-01-04'], Review: ['2027-01-05', '2027-01-05']
    });
  });

  it('leaves the evening task that already fits alone', () => {
    // On the vault default a start at 20:00 looks closed, and the task used to be moved.
    const tasks = [
      work('Kickoff', studio, '2027-01-11', '2027-01-11'),
      work('Code', evenings, '2027-01-11T20:00', '2027-01-11T21:00', [['Kickoff', 'FINISHTOSTART', 'PT2H']]),
      work('Ship', studio, '2027-01-11', '2027-01-11', [['Code']])
    ];
    expect(dates(repair(tasks).changes)).toEqual({ Ship: ['2027-01-12', '2027-01-12'] });
  });

  it.each([
    [undefined, '2027-01-04T18:00', '2027-01-04T21:00'], ['PT2H', '2027-01-04T20:00', '2027-01-05T20:00'],
    ['PT3H', '2027-01-05T18:00', '2027-01-05T21:00'], ['P1D', '2027-01-18T18:00', '2027-01-18T21:00']
  ])('counts a delay of %s in evening hours and keeps three hours of work', (gap, start, due) => {
    const tasks = [work('Design', studio, '2027-01-04', '2027-01-04'),
      work('Code', evenings, '2026-12-31T18:00', '2026-12-31T21:00', [['Design', 'FINISHTOSTART', gap]])];
    expect(dates(repair(tasks).changes)).toEqual({ Code: [start, due] });
  });

  it('takes the later of two incoming links, whichever calendar it comes from', () => {
    const tasks = (drawing: string) => [
      work('Cut', shop, '2027-01-09', '2027-01-09'), work('Draw', studio, drawing, drawing),
      work('Fit', shop, '2027-01-04', '2027-01-04', [['Cut'], ['Draw']])
    ];
    expect(dates(repair(tasks('2027-01-05')).changes)).toEqual({ Fit: ['2027-01-11', '2027-01-11'] });
    expect(dates(repair(tasks('2027-01-12')).changes)).toEqual({ Fit: ['2027-01-13', '2027-01-13'] });
  });

  it('only pushes, and leaves finished and archived work', () => {
    const late = work('Late', shop, '2027-01-20', '2027-01-20', [['Design']]);
    const early = (over: Partial<GanttTask>) => work('Early', shop, '2026-12-30', '2026-12-30', [['Design']], over);
    const design = work('Design', studio, '2027-01-04', '2027-01-04');
    expect(repair([design, late, early({ completed: true })]).changes).toEqual([]);
    expect(repair([design, late, early({ archived: true })]).changes).toEqual([]);
    expect(dates(repair([design, late, early({})]).changes)).toEqual({ Early: ['2027-01-05', '2027-01-05'] });
  });

  it('crosses a closure longer than a weekend when only the deadline is saved', () => {
    // Evenings is shut from Friday to Tuesday here, so its start stays put for five days.
    const closed = { ...evenings, calendar: { ...evenings.calendar, holidays: new Set(['2027-01-11', '2027-01-12']) } };
    const tasks = [work('Design', evenings, '2027-01-07', '2027-01-07'),
      work('Code', closed, null, '2027-01-07T21:00', [['Design']], { timeEstimate: 180 })];
    for (const workingDayScheduling of [false, true]) {
      expect(dates(repair(tasks, { workingDayScheduling }).changes)).toEqual({ Code: [undefined, '2027-01-13T21:00'] });
    }
  });

  it.each([false, true])('pushes only onto days the team works, whatever the setting (working time %s)', workingDayScheduling => {
    const follow = (calendar: TaskCalendar | undefined, start: string | null, due: string | null, estimate = 480) => dates(repair([
      work('Design', studio, '2027-01-08', '2027-01-08'),
      { ...work('Next', studio, start, due, [['Design']], { timeEstimate: estimate }), calendar }
    ], { workingDayScheduling }).changes)['Next'];
    expect(follow(studio, '2027-01-08', '2027-01-08')).toEqual(['2027-01-11', '2027-01-11']);
    expect(follow(shop, '2027-01-08', '2027-01-08')).toEqual(['2027-01-09', '2027-01-09']);
    expect(follow(evenings, '2027-01-07T18:00', '2027-01-07T21:00', 180)).toEqual(['2027-01-11T18:00', '2027-01-11T21:00']);
    // Two working days from Friday to Monday stay two working days. A shift by dates would make them four.
    expect(follow(studio, '2027-01-08', '2027-01-11')).toEqual(['2027-01-11', '2027-01-12']);
    // Without assigned calendars the setting decides, as it always has.
    expect(follow(undefined, '2027-01-08', '2027-01-08')).toEqual(
      workingDayScheduling ? ['2027-01-11', '2027-01-11'] : ['2027-01-09', '2027-01-09']);
  });

  it('previews each date with its reason', () => {
    const tasks = handoff(shop);
    const { edges } = buildEdges(tasks);
    const { violations } = computeSchedule({ bars: context(tasks).bars, edges, calendar: DEFAULT_CALENDAR });
    const banner = conflictBanner(openConflicts(violations, context(tasks).tasks), { plan: () => repair(tasks), apply: vi.fn() });
    expect(banner?.action?.label).toBe('Reschedule 2 tasks');
    expect(banner?.action?.tooltip).toContain(
      'Build: start 2026-12-31 to 2027-01-02, due 2026-12-31 to 2027-01-02. It must start after Design. Its calendar is Workshop.');
  });
});

describe('a task that still needs a calendar', () => {
  const plan = (code: TaskCalendar, over: Partial<GanttTask> = {}) => [
    work('Design', studio, '2027-01-04', '2027-01-04'), work('Build', shop, '2027-01-04', '2027-01-04', [['Design']]),
    work('Code', code, '2027-01-05', '2027-01-05', [['Build']], over),
    work('Other', shop, '2027-01-04', '2027-01-04'), work('Next', shop, '2027-01-04', '2027-01-04', [['Other']])
  ];

  it('holds back the linked repair it would end up in, and nothing else', () => {
    expect(dates(repair(plan(shop)).changes)).toEqual({
      Build: ['2027-01-05', '2027-01-05'], Code: ['2027-01-06', '2027-01-06'], Next: ['2027-01-05', '2027-01-05']
    });
    const held = repair(plan(unsettled));
    expect(dates(held.changes)).toEqual({ Next: ['2027-01-05', '2027-01-05'] });
    expect(held.waitingFor.map(task => task.title)).toEqual(['Code']);
    // With room to spare, or already finished, it stops nothing.
    for (const over of [{ scheduled: parseTaskDate('2027-01-20'), due: parseTaskDate('2027-01-20') }, { completed: true }]) {
      expect(Object.keys(dates(repair(plan(unsettled, over)).changes))).toEqual(['Build', 'Next']);
    }

    const tasks = plan(unsettled);
    const conflicts = openConflicts(computeSchedule({
      bars: context(tasks).bars, edges: buildEdges(tasks).edges, calendar: DEFAULT_CALENDAR
    }).violations, context(tasks).tasks);
    expect(conflictBanner(conflicts, { plan: () => held, apply: vi.fn() })?.message).toContain(
      '1 task needs manual review. To reschedule linked work, first choose a calendar for Code.');
  });

  it('stops a cascade before anything is saved', () => {
    const tasks = plan(unsettled).slice(0, 3);
    expect(move(tasks, ['Build'], 1)).toMatchObject({ changes: [], problem: expect.stringContaining('Choose a calendar for Code first.') as string });
    expect(move(tasks, ['Build'], 1, { cascadeDependents: false }).changes).toHaveLength(1);
    expect(move(tasks, ['Build'], -1).problem).toBeUndefined();
    // Counted on the fallback this link already looks broken. It still must not be skipped.
    const late = [tasks[0]!, tasks[1]!, work('Code', unsettled, '2027-01-04T20:00', '2027-01-04T21:00', [['Build', 'FINISHTOSTART', 'PT2H']])];
    expect(move(late, ['Build'], 1).problem).toContain('Code');
    // Moving both by hand is the user's own choice of dates.
    expect(move(tasks, ['Build', 'Code'], 1).changes).toHaveLength(2);
  });
});

describe('moving work that other teams wait for', () => {
  it('fills split shifts and treats an exact close, even midnight, as the next opening', () => {
    const plan = (calendar: TaskCalendar, start: string, due: string) => dates(repair([
      work('Before', calendar, start, due), work('After', calendar, start, null, [['Before']], { timeEstimate: 240 })
    ]).changes)['After'];
    // Finishing at the lunch break hands over at 13:00. Finishing at the close hands over the next day.
    expect(plan(split, '2027-01-04T09:00', '2027-01-04T12:00')).toEqual(['2027-01-04T13:00', undefined]);
    expect(plan(split, '2027-01-04T09:00', '2027-01-04T17:00')).toEqual(['2027-01-05T09:00', undefined]);
    expect(plan(night, '2027-01-07T18:00', '2027-01-08T00:00')).toEqual(['2027-01-08T18:00', undefined]);
    expect(plan(night, '2027-01-08T18:00', '2027-01-09T00:00')).toEqual(['2027-01-11T18:00', undefined]);
  });

  it('pushes each successor once, to its own next opening', () => {
    const tasks = [
      work('Design', studio, '2027-01-07', '2027-01-07'), work('Build', shop, '2027-01-08', '2027-01-08', [['Design']]),
      work('Code', evenings, '2027-01-07T18:00', '2027-01-07T21:00', [['Design']]),
      work('Ship', studio, '2027-01-11', '2027-01-11', [['Build'], ['Code']])
    ];
    const plan = move(tasks, ['Design'], 1);
    expect(dates(plan.changes)).toEqual({
      Design: ['2027-01-08', '2027-01-08'], Build: ['2027-01-09', '2027-01-09'],
      Code: ['2027-01-11T18:00', '2027-01-11T21:00'], Ship: ['2027-01-12', '2027-01-12']
    });
    expect(plan.changes.find(change => change.patch.path === 'Ship')?.description).toContain('It must start after Code. Its calendar is Studio.');
    const undone = tasks.map(task => {
      const inverse = plan.changes.find(change => change.patch.path === task.path)!.inverse;
      return [task.scheduled?.raw, task.due?.raw].join() === [inverse.scheduled, inverse.due].join();
    });
    expect(undone).toEqual([true, true, true, true]);
  });

  it('clears every link of a task it has to push, but never starts an unrelated repair', () => {
    const tasks = [
      work('Design', studio, '2027-01-04', '2027-01-04'), work('Cut', shop, '2027-01-08', '2027-01-09'),
      work('Fit', shop, '2027-01-05', '2027-01-05', [['Design'], ['Cut']])
    ];
    expect(dates(move(tasks, ['Design'], 1).changes)).toMatchObject({ Fit: ['2027-01-11', '2027-01-11'] });
    expect(Object.keys(dates(move(tasks, ['Design'], -4).changes))).toEqual(['Design']);
  });

  it('keeps a selected successor where the group put it', () => {
    const tasks = [
      work('Design', studio, '2027-01-07', '2027-01-07'), work('Code', evenings, '2027-01-07', '2027-01-07', [['Design']]),
      work('Ship', studio, '2027-01-08', '2027-01-08', [['Code']])
    ];
    for (const ids of [['Design', 'Code'], ['Code', 'Design']]) {
      const plan = move(tasks, ids, 1, { snapToWorkingDays: true });
      expect(plan.primaryCount).toBe(2);
      expect(dates(plan.changes)).toEqual({
        Design: ['2027-01-08', '2027-01-08'], Code: ['2027-01-11', '2027-01-11'], Ship: ['2027-01-12', '2027-01-12']
      });
    }
  });
});

describe('snapped moves of a mixed group', () => {
  const snapped = { snapToWorkingDays: true, cascadeDependents: false };

  it('moves each task by one of its own working days', () => {
    const tasks = [work('Day', studio, '2027-01-07', '2027-01-07'), work('Evening', evenings, '2027-01-07', '2027-01-07'),
      work('Saturday', shop, '2027-01-08', '2027-01-08')];
    for (const anchor of ['Day', 'Evening', 'Saturday']) {
      const ids = [anchor, ...tasks.map(t => t.path).filter(id => id !== anchor)];
      expect(dates(move(tasks, ids, 1, snapped).changes)).toEqual({
        Day: ['2027-01-08', '2027-01-08'], Evening: ['2027-01-11', '2027-01-11'], Saturday: ['2027-01-09', '2027-01-09']
      });
    }
    // From Thursday to Monday is one evening, though a weekday calendar counts two days.
    expect(dates(move(tasks, ['Evening', 'Day'], 4, snapped).changes)).toMatchObject({
      Evening: ['2027-01-11', '2027-01-11'], Day: ['2027-01-08', '2027-01-08']
    });
    expect(dates(move(tasks, ['Evening', 'Day'], 1, { ...snapped, snapToWorkingDays: false }).changes)).toEqual({
      Evening: ['2027-01-08', '2027-01-08'], Day: ['2027-01-08', '2027-01-08']
    });
  });

  it('moves by the same working minutes at Hour', () => {
    const tasks = [work('Day', studio, '2027-01-07T16:30', null, [], { timeEstimate: 60 }),
      work('Evening', evenings, '2027-01-07T20:30', null, [], { timeEstimate: 60 })];
    const hours = (anchor: string, steps: number) =>
      dates(move(tasks, [anchor, anchor === 'Day' ? 'Evening' : 'Day'], steps, { ...snapped, hourly: true }, 'move', 60).changes);
    // Drag either bar to its own 09:30 or 18:30. That is 60 working minutes for both.
    for (const moved of [hours('Day', 17), hours('Evening', 94)]) {
      expect(moved).toEqual({ Day: ['2027-01-08T09:30', undefined], Evening: ['2027-01-11T18:30', undefined] });
    }
    // One step past closing stops at the next opening, 30 working minutes on.
    expect(hours('Day', 1)).toEqual({ Day: ['2027-01-08T09:00', undefined], Evening: ['2027-01-11T18:00', undefined] });
  });

  it('keeps working length on a move and changes one edge on a resize', () => {
    const task = work('Code', evenings, '2027-01-04T20:00', '2027-01-05T20:00');
    const length = (changed: GanttTask | undefined) => {
      const bar = computeBars([changed!], context([task])).get('Code')!;
      return workMinutesBetween(evenings.calendar, bar.startMs, bar.endMs);
    };
    const moved = move([task], ['Code'], 2, snapped);
    expect(dates(moved.changes)).toEqual({ Code: ['2027-01-06T20:00', '2027-01-07T20:00'] });
    expect(length(moved.tasks.get('Code'))).toBe(180);
    // Two evenings on from Tuesday is Thursday. One more is Monday.
    expect(dates(move([task], ['Code'], 3, snapped, 'resize-end').changes)).toEqual({ Code: [undefined, '2027-01-11T20:00'] });
  });
});

describe('laying out a plan across teams', () => {
  const chain = (over: Partial<GanttTask> = {}) => [
    work('Design', studio, null, null, [], over), work('Build', shop, null, null, [['Design']], over),
    work('Review', studio, null, null, [['Build']], over)
  ];
  const plain = (title: string, after: Link[] = []) => ({ ...work(title, studio, null, null, after), calendar: undefined });
  const layout = (
    tasks: GanttTask[], when: { startMs: number } | { deadlineMs: number }, workingDayScheduling = true, dueDateInclusive = true
  ) => {
    const settings = { ...DEFAULT_SETTINGS, workingDayScheduling, dueDateInclusive };
    const ids = buildIdMap(tasks);
    const result = autoschedule({ tasks, settings, catalog: CATALOG, now: at('2026-12-01'), ...when });
    const operations = buildScheduleProposal(tasks, result, ids);
    const saved = simulate(tasks, operations.map((op, index) => ({
      index, path: tasks.find(t => ids.byPath.get(t.path) === (op as { id: string }).id)!.path, op
    })), settings, CATALOG, at('2026-12-01'));
    expect(saved.errors).toEqual([]);
    const geometry = { calendar: DEFAULT_CALENDAR, dueDateInclusive, defaultDurationMinutes: 480, todayMs: at('2026-12-01') };
    const bars = computeBars(saved.tasks, geometry);
    for (const [path, span] of result.spans) expect(bars.get(path)).toMatchObject({ startMs: span.startMs, endMs: span.endMs });
    const conflicts = computeSchedule({
      bars, edges: buildEdges(saved.tasks).edges, calendar: DEFAULT_CALENDAR,
      calendarFor: path => tasks.find(t => t.path === path)!.calendar?.calendar ?? DEFAULT_CALENDAR
    }).violations;
    return { conflicts, notes: result.notes.join('\n'), dates: Object.fromEntries(saved.tasks.map(t => [t.title, [t.scheduled?.raw, t.due?.raw]])) };
  };

  it.each([true, false])('works forwards and backwards over the shared holiday (working time %s)', working => {
    const expected = { Design: ['2026-12-31', '2026-12-31'], Build: ['2027-01-02', '2027-01-02'], Review: ['2027-01-04', '2027-01-04'] };
    for (const when of [{ startMs: at('2026-12-31') }, { deadlineMs: at('2027-01-04') }]) {
      expect(layout(chain(), when, working)).toMatchObject({ conflicts: [], dates: expected });
    }
  });

  it('starts and finishes each task inside the limits on its own calendar', () => {
    const tasks = [work('Evening', evenings, null, null, [], { timeEstimate: 180 }), work('Saturday', shop, null, null)];
    // Friday 8 January to Saturday 9 January.
    expect(layout(tasks, { startMs: at('2027-01-08') }).dates).toEqual({
      Evening: ['2027-01-11', '2027-01-11'], Saturday: ['2027-01-08', '2027-01-08']
    });
    expect(layout(tasks, { deadlineMs: at('2027-01-09') }).dates).toEqual({
      Evening: ['2027-01-07', '2027-01-07'], Saturday: ['2027-01-09', '2027-01-09']
    });
  });

  it('places the next task after the saved precision, not the calculated minute', () => {
    const after = (start: string) => layout([
      work('Code', evenings, start, null, [], { timeEstimate: 240 }),
      work('Test', evenings, '2026-12-01T18:00', null, [['Code']], { timeEstimate: 60 })
    ], { startMs: at('2027-01-04') }).dates['Test'];
    // Four hours from Monday 18:00 end on Tuesday at 19:00. An all-day date holds all of Tuesday.
    expect(after('2026-12-01T18:00')).toEqual(['2027-01-05T19:00', undefined]);
    expect(after('2026-12-01')).toEqual(['2027-01-06T18:00', undefined]);
  });

  it('reads an exclusive due date as the next opening', () => {
    // Monday's work is due "Tuesday", which the chart reads as Tuesday 09:00. Monday evening is too soon.
    const tasks = [work('Design', studio, null, null), work('Code', evenings, null, null, [['Design']], { timeEstimate: 180 })];
    expect(layout(tasks, { startMs: at('2027-01-04') }, false, false)).toMatchObject({
      conflicts: [], dates: { Design: ['2027-01-04', '2027-01-05'], Code: ['2027-01-05', '2027-01-06'] }
    });
    // A shift to midnight on Wednesday would be due Thursday, which opens at 18:00. Tuesday's is the last that fits.
    expect(layout([work('Load', night, null, null, [], { timeEstimate: 60 }), work('Build', shop, null, null, [['Load']])],
      { deadlineMs: at('2027-01-08') }, true, false)).toMatchObject({
      conflicts: [], dates: { Load: ['2027-01-05', '2027-01-06'], Build: ['2027-01-07', '2027-01-08'] }
    });
  });

  it('lets a lead run through the other team’s closed hours', () => {
    // Code starts Monday 20:00. One evening hour later is Tuesday 18:00, so Design can use all of Tuesday.
    const tasks = [work('Design', studio, null, null),
      work('Code', evenings, '2026-12-01T18:00', null, [['Design', 'FINISHTOSTART', '-PT1H']], { timeEstimate: 240 })];
    expect(layout(tasks, { deadlineMs: at('2027-01-05') })).toMatchObject({
      conflicts: [], dates: { Design: ['2027-01-05', '2027-01-05'], Code: ['2027-01-04T20:00', undefined] }
    });
    // On one calendar the earlier, equally valid Wednesday that 0.3.6 chose stays.
    const single = [plain('A'), plain('B', [['A', 'STARTTOSTART', '-PT8H']]), plain('C', [['B']])];
    expect(layout(single, { deadlineMs: at('2027-01-07') }).dates).toEqual({
      A: ['2027-01-06', '2027-01-06'], B: ['2027-01-06', '2027-01-06'], C: ['2027-01-07', '2027-01-07']
    });
  });

  it('does not report finished evening work as a conflict', () => {
    const done = { completed: true };
    const { notes } = layout([work('Design', studio, '2027-01-04', '2027-01-04', [], done),
      work('Code', evenings, '2027-01-04T20:00', '2027-01-04T21:00', [['Design', 'FINISHTOSTART', 'PT2H']], done)], { startMs: at('2027-01-04') });
    expect(notes).not.toContain('conflict');
  });

  it('does not round a whole-day plan back into a conflict', () => {
    const tasks = [plain('Design'), plain('Build', [['Design', 'FINISHTOSTART', 'PT2H']])];
    const settings = { ...DEFAULT_SETTINGS, workingDayScheduling: false };
    const result = autoschedule({ tasks, settings, catalog: CATALOG, now: at('2027-01-04'), startMs: at('2027-01-04') });
    // Two hours into Tuesday is too late for a day that starts at 09:00.
    expect(result.spans.get('Build')?.dates).toEqual({ scheduled: '2027-01-06', due: '2027-01-06' });
  });

  it('says when a deadline needed an earlier start, in the first task’s days', () => {
    const tasks = [work('Code', evenings, null, null, [], { timeEstimate: 360 })];
    const settings = { ...DEFAULT_SETTINGS, workingDayScheduling: true };
    const { notes } = autoschedule({ tasks, settings, catalog: CATALOG, now: at('2027-01-11'), deadlineMs: at('2027-01-08') });
    // Wednesday and Thursday evening. Friday is not one of its days.
    expect(notes.join('\n')).toContain('started on 2027-01-06, which is 2 working day(s) before 2027-01-11');
  });

  it.each([['2027-03-25', '2027-03-29'], ['2027-10-28', '2027-11-01']])('carries evening work over a clock change from %s', (thursday, monday) => {
    const code = work('Code', evenings, thursday + 'T20:00', null, [], { timeEstimate: 120 });
    const tasks = [work('Design', studio, thursday, thursday), { ...code, scheduled: parseTaskDate(thursday + 'T18:00'),
      dependencies: [{ uid: 'Design', path: 'Design', reltype: 'FINISHTOSTART' as const, gap: 'PT2H' }] },
    work('Ship', studio, thursday, thursday, [['Code']])];
    expect(computeBars([code], context([code])).get('Code')!.endMs).toBe(at(monday + 'T19:00'));
    expect(dates(repair(tasks).changes)).toMatchObject({ Code: [thursday + 'T20:00', undefined] });
    expect(repair(tasks).changes[1]?.patch.scheduled).toBe(monday.slice(0, 8) + String(Number(monday.slice(8)) + 1).padStart(2, '0'));
  });
});

it('restores evening work after levelling on its own calendar', () => {
  const person = { extra: { assignee: 'Avery' } };
  const tasks = [
    work('Design', studio, '2027-01-04', '2027-01-04', [], person), work('Draw', studio, '2027-01-04', '2027-01-04', [], { ...person, priority: 'high' }),
    work('Code', evenings, '2027-01-04T20:00', '2027-01-04T21:00', [['Design', 'FINISHTOSTART', 'PT2H']])
  ];
  const base = context(tasks);
  const { patches } = planLevellingRun(tasks, base.bars, {
    ...base, resourceField: 'assignee', defaultCapacityMinutes: 480, capacityOverrides: {}, includeCompleted: false,
    priorityWeight: t => t.priority === 'high' ? 3 : 1, floatMinutes: () => null, maxPushDays: 60
  });
  expect(dates(patches)).toEqual({ Design: ['2027-01-05', '2027-01-05'], Code: ['2027-01-05T20:00', '2027-01-05T21:00'] });
});

it('leaves no link broken when random mixed plans are repaired or laid out', () => {
  let seed = 41;
  const random = (below: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
  const one = <T>(values: readonly T[]) => values[random(values.length)]!;
  const teams = [studio, shop, evenings, split, night];
  const todayMs = at('2027-03-22');
  let checked = 0;
  for (let round = 0; round < 120; round++) {
    const tasks = Array.from({ length: 3 + random(3) }, (_, i) => {
      const day = `2027-03-${20 + random(8)}`;
      const [start, due] = one([[day, day], [day + 'T18:30', null], [null, day + 'T16:00'], [day, null], [null, null]] as const);
      const after = Array.from({ length: i }, (_, j) => j).filter(j => j === i - 1 || !random(3)).map((j): Link =>
        [`t${j}`, one(['FINISHTOSTART', 'STARTTOSTART', 'FINISHTOFINISH', 'STARTTOFINISH'] as const), one([undefined, 'PT2H', 'P1D', '-PT1H'])]);
      return work(`t${i}`, one(teams), start, due, after, { timeEstimate: one([30, 180, 480, 960]) });
    });
    const edges = buildEdges(tasks).edges;
    const broken = (after: GanttTask[]) => computeSchedule({
      bars: computeBars(after, context(tasks, { todayMs })), edges, calendar: DEFAULT_CALENDAR,
      calendarFor: path => tasks.find(t => t.path === path)!.calendar!.calendar
    }).violations.map(v => v.message);
    for (const workingDayScheduling of [false, true]) {
      const { changes } = repair(tasks, { workingDayScheduling, todayMs });
      const fixed = new Map(changes.map(change => [change.patch.path, change.patch]));
      const settings = { ...DEFAULT_SETTINGS, workingDayScheduling };
      const apply = (dates: (path: string) => { scheduled?: string | null; due?: string | null } | undefined) => tasks.map(task => {
        const patch = dates(task.path);
        return { ...task, scheduled: patch?.scheduled === undefined ? task.scheduled : parseTaskDate(patch.scheduled),
          due: patch?.due === undefined ? task.due : parseTaskDate(patch.due) };
      });
      expect(fixed.size).toBe(changes.length);
      expect(broken(apply(path => fixed.get(path)))).toEqual([]);
      for (const when of [{ startMs: todayMs }, { deadlineMs: at('2027-04-16') }]) {
        const { spans } = autoschedule({ tasks, settings, catalog: CATALOG, now: todayMs, ...when });
        expect(broken(apply(path => spans.get(path)?.dates))).toEqual([]);
        checked += edges.length;
      }
    }
  }
  expect(checked).toBeGreaterThan(1000);
});
