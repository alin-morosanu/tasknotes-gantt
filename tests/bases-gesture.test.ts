import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TFile } from 'obsidian';
import type TaskNotesGanttPlugin from '../src/main';
import { buildCatalog } from '../src/bridge/catalog';
import { DEFAULT_SETTINGS, NOTE_CALENDAR, calendarFrom, type GanttSettings } from '../src/settings/defaults';
import { GanttBasesView } from '../src/ui/view-bases';

const PATH = 'Tasks/Build.md';

/** An open Bases chart that has drawn one task, with the pointer now holding a bar. */
function dragging(over: Partial<GanttSettings> = {}) {
  const settings: GanttSettings = { ...DEFAULT_SETTINGS, ...over };
  const notes: Record<string, Record<string, unknown>> = { [PATH]: { tags: ['task'], title: 'Build', scheduled: '2027-01-08' } };
  const options: Record<string, unknown> = {};
  const checklist = { done: 1, total: 4 };
  const plugin = {
    settings, bridge: { catalog: buildCatalog({}), resolveLink: () => null }, checklistFor: () => ({ ...checklist })
  } as unknown as TaskNotesGanttPlugin;
  const el = { empty() {}, addClass() {}, createDiv: () => ({}) } as unknown as HTMLElement;
  const view = new GanttBasesView({} as never, el, plugin);
  const controller = { isGesturing: false, zoomControl: { pending: false }, refresh: vi.fn(), setTasks: vi.fn() };
  Object.assign(view, {
    active: true, controller, renderBanners() {},
    app: {
      vault: { getAbstractFileByPath: (path: string) => Object.assign(new TFile(), { path }) },
      metadataCache: { getFileCache: (file: TFile) => ({ frontmatter: { ...notes[file.path] } }) }
    },
    config: { get: (key: string) => options[key] },
    data: { data: [{ file: { path: PATH } }] }
  });
  view.onDataUpdated();
  expect(controller.setTasks).toHaveBeenCalledOnce();
  controller.refresh.mockClear();
  controller.setTasks.mockClear();
  controller.isGesturing = true;
  return { view, controller, notes, options, settings, checklist };
}

describe('a Bases update during a drag', () => {
  let chart: ReturnType<typeof dragging>;
  const redraws = () => {
    chart.view.onDataUpdated();
    expect(chart.controller.setTasks.mock.calls.length).toBe(chart.controller.refresh.mock.calls.length);
    return chart.controller.refresh.mock.calls.length;
  };
  beforeEach(() => { chart = dragging(); });

  it('leaves the drag alone when nothing changed', () => {
    expect(redraws()).toBe(0);
  });

  it('redraws the same data once the drag is over', () => {
    chart.controller.isGesturing = false;
    expect(redraws()).toBe(1);
  });

  it.each<[string, () => void]>([
    ['a date', () => { chart.notes[PATH]!['scheduled'] = '2027-01-11'; }],
    ['the checklist', () => { chart.checklist.done = 2; }],
    ['the tasks in the Base', () => { Object.assign(chart.view, { data: { data: [] } }); }],
    ['an option of the view', () => { chart.options['sortKey'] = 'title'; }],
    ['a planner setting', () => { chart.settings.showCompleted = !chart.settings.showCompleted; }]
  ])('still redraws when %s changed', (_name, change) => {
    change();
    expect(redraws()).toBe(1);
    // What is on screen now is the new data.
    expect(redraws()).toBe(1);
  });

  it('notices a holiday added to the calendar note', () => {
    const calendar = calendarFrom(DEFAULT_SETTINGS);
    chart = dragging({ calendarSource: 'note', [NOTE_CALENDAR]: calendar });
    expect(redraws()).toBe(0);
    chart.settings[NOTE_CALENDAR] = { ...calendar, holidays: new Set([...calendar.holidays, '2027-01-08']) };
    expect(redraws()).toBe(1);
  });
});
