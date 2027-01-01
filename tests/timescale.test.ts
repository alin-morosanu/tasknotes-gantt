import { describe, expect, it } from 'vitest';
import {
  createTimescale,
  calendarDividers,
  majorTicks,
  minorTicks,
  msOf,
  startOfWeek,
  nonWorkingBands,
  timeAt,
  widthOf,
  workingScale,
  xOf,
  zoomIn,
  zoomOut,
  ZOOM_LEVELS, ZOOM_PX_PER_DAY
} from '../src/render/timescale';
import { DAY_MS, parseTaskDate } from '../src/model/dates';
import { evenings, shop, studio } from './fixtures/teams';

const at = (s: string) => parseTaskDate(s)!.ms;

describe('calendar boundaries', () => {
  it.each(ZOOM_LEVELS)('marks exact month and year starts at %s zoom', (zoom) => {
    const scale = createTimescale(at('2026-11-27'), zoom);
    const lines = calendarDividers(scale, 0, xOf(scale, at('2027-01-31')));
    expect(lines.map(line => line.x)).toEqual([xOf(scale, at('2026-12-01')), xOf(scale, at('2027-01-01'))]);
    expect(lines.map(line => line.year)).toEqual([false, true]);
    expect(lines[1]!.width).toBeGreaterThan(lines[0]!.width);
    expect(lines[1]!.opacity).toBeGreaterThan(lines[0]!.opacity);
    expect(calendarDividers(scale, lines[0]!.x + 1, lines[1]!.x - 1)).toEqual([]);
  });
});

describe('coordinate mapping', () => {
  it('places the origin at x = 0', () => {
    const scale = createTimescale(at('2026-04-13'), 'day');
    expect(xOf(scale, at('2026-04-13'))).toBe(0);
  });

  it('advances one day per pxPerDay', () => {
    const scale = createTimescale(at('2026-04-13'), 'day');
    expect(xOf(scale, at('2026-04-14'))).toBeCloseTo(ZOOM_PX_PER_DAY.day, 6);
    expect(xOf(scale, at('2026-04-20'))).toBeCloseTo(ZOOM_PX_PER_DAY.day * 7, 6);
  });

  it('round-trips through msOf', () => {
    const scale = createTimescale(at('2026-04-13'), 'week');
    for (const ms of [at('2026-04-13'), at('2026-05-01'), at('2026-01-01')]) {
      expect(msOf(scale, xOf(scale, ms))).toBeCloseTo(ms, 0);
    }
  });

  it('handles instants before the origin as negative x', () => {
    const scale = createTimescale(at('2026-04-13'), 'day');
    expect(xOf(scale, at('2026-04-12'))).toBeCloseTo(-ZOOM_PX_PER_DAY.day, 6);
  });

  it('measures a span independently of where it sits', () => {
    const scale = createTimescale(at('2026-04-13'), 'day');
    const a = widthOf(scale, at('2026-04-14'), at('2026-04-17'));
    const b = widthOf(scale, at('2026-06-14'), at('2026-06-17'));
    expect(a).toBeCloseTo(b, 6);
    expect(a).toBeCloseTo(3 * ZOOM_PX_PER_DAY.day, 6);
  });

  it('snaps the origin to local midnight so day boundaries stay aligned', () => {
    const scale = createTimescale(at('2026-04-13T14:37'), 'day');
    expect(new Date(scale.originMs).getHours()).toBe(0);
  });
});

describe('zoom stepping', () => {
  it('clamps at both ends instead of wrapping', () => {
    expect(zoomIn('hour')).toBe('hour');
    expect(zoomOut('quarter')).toBe('quarter');
  });

  it('steps one level at a time', () => {
    for (const [i, level] of ZOOM_LEVELS.entries()) {
      expect(zoomIn(level)).toBe(ZOOM_LEVELS[i - 1] ?? level);
      expect(zoomOut(level)).toBe(ZOOM_LEVELS[i + 1] ?? level);
    }
  });
});

describe('hourly ruler', () => {
  it.each([
    ['2027-03-28', '2027-03-29'], ['2027-10-31', '2027-11-01'],
    ['2027-04-04', '2027-04-05'], ['2027-10-03', '2027-10-04'],
    ['2027-03-14', '2027-03-15'], ['2027-11-07', '2027-11-08'],
    ['2027-09-05', '2027-09-06']
  ])('marks the actual local hours of %s, including clock changes', (date, tomorrow) => {
    const scale = createTimescale(at(date), 'hour');
    const width = xOf(scale, at(tomorrow));
    expect(width).toBeCloseTo((at(tomorrow) - at(date)) / 3_600_000 * 48);
    // Enumerate real minutes independently of the ruler. Different zones skip
    // or repeat different hours and some shift by just 30 minutes.
    const expected = [];
    for (let t = at(date); t < at(tomorrow); t += 60_000) {
      if (!new Date(t).getMinutes()) expected.push(t);
    }
    const ticks = minorTicks(scale, 0, width - 1);
    expect(ticks.map(t => t.ms)).toEqual(expected);
    expect(ticks[0]!.midnight).toBe(true);
    expect(new Set(ticks.map(t => t.label)).size).toBe(ticks.length);
    for (const tick of ticks) {
      const hour = new Date(tick.ms).getHours();
      const copies = expected.filter(t => new Date(t).getHours() === hour);
      const suffix = copies.length === 1 ? '' : tick.ms === copies[0] ? 'a' : 'b';
      expect(tick.label).toBe(String(hour).padStart(2, '0') + ':00' + suffix);
      expect(msOf(scale, tick.x)).toBeCloseTo(tick.ms, 0);
      expect(minorTicks(scale, tick.x + 1, tick.x + 30)[0]?.ms).toBe(tick.ms);
    }
  });

  it('keeps local date boundaries after a skipped midnight', () => {
    const start = at('2027-09-05'), next = at('2027-09-06');
    const hour = createTimescale(start, 'hour');
    const day = createTimescale(start, 'day');
    expect(majorTicks(hour, 0, xOf(hour, next) + 1).map(t => t.ms)).toEqual([start, next]);
    expect(minorTicks(day, 0, xOf(day, next) + 1).map(t => t.ms)).toEqual([start, next]);
    expect(startOfWeek(start)).toBe(at('2027-08-30'));
    expect(nonWorkingBands(day, 0, xOf(day, next))[0]?.endMs).toBe(next);
  });

  it('pins the date through midnight and thins labels during a pinch', () => {
    const scale = createTimescale(at('2026-12-31'), 'hour', 240);
    expect(majorTicks(scale, 210, 260).map(t => t.label)).toEqual(['Thu 31 Dec 2026', 'Fri 1 Jan 2027']);
    expect(minorTicks(scale, 0, 239).filter(t => t.label)).toHaveLength(6);
    expect(minorTicks(scale, 0, Number.MAX_SAFE_INTEGER).length).toBeLessThanOrEqual(2000);
  });
});

describe('startOfWeek', () => {
  it('returns the Monday of the containing week', () => {
    // 2026-04-15 is a Wednesday; its week began Monday the 13th.
    const monday = new Date(startOfWeek(at('2026-04-15')));
    expect(monday.getDay()).toBe(1);
    expect(monday.getDate()).toBe(13);
  });

  it('treats Sunday as the end of the week it began, not the start of a new one', () => {
    // 2026-04-19 is a Sunday; its week began Monday the 13th.
    expect(new Date(startOfWeek(at('2026-04-19'))).getDate()).toBe(13);
  });

  it('is idempotent', () => {
    const monday = startOfWeek(at('2026-04-15'));
    expect(startOfWeek(monday)).toBe(monday);
  });
});

describe('ticks', () => {
  it('emits one minor tick per day at day zoom', () => {
    const scale = createTimescale(at('2026-04-13'), 'day');
    const ticks = minorTicks(scale, 0, ZOOM_PX_PER_DAY.day * 6);
    expect(ticks).toHaveLength(7);
    expect(ticks.map((t) => t.day?.weekday)).toEqual([
      'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'
    ]);
    expect(ticks.map((t) => t.label)).toEqual(['13', '14', '15', '16', '17', '18', '19']);
  });

  it('marks weekends so the grid can shade them', () => {
    const scale = createTimescale(at('2026-04-13'), 'day');
    const ticks = minorTicks(scale, 0, ZOOM_PX_PER_DAY.day * 6);
    expect(ticks.filter((t) => t.closed).map((t) => t.label)).toEqual(['18', '19']);
  });

  it('emits weekly ticks aligned to Mondays at week zoom', () => {
    const scale = createTimescale(at('2026-04-15'), 'week');
    const ticks = minorTicks(scale, 0, ZOOM_PX_PER_DAY.week * 21);
    expect(ticks.every((t) => !t.day)).toBe(true);
    for (const tick of ticks) expect(new Date(tick.ms).getDay()).toBe(1);
  });

  it('emits month names above the days', () => {
    const scale = createTimescale(at('2026-04-13'), 'day');
    const ticks = majorTicks(scale, 0, ZOOM_PX_PER_DAY.day * 40);
    expect(ticks.map((t) => t.label)).toContain('May 2026');
    expect(ticks.every((t) => t.major)).toBe(true);
  });

  it('only produces ticks intersecting the requested pixel range', () => {
    const scale = createTimescale(at('2026-04-13'), 'day');
    const near = minorTicks(scale, 0, 100);
    const far = minorTicks(scale, 10_000, 10_100);
    expect(near[0]?.ms).toBeLessThan(far[0]!.ms);
    expect(near.length).toBeLessThan(10);
  });

  it('stays bounded even when asked for an absurd range', () => {
    const scale = createTimescale(at('2026-04-13'), 'day');
    // 500 years of days would be ~180k ticks without the cap.
    const ticks = minorTicks(scale, 0, ZOOM_PX_PER_DAY.day * 365 * 500);
    expect(ticks.length).toBeLessThanOrEqual(2000);
  });
});

describe('nonWorkingBands', () => {
  it('produces a band per weekend day at day zoom', () => {
    const scale = createTimescale(at('2026-04-13'), 'day');
    const bands = nonWorkingBands(scale, 0, ZOOM_PX_PER_DAY.day * 7);
    expect(bands).toHaveLength(2);
    expect(bands[0]?.width).toBe(ZOOM_PX_PER_DAY.day);
  });

  it('is suppressed at coarse zooms where a day is a few pixels', () => {
    const scale = createTimescale(at('2026-04-13'), 'quarter');
    expect(nonWorkingBands(scale, 0, 1000)).toEqual([]);
  });

  it('places a band exactly over its day', () => {
    const scale = createTimescale(at('2026-04-13'), 'day');
    const bands = nonWorkingBands(scale, 0, ZOOM_PX_PER_DAY.day * 7);
    const saturday = at('2026-04-18');
    expect(bands[0]?.x).toBeCloseTo(xOf(scale, saturday), 6);
    expect(msOf(scale, bands[0]!.x + bands[0]!.width)).toBeCloseTo(saturday + DAY_MS, 0);
  });
});

describe('one timeline for several calendars', () => {
  const day = (...teams: (typeof studio)[]) =>
    createTimescale(at('2027-01-04'), 'day', undefined, teams.map(team => team.calendar));
  const week = ZOOM_PX_PER_DAY.day * 7;
  const dates = (bands: ReturnType<typeof nonWorkingBands>) => bands.map(band => new Date(band.startMs).getDate());

  it('keeps every instant in one place, whichever row asks', () => {
    for (const ms of [at('2027-01-06'), at('2027-01-09T12:00')]) {
      expect(xOf(day(studio, shop, evenings), ms)).toBe(xOf(day(studio), ms));
    }
  });

  it('closes a shared day only when everyone is closed', () => {
    const scale = day(studio, shop);
    expect(dates(nonWorkingBands(scale, 0, week))).toEqual([10]);
    expect(dates(nonWorkingBands(scale, 0, week, [studio.calendar]))).toEqual([6, 9, 10]);
    expect(dates(nonWorkingBands(scale, 0, week, [shop.calendar]))).toEqual([10]);
    expect(minorTicks(scale, 0, week - 1).filter(tick => tick.closed).map(tick => tick.label)).toEqual(['10']);
  });

  it('names a holiday only for the calendars that have it', () => {
    const party = xOf(day(studio, shop), at('2027-01-06')) + 1;
    expect(timeAt(day(studio, shop), party)).toBe('Wed 6 Jan 2027');
    expect(timeAt(day(studio, shop), party, [studio.calendar])).toBe('Wed 6 Jan 2027 · Studio party');
    expect(timeAt(day(studio, shop), party, [shop.calendar])).toBe('Wed 6 Jan 2027');

    const label = (...teams: (typeof studio)[]) => majorTicks(
      createTimescale(at('2027-01-01'), 'hour', undefined, teams.map(team => team.calendar)), 0, 10)[0]!.label;
    expect(label(studio, shop)).toBe('Fri 1 Jan 2027 · New Year');
    // Evenings never works on Fridays, but has no holiday to name.
    expect(label(studio, evenings)).toBe('Fri 1 Jan 2027 · Day off');
    const [band] = nonWorkingBands(createTimescale(at('2027-01-01'), 'day', undefined, [studio.calendar, evenings.calendar]), 0, 1);
    expect(band).toMatchObject({ holiday: false });
  });

  it('collapses only the hours every calendar is closed', () => {
    const open = createTimescale(at('2027-01-04'), 'hour', undefined, [studio.calendar, evenings.calendar]);
    const scale = workingScale(open, at('2027-01-06'))!;
    const hours = (from: string, to: string) => (xOf(scale, at(to)) - xOf(scale, at(from))) / (ZOOM_PX_PER_DAY.hour / 24);
    expect(hours('2027-01-04T09:00', '2027-01-04T17:00')).toBe(8);
    expect(hours('2027-01-04T17:00', '2027-01-04T18:00')).toBe(0);
    expect(hours('2027-01-04T18:00', '2027-01-04T21:00')).toBe(3);
    expect(hours('2027-01-04T21:00', '2027-01-05T09:00')).toBe(0);

    const width = xOf(scale, at('2027-01-05'));
    const wide = (team: typeof studio) => nonWorkingBands(scale, 0, width, [team.calendar])
      .filter(band => band.width).map(band => [band.label, band.width / 48]);
    expect(wide(studio)).toEqual([['Mon 4 Jan 2027 · Closed 17:00–24:00', 3]]);
    expect(wide(evenings)).toEqual([['Mon 4 Jan 2027 · Closed 00:00–18:00', 8]]);
    // The gaps themselves are marked once for everyone.
    const gaps = nonWorkingBands(scale, 0, width);
    expect(gaps.every(band => band.width === 0)).toBe(true);
    expect(gaps.map(band => band.label)).toContain('Closed Mon 4 Jan 2027 17:00–18:00');
    const two = xOf(scale, at('2027-01-06'));
    for (const team of [studio, evenings]) {
      expect(nonWorkingBands(scale, 0, two, [team.calendar]).filter(band => !band.width))
        .toEqual(nonWorkingBands(scale, 0, two));
    }
  });

  it('merges overlapping shifts instead of counting them twice', () => {
    const late = { ...studio.calendar, dayStartMinutes: 15 * 60, dayEndMinutes: 20 * 60 };
    const scale = workingScale(createTimescale(at('2027-01-04'), 'hour', undefined, [studio.calendar, late]), at('2027-01-05'))!;
    expect(xOf(scale, at('2027-01-05')) / 48).toBe(11);

    // A short shift inside a longer one does not reopen the gap after it.
    const short = { ...studio.calendar, dayStartMinutes: 10 * 60, dayEndMinutes: 12 * 60 };
    const full = createTimescale(at('2027-01-04'), 'hour', undefined, [studio.calendar, short]);
    expect(nonWorkingBands(full, 0, ZOOM_PX_PER_DAY.hour - 1).map(band => band.label)).toEqual([
      'Mon 4 Jan 2027 · Closed 00:00–09:00', 'Mon 4 Jan 2027 · Closed 17:00–24:00'
    ]);
  });
});
