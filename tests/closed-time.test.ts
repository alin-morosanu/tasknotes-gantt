import { describe, expect, it } from 'vitest';
import { exportSvg } from '../src/export/svg';
import { computeBar } from '../src/model/geometry';
import { DEFAULT_METRICS as metrics } from '../src/render/canvas';
import { readPalette } from '../src/render/theme';
import {
  barBreaks, createTimescale, majorTicks, minorTicks, nonWorkingBands, timeAt, xOf, type Timescale
} from '../src/render/timescale';
import { at, calendar, geometry, work } from './fixtures/workshop';

const holiday = at('2027-01-01');
const saturday = at('2027-01-02');
const scale = createTimescale(saturday, 'hour', undefined, [calendar]);
const task = work('Review', '2027-01-02T12:00', null, { timeEstimate: 120 });
const bar = computeBar(task, { ...geometry, hourly: true });
function svg(timeline: Timescale, days: number, todayMs = 0) {
  return exportSvg({
    rows: [{ kind: 'task', id: task.path, task, label: task.title, depth: 0, bar }],
    bars: new Map([[task.path, bar]]), edges: [], statuses: [], critical: new Set(), metrics,
    scale: timeline, palette: readPalette({} as HTMLElement), startX: 0,
    endX: days * timeline.pxPerDay, labelWidth: 200, todayMs
  });
}

describe('closed time', () => {
  it.each(['day', 'week', 'month'] as const)('shades Friday and Sunday but leaves Saturday open in %s', zoom => {
    const timeline = createTimescale(holiday, zoom, undefined, [calendar]);
    const bands = nonWorkingBands(timeline, 0, 3 * timeline.pxPerDay);
    expect(bands.map(band => band.label)).toEqual(['Fri 1 Jan 2027 · New Year', 'Sun 3 Jan 2027 · Day off']);
    expect(bands.map(band => band.x)).toEqual([0, timeline.pxPerDay * 2]);
    expect(timeAt(timeline, timeline.pxPerDay / 2)).toBe(bands[0]!.label);
    const graphic = svg(timeline, 3);
    for (const band of bands) expect(graphic).toContain('<title>' + band.label + '</title>');
    expect(graphic).not.toContain('Sat 2 Jan 2027 · Day off');
  });

  it('uses generic names for unnamed holidays and only shades a closed date once', () => {
    const cal = { ...calendar, holidays: new Set(['2027-01-03']) };
    const timeline = createTimescale(holiday, 'day', undefined, [cal]);
    const bands = nonWorkingBands(timeline, 0, 3 * timeline.pxPerDay);
    expect(bands).toHaveLength(1);
    expect(bands[0]).toMatchObject({ holiday: true, label: 'Sun 3 Jan 2027 · Day off' });
    expect(minorTicks(timeline, 0, 143).map(t => t.closed)).toEqual([false, false, true]);
    expect(nonWorkingBands(timeline, 0, 96)).toEqual([]);
  });

  it('keeps named days off at quarter scale and escapes XML in holiday names', () => {
    const cal = { ...calendar, holidayNames: new Map([['2027-01-01', 'Tea & <rest>']]) };
    const timeline = createTimescale(holiday, 'quarter', undefined, [cal]);
    expect(nonWorkingBands(timeline, 0, 900)).toHaveLength(1);
    const hour = createTimescale(holiday, 'hour', undefined, [cal]);
    expect(majorTicks(hour, 0, 120)[0]?.label).toContain('Tea & <rest>');
    const output = svg(hour, 1);
    expect(output).not.toContain('<rest>');
    expect(output).toContain('Tea &amp; &lt;rest&gt;');
  });

  it('marks lunch on a continuous two-hour estimate and leaves an off-hours task legible', () => {
    const bands = nonWorkingBands(scale, 0, 1152);
    expect(bands.map(b => [b.x, b.width])).toEqual([[0, 384], [624, 48], [864, 288]]);
    expect(bar.endMs).toBe(at('2027-01-02T15:00'));
    expect(barBreaks(bands, xOf(scale, bar.startMs), 144)).toEqual([{ x: 624, width: 48 }]);
    expect(barBreaks(bands, 626, 32)).toEqual([]);
    expect(timeAt(scale, 648)).toBe('Sat 2 Jan 2027 · Closed 13:00–14:00 · 13:30');
    expect(svg(scale, 1)).toMatch(/<rect x="824" y="\d+" width="48" height="12"/);
  });

  it.each([['12:59', 623.2, false], ['13:00', 624, true], ['14:00', 672, false]] as const)(
    'aligns the time marker with the same boundaries at %s', (hhmm, x, closed) => {
      const now = at('2027-01-02T' + hhmm);
      const marker = xOf(scale, now);
      expect(marker).toBeCloseTo(x);
      expect(timeAt(scale, marker).includes('Closed')).toBe(closed);
      expect(svg(scale, 1, now)).toContain(
        `<line x1="${marker}" y1="${metrics.headerHeight}" x2="${marker}" y2="${metrics.headerHeight + metrics.rowHeight}"`
      );
    });

  it('uses real local midnight boundaries across the clock change', () => {
    const sunday = at('2027-03-28');
    const spring = createTimescale(sunday, 'hour', undefined, [calendar]);
    const width = xOf(spring, at('2027-03-29'));
    expect(nonWorkingBands(spring, 0, width).map(b => b.width)).toEqual([width]);
  });
});
