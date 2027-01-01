import { describe, expect, it } from 'vitest';
import { exportSvg } from '../src/export/svg';
import { DEFAULT_METRICS } from '../src/render/canvas';
import { formatTime, showDailyTime, timeCell } from '../src/render/daily-time';
import { createTimescale, minorTicks, type ZoomLevel } from '../src/render/timescale';
import { readPalette } from '../src/render/theme';
import { addDays } from '../src/model/dates';

const start = new Date(2027, 0, 6).getTime();
const load = { days: new Map([[start, 515]]), capacity: 480, peakMinutes: 515, unallocatedMinutes: 0, excessMinutes: 0 };

describe('planned time', () => {
  it('shows hours, minutes and short estimates split between days', () => {
    expect([0, 0.2, 17.5, 55, 59.9, 60, 65, 515].map(formatTime))
      .toEqual(['–', '<1m', '17½m', '55m', '1h', '1h', '1h05', '8h35']);
  });

  it('uses the configured limit and ignores rounding noise', () => {
    expect(timeCell(load, start)).toEqual({ label: '8h35', over: true });
    expect(timeCell({ ...load, capacity: 515 }, start).over).toBe(false);
    expect(timeCell(load, addDays(start, 1))).toEqual({ label: '–', over: false });
  });

  it('fits the actual local day between two midnight ticks, even across clock changes', () => {
    for (const month of [2, 9]) {
      const scale = createTimescale(new Date(2026, month, 28).getTime(), 'day');
      const ticks = minorTicks(scale, 0, 4 * scale.pxPerDay);
      for (const [i, tick] of ticks.slice(0, -1).entries()) {
        expect(tick.x + tick.day!.width).toBeCloseTo(ticks[i + 1]!.x);
      }
    }
  });

  it('omits the footer when pinch zoom makes time labels too wide', () => {
    expect(showDailyTime(createTimescale(start, 'day', 20))).toBe(false);
  });
});

describe('SVG and PNG source', () => {
  const palette = readPalette({} as HTMLElement);
  function chart(zoom: ZoomLevel): string {
    const scale = createTimescale(start, zoom);
    return exportSvg({
      rows: [], bars: new Map(), edges: [], statuses: [], critical: new Set(),
      metrics: DEFAULT_METRICS, palette, scale, dailyLoad: load, labelWidth: 200,
      startX: 0, endX: 3 * scale.pxPerDay, todayMs: 0
    });
  }

  it('aligns each weekday, date and total, with no fourth day beyond the right edge', () => {
    const svg = chart('day');
    const x = 200 + createTimescale(start, 'day').pxPerDay / 2;
    expect(svg).toContain('>Jan 2027</text>');
    expect(svg).toContain('>Planned time · 8h limit</text>');
    expect(svg).toContain(`fill="${palette.error}" font-weight="700">8h35</text>`);
    expect(svg).toContain('>Wed</text>');
    expect(svg).toContain('>6</text>');
    expect(svg).toContain(`x="${x}"`);
    expect(svg).not.toContain('>Sat</text>');
  });

  it('keeps coarser scales free of day labels and totals', () => {
    for (const zoom of ['week', 'month', 'quarter'] as const) {
      const svg = chart(zoom);
      expect(svg).not.toContain('>Wed</text>');
      expect(svg).not.toContain('Planned time');
      expect(svg).not.toContain('8h35');
    }
  });
});
