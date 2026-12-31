import { describe, expect, it } from 'vitest';
import { exportSvg, graphicSizeProblem } from '../src/export/svg';
import { baselineExtent, planBaseline, readBaseline } from '../src/model/baseline';
import { computeBar, projectBar } from '../src/model/geometry';
import { hourRange } from '../src/render/bar-label';
import { anchorsFor, barRect, connectorAt, connectors, DEFAULT_METRICS as metrics, hitZone } from '../src/render/canvas';
import { groupBar, type Row } from '../src/render/layout';
import { readPalette } from '../src/render/theme';
import { createTimescale } from '../src/render/timescale';
import { tasksInBox } from '../src/ui/selection';
import { at, geometry, work } from './fixtures/workshop';

const day = '2027-01-05';
const scale = createTimescale(at(day), 'hour');
const options = { ...geometry, hourly: true };
const estimated = work('Review & test', day + 'T09:15', null, { timeEstimate: 90 });
const brief = work('Call', day + 'T10:45', day + 'T11:00');
const first = computeBar(estimated, options);
const second = computeBar(brief, options);
const rows: Row[] = [estimated, brief].map((task, i) => ({
  id: task.path, label: task.title, kind: 'task', task, bar: i ? second : first, depth: 0
}));
const bars = new Map([[first.path, first], [second.path, second]]);
const edge = { from: first.path, to: second.path, uid: first.path, reltype: 'FINISHTOSTART' as const, gapMinutes: 0 };

describe('hourly projection', () => {
  it('matches authored and inferred endpoints and restores the original coarse extent', () => {
    const coarse = computeBar(estimated, geometry);
    const explicit = computeBar(work('Plan', day + 'T09:15', day + 'T10:45'), options);
    const due = { ...estimated, scheduled: null, due: { raw: day + 'T10:45', ms: at(day + 'T10:45'), dateOnly: false } };
    const backwards = computeBar(due, options);
    expect(projectBar(estimated, coarse, true, true)).toEqual(first);
    expect(projectBar(estimated, first, false, true)).toEqual(coarse);
    for (const bar of [first, explicit, backwards]) {
      expect(barRect(bar, 0, scale, metrics)).toMatchObject({ x: 444, width: 72 });
    }
    expect(hourRange(estimated, first)).toBe('2027-01-05 09:15 to 2027-01-05 10:45 (estimated)');
    expect(hourRange(due, backwards)).toContain('09:15 (estimated)');
    expect(estimated.due).toBeNull();
  });

  it('uses the same pixels for grabs, selection, summaries and dependencies', () => {
    const a = barRect(first, 0, scale, metrics);
    const b = barRect(second, 1, scale, metrics);
    expect(b).toMatchObject({ x: 516, width: 12 });
    expect([444, 475, 516].map(x => hitZone(first, scale, x))).toEqual(['start', 'body', 'end']);
    expect(hitZone(second, scale, 515)).toBe('start');
    expect([517, 522, 527].map(x => hitZone(second, scale, x))).toEqual(['start', 'body', 'end']);
    expect(hitZone(second, scale, 530.1)).toBeNull();
    expect(connectors(second, b, metrics).map(p => p.x)).toEqual([506, 538]);
    expect(anchorsFor(edge, first, second, a, b, metrics)).toMatchObject({ from: { x: 516 }, to: { x: 516 } });
    expect(tasksInBox(rows, scale, metrics, { x: 520, y: b.y, width: 1, height: 3 })).toEqual(new Set(['Call']));
    expect(groupBar('group', [estimated, brief], bars)).toMatchObject({
      displayStartMs: at(day + 'T09:15'), displayEndMs: at(day + 'T11:00')
    });
  });

  it('keeps short bars to scale, even at one minute or over midnight', () => {
    for (const [end, width] of [['2027-01-05T23:31', 0.8], ['2027-01-06T00:30', 48]] as const) {
      const bar = computeBar(work('Late', day + 'T23:30', end), options);
      const rect = barRect(bar, 0, scale, metrics);
      expect(rect.width).toBeCloseTo(width);
      expect(hitZone(bar, scale, rect.x + 5)).toBe(width < 1 ? 'end' : 'start');
      expect(hitZone(bar, scale, rect.x + width / 2)).toBe('body');
    }
  });

  it.each([1, 5, 15, 30, 90])('keeps two visible grips, a move target and separate dots at %i minutes', minutes => {
    for (const pxPerDay of [278.6, 1152]) {
      const zoom = { ...scale, pxPerDay };
      const bar = { ...first, displayEndMs: first.displayStartMs + minutes * 60_000 };
      const rect = barRect(bar, 0, zoom, metrics);
      const centre = rect.x + rect.width / 2;
      const y = rect.y + rect.height / 2;
      for (const x of [centre - 1.5, centre, centre + 1.5]) {
        expect(hitZone(bar, zoom, x)).toBe('body');
      }
      for (const side of ['start', 'end'] as const) {
        const grip = rect.handles![side];
        for (const x of [grip - 2, grip, grip + 2]) {
          expect(hitZone(bar, zoom, x)).toBe(side);
          expect(connectorAt(bar, rect, metrics, x, y)).toBeNull();
        }
      }
      for (const dot of connectors(bar, rect, metrics)) {
        expect(hitZone(bar, zoom, dot.x)).toBeNull();
        expect(connectorAt(bar, rect, metrics, dot.x, dot.y)).toBe(dot.end);
      }
    }
  });

  it('does not offer grips on milestones, invalid dates or tiny coarse bars', () => {
    const point = computeBar(work('Gate', day, null, { timeEstimate: 0 }), options);
    const invalid = computeBar(work('Oops', day + 'T13:00', day + 'T10:00'), options);
    const month = createTimescale(at(day), 'month');
    for (const [bar, zoom] of [[point, scale], [invalid, scale], [first, month]] as const) {
      const rect = barRect(bar, 0, zoom, metrics);
      expect(rect.handles).toBeUndefined();
      expect(hitZone(bar, zoom, rect.x)).toBe('body');
    }
  });

  it('keeps all-day ranges and distinguishes point events at their own local times', () => {
    const all = work('Day', day, day);
    expect(barRect(computeBar(all, options), 0, scale, metrics)).toMatchObject({ x: 0, width: 1152 });
    expect(hourRange(all, computeBar(all, options))).toBe(day + ' (all day)');
    for (const [stamp, x] of [[day, 576], [day + 'T11:30', 552]] as const) {
      const task = work('Gate', stamp, null, { timeEstimate: 0 });
      const bar = computeBar(task, options);
      expect(barRect(bar, 0, scale, metrics).x).toBe(x);
      expect(hourRange(task, bar)).toBe(stamp === day ? day + ' (all day)' : day + ' 11:30');
      expect(planBaseline(task, bar)).toMatchObject({ start: stamp, end: stamp });
    }
  });

  it('preserves baseline instants, including inferred times, regardless of zoom', () => {
    const snapshot = planBaseline(estimated, first);
    expect(planBaseline(estimated, computeBar(estimated, geometry))).toEqual(snapshot);
    const stored = readBaseline({ ...estimated, extra: {
      ganttBaselineStart: snapshot.start, ganttBaselineEnd: snapshot.end
    } });
    expect(baselineExtent(stored!, true)).toEqual({ startMs: first.startMs, endMs: first.endMs });
    const mixed = readBaseline({ ...estimated, extra: { ganttBaselineStart: snapshot.start, ganttBaselineEnd: day } });
    expect(baselineExtent(mixed!, true).endMs).toBe(at('2027-01-06'));
  });

  it('keeps SVG and raster source aligned with the hit areas and labels', () => {
    const svg = exportSvg({
      rows, bars, edges: [edge], statuses: [], critical: new Set(), metrics, scale,
      palette: readPalette({} as HTMLElement), labelWidth: 200, startX: 0, endX: 1152, todayMs: at(day + 'T09:15'),
      baselines: new Map([[first.path, { startMs: at(day + 'T09:00'), endMs: at(day + 'T10:00') }]])
    });
    expect(svg).toContain('Review &amp; test — 2027-01-05 09:15 to 2027-01-05 10:45 (estimated)');
    expect(svg).toContain(`<line x1="444" y1="${metrics.headerHeight}" x2="444"`);
    expect(svg).toMatch(/<rect x="644" y="\d+" width="72"/);
    expect(svg).toMatch(/<rect x="716" y="\d+" width="12"/);
    expect(svg).toMatch(/<rect x="632" y="\d+" width="48" height="3"/);
    expect(svg).toContain('d="M516 ');
  });

  it('refuses oversized hourly images before creating an incomplete ruler', () => {
    const range = { startX: 0, endX: 16_000 };
    expect(graphicSizeProblem(scale, range, 'png')).toContain('Day');
    expect(graphicSizeProblem(scale, range, 'svg')).toBeNull();
    expect(graphicSizeProblem(scale, { ...range, endX: 100_000 }, 'svg')).toContain('Day');
    expect(graphicSizeProblem(createTimescale(at(day), 'day'), range, 'png')).toBeNull();
  });
});
