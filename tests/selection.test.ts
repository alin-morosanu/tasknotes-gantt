import { describe, expect, it } from 'vitest';
import { DEFAULT_METRICS } from '../src/render/canvas';
import { createTimescale } from '../src/render/timescale';
import type { Row } from '../src/render/layout';
import { selectablePaths, selectionRect, tasksInBox } from '../src/ui/selection';
import { DAY_MS, parseTaskDate } from '../src/model/dates';
import { planSelection } from '../src/model/reschedule';
import { makeTask } from './fixtures/build';

const scale = createTimescale(0, 'day', 10);
const startMs = scale.originMs + DAY_MS;
const endMs = scale.originMs + 4 * DAY_MS;
const bar = { path: 'a', startMs, endMs,
  displayStartMs: startMs, displayEndMs: endMs, kind: 'planned' as const };
const row: Row = { id: 'a', kind: 'task', bar, label: 'A', depth: 1 };
const rows: Row[] = [
  { ...row, kind: 'group', id: 'group:test' },
  row,
  { ...row, kind: 'capacity', id: 'load' },
  { ...row, id: 'b', bar: { ...bar, path: 'b', kind: 'milestone' } },
  row,
  { ...row, id: 'missing', bar: undefined }
];
const box = (x: number, y: number, endX: number, endY: number, keep?: Set<string>) =>
  tasksInBox(rows, scale, DEFAULT_METRICS, selectionRect({ x, y }, { x: endX, y: endY }), keep);

describe('task selection', () => {
  it('only selects visible task bars, once per note, in either direction', () => {
    expect(selectablePaths(rows)).toEqual(new Set(['a', 'b']));
    expect(box(0, 0, 80, 200)).toEqual(new Set(['a', 'b']));
    expect(box(80, 200, 0, 0)).toEqual(box(0, 0, 80, 200));
  });

  it('tests the bar itself, including partial overlap and gaps between rows', () => {
    expect(box(39, 41, 50, 43)).toEqual(new Set(['a']));
    expect(box(41, 40, 70, 50).size).toBe(0);
    expect(box(5, 51, 45, 61).size).toBe(0);
  });

  it('includes the tip of a diamond but excludes its bounding box corners', () => {
    expect(box(1, 97, 3, 99)).toEqual(new Set(['b']));
    expect(box(1, 90, 3, 91).size).toBe(0);
  });

  it('can add to a previous box without mutating the selection used for cancellation', () => {
    const keep = new Set(['a']);
    expect(box(0, 91, 20, 99, keep)).toEqual(new Set(['a', 'b']));
    expect([...keep]).toEqual(['a']);
  });

  it('shifts dates and times together, skips stale paths and retains exact undo values', () => {
    const a = makeTask({ path: 'a', scheduled: parseTaskDate('2026-12-28'), due: parseTaskDate('2026-12-29') });
    const b = makeTask({ path: 'b', scheduled: parseTaskDate('2026-12-31T10:15'), due: parseTaskDate('2026-12-31T14:30') });
    const tasks = new Map([['a', a], ['b', b]]);
    const bars = new Map([['a', bar], ['b', { ...bar, path: 'b' }]]);
    const paths = new Set(['a', 'stale', 'b', 'a']);
    const changes = planSelection(paths, tasks, bars, 'move', 2);
    expect(changes.map(change => change.patch)).toEqual([
      { path: 'a', scheduled: '2026-12-30', due: '2026-12-31' },
      { path: 'b', scheduled: '2027-01-02T10:15', due: '2027-01-02T14:30' }
    ]);
    expect(changes[1]?.inverse.due).toBe('2026-12-31T14:30');
    expect(planSelection(paths, tasks, bars, 'move', 0)).toEqual([]);
  });
});
