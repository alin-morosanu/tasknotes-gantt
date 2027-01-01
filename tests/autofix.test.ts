import { describe, expect, it, vi } from 'vitest';
import type { Bar, Cycle, Edge, GanttTask, RelType, TaskPath } from '../src/types';
import { DEFAULT_CALENDAR } from '../src/model/calendar';
import { parseTaskDate } from '../src/model/dates';
import { computeBar, type GeometryOptions } from '../src/model/geometry';
import { buildAdjacency, detectCycles } from '../src/model/graph';
import { computeSchedule } from '../src/model/schedule';
import { planConflictFixes, planCycleBreaks, type AutofixContext } from '../src/model/autofix';
import { conflictBanner, openConflicts } from '../src/ui/conflicts';
import { makeTask } from './fixtures/build';

const at = (s: string) => parseTaskDate(s)!.ms;
const cal = DEFAULT_CALENDAR;

const geometry: GeometryOptions = {
  calendar: cal,
  dueDateInclusive: true,
  defaultDurationMinutes: 480,
  todayMs: at('2026-04-13T09:00')
};

function edge(from: string, to: string, reltype: RelType = 'FINISHTOSTART', gapMinutes = 0): Edge {
  return { from, uid: from, to, reltype, gapMinutes };
}

interface Fixture extends AutofixContext {
  edges: Edge[];
  cycles: Cycle[];
}

/** Build a fixture from dates, optional task overrides and a set of edges. */
function fixture(defs: [string, string, string, Partial<GanttTask>?][], edges: Edge[]): Fixture {
  const tasks = new Map<TaskPath, GanttTask>();
  const bars = new Map<TaskPath, Bar>();
  for (const [path, scheduled, due, overrides] of defs) {
    const task = makeTask({
      path,
      title: path,
      scheduled: parseTaskDate(scheduled),
      due: parseTaskDate(due),
      ...overrides
    });
    tasks.set(path, task);
    bars.set(path, computeBar(task, geometry));
  }
  const adjacency = buildAdjacency([...tasks.keys()], edges);
  const cycles = detectCycles([...tasks.keys()], adjacency);
  const excluded = new Set<TaskPath>();
  for (const cycle of cycles) for (const m of cycle.members) excluded.add(m);
  return { tasks, bars, adjacency, calendar: cal, excluded, edges, cycles };
}

/** Violations remaining after applying a set of patches. */
function violationsAfter(f: Fixture, patches: { patch: { path: string; scheduled?: string | null; due?: string | null } }[]) {
  const bars = new Map(f.bars);
  for (const { patch } of patches) {
    const task = f.tasks.get(patch.path);
    if (!task) continue;
    const updated = makeTask({
      ...task,
      scheduled: patch.scheduled ? parseTaskDate(patch.scheduled) : task.scheduled,
      due: patch.due ? parseTaskDate(patch.due) : task.due
    });
    bars.set(patch.path, computeBar(updated, geometry));
  }
  return computeSchedule({ bars, edges: f.edges, calendar: cal }).violations;
}

describe('dependency warnings', () => {
  const day = '2026-04-13';

  it('leaves completed work in the schedule without flagging or offering to move it', () => {
    const f = fixture([
      ['a', day, day], ['b', day, day], ['done', day, day, { completed: true }]
    ], [edge('a', 'done'), edge('b', 'done')]);
    const violations = violationsAfter(f, []);
    expect(violations).toHaveLength(2);
    const conflicts = openConflicts(violations, f.tasks);
    expect(conflicts.size).toBe(0);
    const plan = vi.fn(() => planConflictFixes(f));
    expect(conflictBanner(conflicts, { plan, apply: vi.fn() })).toBeNull();
    expect(plan).not.toHaveBeenCalled();
  });

  it('counts each open successor once and keeps all its links, even from completed tasks', () => {
    const f = fixture([
      ['a', day, day, { completed: true }], ['b', day, day, { completed: true }],
      ['work', day, day]
    ], [edge('a', 'work'), edge('b', 'work')]);
    const conflicts = openConflicts(violationsAfter(f, []), f.tasks);
    expect(conflicts.get('work')).toHaveLength(2);
    const readOnly = conflictBanner(conflicts);
    expect(readOnly?.message).toMatch(/^1 open task has a dependency conflict\./);
    expect(readOnly?.message.match(/work must start/g)).toHaveLength(1);
    expect(readOnly?.action).toBeUndefined();
    const apply = vi.fn();
    const banner = conflictBanner(conflicts, { plan: () => planConflictFixes(f), apply });
    expect(banner?.action?.label).toBe('Reschedule 1 task');
    expect(apply).not.toHaveBeenCalled();
    banner?.action?.onClick();
    expect(apply).toHaveBeenCalledWith(planConflictFixes(f).changes);
  });

  it('does not propose hidden archived work as part of an open task repair', () => {
    const f = fixture([
      ['a', day, day], ['archive', day, day, { archived: true }], ['work', day, day]
    ], [edge('a', 'archive'), edge('archive', 'work')]);
    const conflicts = openConflicts(violationsAfter(f, []), f.tasks);
    expect([...conflicts.keys()]).toEqual(['work']);
    expect(planConflictFixes(f).changes.map(({ patch }) => patch.path)).toEqual(['work']);
  });

  it('shows up to three distinct examples even when one task has several conflicts', () => {
    const f = fixture([
      ['a', day, day], ['b', day, day], ['first', day, day], ['second', day, day],
      ['third', day, day], ['fourth', day, day]
    ], [
      edge('a', 'first'), edge('b', 'first'), edge('a', 'second'),
      edge('b', 'third'), edge('a', 'fourth')
    ]);
    const banner = conflictBanner(openConflicts(violationsAfter(f, []), f.tasks));
    expect(banner?.message).toBe(
      '4 open tasks have dependency conflicts. first must start after a. second must start after a. third must start after b …'
    );
  });

  it('keeps fixed milestones and invalid dates visible for manual review without a dead button', () => {
    const f = fixture([
      ['a', '2026-04-17', '2026-04-17'],
      ['deadline', day, day, { timeEstimate: 0 }],
      ['inverted', '2026-04-14', day],
      ['malformed', day, day, { due: null, invalidDates: { due: true } }]
    ], [edge('a', 'deadline'), edge('a', 'inverted'), edge('a', 'malformed')]);
    expect(planConflictFixes(f).changes).toEqual([]);
    const conflicts = openConflicts(violationsAfter(f, []), f.tasks);
    const banner = conflictBanner(conflicts, { plan: () => planConflictFixes(f), apply: vi.fn() });
    expect(banner?.message).toContain('3 open tasks have dependency conflicts.');
    expect(banner?.message).toContain('3 tasks need manual review.');
    expect(banner?.action).toBeUndefined();
  });

  it('distinguishes manual conflicts from downstream moves in a partial repair', () => {
    const f = fixture([
      ['a', '2026-04-17', '2026-04-17'], ['pinned', day, day, { timeEstimate: 0 }],
      ['work', day, day], ['next', '2026-04-14', '2026-04-14']
    ], [edge('a', 'pinned'), edge('a', 'work'), edge('work', 'next')]);
    const conflicts = openConflicts(violationsAfter(f, []), f.tasks);
    const apply = vi.fn();
    const banner = conflictBanner(conflicts, { plan: () => planConflictFixes(f), apply });
    expect(banner?.message).toContain('1 task needs manual review.');
    expect(banner?.action?.label).toBe('Reschedule 2 tasks');
    banner?.action?.onClick();
    const changes = planConflictFixes(f).changes;
    expect(changes.map(({ patch }) => patch.path)).toEqual(['work', 'next']);
    expect(apply).toHaveBeenCalledWith(changes);
  });

  it('can still render the chart when a move would land on an ambiguous local time', () => {
    const f = fixture([['a', day, day], ['b', day, day]], [edge('a', 'b')]);
    const conflicts = openConflicts(violationsAfter(f, []), f.tasks);
    const banner = conflictBanner(conflicts, {
      plan: () => { throw new Error('01:30 occurs twice during the clock change.'); },
      apply: vi.fn()
    });
    expect(banner?.message).toContain('01:30 occurs twice');
    expect(banner?.action).toBeUndefined();
  });
});

// 2026-04-13 is a Monday.
describe('planConflictFixes', () => {
  it('proposes nothing when the plan already satisfies its dependencies', () => {
    const f = fixture(
      [
        ['a', '2026-04-13', '2026-04-14'],
        ['b', '2026-04-15', '2026-04-16']
      ],
      [edge('a', 'b')]
    );
    expect(planConflictFixes(f).changes).toEqual([]);
  });

  it('pushes a successor scheduled before its predecessor finishes', () => {
    const f = fixture(
      [
        ['a', '2026-04-15', '2026-04-17'],
        ['b', '2026-04-13', '2026-04-14']
      ],
      [edge('a', 'b')]
    );
    const patches = planConflictFixes(f).changes;
    expect(patches).toHaveLength(1);
    expect(patches[0]?.patch.path).toBe('b');
    expect(violationsAfter(f, patches)).toEqual([]);
  });

  it('leaves the predecessor exactly where it was', () => {
    const f = fixture(
      [
        ['a', '2026-04-15', '2026-04-17'],
        ['b', '2026-04-13', '2026-04-14']
      ],
      [edge('a', 'b')]
    );
    // The conflict is that b starts too early, so a must not be dragged backwards to
    // meet it — that would rewrite a date nobody complained about.
    expect(planConflictFixes(f).changes.map((p) => p.patch.path)).not.toContain('a');
  });

  it('preserves the task’s duration rather than squashing it', () => {
    const f = fixture(
      [
        ['a', '2026-04-15', '2026-04-17'],
        ['b', '2026-04-13', '2026-04-16']
      ],
      [edge('a', 'b')]
    );
    const patch = planConflictFixes(f).changes[0]?.patch;
    // Both ends move, so the span is unchanged.
    expect(patch?.scheduled).toBeDefined();
    expect(patch?.due).toBeDefined();
  });

  it('resolves a chain in a single pass', () => {
    const f = fixture(
      [
        ['a', '2026-04-20', '2026-04-21'],
        ['b', '2026-04-14', '2026-04-14'],
        ['c', '2026-04-15', '2026-04-15']
      ],
      [edge('a', 'b'), edge('b', 'c')]
    );
    const patches = planConflictFixes(f).changes;
    expect(patches.map((p) => p.patch.path)).toEqual(['b', 'c']);
    expect(violationsAfter(f, patches)).toEqual([]);
  });

  it('moves a task far enough for its latest predecessor', () => {
    const f = fixture(
      [
        ['early', '2026-04-13', '2026-04-14'],
        ['late', '2026-04-20', '2026-04-24'],
        ['succ', '2026-04-15', '2026-04-15']
      ],
      [edge('early', 'succ'), edge('late', 'succ')]
    );
    expect(violationsAfter(f, planConflictFixes(f).changes)).toEqual([]);
  });

  it('respects a lag on the edge', () => {
    const f = fixture(
      [
        ['a', '2026-04-13', '2026-04-13'],
        ['b', '2026-04-14', '2026-04-14']
      ],
      // Two working days must pass between a finishing and b starting.
      [edge('a', 'b', 'FINISHTOSTART', 960)]
    );
    const patches = planConflictFixes(f).changes;
    expect(patches).toHaveLength(1);
    expect(violationsAfter(f, patches)).toEqual([]);
  });

  it('handles start-to-start and finish-to-finish edges', () => {
    for (const reltype of ['STARTTOSTART', 'FINISHTOFINISH'] as RelType[]) {
      const f = fixture(
        [
          ['a', '2026-04-20', '2026-04-22'],
          ['b', '2026-04-13', '2026-04-14']
        ],
        [edge('a', 'b', reltype)]
      );
      expect(violationsAfter(f, planConflictFixes(f).changes)).toEqual([]);
    }
  });

  it('skips tasks inside a cycle, which have no earliest start', () => {
    const f = fixture(
      [
        ['a', '2026-04-15', '2026-04-15'],
        ['b', '2026-04-13', '2026-04-13']
      ],
      [edge('a', 'b'), edge('b', 'a')]
    );
    expect(planConflictFixes(f).changes).toEqual([]);
  });

  it('leaves every patch reversible', () => {
    const f = fixture(
      [
        ['a', '2026-04-15', '2026-04-17'],
        ['b', '2026-04-13', '2026-04-14']
      ],
      [edge('a', 'b')]
    );
    const patch = planConflictFixes(f).changes[0];
    expect(patch?.inverse.scheduled).toBe('2026-04-13');
    expect(patch?.inverse.due).toBe('2026-04-14');
    expect(patch?.description).toContain('b');
  });

  it('clears every violation in a tangled graph', () => {
    const f = fixture(
      [
        ['a', '2026-04-20', '2026-04-22'],
        ['b', '2026-04-13', '2026-04-14'],
        ['c', '2026-04-14', '2026-04-15'],
        ['d', '2026-04-13', '2026-04-13'],
        ['e', '2026-04-16', '2026-04-16']
      ],
      [edge('a', 'b'), edge('b', 'c'), edge('a', 'd'), edge('c', 'e'), edge('d', 'e')]
    );
    expect(violationsAfter(f, planConflictFixes(f).changes)).toEqual([]);
  });
});

describe('planCycleBreaks', () => {
  const label = (p: TaskPath) => p;

  it('proposes one removal per cycle', () => {
    const f = fixture(
      [
        ['a', '2026-04-15', '2026-04-15'],
        ['b', '2026-04-16', '2026-04-16']
      ],
      [edge('a', 'b'), edge('b', 'a')]
    );
    const breaks = planCycleBreaks(f.cycles, f.edges, f.bars, label);
    expect(breaks).toHaveLength(1);
  });

  it('removes the edge the dates contradict most', () => {
    // `a` is scheduled first, so the claim that it waits for `b` is the error —
    // this is the shape of the real deadlock in the reference vault.
    const f = fixture(
      [
        ['a', '2026-04-15', '2026-04-15'],
        ['b', '2026-04-16', '2026-04-16']
      ],
      [edge('b', 'a'), edge('a', 'b')]
    );
    const breaks = planCycleBreaks(f.cycles, f.edges, f.bars, label);
    expect(breaks[0]?.successor).toBe('a');
    expect(breaks[0]?.predecessor).toBe('b');
  });

  it('actually breaks the cycle', () => {
    const f = fixture(
      [
        ['a', '2026-04-15', '2026-04-15'],
        ['b', '2026-04-16', '2026-04-16'],
        ['c', '2026-04-17', '2026-04-17']
      ],
      [edge('a', 'b'), edge('b', 'c'), edge('c', 'a')]
    );
    const breaks = planCycleBreaks(f.cycles, f.edges, f.bars, label);
    const remaining = f.edges.filter(
      (e) => !breaks.some((b) => b.predecessor === e.from && b.successor === e.to)
    );
    const adjacency = buildAdjacency([...f.bars.keys()], remaining);
    expect(detectCycles([...f.bars.keys()], adjacency)).toEqual([]);
  });

  it('handles two independent cycles', () => {
    const f = fixture(
      [
        ['a', '2026-04-15', '2026-04-15'],
        ['b', '2026-04-16', '2026-04-16'],
        ['c', '2026-04-17', '2026-04-17'],
        ['d', '2026-04-18', '2026-04-18']
      ],
      [edge('a', 'b'), edge('b', 'a'), edge('c', 'd'), edge('d', 'c')]
    );
    expect(planCycleBreaks(f.cycles, f.edges, f.bars, label)).toHaveLength(2);
  });

  it('names both tasks in a description a person can check', () => {
    const f = fixture(
      [
        ['a', '2026-04-15', '2026-04-15'],
        ['b', '2026-04-16', '2026-04-16']
      ],
      [edge('a', 'b'), edge('b', 'a')]
    );
    const description = planCycleBreaks(f.cycles, f.edges, f.bars, label)[0]?.description ?? '';
    expect(description).toContain('a');
    expect(description).toContain('b');
  });

  it('proposes nothing when there are no cycles', () => {
    const f = fixture([['a', '2026-04-15', '2026-04-15']], []);
    expect(planCycleBreaks(f.cycles, f.edges, f.bars, label)).toEqual([]);
  });
});
