import { describe, expect, it } from 'vitest';
import { at, calendar, geometry, work } from './fixtures/workshop';
import { computeBar } from '../src/model/geometry';
import { reversible } from '../src/model/reschedule';
import { exportSvg } from '../src/export/svg';
import { anchorsFor, barRect, DEFAULT_METRICS as metrics, hiddenEditTime, hitZone, insideBreak } from '../src/render/canvas';
import { readPalette } from '../src/render/theme';
import { tasksInBox } from '../src/ui/selection';
import { addDays, MINUTE_MS } from '../src/model/dates';
import {
  createTimescale, elapsedSteps, majorTicks, minorTicks, msOf, nonWorkingBands, timeAt, widthOf, workingScale, xOf
} from '../src/render/timescale';

const start = at('2026-12-31');
const end = at('2027-01-05');
const full = createTimescale(start, 'hour', undefined, [calendar]);
const compact = workingScale(full, end)!;
const onThursday = (time: string) => at('2026-12-31T' + time);

describe('working-hour coordinates', () => {
  it('reveals a changed timed edge inside lunch, including a partially visible dependent', () => {
    const task = work('B', '2026-12-31T12:00', '2026-12-31T13:00');
    const bars = new Map([['B', computeBar(task, geometry)]]);
    const check = (due: string) => {
      const next = work('B', task.scheduled!.raw, due);
      const changes = [reversible(task, { path: 'B', due })!];
      const plan = { changes, primaryCount: 0, tasks: new Map([['B', next]]), bars: new Map([['B', computeBar(next, geometry)]]) };
      return hiddenEditTime(plan, bars, compact);
    };
    expect(check('2026-12-31T13:15')).toBe(onThursday('13:15'));
    expect(check('2026-12-31T14:00')).toBe(onThursday('14:00'));
    expect(check('2026-12-31T14:15')).toBeNull();
  });

  it('reveals an all-day finish moved to a closed day at the same pixel', () => {
    const task = work('A', '2026-12-30', '2026-12-31');
    const next = work('A', '2026-12-30', '2027-01-01');
    const bars = new Map([['A', computeBar(task, geometry)]]);
    const plan = { changes: [reversible(task, { path: 'A', due: next.due!.raw })!],
      primaryCount: 1, tasks: new Map([['A', next]]), bars: new Map([['A', computeBar(next, geometry)]]) };
    expect(hiddenEditTime(plan, bars, compact)).not.toBeNull();
    expect(hiddenEditTime(plan, bars, full)).toBeNull();
  });

  it('maps a two-hour estimate to exactly two hours, with explicit boundary preferences', () => {
    expect(widthOf(compact, onThursday('12:00'), onThursday('15:00'))).toBe(96);
    const x = xOf(compact, onThursday('13:30'));
    expect(x).toBe(240);
    expect(msOf(compact, x, 'end')).toBe(onThursday('13:00'));
    expect(msOf(compact, x)).toBe(onThursday('14:00'));
    expect(timeAt(compact, x)).toContain('13:00–14:00');
    expect(widthOf(full, onThursday('12:00'), onThursday('15:00'))).toBe(144);
  });

  it('groups a holiday with the surrounding night and skips closed ruler labels', () => {
    const gap = xOf(compact, at('2027-01-01T11:00'));
    expect(gap).toBe(432);
    expect(msOf(compact, gap, 'end')).toBe(onThursday('18:00'));
    expect(msOf(compact, gap)).toBe(at('2027-01-02T08:00'));
    expect(nonWorkingBands(compact, gap - 30, gap + 30)).toMatchObject([
      { x: gap, width: 0, holiday: true }
    ]);
    expect(timeAt(compact, gap)).toContain('New Year');
    expect(majorTicks(compact, 40, 550).map(t => t.label)).toEqual(['Thu 31 Dec 2026', 'Sat 2 Jan 2027']);
    expect(minorTicks(compact, 40, 440).map(t => t.label)).toEqual([
      '08:00', '09:00', '10:00', '11:00', '12:00', '14:00', '15:00', '16:00', '17:00', '08:00'
    ]);
  });

  it('round-trips every minute of a shift at arbitrary pinch densities', () => {
    const scale = { ...compact, pxPerDay: 763.35 };
    for (let i = 0; i < 540; i++) {
      const ms = onThursday('08:00') + (i + (i < 300 ? 0 : 60)) * MINUTE_MS;
      expect(msOf(scale, xOf(scale, ms))).toBe(ms);
    }
    expect(msOf(scale, xOf(scale, onThursday('13:00')), 'end')).toBe(onThursday('13:00'));
  });

  it('handles a short first shift and skips fractional-hour breaks', () => {
    const scale = workingScale({ ...full, calendars: [{
      ...calendar, intervals: [{ start: 510, end: 590 }, { start: 610, end: 710 }]
    }] }, end)!;
    expect(minorTicks(scale, 0, 143).map(t => t.label)).toEqual(['09:00', '11:00']);
    expect(widthOf(scale, start, addDays(start, 1))).toBe(144);
  });

  it('uses the real elapsed time through the spring and autumn transitions', () => {
    const always = { ...calendar, workdays: Array<boolean>(7).fill(true), intervals: [{ start: 0, end: 1440 }] };
    for (const day of ['2027-03-28', '2027-10-31']) {
      const origin = at(day);
      const next = addDays(origin, 1);
      const scale = workingScale(createTimescale(origin, 'hour', undefined, [always]), next)!;
      expect(xOf(scale, next)).toBeCloseTo((next - origin) / MINUTE_MS * .8);
      for (let ms = origin; ms < next; ms += 15 * MINUTE_MS) expect(msOf(scale, xOf(scale, ms))).toBe(ms);
    }
  });

  it('declines a fully closed range, wider levels and impractical spans', () => {
    expect(workingScale({ ...full, zoom: 'day' }, end)).toBeNull();
    expect(workingScale({ ...full, originMs: at('2027-01-01') }, at('2027-01-02'))).toBeNull();
    expect(workingScale(full, addDays(start, 30_000))).toBeNull();
  });

  it('translates the same drag differently for starts and finishes at a break', () => {
    const from = { ms: onThursday('12:45'), finish: false };
    expect(elapsedSteps(full, from, 1, 15)).toBe(1);
    expect(elapsedSteps(compact, from, 1, 15)).toBe(5);
    expect(elapsedSteps(compact, { ...from, finish: true }, 1, 15)).toBe(1);
    expect(elapsedSteps(compact, { ms: onThursday('13:15'), finish: false }, 1, 15)).toBeNull();
    expect(elapsedSteps(compact, { ms: onThursday('14:15'), finish: true }, -1, 15)).toBe(-5);
    const shortBreak = workingScale({ ...full, calendars: [{
      ...calendar, intervals: [{ start: 480, end: 780 }, { start: 790, end: 1080 }]
    }] }, end)!;
    expect(elapsedSteps(shortBreak, from, 1, 15)).toBeNull();
  });

  it('keeps hidden tasks and milestones selectable with arrows, baseline and labelled exports', () => {
    const tasks = [
      work('A', '2026-12-31T13:15', '2026-12-31T13:45'),
      work('B', '2027-01-01T13:30', null, { timeEstimate: 0 })
    ];
    const rows = tasks.map(task => ({ id: task.path, task, kind: 'task' as const, label: task.title, depth: 0,
      bar: computeBar(task, { ...geometry, hourly: true }) }));
    const [a, b] = [rows[0]!.bar, rows[1]!.bar] as const;
    const aRect = barRect(a, 0, compact, metrics);
    const bRect = barRect(b, 1, compact, metrics);
    expect(insideBreak(a, compact)).toBe(true);
    expect(insideBreak(b, compact)).toBe(true);
    expect(aRect).toMatchObject({ x: 236, width: 8 });
    expect(bRect.x).toBe(432);
    expect(hitZone(a, compact, 240)).toBe('body');
    expect(aRect.handles).toBeUndefined();
    expect(tasksInBox(rows, compact, metrics, { x: 237, y: 0, width: 199, height: 56 }))
      .toEqual(new Set(['A', 'B']));
    const edge = { from: 'A', to: 'B', uid: 'A', reltype: 'FINISHTOSTART' as const, gapMinutes: 0 };
    expect(anchorsFor(edge, a, b, aRect, bRect, metrics))
      .toMatchObject({ from: { x: 244 }, to: { x: 432 - metrics.barHeight / 2 - 1 } });
    const svg = exportSvg({ rows, bars: new Map([['A', a], ['B', b]]), scale: compact,
      startX: 0, endX: 900, labelWidth: 200, edges: [edge], statuses: [], critical: new Set(), metrics,
      palette: readPalette({} as HTMLElement), todayMs: onThursday('13:30'),
      baselines: new Map([['A', { startMs: onThursday('12:00'), endMs: onThursday('15:00') }]]) });
    expect(svg).toContain('outside working hours');
    expect(svg).toContain('New Year');
    expect(svg).toContain('Current time in closed hours');
    expect(svg).not.toContain('<rect x="-2"');
    expect(svg).not.toContain('<path d="M-4 ');
    expect(svg).toContain('width="96" height="3"');
    expect(svg).toContain('d="M244 ');
  });
});
