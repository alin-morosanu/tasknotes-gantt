import { describe, expect, it } from 'vitest';
import type { Bar, Edge, RelType, TaskPath } from '../src/types';
import {
  addWorkMinutes, DEFAULT_CALENDAR, snapBackward, snapForward, workMinutesBetween, type WorkingCalendar
} from '../src/model/calendar';
import { forwardBound, latestBound } from '../src/model/constraints';
import { formatTaskDate, parseTaskDate, startOfNextDay, startOfDay } from '../src/model/dates';
import { computeSchedule, criticalEdges, violationsByTask } from '../src/model/schedule';
import { REL_TYPES } from '../src/types';
import { evenings, shop, studio } from './fixtures/teams';

const at = (s: string) => parseTaskDate(s)!.ms;
const cal = DEFAULT_CALENDAR;
const MIN = 60_000;

/** A planned bar over whole days, matching what geometry produces for all-day dates. */
function bar(path: string, start: string, end: string): Bar {
  const startMs = at(`${start}T09:00`);
  const endMs = at(`${end}T17:00`);
  return {
    path,
    startMs,
    endMs,
    displayStartMs: startOfDay(startMs),
    displayEndMs: startOfNextDay(endMs - 1),
    kind: 'planned'
  };
}

function edge(from: string, to: string, reltype: RelType = 'FINISHTOSTART', gapMinutes = 0): Edge {
  return { from, uid: from, to, reltype, gapMinutes };
}

function schedule(bars: [string, Bar][], edges: Edge[]) {
  return computeSchedule({ bars: new Map(bars), edges, calendar: cal });
}

// 2026-04-13 is a Monday.
describe('forward pass', () => {
  it('anchors a task with no predecessors at its own planned start', () => {
    const result = schedule([['a', bar('a', '2026-04-13', '2026-04-14')]], []);
    expect(result.nodes.get('a')?.es).toBe(at('2026-04-13T09:00'));
  });

  it('pushes a finish-to-start successor to its predecessor’s finish', () => {
    const result = schedule(
      [
        ['a', bar('a', '2026-04-13', '2026-04-14')],
        ['b', bar('b', '2026-04-20', '2026-04-21')]
      ],
      [edge('a', 'b')]
    );
    // A finishes Tuesday 17:00, so B could start there even though it is planned later.
    expect(result.nodes.get('b')?.es).toBe(at('2026-04-14T17:00'));
  });

  it('applies a lag to a finish-to-start edge', () => {
    const result = schedule(
      [
        ['a', bar('a', '2026-04-13', '2026-04-13')],
        ['b', bar('b', '2026-04-20', '2026-04-20')]
      ],
      [edge('a', 'b', 'FINISHTOSTART', 480)]
    );
    // One working day of lag past Monday 17:00 lands at Tuesday 17:00.
    expect(result.nodes.get('b')?.es).toBe(at('2026-04-14T17:00'));
  });

  it('aligns starts for a start-to-start edge', () => {
    const result = schedule(
      [
        ['a', bar('a', '2026-04-13', '2026-04-17')],
        ['b', bar('b', '2026-04-20', '2026-04-21')]
      ],
      [edge('a', 'b', 'STARTTOSTART')]
    );
    expect(result.nodes.get('b')?.es).toBe(at('2026-04-13T09:00'));
  });

  it('constrains the finish for a finish-to-finish edge', () => {
    const result = schedule(
      [
        ['a', bar('a', '2026-04-13', '2026-04-17')],
        ['b', bar('b', '2026-04-13', '2026-04-14')]
      ],
      [edge('a', 'b', 'FINISHTOFINISH')]
    );
    // B is two days long and cannot finish before A does on Friday.
    expect(result.nodes.get('b')?.ef).toBe(at('2026-04-17T17:00'));
    expect(result.nodes.get('b')?.es).toBe(at('2026-04-16T09:00'));
  });

  it('takes the latest of several predecessors', () => {
    const result = schedule(
      [
        ['a', bar('a', '2026-04-13', '2026-04-13')],
        ['b', bar('b', '2026-04-13', '2026-04-16')],
        ['c', bar('c', '2026-04-20', '2026-04-20')]
      ],
      [edge('a', 'c'), edge('b', 'c')]
    );
    expect(result.nodes.get('c')?.es).toBe(at('2026-04-16T17:00'));
  });
});

describe('float and the critical path', () => {
  it('gives a single chain zero float throughout', () => {
    const result = schedule(
      [
        ['a', bar('a', '2026-04-13', '2026-04-14')],
        ['b', bar('b', '2026-04-15', '2026-04-16')]
      ],
      [edge('a', 'b')]
    );
    expect(result.nodes.get('a')?.totalFloat).toBe(0);
    expect(result.nodes.get('b')?.totalFloat).toBe(0);
    expect(result.critical.has('a')).toBe(true);
    expect(result.critical.has('b')).toBe(true);
  });

  it('gives the shorter branch of a diamond positive float', () => {
    const result = schedule(
      [
        ['start', bar('start', '2026-04-13', '2026-04-13')],
        ['long', bar('long', '2026-04-14', '2026-04-17')],
        ['short', bar('short', '2026-04-14', '2026-04-14')],
        ['end', bar('end', '2026-04-20', '2026-04-20')]
      ],
      [edge('start', 'long'), edge('start', 'short'), edge('long', 'end'), edge('short', 'end')]
    );
    expect(result.nodes.get('long')?.totalFloat).toBe(0);
    expect(result.nodes.get('short')?.totalFloat).toBeGreaterThan(0);
    expect(result.critical.has('long')).toBe(true);
    expect(result.critical.has('short')).toBe(false);
  });

  it('never reports negative float', () => {
    const result = schedule(
      [
        ['a', bar('a', '2026-04-13', '2026-04-17')],
        ['b', bar('b', '2026-04-13', '2026-04-14')],
        ['c', bar('c', '2026-04-15', '2026-04-16')]
      ],
      [edge('a', 'c'), edge('b', 'c')]
    );
    for (const node of result.nodes.values()) {
      expect(node.totalFloat).toBeGreaterThanOrEqual(0);
      expect(node.freeFloat).toBeGreaterThanOrEqual(0);
    }
  });

  it('makes the critical path span the whole project duration', () => {
    const result = schedule(
      [
        ['a', bar('a', '2026-04-13', '2026-04-14')],
        ['b', bar('b', '2026-04-15', '2026-04-16')],
        ['c', bar('c', '2026-04-17', '2026-04-17')]
      ],
      [edge('a', 'b'), edge('b', 'c')]
    );
    const criticalDuration = [...result.critical]
      .map((p) => result.nodes.get(p))
      .reduce((sum, n) => sum + (n ? workMinutesBetween(cal, n.es, n.ef) : 0), 0);
    expect(criticalDuration).toBe(
      workMinutesBetween(cal, result.projectStartMs, result.projectEndMs)
    );
  });

  it('reports free float separately from total float', () => {
    const result = schedule(
      [
        ['a', bar('a', '2026-04-13', '2026-04-13')],
        ['b', bar('b', '2026-04-14', '2026-04-14')],
        ['c', bar('c', '2026-04-13', '2026-04-17')],
        ['d', bar('d', '2026-04-20', '2026-04-20')]
      ],
      [edge('a', 'b'), edge('b', 'd'), edge('c', 'd')]
    );
    const b = result.nodes.get('b');
    expect(b).toBeDefined();
    expect(b!.freeFloat).toBeLessThanOrEqual(b!.totalFloat);
  });
});

describe('cycles', () => {
  it('excludes a cycle from the passes instead of looping', () => {
    const result = schedule(
      [
        ['a', bar('a', '2026-04-13', '2026-04-13')],
        ['b', bar('b', '2026-04-14', '2026-04-14')],
        ['c', bar('c', '2026-04-15', '2026-04-15')]
      ],
      [edge('a', 'b'), edge('b', 'a'), edge('a', 'c')]
    );
    expect(result.cycles).toHaveLength(1);
    expect(result.nodes.has('a')).toBe(false);
    expect(result.nodes.has('b')).toBe(false);
    // Everything outside the ring is still scheduled.
    expect(result.nodes.has('c')).toBe(true);
  });

  it('reports the edges it dropped', () => {
    const result = schedule(
      [
        ['a', bar('a', '2026-04-13', '2026-04-13')],
        ['b', bar('b', '2026-04-14', '2026-04-14')]
      ],
      [edge('a', 'b'), edge('b', 'a')]
    );
    expect(result.droppedEdges).toHaveLength(2);
  });
});

describe('violations', () => {
  it('flags a successor planned before its predecessor finishes', () => {
    const result = schedule(
      [
        ['a', bar('a', '2026-04-15', '2026-04-17')],
        ['b', bar('b', '2026-04-13', '2026-04-14')]
      ],
      [edge('a', 'b')]
    );
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.edge.to).toBe('b');
    // b starts Monday; a does not finish until Friday. That is five working days of
    // overlap. Measured in wall-clock time it read as 7200 minutes — fifteen days
    // once divided by an eight-hour day.
    expect(result.violations[0]?.overlapMinutes).toBe(5 * 480);
  });

  it('measures an overlap that spans a weekend in working time only', () => {
    // Fri 09:00 to Mon 17:00 is two working days. Elapsed, it is four.
    const result = schedule(
      [
        ['a', bar('a', '2026-04-17', '2026-04-20')],
        ['b', bar('b', '2026-04-17', '2026-04-17')]
      ],
      [edge('a', 'b')]
    );
    expect(result.violations[0]?.overlapMinutes).toBe(2 * 480);
  });

  it('still flags an order that is wrong even when no work collides', () => {
    // Both tasks sit on the same closed weekend, so the overlap is zero working
    // minutes — but b is still planned to start before a finishes, and dropping the
    // violation would hide a real problem behind an arithmetic accident.
    const result = schedule(
      [
        ['a', bar('a', '2026-04-18', '2026-04-19')],
        ['b', bar('b', '2026-04-18', '2026-04-19')]
      ],
      [edge('a', 'b')]
    );
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.overlapMinutes).toBe(0);
  });

  it('does not flag a plan that satisfies its dependencies', () => {
    const result = schedule(
      [
        ['a', bar('a', '2026-04-13', '2026-04-14')],
        ['b', bar('b', '2026-04-15', '2026-04-16')]
      ],
      [edge('a', 'b')]
    );
    expect(result.violations).toEqual([]);
  });

  it('checks the written dates, not the computed early dates', () => {
    // B could start on the 15th, and is planned for the 20th. That is slack, not a
    // violation: the forward pass moving it earlier must not be reported as an error.
    const result = schedule(
      [
        ['a', bar('a', '2026-04-13', '2026-04-14')],
        ['b', bar('b', '2026-04-20', '2026-04-21')]
      ],
      [edge('a', 'b')]
    );
    expect(result.violations).toEqual([]);
    expect(result.nodes.get('b')?.es).toBeLessThan(at('2026-04-20T09:00'));
  });

  it('groups violations by the task at fault', () => {
    const result = schedule(
      [
        ['a', bar('a', '2026-04-15', '2026-04-17')],
        ['b', bar('b', '2026-04-15', '2026-04-17')],
        ['c', bar('c', '2026-04-13', '2026-04-14')]
      ],
      [edge('a', 'c'), edge('b', 'c')]
    );
    const byTask = violationsByTask(result.violations);
    expect(byTask.get('c')).toHaveLength(2);
  });

  it('names both tasks in the message', () => {
    const result = computeSchedule({
      bars: new Map([
        ['x/a.md', bar('x/a.md', '2026-04-15', '2026-04-17')],
        ['x/b.md', bar('x/b.md', '2026-04-13', '2026-04-14')]
      ]),
      edges: [edge('x/a.md', 'x/b.md')],
      calendar: cal
    });
    expect(result.violations[0]?.message).toContain('a');
    expect(result.violations[0]?.message).toContain('b');
  });
});

describe('criticalEdges', () => {
  it('includes only edges with both ends critical', () => {
    const critical = new Set<TaskPath>(['a', 'b']);
    const edges = [edge('a', 'b'), edge('a', 'c')];
    const result = criticalEdges(edges, critical);
    expect(result.size).toBe(1);
    expect([...result][0]?.to).toBe('b');
  });
});

describe('scale', () => {
  it('handles a long chain quickly', () => {
    const bars: [string, Bar][] = [];
    const edges: Edge[] = [];
    for (let i = 0; i < 2000; i += 1) {
      bars.push([`n${i}`, bar(`n${i}`, '2026-04-13', '2026-04-13')]);
      if (i > 0) edges.push(edge(`n${i - 1}`, `n${i}`));
    }
    const started = Date.now();
    const result = computeSchedule({ bars: new Map(bars), edges, calendar: cal });
    expect(result.nodes.size).toBe(2000);
    // Generous bound; the point is that it is linear, not that it hits a exact figure.
    expect(Date.now() - started).toBeLessThan(4000);
  });
});

describe('empty input', () => {
  it('returns an empty result rather than failing', () => {
    const result = computeSchedule({ bars: new Map(), edges: [], calendar: cal });
    expect(result.nodes.size).toBe(0);
    expect(result.violations).toEqual([]);
  });
});

describe('independent plans', () => {
  it('measures float against each chain’s own end, not the latest task anywhere', () => {
    const result = schedule(
      [
        // An early two-task chain...
        ['a1', bar('a1', '2026-04-13', '2026-04-13')],
        ['a2', bar('a2', '2026-04-14', '2026-04-14')],
        // ...and an unrelated one finishing a year later.
        ['b1', bar('b1', '2027-04-13', '2027-04-13')],
        ['b2', bar('b2', '2027-04-14', '2027-04-14')]
      ],
      [edge('a1', 'a2'), edge('b1', 'b2')]
    );
    // Without per-component end dates, the April 2026 chain would show a year of
    // float against a deadline it has nothing to do with.
    expect(result.nodes.get('a1')?.totalFloat).toBe(0);
    expect(result.nodes.get('a2')?.totalFloat).toBe(0);
    expect(result.critical.has('a1')).toBe(true);
    expect(result.critical.has('b1')).toBe(true);
  });

  it('does not call a task with no dependencies critical', () => {
    const result = schedule(
      [
        ['lonely', bar('lonely', '2026-04-13', '2026-04-14')],
        ['a', bar('a', '2026-04-13', '2026-04-13')],
        ['b', bar('b', '2026-04-14', '2026-04-14')]
      ],
      [edge('a', 'b')]
    );
    // It is trivially critical in a network of one, which is noise, not information.
    expect(result.critical.has('lonely')).toBe(false);
    expect(result.critical.has('a')).toBe(true);
  });

  it('still finds slack inside a component that has some', () => {
    const result = schedule(
      [
        ['start', bar('start', '2026-04-13', '2026-04-13')],
        ['long', bar('long', '2026-04-14', '2026-04-17')],
        ['short', bar('short', '2026-04-14', '2026-04-14')],
        ['end', bar('end', '2026-04-20', '2026-04-20')]
      ],
      [edge('start', 'long'), edge('start', 'short'), edge('long', 'end'), edge('short', 'end')]
    );
    expect(result.nodes.get('short')?.totalFloat).toBeGreaterThan(0);
  });
});

describe('links that leave a finish free', () => {
  // `long` runs Monday to Friday and sets the end. The link only holds its start.
  const bars: [string, Bar][] = [['long', bar('long', '2026-04-13', '2026-04-17')], ['short', bar('short', '2026-04-13', '2026-04-13')]];

  it.each(['STARTTOSTART', 'STARTTOFINISH'] as const)('gives no float past the end of the plan for %s', type => {
    const { nodes, critical } = schedule(bars, [edge('long', 'short', type)]);
    expect(nodes.get('long')).toMatchObject({ totalFloat: 0, freeFloat: 0, critical: true });
    expect(nodes.get('long')!.lf).toBe(nodes.get('long')!.ef);
    expect(nodes.get('short')!.totalFloat).toBeGreaterThan(0);
    expect([...critical]).toEqual(['long']);
  });

  it('still lets a shorter task slip until the link or the end stops it', () => {
    // Two days of work beside a five-day plan. Three days are left before Friday's close.
    const early: [string, Bar][] = [['first', bar('first', '2026-04-13', '2026-04-14')], ['rest', bar('rest', '2026-04-13', '2026-04-17')]];
    expect(schedule([...early, ['tail', bar('tail', '2026-04-13', '2026-04-13')]],
      [edge('first', 'tail', 'STARTTOSTART'), edge('rest', 'tail', 'STARTTOSTART')]).nodes.get('first')!.totalFloat).toBe(3 * 480);
    // A successor with no room of its own still holds the start.
    expect(schedule(early, [edge('first', 'rest', 'STARTTOSTART')]).nodes.get('first')!.totalFloat).toBe(0);
  });

  it('measures against its own plan, not a later one elsewhere', () => {
    const { nodes } = schedule([...bars, ['x', bar('x', '2026-08-03', '2026-08-03')], ['y', bar('y', '2026-08-04', '2026-08-04')]],
      [edge('long', 'short', 'STARTTOSTART'), edge('x', 'y')]);
    expect(nodes.get('long')).toMatchObject({ totalFloat: 0, critical: true });
  });
});

it('gives each task exactly the float it can use, whatever its links', () => {
  let seed = 11;
  const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
  const monday = at('2026-04-13T09:00');
  for (let round = 0; round < 300; round++) {
    // Starts and lengths in working minutes from Monday at 09:00. Each task links to the one before it.
    const tasks = Array.from({ length: 2 + random(5) }, (_, i) => ({ path: `t${i}`, start: random(10) * 480, length: (1 + random(4)) * 240 }));
    const edges = tasks.flatMap(({ path }, i) => tasks.slice(0, i).filter((_, j) => j === i - 1 || random(4) === 0)
      .map(from => edge(from.path, path, REL_TYPES[random(4)], [0, 0, 60, 480, -60, -480][random(6)])));
    const { nodes } = schedule(tasks.map(({ path, start, length }) => {
      const startMs = addWorkMinutes(cal, monday, start);
      return [path, { ...bar(path, '2026-04-13', '2026-04-13'), startMs, endMs: addWorkMinutes(cal, startMs, length) }];
    }), edges);

    /** Push the plan forward by hand, with one task held back. */
    const replay = (held?: string, by = 0) => {
      const starts = new Map<string, number>();
      const end = (path: string) => starts.get(path)! + tasks.find(task => task.path === path)!.length;
      for (const { path, start, length } of tasks) {
        const bounds = edges.filter(link => link.to === path).map(({ from, reltype, gapMinutes }) =>
          (reltype.startsWith('FINISH') ? end(from) : starts.get(from)!) + gapMinutes - (reltype.endsWith('FINISH') ? length : 0));
        starts.set(path, (bounds.length ? Math.max(...bounds) : start) + (path === held ? by : 0));
      }
      return { starts, end: Math.max(...tasks.map(task => end(task.path))) };
    };
    const planned = replay();
    for (const { path } of tasks) {
      const { totalFloat, freeFloat, critical } = nodes.get(path)!;
      expect(replay(path, totalFloat).end).toBe(planned.end);
      expect(replay(path, totalFloat + 1).end).toBeGreaterThan(planned.end);
      expect(critical).toBe(totalFloat === 0);
      const moves = (by: number) => { const { starts, end } = replay(path, by); return end > planned.end || tasks.some(task => task.path !== path && starts.get(task.path) !== planned.starts.get(task.path)); };
      expect([moves(freeFloat), moves(freeFloat + 1)]).toEqual([false, true]);
    }
  }
});

/** A task as its path, calendar, and planned start and end. 2027-01-04 is a Monday. */
type Planned = [string, { calendar: WorkingCalendar }, string, string];

function across(tasks: Planned[], edges: Edge[], workingDayScheduling = true) {
  const calendars = new Map(tasks.map(([path, team]) => [path, team.calendar]));
  const bars = new Map(tasks.map(([path, , start, end]) => [path, { ...bar(path, '2027-01-04', '2027-01-04'), startMs: at(start), endMs: at(end) }]));
  const result = computeSchedule({
    bars, edges, calendar: cal, workingDayScheduling, calendarFor: path => calendars.get(path)!
  });
  const show = (ms: number) => formatTaskDate(ms, false);
  return {
    ...result,
    early: (path: string) => [result.nodes.get(path)!.es, result.nodes.get(path)!.ef].map(show),
    late: (path: string) => [result.nodes.get(path)!.ls, result.nodes.get(path)!.lf].map(show),
    float: (path: string) => [result.nodes.get(path)!.totalFloat, result.nodes.get(path)!.freeFloat]
  };
}

describe('the studio and workshop handoff', () => {
  const plan = (build: typeof shop, gap = 0) => across([
    ['Design', studio, '2026-12-31T09:00', '2026-12-31T17:00'],
    ['Build', build, '2027-01-04T09:00', '2027-01-04T17:00'],
    ['Review', studio, '2027-01-05T09:00', '2027-01-05T17:00']
  ], [edge('Design', 'Build', 'FINISHTOSTART', gap), edge('Build', 'Review')]);

  it('lets the workshop start on the Saturday after a shared Friday holiday', () => {
    const result = plan(shop);
    expect(result.early('Build')).toEqual(['2027-01-02T09:00', '2027-01-02T17:00']);
    expect(result.early('Review')).toEqual(['2027-01-04T09:00', '2027-01-04T17:00']);
    for (const path of ['Design', 'Build', 'Review']) {
      expect(result.float(path)).toEqual([0, 0]);
      expect(result.late(path)).toEqual(result.early(path));
    }
    expect([...result.critical]).toEqual(['Design', 'Build', 'Review']);
  });

  it('moves both later tasks when Build is overridden to the studio', () => {
    const result = plan(studio);
    expect(result.early('Build')).toEqual(['2027-01-04T09:00', '2027-01-04T17:00']);
    expect(result.early('Review')).toEqual(['2027-01-05T09:00', '2027-01-05T17:00']);
    expect(result.critical.size).toBe(3);
  });

  it('counts a two-hour lag in the workshop’s hours', () => {
    const result = plan(shop, 120);
    expect(result.early('Build')).toEqual(['2027-01-02T11:00', '2027-01-04T11:00']);
    // The studio's Friday holiday and weekend are no help to it. It still has to finish on Thursday.
    expect(result.late('Design')[1]).toBe('2026-12-31T17:00');
    expect(result.critical.size).toBe(3);
  });
});

describe('links between a day job and evenings', () => {
  it.each([
    [0, '2027-01-04T17:00', '2027-01-04T18:00'],
    [120, '2027-01-04T20:00', '2027-01-04T20:00'],
    [180, '2027-01-04T21:00', '2027-01-05T18:00'],
    [1440, '2027-01-14T21:00', '2027-01-18T18:00']
  ])('separates a %i minute delay from the first legal start', (gap, bound, start) => {
    const link = edge('Design', 'Code', 'FINISHTOSTART', gap);
    expect(forwardBound(link, at('2027-01-04T09:00'), at('2027-01-04T17:00'), evenings.calendar))
      .toEqual({ field: 'start', ms: at(bound) });
    const result = across([
      ['Design', studio, '2027-01-04T09:00', '2027-01-04T17:00'], ['Code', evenings, '2027-01-04T18:00', '2027-01-04T19:00']
    ], [link]);
    expect(result.early('Code')[0]).toBe(start);
    expect(result.late('Design')[1]).toBe('2027-01-04T17:00');
    expect(result.critical.size).toBe(2);
  });

  // Design runs Tuesday 09:00-17:00. Code needs one three-hour evening.
  it.each<[RelType, number, string, string]>([
    ['FINISHTOSTART', 0, '2027-01-05T18:00', '2027-01-05T21:00'],
    ['FINISHTOSTART', -60, '2027-01-04T20:00', '2027-01-05T20:00'],
    ['STARTTOSTART', 0, '2027-01-05T18:00', '2027-01-05T21:00'],
    ['STARTTOSTART', 60, '2027-01-05T19:00', '2027-01-06T19:00'],
    // Monday 21:00 would be before Design finishes, so some work has to follow on Tuesday.
    ['FINISHTOFINISH', 0, '2027-01-04T18:01', '2027-01-05T18:01'],
    ['FINISHTOFINISH', 120, '2027-01-04T20:00', '2027-01-05T20:00'],
    ['STARTTOFINISH', 0, '2027-01-04T18:01', '2027-01-05T18:01'],
    ['STARTTOFINISH', -60, '2026-12-31T20:00', '2027-01-04T20:00']
  ])('places the receiving task for %s %i', (type, gap, start, finish) => {
    for (const workingDayScheduling of [false, true]) {
      const result = across([
        ['Design', studio, '2027-01-05T09:00', '2027-01-05T17:00'], ['Code', evenings, '2027-01-04T18:00', '2027-01-04T21:00']
      ], [edge('Design', 'Code', type, gap)], workingDayScheduling);
      expect(result.early('Code')).toEqual([start, finish]);
    }
  });

  it('lets the first task use its own day while the evenings are closed', () => {
    // A one-hour lead from Tuesday 17:00 is Monday 20:00. Stopping the reverse pass at
    // Monday's close would ask Design to finish a day early.
    const result = across([
      ['Design', studio, '2027-01-05T09:00', '2027-01-05T17:00'], ['Code', evenings, '2027-01-04T18:00', '2027-01-04T21:00']
    ], [edge('Design', 'Code', 'FINISHTOSTART', -60)]);
    expect(result.late('Design')).toEqual(['2027-01-05T09:00', '2027-01-05T17:00']);
    expect(result.float('Design')).toEqual([0, 0]);
  });

  it('stays a minute inside a limit that falls in closed time', () => {
    // 21:00 is closing time, and the last minute of Monday's shift is worth an hour's lead.
    for (const [type, field] of [['STARTTOSTART', 'start'], ['FINISHTOSTART', 'finish']] as const) {
      const link = edge('Design', 'Code', type, -60);
      const bound = latestBound(link, at('2027-01-04T21:00'), at('2027-01-06T21:00'), evenings.calendar);
      expect(bound).toEqual({ field, ms: at('2027-01-05T18:59') });
      expect(forwardBound(link, bound.ms, bound.ms, evenings.calendar).ms).toBe(at('2027-01-04T20:59'));
      expect(forwardBound(link, bound.ms + MIN, bound.ms + MIN, evenings.calendar).ms).toBe(at('2027-01-05T18:00'));
    }
  });

  it('keeps a latest start before closing rather than at the next opening', () => {
    // Starting on Tuesday at 09:00 would push Code off Monday evening. Test leaves Design room to finish.
    const result = across([
      ['Design', studio, '2027-01-04T09:00', '2027-01-04T17:00'], ['Code', evenings, '2027-01-04T18:00', '2027-01-04T19:00'],
      ['Test', evenings, '2027-01-04T19:00', '2027-01-06T21:00']
    ], [edge('Design', 'Code', 'STARTTOSTART'), edge('Code', 'Test')]);
    expect(result.late('Design')).toEqual(['2027-01-04T16:59', '2027-01-05T16:59']);
    expect(result.float('Design')).toEqual([479, 479]);
  });

  it('counts a start outside a task’s hours from its next opening', () => {
    const result = across([
      ['Code', evenings, '2027-01-04T13:00', '2027-01-04T21:00'], ['Test', studio, '2027-01-05T09:00', '2027-01-05T17:00']
    ], [edge('Code', 'Test', 'STARTTOSTART')]);
    expect(result.early('Code')[0]).toBe('2027-01-04T18:00');
    expect(result.early('Test')[0]).toBe('2027-01-05T09:00');
  });

  it('leaves a milestone at the exact handoff', () => {
    const result = across([
      ['Design', studio, '2027-01-04T09:00', '2027-01-04T17:00'], ['Agreed', evenings, '2027-01-04T18:00', '2027-01-04T18:00'],
      ['Code', evenings, '2027-01-04T18:00', '2027-01-04T19:00']
    ], [edge('Design', 'Agreed'), edge('Agreed', 'Code')]);
    expect(result.early('Agreed')).toEqual(['2027-01-04T17:00', '2027-01-04T17:00']);
  });
});

describe('float across calendars', () => {
  // Design forks into two evenings of Code and three days of Build. Ship joins them.
  const fork: Planned[] = [
    ['Design', studio, '2027-01-04T09:00', '2027-01-04T17:00'],
    ['Code', evenings, '2027-01-04T18:00', '2027-01-04T21:00'],
    ['Test', evenings, '2027-01-05T18:00', '2027-01-05T21:00'],
    ['Build', shop, '2027-01-05T09:00', '2027-01-07T17:00'],
    ['Ship', studio, '2027-01-08T09:00', '2027-01-08T17:00']
  ];
  const links = [edge('Design', 'Code'), edge('Code', 'Test'), edge('Design', 'Build'), edge('Test', 'Ship'), edge('Build', 'Ship')];

  it('measures both floats in the minutes of the task that can slip', () => {
    const result = across(fork, links);
    expect([...result.critical]).toEqual(['Design', 'Build', 'Ship']);
    // Wednesday and Thursday evening are spare: two three-hour shifts, not two days.
    expect(result.float('Test')).toEqual([360, 360]);
    expect(result.float('Code')).toEqual([360, 0]);
    expect(result.late('Test')).toEqual(['2027-01-07T18:00', '2027-01-07T21:00']);
  });

  it('keeps every other plan, its end date and its loops out of it', () => {
    const other: Planned[] = [
      ['One', studio, '2027-03-01T09:00', '2027-03-01T17:00'], ['Two', studio, '2027-03-02T09:00', '2027-03-02T17:00'],
      ['Alone', shop, '2027-06-01T09:00', '2027-06-01T17:00'],
      ['Loop', shop, '2027-01-04T09:00', '2027-01-04T17:00'], ['Back', evenings, '2027-01-04T18:00', '2027-01-04T21:00']
    ];
    const result = across([...fork, ...other], [...links, edge('One', 'Two'), edge('Loop', 'Back'), edge('Back', 'Loop')]);
    for (const [path, node] of across(fork, links).nodes) expect(result.nodes.get(path)).toEqual(node);
    expect(result.float('One')).toEqual([0, 0]);
    expect(result.critical.has('Two')).toBe(true);
    expect(result.critical.has('Alone')).toBe(false);
    expect(result.nodes.has('Loop')).toBe(false);
    expect(result.cycles).toHaveLength(1);
  });

  it('does not change a plan that stays on one calendar', () => {
    // Weekend work is where the two calculations differ. These are the 0.3.6 results.
    const weekend: Planned[] = [
      ['a', studio, '2027-01-09T09:00', '2027-01-11T17:00'], ['b', studio, '2027-01-04T09:00', '2027-01-04T17:00']
    ];
    for (const workingDayScheduling of [false, true]) {
      const result = across(weekend, [edge('a', 'b', 'STARTTOFINISH')], workingDayScheduling);
      expect(result.early('a')).toEqual(['2027-01-09T09:00', '2027-01-11T17:00']);
      expect(result.early('b')).toEqual(['2027-01-08T09:00', '2027-01-08T17:00']);
      // The same link from a mixed plan waits for Saturday, then finishes on Monday.
      const [, b] = weekend;
      const mixed = across([['a', shop, '2027-01-09T09:00', '2027-01-09T17:00'], b!], [edge('a', 'b', 'STARTTOFINISH')], workingDayScheduling);
      expect(mixed.early('b')).toEqual(['2027-01-08T09:01', '2027-01-11T09:01']);
    }
  });
});

describe('conflicts across calendars', () => {
  const conflict = (team: typeof studio, start: string, finish: string) => across([
    ['Cut', shop, '2027-01-08T09:00', '2027-01-09T17:00'], ['Draw', team, start, finish]
  ], [edge('Cut', 'Draw')]).violations.map(v => v.overlapMinutes);

  it('measures the overlap in the waiting task’s hours, from its written dates', () => {
    // Cut finishes on Saturday. The studio loses Friday, the workshop Friday and Saturday.
    expect(conflict(studio, '2027-01-08T09:00', '2027-01-08T17:00')).toEqual([480]);
    expect(conflict(shop, '2027-01-08T09:00', '2027-01-08T17:00')).toEqual([960]);
    expect(conflict(studio, '2027-01-11T09:00', '2027-01-11T17:00')).toEqual([]);
  });

  it('reports the wrong order even when no working time overlaps', () => {
    expect(conflict(evenings, '2027-01-09T10:00', '2027-01-11T21:00')).toEqual([0]);
  });
});

it('replays every link in mixed plans and leaves no minute to spare', () => {
  let seed = 7;
  const random = (below: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
  const teams = [studio, shop, evenings];
  const gaps = [0, 0, 60, 180, 480, -1, -60, -180, -480];
  let replayed = 0;
  for (let round = 0; round < 150; round++) {
    // Three tasks always bring all three calendars. The rest vary.
    const tasks = Array.from({ length: 3 + random(3) }, (_, i): Planned => {
      const team = teams[i < 3 ? i : random(3)]!;
      const start = at(`2027-03-${String(20 + random(10))}T${String(8 + random(12)).padStart(2, '0')}:00`);
      const end = addWorkMinutes(team.calendar, start, [37, 60, 180, 480, 960][random(5)]!);
      return [`t${i}`, team, formatTaskDate(start, false), formatTaskDate(end, false)];
    });
    const edges = tasks.flatMap(([to], i) => tasks.slice(0, i).filter((_, j) => j === i - 1 || random(3) === 0)
      .map(([from]) => edge(from, to, REL_TYPES[random(4)], gaps[random(gaps.length)])));
    const { nodes } = across(tasks, edges, round % 2 === 0);
    const calendars = new Map(tasks.map(([path, team]) => [path, team.calendar]));
    const planEnd = Math.max(...[...nodes.values()].map(node => node.ef));
    expect([...nodes.values()].some(node => node.critical)).toBe(true);
    const holds = (link: Edge, ps: number, pf: number, ss: number, sf: number) => {
      const bound = forwardBound(link, ps, pf, calendars.get(link.to)!);
      return (bound.field === 'start' ? ss : sf) >= bound.ms;
    };
    for (const [path, node] of nodes) {
      const own = calendars.get(path)!;
      const length = workMinutesBetween(own, node.es, node.ef);
      const before = edges.filter(link => link.to === path).map(link => ({ link, node: nodes.get(link.from)! }));
      const after = edges.filter(link => link.from === path).map(link => ({ link, node: nodes.get(link.to)! }));
      for (const { link, node: pred } of before) {
        replayed++;
        expect(holds(link, pred.es, pred.ef, node.es, node.ef)).toBe(true);
        expect(holds(link, pred.ls, pred.lf, node.ls, node.lf)).toBe(true);
      }
      expect(workMinutesBetween(own, node.ls, node.lf)).toBe(length);
      expect(node.lf).toBeLessThanOrEqual(planEnd);
      expect(node.freeFloat).toBeGreaterThanOrEqual(0);
      expect(node.totalFloat).toBeGreaterThanOrEqual(node.freeFloat);
      if (before.length) {
        const finish = snapBackward(own, node.ef - MIN);
        const start = addWorkMinutes(own, finish, -length);
        expect(before.every(({ link, node: p }) => holds(link, p.es, p.ef, start, finish))).toBe(false);
      }
      if (after.length) {
        const start = snapForward(own, node.ls + MIN);
        const finish = addWorkMinutes(own, start, length);
        expect(finish <= planEnd && after.every(({ link, node: s }) => holds(link, start, finish, s.ls, s.lf))).toBe(false);
      }
    }
  }
  expect(replayed).toBeGreaterThan(400);
});
