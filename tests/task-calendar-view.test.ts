import { describe, expect, it } from 'vitest';
import { buildSnapshot } from '../src/agent/snapshot';
import { simulate } from '../src/agent/simulate';
import { buildDiagnosticsReport } from '../src/diagnostics';
import { exportCsv } from '../src/export/csv';
import { exportSvg } from '../src/export/svg';
import { summariseSlippage } from '../src/model/baseline';
import { calendarsUsed, type TaskCalendar } from '../src/model/calendar';
import { addDays } from '../src/model/dates';
import { barDurationDays, computeBars } from '../src/model/geometry';
import { calendarDetail, calendarLabel } from '../src/render/calendar-label';
import { DEFAULT_METRICS } from '../src/render/canvas';
import { Closures } from '../src/render/closures';
import { buildRows, DEFAULT_LAYOUT, isShown, type Row } from '../src/render/layout';
import { createTimescale, xOf } from '../src/render/timescale';
import type { Palette } from '../src/render/theme';
import { DEFAULT_SETTINGS } from '../src/settings/defaults';
import type { GanttTask } from '../src/types';
import { CATALOG } from './fixtures/tasks';
import { evenings, shop, studio } from './fixtures/teams';
import { at, geometry, work } from './fixtures/workshop';

const project = (name: string) => ({ raw: `[[${name}]]`, target: name, path: `Projects/${name}.md` });
const unassigned = (tasks: GanttTask[]) => tasks.map(({ calendar: _, ...rest }): GanttTask => rest);
const task = (id: string, calendar: TaskCalendar, projects: string[], over: Partial<GanttTask> = {}) =>
  work(id, '2027-01-08', '2027-01-09', { calendar, projects: projects.map(project), ...over });
const byTitle = (a: GanttTask, b: GanttTask) => a.title.localeCompare(b.title);
const chart = (tasks: GanttTask[], over = {}) => {
  const bars = computeBars(tasks, geometry);
  return { bars, rows: buildRows(tasks, bars, { ...DEFAULT_LAYOUT, ...over }, byTitle).rows };
};
const names = (row?: Row) => row?.calendars?.map(entry => entry.name);
const unsettled: TaskCalendar = {
  ...studio, note: null, name: 'Local settings', source: 'default', projects: [], problem: 'A uses one. B uses another.'
};

describe('rows on different calendars', () => {
  const tasks = [
    task('Draw', studio, ['Studio work']), task('Cut', shop, ['Workshop work']), task('Sand', shop, ['Workshop work']),
    task('Review', shop, ['Studio work', 'Workshop work'])
  ];

  it('gives a repeated task one calendar and a mixed group all of its own', () => {
    const { rows } = chart(tasks, { showCapacity: true });
    expect(rows.filter(row => row.label === 'Review').map(names)).toEqual([['Workshop'], ['Workshop']]);
    expect(names(rows.find(row => row.id === 'group:Projects/Studio work.md'))).toEqual(['Studio', 'Workshop']);
    expect(names(rows.find(row => row.id === 'capacity:Projects/Studio work.md'))).toEqual(['Studio', 'Workshop']);
    expect(names(rows.find(row => row.id === 'group:Projects/Workshop work.md'))).toEqual(['Workshop']);
    const collapsed = chart(tasks, { collapsed: new Set(['group:Projects/Studio work.md']) }).rows;
    expect(names(collapsed[0])).toEqual(['Studio', 'Workshop']);
  });

  it('adds nothing to a row while assignments are off', () => {
    const plain = unassigned(tasks);
    for (const row of chart(plain, { showCapacity: true }).rows) expect(row).not.toHaveProperty('calendars');
    expect(calendarsUsed(plain)).toEqual([]);
  });

  it('shades Saturday for the studio only and works each calendar out once', () => {
    const { rows } = chart(tasks, { showCapacity: true });
    const scale = createTimescale(at('2027-01-04'), 'day', undefined, calendarsUsed(tasks).map(entry => entry.calendar));
    const closures = new Closures(scale, 0, 7 * 48);
    const days = (row?: Row) => closures.of(row?.calendars).map(band => new Date(band.startMs).getDate());
    const find = (label: string) => rows.find(row => row.label === label);
    expect(days(find('Draw'))).toEqual([6, 9, 10]);
    expect(days(find('Cut'))).toEqual([10]);
    // The mixed group takes neither side. Sunday is closed for everyone in it.
    expect(days(rows[0])).toEqual([10]);
    expect(closures.shared.map(band => new Date(band.startMs).getDate())).toEqual([10]);
    expect(closures.of(find('Cut')?.calendars)).toBe(closures.of(find('Sand')?.calendars));

    const runs = closures.runs(rows);
    expect(runs.map(run => [run.start, run.end]).flat()).toEqual(
      [0, ...runs.slice(1).flatMap(run => [run.start, run.start]), rows.length]);
    for (const run of runs) {
      for (let i = run.start; i < run.end; i++) expect(closures.of(rows[i]?.calendars)).toBe(run.bands);
    }
  });

  it('draws a chart with one calendar as a single block', () => {
    const scale = createTimescale(at('2027-01-04'), 'day', undefined, [shop.calendar]);
    const { rows } = chart([task('Cut', shop, ['Workshop work']), task('Sand', shop, ['Workshop work'])]);
    const closures = new Closures(scale, 0, 7 * 48);
    expect(closures.runs(rows)).toEqual([{ start: 0, end: rows.length, bands: closures.shared }]);
    expect(closures.of(rows[1]?.calendars)).toBe(closures.shared);
  });

  it('keeps hidden work out of the shared timeline', () => {
    const finished = task('Done', evenings, [], { completed: true });
    const archived = task('Old', evenings, [], { archived: true });
    const shown = [finished, archived, ...tasks].filter(item => isShown(item, { showCompleted: false, showArchived: false }));
    expect(calendarsUsed(shown).map(entry => entry.name)).toEqual(['Studio', 'Workshop']);
    expect(isShown(finished, { showCompleted: true, showArchived: false })).toBe(true);
    expect(isShown(archived, { showCompleted: true, showArchived: true })).toBe(true);
  });
});

describe('exports of different calendars', () => {
  const tasks = [task('Draw', studio, ['Studio work']), task('Cut', shop, ['Workshop work']),
    task('Review', shop, ['Studio work', 'Workshop work'])];
  const { rows, bars } = chart(tasks);

  it('shades the same rows as the chart in the graphic export', () => {
    const scale = createTimescale(at('2027-01-04'), 'day', undefined, calendarsUsed(tasks).map(entry => entry.calendar));
    const startX = 0;
    const svg = exportSvg({
      rows, bars, edges: [], scale, metrics: DEFAULT_METRICS, palette: {} as Palette, statuses: [], critical: new Set(),
      startX, endX: 7 * 48, labelWidth: 260, todayMs: at('2026-12-01')
    });
    const closed = [...svg.matchAll(/<rect x="([\d.]+)" y="([\d.]+)" width="48" height="([\d.]+)"[^>]*><title>([^<]+)/g)]
      .map(([, x, y, height, title]) => ({ x: Number(x), y: Number(y), height: Number(height), title }));
    const saturday = xOf(scale, at('2027-01-09'));
    const rowsShaded = (x: number) => closed.filter(band => band.x === x).flatMap(band => {
      const first = (band.y - DEFAULT_METRICS.headerHeight) / DEFAULT_METRICS.rowHeight;
      return Array.from({ length: band.height / DEFAULT_METRICS.rowHeight }, (_, i) => rows[first + i]!.label);
    });
    expect(rowsShaded(saturday)).toEqual(['Draw']);
    expect(rowsShaded(saturday + 48)).toEqual(rows.map(row => row.label));
    // One team's holiday never reaches the other rows, or the ruler above them all.
    const party = closed.filter(band => band.title?.includes('Studio party'));
    expect(party.map(band => band.height)).toEqual([DEFAULT_METRICS.rowHeight]);
    expect(svg).not.toMatch(new RegExp(`y="${DEFAULT_METRICS.headerHeight - 2}" width="48"`));
  });

  it('counts CSV durations like the grid and names the calendar', () => {
    const csv = exportCsv(rows, bars, {
      calendar: geometry.calendar, scheduleFor: () => null, varianceFor: () => null, minutesPerDay: 540
    }).split('\n').map(line => line.split(','));
    const column = (name: string) => csv[0]!.indexOf(name);
    const cells = (title: string) => csv.filter(line => line[0] === title);
    expect(cells('Draw').map(line => line[column('Duration (working days)')])).toEqual(['1.00']);
    expect(cells('Review').map(line => line[column('Duration (working days)')])).toEqual(['2.00', '2.00']);
    for (const row of rows) {
      if (!row.task) continue;
      expect(barDurationDays(row.bar!, row.task.calendar!.calendar).toFixed(2))
        .toBe(cells(row.label)[0]![column('Duration (working days)')]);
    }
    expect(cells('Draw')[0]!.slice(-2)).toEqual(['Studio', 'from Studio work']);
    expect(csv.every(line => line.length === csv[0]!.length)).toBe(true);
  });

  it('keeps the CSV columns unchanged while assignments are off', () => {
    const plain = chart(unassigned(tasks));
    const header = exportCsv(plain.rows, plain.bars, {
      calendar: geometry.calendar, scheduleFor: () => null, varianceFor: () => null, minutesPerDay: 540
    }).split('\n')[0];
    expect(header).toMatch(/,Blocked by$/);
  });
});

describe('explaining a task’s calendar', () => {
  it.each<[string, TaskCalendar]>([
    ['Calendar: Studio (from Studio work)', studio],
    ['Calendar: Studio (from Main job and Side project)', { ...studio, projects: ['Main job.md', 'Work/Side project.md'] }],
    ['Calendar: Studio (set on this task)', { ...studio, source: 'task', projects: [] }],
    ['Calendar: Studio (vault default)', { ...studio, source: 'default', projects: [] }]
  ])('says %s', (text, calendar) => {
    expect(calendarLabel(calendar)).toBe(text);
    expect(calendarDetail(calendar)).toBe(text);
  });

  it('puts the problem and remedy first when the calendar is not settled', () => {
    expect(calendarDetail(unsettled)).toBe(
      'Needs a calendar. A uses one. B uses another.\nCalendar: Local settings (vault default until fixed)');
  });

  it('names the calendar behind the worst slip in the report', () => {
    const late = task('Late', shop, [], { extra: { ganttBaselineStart: '2027-01-07', ganttBaselineEnd: '2027-01-08' } });
    const report = (tasks: GanttTask[]) => buildDiagnosticsReport(tasks, CATALOG,
      { mode: 'api', reason: '', taskNotesVersion: '5', apiVersion: 1, writable: true },
      summariseSlippage(tasks, computeBars(tasks, geometry), geometry.calendar));
    expect(report([late])).toContain('Worst slip: 1.0 working days on Workshop (Late)');
    expect(report(unassigned([late]))).toContain('Worst slip: 1.0 working days (Late)');
  });
});

describe('headless readers of a bar', () => {
  const settings = { ...DEFAULT_SETTINGS };
  const now = at('2027-01-04');

  it('measures a duration on the task’s own hours', () => {
    const tasks = [work('Evening', '2027-01-04', '2027-01-05', { calendar: evenings, timeEstimate: null })];
    const [entry] = buildSnapshot({
      tasks, settings, catalog: CATALOG, now, vaultPath: '/v', scopeDescription: 'all', totalInVault: 1
    }).tasks;
    expect(entry).toMatchObject({ durationMinutes: 360, durationDays: 2 });
  });

  it('checks an all-day start against the hours the task keeps', () => {
    const run = (calendar: TaskCalendar) => simulate([work('T', '2027-01-04', '2027-01-08', { calendar })],
      [{ index: 0, path: 'T', op: { op: 'set_dates', id: 'T', due: '2027-01-04T17:00' } }], settings, CATALOG, now);
    expect(run(studio).errors).toEqual([]);
    expect(run(evenings).errors).toMatchObject([{ message: expect.stringContaining('falls before the start') as string }]);
  });
});

it('changes only the task whose override changed', () => {
  const before = [task('A', shop, []), task('B', shop, []), task('C', studio, [])]
    .map(item => ({ ...item, due: null }));
  const after = before.map(item => item.path === 'B' ? { ...item, calendar: evenings } : item);
  const [old, next] = [computeBars(before, geometry), computeBars(after, geometry)];
  expect(next.get('A')).toEqual(old.get('A'));
  expect(next.get('C')).toEqual(old.get('C'));
  expect(next.get('B')!.startMs).toBe(at('2027-01-08T18:00'));
  expect(next.get('B')!.endMs).toBeGreaterThan(addDays(old.get('B')!.endMs, 1));
});
