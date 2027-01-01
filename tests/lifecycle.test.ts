import { afterEach, describe, expect, it, vi } from 'vitest';
import type { App } from 'obsidian';
import { TaskNotesBridge } from '../src/bridge/tasknotes';
import { TaskNotesEvents } from '../src/bridge/events';
import { GanttWriter } from '../src/bridge/writer';
import { GanttSettingTab } from '../src/settings/settings-tab';
import { DEFAULT_SETTINGS } from '../src/settings/defaults';
import { DEFAULT_CALENDAR } from '../src/model/calendar';
import type TaskNotesGanttPlugin from '../src/main';
import { MinuteClock } from '../src/ui/minute-clock';
import { GanttBasesView } from '../src/ui/view-bases';

function setup() {
  const register = vi.fn(() => ({ unregister: vi.fn() }));
  const api = {
    apiVersion: 1, hasCapability: () => true, extensions: { register },
    lifecycle: { ready: vi.fn(async () => {}), on: vi.fn(() => 'life'), off: vi.fn() },
    events: { on: vi.fn((_name: string, _cb: (event: { taskPath: string }) => void) => 'event'), off: vi.fn() },
    settings: { snapshot: () => ({}) }, model: { config: () => ({}) },
    catalog: { statuses: vi.fn(() => []), priorities: () => [], userFields: () => [] }
  };
  const adapter = { exists: async () => true, read: vi.fn(async () => '{}') };
  const app = { plugins: { plugins: { tasknotes: { api } } }, vault: { adapter } } as unknown as App;
  const bridge = new TaskNotesBridge(app, '0.1.2');
  const writer = new GanttWriter({ bridge, isSafeMode: () => false, confirmThreshold: () => 10,
    dateOptions: () => ({ calendar: DEFAULT_CALENDAR, dueDateInclusive: true }),
    confirm: async () => true });
  return { bridge, writer, api, adapter, register, app };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('plugin lifecycle', () => {
  it('tracks minute boundaries only for visible Hour charts and cleans up on close', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2027, 0, 2, 12, 59, 50));
    let intersection!: (entries: { isIntersecting: boolean }[]) => void;
    const disconnect = vi.fn();
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: typeof intersection) { intersection = callback; }
      observe() {}
      disconnect = disconnect;
    });
    const doc = Object.assign(new EventTarget(), { hidden: false });
    const win = Object.assign(new EventTarget(), { setTimeout, clearTimeout });
    let hourly = true;
    const redraw = vi.fn();
    const clock = new MinuteClock({ win, ownerDocument: doc } as unknown as HTMLElement, () => hourly, redraw);
    expect(vi.getTimerCount()).toBe(0);
    intersection([{ isIntersecting: true }]);
    vi.advanceTimersByTime(9999);
    expect(redraw).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(redraw).toHaveBeenCalledTimes(2);
    doc.hidden = true;
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(3_600_000);
    doc.hidden = false;
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(redraw).toHaveBeenCalledTimes(3);
    hourly = false;
    clock.sync();
    expect(vi.getTimerCount()).toBe(0);
    hourly = true;
    clock.sync();
    intersection([{ isIntersecting: false }]);
    expect(vi.getTimerCount()).toBe(0);
    intersection([{ isIntersecting: true }]);
    expect(vi.getTimerCount()).toBe(1);
    clock.dispose();
    win.dispatchEvent(new Event('focus'));
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(vi.getTimerCount()).toBe(0);
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it('cannot register or enable writes if unloaded during connection', async () => {
    const { bridge, register, writer, api } = setup();
    const pending = bridge.connect();
    bridge.unload();
    await pending;
    new TaskNotesEvents(bridge, writer, vi.fn()).start();
    expect(bridge.isWritable).toBe(false);
    expect(bridge.api).toBeNull();
    expect(register).not.toHaveBeenCalled();
    expect(api.events.on).not.toHaveBeenCalled();
  });

  it('blocks an already-open view when TaskNotes is disabled or replaced', async () => {
    const { app, bridge, writer } = setup();
    await bridge.connect();
    expect(bridge.isWritable).toBe(true);
    Object.assign(app, { plugins: { plugins: {} } });
    expect(bridge.api).toBeNull();
    expect(bridge.isWritable).toBe(false);
    expect(writer.blockedReason()).toContain('disconnected');
  });

  describe('when TaskNotes is reloaded', () => {
    /** Switch TaskNotes off, or on again with a new object as an update does. */
    const swap = (app: App, tasknotes?: object) =>
      Object.assign(app, { plugins: { plugins: tasknotes ? { tasknotes } : {} } });

    it('connects to the new one and lets go of the old one', async () => {
      const old = setup();
      const { app, bridge, writer } = old;
      old.register.mockReturnValue({ unregister: vi.fn(() => { throw Error('gone'); }) });
      await bridge.connect();
      expect(bridge.isOutdated).toBe(false);

      swap(app);
      expect(bridge.isOutdated).toBe(true);
      await bridge.connect();
      expect(bridge.isOutdated).toBe(false);
      expect(writer.blockedReason()).toBe('TaskNotes disconnected. The chart is read-only until TaskNotes is running again.');

      const { api } = setup();
      swap(app, { api, manifest: { version: '5.3.3' } });
      expect(bridge.isOutdated).toBe(true);
      await bridge.connect();
      expect(bridge.isOutdated).toBe(false);
      expect(bridge.api).toBe(api);
      expect(bridge.status.taskNotesVersion).toBe('5.3.3');
      expect(writer.blockedReason()).toBeNull();
      expect(api.extensions.register).toHaveBeenCalledOnce();
    });

    it('never writes through the old API while the new one starts', async () => {
      const { app, bridge, writer } = setup();
      await bridge.connect();
      const { api } = setup();
      let start!: () => void;
      api.lifecycle.ready.mockReturnValue(new Promise<void>(resolve => { start = resolve; }));
      swap(app, { api });
      const pending = bridge.connect();
      expect(bridge.api).toBeNull();
      expect(writer.blockedReason()).toContain('disconnected');
      expect(bridge.isOutdated).toBe(false);
      start();
      await pending;
      expect(bridge.api).toBe(api);
    });

    it('tries again when the API arrives after the plugin', async () => {
      const { app, bridge } = setup();
      await bridge.connect();
      const loading: { api?: object } = {};
      swap(app, loading);
      await bridge.connect();
      expect(bridge.isWritable).toBe(false);
      expect(bridge.isOutdated).toBe(false);
      loading.api = setup().api;
      expect(bridge.isOutdated).toBe(true);
      await bridge.connect();
      expect(bridge.isWritable).toBe(true);
    });

    it('is not held up, or overruled, by one that was unloaded while it started', async () => {
      const { app, bridge, api: first } = setup();
      let start!: () => void;
      first.lifecycle.ready.mockReturnValue(new Promise<void>(resolve => { start = resolve; }));
      const stuck = bridge.connect();
      const { api } = setup();
      swap(app, { api });
      expect(bridge.isOutdated).toBe(true);
      await bridge.connect();
      expect(bridge.api).toBe(api);
      start();
      await stuck;
      expect(bridge.api).toBe(api);
      expect(bridge.isWritable).toBe(true);
      expect(first.extensions.register).not.toHaveBeenCalled();
    });

    it('connects when TaskNotes is first switched on after the planner', async () => {
      const { app, bridge, api } = setup();
      swap(app);
      await bridge.connect();
      expect(bridge.status.reason).toBe('TaskNotes is not installed or not enabled.');
      swap(app, { api });
      expect(bridge.isOutdated).toBe(true);
      await bridge.connect();
      expect(bridge.isWritable).toBe(true);
      bridge.unload();
      swap(app);
      expect(bridge.isOutdated).toBe(false);
    });
  });

  it('redraws an open Bases chart when the planner has something new to show', () => {
    const refresh = new Set<() => void>();
    const plugin = {
      settings: DEFAULT_SETTINGS,
      onSettingsChange: (listener: () => void) => { refresh.add(listener); return () => refresh.delete(listener); }
    } as unknown as TaskNotesGanttPlugin;
    const el = { empty() {}, addClass() {}, createDiv: () => ({}) } as unknown as HTMLElement;
    const view = new GanttBasesView({} as never, el, plugin);
    const cleanup: (() => unknown)[] = [];
    view.register = (callback: () => unknown) => { cleanup.push(callback); };
    const draw = vi.spyOn(view, 'onDataUpdated').mockImplementation(() => {});
    view.onload();
    for (const notify of refresh) notify();
    expect(draw).not.toHaveBeenCalled();
    Object.assign(view, { config: {}, data: {} });
    for (const notify of refresh) notify();
    expect(draw).toHaveBeenCalledOnce();
    for (const fn of cleanup) fn();
    expect(refresh.size).toBe(0);
  });

  it('waits for the fallback catalog before reporting readiness', async () => {
    const { bridge, api, adapter } = setup();
    api.catalog.statuses.mockImplementation(() => { throw Error('missing'); });
    adapter.read.mockResolvedValue('{"fieldMapping":{"due":"deadline"}}');
    await bridge.connect();
    expect(bridge.catalog.fieldMapping.due).toBe('deadline');
  });

  it('reads current mappings for baselines even after a successful connection', async () => {
    const { bridge, api } = setup();
    await bridge.connect();
    expect(bridge.baselineCatalog).toBeNull();
    api.model.config = () => ({ fieldMapping: { due: 'ganttBaselineEnd' } });
    expect(bridge.baselineCatalog?.fieldMapping.due).toBe('ganttBaselineEnd');
    api.model.config = () => { throw Error('Unavailable'); };
    expect(bridge.baselineCatalog).toBeNull();
  });

  it('cancels queued refreshes and detaches each event from the correct service', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', globalThis);
    const { bridge, writer, api } = setup();
    await bridge.connect();
    const refresh = vi.fn();
    const events = new TaskNotesEvents(bridge, writer, refresh);
    events.start();
    api.events.on.mock.calls[0]?.[1]({ taskPath: 'a.md' });
    events.stop();
    events.stop();
    bridge.unload();
    vi.runAllTimers();
    expect(refresh).not.toHaveBeenCalled();
    expect(api.events.off).toHaveBeenCalledTimes(api.events.on.mock.calls.length);
    expect(api.lifecycle.off).toHaveBeenCalledWith('life');
    expect(bridge.isWritable).toBe(false);
  });

  it('exposes the settings and weekdays to search', () => {
    const { app } = setup();
    const plugin = { settings: DEFAULT_SETTINGS } as TaskNotesGanttPlugin;
    const groups = new GanttSettingTab(app, plugin).getSettingDefinitions();
    const names = groups.flatMap((group) => group.items.map((item) => item.name));
    expect(names).toEqual(expect.arrayContaining(['Safe mode', 'Monday', 'Sunday', 'Row height',
      'Baseline properties', 'Show archived tasks', 'Project and task calendars', 'Project calendars',
      'Task calendar property']));
  });

  it('shows the current week each time the settings open', () => {
    const { app } = setup();
    const plugin = { settings: structuredClone(DEFAULT_SETTINGS), calendarProblem: null } as TaskNotesGanttPlugin;
    // Newer Obsidian versions ask for the rows once and only draw them again.
    const row = new GanttSettingTab(app, plugin).getSettingDefinitions()
      .flatMap(group => group.items).find(item => item.name === 'Working week');
    const text = () => {
      const setDesc = vi.fn();
      row?.render({ setDesc } as never);
      return setDesc.mock.lastCall?.[0];
    };
    expect(text()).toBe('5 working days · 8h per day · 40h per week');
    plugin.settings.workdays = [false, true, true, true, true, true, true];
    plugin.settings.hoursByDay = { SA: [{ start: 360, end: 540 }, { start: 900, end: 1140 }] };
    expect(text()).toBe('6 working days · hours vary by day · 47h per week');
  });
});
