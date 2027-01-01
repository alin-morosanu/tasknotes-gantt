import { describe, expect, it } from 'vitest';
import { autoschedule, buildScheduleProposal } from '../src/agent/autoschedule';
import { buildIdMap, idFor } from '../src/agent/ids';
import { simulate } from '../src/agent/simulate';
import { calendarFieldError, baselineFieldError } from '../src/bridge/frontmatter';
import type { CalendarNote } from '../src/data/calendar-note';
import { planConflictFixes } from '../src/model/autofix';
import { DEFAULT_CALENDAR, type TaskCalendar } from '../src/model/calendar';
import { planLevellingRun } from '../src/model/levelling';
import { computeBars } from '../src/model/geometry';
import { buildAdjacency, buildEdges } from '../src/model/graph';
import { planMove, type MoveContext } from '../src/model/move';
import { automaticExclusions } from '../src/model/reschedule';
import { parseTaskDate } from '../src/model/dates';
import { parseProjectCalendars } from '../src/settings/calendar-editor';
import { DEFAULT_SETTINGS } from '../src/settings/defaults';
import { calendarBanner } from '../src/ui/calendars';
import type { GanttTask } from '../src/types';
import { makeTask } from './fixtures/build';
import { CATALOG } from './fixtures/tasks';

const at = (date: string) => parseTaskDate(date)!.ms;
const settled: TaskCalendar = {
  calendar: DEFAULT_CALENDAR, source: 'project', note: 'Calendars/Team.md', name: 'Team', projects: ['Projects/A.md']
};
const unsettled: TaskCalendar = {
  calendar: DEFAULT_CALENDAR, source: 'default', note: null, name: 'Local settings', projects: [],
  problem: 'A uses one calendar. B uses another.'
};
const path = (id: string) => `Tasks/${id}.md`;
const task = (id: string, after: string[] = [], over: Partial<GanttTask> = {}) => makeTask({
  path: path(id), title: id, scheduled: parseTaskDate('2027-01-04'), due: parseTaskDate('2027-01-04'),
  timeEstimate: 480, calendar: settled, extra: { assignee: 'Avery' },
  dependencies: after.map(uid => ({ uid, path: path(uid), reltype: 'FINISHTOSTART' })), ...over
});

function context(tasks: GanttTask[], over: Partial<MoveContext> = {}): MoveContext {
  const geometry = { calendar: DEFAULT_CALENDAR, dueDateInclusive: true, defaultDurationMinutes: 480, todayMs: at('2027-01-04') };
  const { edges } = buildEdges(tasks);
  return {
    ...geometry, tasks: new Map(tasks.map(t => [t.path, t])), bars: computeBars(tasks, geometry),
    adjacency: buildAdjacency(tasks.map(t => t.path), edges), excluded: automaticExclusions([], tasks),
    snapToWorkingDays: false, workingDayScheduling: true, cascadeDependents: false, ...over
  };
}

describe('automatic changes and unsettled calendars', () => {
  it('excludes loops and unsettled tasks, but not settled ones', () => {
    const tasks = [task('A'), task('B', [], { calendar: unsettled }), task('C', [], { calendar: undefined })];
    expect([...automaticExclusions([[path('X'), path('Y')]], tasks)]).toEqual([path('X'), path('Y'), path('B')]);
  });

  it('repairs conflicts around an unsettled task without moving it or trusting its dates', () => {
    const fixes = (calendar: TaskCalendar) =>
      planConflictFixes(context([task('A'), task('B', ['A'], { calendar }), task('C', ['B']), task('D', ['A'])]))
        .map(change => change.patch.path);
    expect(fixes(settled)).toEqual([path('B'), path('D'), path('C')]);
    expect(fixes(unsettled)).toEqual([path('D')]);
  });

  it('levels other work instead', () => {
    const tasks = [task('A', [], { calendar: unsettled, priority: 'low' }), task('B', [], { priority: 'high' })];
    const base = context(tasks);
    const run = planLevellingRun(tasks, base.bars, {
      ...base, resourceField: 'assignee', defaultCapacityMinutes: 480, capacityOverrides: {}, includeCompleted: false,
      priorityWeight: t => t.priority === 'low' ? 1 : 3, floatMinutes: () => null, maxPushDays: 60
    });
    expect(run.patches.map(change => change.patch.path)).toEqual([path('B')]);
  });

  it('keeps plain drags available and explains the ones that need a calendar', () => {
    const tasks = [task('A', [], { calendar: unsettled }), task('B', ['A']), task('C')];
    const move = (id: string, over: Partial<MoveContext> = {}) => planMove(
      { paths: new Set([path(id)]), anchor: path(id), mode: 'move', delta: 1 }, context(tasks, over));
    expect(move('A').changes.map(change => change.patch.due)).toEqual(['2027-01-05']);
    for (const over of [{ snapToWorkingDays: true }, { cascadeDependents: true }]) {
      expect(move('A', over)).toMatchObject({ changes: [], problem: expect.stringContaining(unsettled.problem!) as string });
      expect(move('C', over)).toMatchObject({ primaryCount: 1 });
      expect(move('C', over).problem).toBeUndefined();
    }
    const both = planMove({ paths: new Set([path('C'), path('A')]), anchor: path('C'), mode: 'move', delta: 1 },
      context(tasks, { snapToWorkingDays: true }));
    expect(both.changes).toEqual([]);
  });

  it('never saves a date worked out from the fallback', () => {
    const only = (field: 'scheduled' | 'due', calendar: TaskCalendar) => task('A', [], {
      scheduled: null, due: null, timeEstimate: 960, calendar, [field]: parseTaskDate('2027-01-08')
    });
    for (const field of ['scheduled', 'due'] as const) {
      const other = field === 'scheduled' ? 'due' : 'scheduled';
      const move = (calendar: TaskCalendar, mode: 'move' | 'resize-start' | 'resize-end') => planMove(
        { paths: new Set([path('A')]), anchor: path('A'), mode, delta: 1 }, context([only(field, calendar)]));
      const shift = (calendar: TaskCalendar) => simulate([only(field, calendar)],
        [{ index: 0, path: path('A'), op: { op: 'shift', id: 'A', days: 1 } }], DEFAULT_SETTINGS, CATALOG, at('2027-01-04'));

      expect(move(settled, 'move').changes[0]?.patch[other]).toBeTruthy();
      expect(shift(settled)).toMatchObject({ errors: [], touched: new Set([path('A')]) });

      const refused = expect.stringContaining(unsettled.problem!) as string;
      expect(move(unsettled, 'move')).toMatchObject({ changes: [], problem: refused });
      expect(shift(unsettled)).toMatchObject({ errors: [{ operation: 0, message: refused }], touched: new Set() });
      // Dragging the missing edge is the user choosing that date.
      const edge = move(unsettled, other === 'due' ? 'resize-end' : 'resize-start');
      expect(edge.problem).toBeUndefined();
      expect(Object.keys(edge.changes[0]!.patch).sort()).toEqual([other, 'path'].sort());
    }
    const both = simulate([task('A', [], { calendar: unsettled })],
      [{ index: 0, path: path('A'), op: { op: 'shift', id: 'A', days: 1 } }], DEFAULT_SETTINGS, CATALOG, at('2027-01-04'));
    expect(both.errors).toEqual([]);
  });

  it.each([
    ['forward', { startMs: at('2027-01-11') }, ['A', 'E'], 'C'],
    ['backward', { deadlineMs: at('2027-02-05') }, ['C', 'E'], 'A']
  ])('leaves an unsettled task and whatever is placed from it out of a %s plan', (_, when, moved, waiting) => {
    // A -> B (unsettled) -> C, D finished, E on its own.
    const tasks = [task('A'), task('B', ['A'], { calendar: unsettled }), task('C', ['B']),
      task('D', ['B'], { completed: true, status: 'done' }), task('E')];
    const result = autoschedule({
      tasks, settings: { ...DEFAULT_SETTINGS, workingDayScheduling: true }, catalog: CATALOG, now: at('2027-01-04'), ...when
    });
    const ids = buildIdMap(tasks);
    expect(buildScheduleProposal(tasks, result, ids, DEFAULT_SETTINGS).map(op => op.id).sort())
      .toEqual(moved.map(id => idFor(path(id), ids)).sort());
    const skipped = new Map(result.skipped.map(item => [item.path, item.reason]));
    expect(skipped.get(path('B'))).toBe('needs a calendar');
    expect(skipped.get(path(waiting))).toBe('linked to a task that needs a calendar');
    expect(result.notes.join('\n')).toContain(`B: ${unsettled.problem}`);
  });

  it('warns once for the chart, whatever order the rows are in', () => {
    const tasks = [task('B', [], { calendar: unsettled }), task('A', [], { calendar: unsettled }), task('C')];
    expect(calendarBanner([task('C')])).toBeNull();
    expect(calendarBanner(tasks)).toBe(calendarBanner([...tasks].reverse()));
    expect(calendarBanner(tasks)).toMatch(/^2 tasks need a calendar\..*A: A uses one/);
    expect(calendarBanner(tasks.slice(0, 1))).toMatch(/^1 task needs a calendar\./);
  });
});

describe('calendar assignment settings', () => {
  const read = (path: string): CalendarNote => {
    if (path !== 'Calendars/Team.md') throw new Error(`${path}: File not found`);
    return { calendar: { ...DEFAULT_CALENDAR, holidays: new Set(['2027-01-01']) }, description: 'Team' };
  };
  const parse = (...rows: [string, string][]) => parseProjectCalendars(rows, p => /^Projects\/[AB]\.md$/.test(p), read);

  it('previews each week before saving', () => {
    expect(parse([' Projects/A.md ', 'Calendars/Team.md'])).toEqual({
      assigned: { 'Projects/A.md': 'Calendars/Team.md' },
      summary: 'A — Team · 5 working days · 8h per day · 40h per week · 1 holiday'
    });
    expect(parse()).toEqual({ assigned: {}, summary: 'No project calendars' });
  });

  it.each([
    [[['', 'Calendars/Team.md']], 'Row 1'], [[['Projects/A.md', ' ']], 'Row 1'],
    [[['Projects/Z.md', 'Calendars/Team.md']], 'Projects/Z.md'], [[['Projects/A.md', 'Nope.md']], 'Nope.md'],
    [[['Projects/A.md', 'Calendars/Team.md'], ['Projects/A.md', 'Calendars/Team.md']], 'more than once']
  ])('refuses %j', (rows, message) => {
    expect(() => parse(...rows as [string, string][])).toThrow(message);
  });

  it('allows a TaskNotes user field but no property that already means something', () => {
    const baselines = { start: 'ganttBaselineStart', end: 'ganttBaselineEnd' };
    const check = (name: string) => calendarFieldError(name, CATALOG, baselines);
    for (const name of ['', 'calendar', 'initiative', 'Work hours']) expect(check(name)).toBeNull();
    for (const name of ['due', 'Projects', 'tags', 'tngantt', 'ganttBaselineEnd', 'a: b', ' x', '__proto__']) {
      expect(check(name)).toBeTruthy();
    }
    expect(baselineFieldError({ ...baselines, end: 'Calendar' }, CATALOG, 'end', 'calendar')).toContain('reserved');
    expect(baselineFieldError(baselines, CATALOG, 'end', '')).toBeNull();
  });
});
