import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GanttWriter, type WriterHost } from '../src/bridge/writer';
import { reversible, type ReversiblePatch } from '../src/model/reschedule';
import { normalizeTask } from '../src/data/normalize';
import { DEFAULT_CALENDAR } from '../src/model/calendar';
import { CATALOG } from './fixtures/tasks';
import { clearNotices, notices } from './stubs/obsidian';
import type { RawDependency } from '../src/types';

/** A patch shaped like one `planDrag` would produce. */
function patch(path: string, scheduled = '2026-04-15'): ReversiblePatch {
  return {
    patch: { path, scheduled },
    inverse: { path, scheduled: '2026-04-14' },
    description: `${path}: start 2026-04-14 to ${scheduled}`
  };
}

interface Harness {
  writer: GanttWriter;
  dates: Map<string, Record<string, unknown>>;
  stored: Map<string, RawDependency[]>;
  links: string[];
  updates: { path: string; fields: Record<string, unknown>; correlationId?: string }[];
  setSafeMode: (on: boolean) => void;
  setThreshold: (n: number) => void;
  setConfirmResult: (approve: boolean) => void;
  confirmCalls: { label: string; descriptions: string[] }[];
  failOn: (path: string | null) => void;
  failVerification: (count: number) => void;
}

function harness(over: { writable?: boolean } = {}): Harness {
  const updates: Harness['updates'] = [];
  const confirmCalls: Harness['confirmCalls'] = [];
  let safeMode = false;
  let threshold = 10;
  let approve = true;
  let failPath: string | null = null;
  let failures = 0;
  let afterWrite = false;

  const links: string[] = [];
  const dates: Harness['dates'] = new Map();
  const current = (path: string) => dates.get(path) ?? { scheduled: '2026-04-14' };
  const stored = new Map<string, RawDependency[]>();
  const api = {
    tasks: {
      update: vi.fn(async (path: string, fields: Record<string, unknown>, ctx?: { correlationId?: string }) => {
        if (path === failPath) throw new Error('write failed');
        afterWrite = true;
        if (Array.isArray(fields.blockedBy)) stored.set(path, fields.blockedBy as RawDependency[]);
        else dates.set(path, { ...current(path), ...fields });
        const entry: Harness['updates'][number] = { path, fields };
        if (ctx?.correlationId !== undefined) entry.correlationId = ctx.correlationId;
        updates.push(entry);
      }),
      addDependency: vi.fn(async (path: string, dep: RawDependency) => {
        afterWrite = true;
        stored.set(path, [...(stored.get(path) ?? []), dep]);
        links.push([path, dep.uid, dep.reltype, dep.gap].join(':'));
      }),
      removeDependency: vi.fn(async (path: string, uid: string) => {
        afterWrite = true;
        if (path === failPath) return; // Some API versions resolve even when nothing changed.
        stored.set(path, stored.get(path)?.filter(dep => dep.uid !== uid) ?? []);
        links.push(path + ':' + uid);
      })
    }
  };

  const resolveLink = (uid: string) => uid.endsWith('.md') ? uid : uid + '.md';
  const host: WriterHost = {
    bridge: {
      api,
      readDates: async (path: string) => current(path),
      readDependencies: async (path: string) => {
        if (afterWrite && failures > 0) {
          failures--;
          throw new Error('Temporary read failure');
        }
        afterWrite = false;
        return stored.get(path) ?? [];
      },
      readPredecessors: async (path: string) => (stored.get(path) ?? []).map(d => resolveLink(d.uid)),
      resolveLink,
      isWritable: over.writable ?? true,
      status: { reason: 'TaskNotes is not connected.' }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any,
    isSafeMode: () => safeMode,
    dateOptions: () => ({ calendar: DEFAULT_CALENDAR, dueDateInclusive: true }),
    confirmThreshold: () => threshold,
    confirm: async (label, descriptions) => {
      confirmCalls.push({ label, descriptions });
      return approve;
    }
  };

  return {
    writer: new GanttWriter(host),
    stored,
    dates,
    updates,
    links,
    confirmCalls,
    // Arm faults for the next mutation, even if a previous write had no successful read.
    failVerification: count => { afterWrite = false; failures = count; },
    setSafeMode: (on) => {
      safeMode = on;
    },
    setThreshold: (n) => {
      threshold = n;
    },
    setConfirmResult: (a) => {
      approve = a;
    },
    failOn: (p) => {
      failPath = p;
    }
  };
}

beforeEach(clearNotices);

describe('write gating', () => {
  it('writes only the fields the patch names', async () => {
    const h = harness();
    await h.writer.apply([patch('a.md')], { label: 'Reschedule' });
    expect(h.updates).toHaveLength(1);
    expect(h.updates[0]?.fields).toEqual({ scheduled: '2026-04-15' });
    // `due` was untouched, so it must not be sent as undefined and cleared.
    expect('due' in (h.updates[0]?.fields ?? {})).toBe(false);
  });

  it('refuses every write in safe mode, and says why', async () => {
    const h = harness();
    h.setSafeMode(true);
    const result = await h.writer.apply([patch('a.md')], { label: 'Reschedule' });
    expect(result).toEqual({ written: 0, failed: [], cancelled: true });
    expect(h.updates).toHaveLength(0);
    expect(notices.join(' ')).toContain('Safe mode');
  });

  it('refuses to write when the bridge is not writable', async () => {
    const h = harness({ writable: false });
    const result = await h.writer.apply([patch('a.md')], { label: 'Reschedule' });
    expect(result.cancelled).toBe(true);
    expect(h.updates).toHaveLength(0);
  });

  it('does not record an undo entry for a write that never happened', async () => {
    const h = harness();
    h.setSafeMode(true);
    await h.writer.apply([patch('a.md')], { label: 'Reschedule' });
    expect(h.writer.canUndo).toBe(false);
  });
});

describe('confirmation', () => {
  it('rechecks all notes after confirmation before writing any member of a group', async () => {
    const h = harness();
    const conversion = { patch: { path: 'b.md', due: '2026-04-15T11:15' },
      inverse: { path: 'b.md', due: null }, description: 'Set finish' };
    const pending = h.writer.apply([patch('a.md'), conversion], { label: 'Plan', confirmTimes: true });
    expect(h.confirmCalls).toHaveLength(1);
    h.dates.set('b.md', { due: '2026-04-16' });
    const result = await pending;
    expect(result.written).toBe(0);
    expect(result.failed[0]?.path).toBe('b.md');
    expect(h.updates).toHaveLength(0);
    expect(h.writer.canUndo).toBe(false);
  });

  it('refuses a resize if an intervening edit to the other edge would invert the range', async () => {
    const h = harness();
    const before = '2026-04-14T09:00';
    const after = '2026-04-14T10:30';
    const change = patch('a.md', after);
    change.inverse.scheduled = before;
    const valid = { scheduled: before, due: '2026-04-14T11:00' };
    const conflict = { scheduled: before, due: '2026-04-14T10:15' };
    h.dates.set('a.md', valid);
    const pending = h.writer.apply([change], { label: 'Resize', confirmTimes: true });
    h.dates.set('a.md', conflict);
    expect((await pending).written).toBe(0);
    h.dates.set('a.md', valid);
    expect((await h.writer.apply([change], { label: 'Resize' })).written).toBe(1);
    expect((await h.writer.undo()).written).toBe(1);
    h.dates.set('a.md', conflict);
    expect((await h.writer.redo()).written).toBe(0);
    expect(h.dates.get('a.md')).toEqual(conflict);
  });

  it('protects other edits before Undo and Redo while permitting unrelated field changes', async () => {
    const h = harness();
    h.dates.set('a.md', { scheduled: '2026-04-14', due: '2026-04-24' });
    await h.writer.apply([patch('a.md'), patch('b.md')], { label: 'Plan' });
    h.dates.set('a.md', { scheduled: '2026-04-16' });
    expect((await h.writer.undo()).written).toBe(0);
    expect(h.writer.canUndo).toBe(true);
    h.dates.set('a.md', { scheduled: '2026-04-15', due: '2026-04-25' });
    expect((await h.writer.undo()).written).toBe(2);
    expect(h.dates.get('a.md')?.due).toBe('2026-04-25');
    h.dates.set('b.md', { scheduled: '2026-04-18' });
    expect((await h.writer.redo()).written).toBe(0);
    expect(h.writer.canRedo).toBe(true);
    expect(h.updates).toHaveLength(4);
  });

  it('removes newly authored times on undo without clearing an untouched field', async () => {
    const h = harness();
    const change = patch('a.md', '2027-01-05T10:30');
    h.dates.set('a.md', {});
    change.inverse.scheduled = null;
    await h.writer.apply([change], { label: 'Set start', confirmTimes: true });
    await h.writer.undo();
    expect(h.updates[1]?.fields).toStrictEqual({ scheduled: undefined });
    change.patch.due = '2027-01-05T12:00';
    change.inverse.due = null;
    await h.writer.apply([change], { label: 'Set both', confirmTimes: true });
    await h.writer.undo();
    expect(h.updates[3]?.fields).toStrictEqual({ scheduled: undefined, due: undefined });
  });

  it.each([null, ''])('restores a mapped blank date (%j) and removes only the previously absent date', async blank => {
    const h = harness();
    const catalog = { ...CATALOG, fieldMapping: { ...CATALOG.fieldMapping, scheduled: 'start', due: 'finish' } };
    h.dates.set('template.md', { due: blank });
    const task = normalizeTask({ path: 'template.md', frontmatter: { finish: blank } },
      { catalog, resolveLink: () => null });
    const change = reversible(task, {
      path: task.path, scheduled: '2027-01-05T11:00', due: '2027-01-05T12:00'
    })!;
    await h.writer.apply([change], { label: 'Plan', confirmTimes: true });
    await h.writer.undo();
    await h.writer.redo();
    await h.writer.undo();
    for (const i of [1, 3]) {
      expect(h.updates[i]?.fields).toStrictEqual({ scheduled: undefined, due: blank });
    }
  });

  it('always confirms a time conversion, and cancels the entire group before the first write', async () => {
    const h = harness();
    h.setConfirmResult(false);
    const batch = [patch('a.md', '2027-01-05T10:30'), patch('b.md', '2027-01-05T11:30')];
    const options = { label: 'Move selection', confirmTimes: true };
    const result = await h.writer.apply(batch, options);
    expect(result.cancelled).toBe(true);
    expect(h.updates).toEqual([]);
    expect(h.writer.canUndo).toBe(false);
    expect(h.confirmCalls[0]?.label).toContain('clock times');
    expect(h.confirmCalls[0]?.descriptions).toEqual(batch.map(p => p.patch.path + ' — ' + p.description));
    h.setConfirmResult(true);
    h.failOn('b.md');
    expect((await h.writer.apply(batch, options)).written).toBe(1);
    expect((await h.writer.undo()).written).toBe(1);
    expect(h.updates.map(update => update.fields)).toEqual([
      { scheduled: '2027-01-05T10:30' }, { scheduled: '2026-04-14' }
    ]);
  });
  it('applies a small change without asking', async () => {
    const h = harness();
    h.setThreshold(10);
    await h.writer.apply([patch('a.md'), patch('b.md')], { label: 'Reschedule' });
    expect(h.confirmCalls).toHaveLength(0);
    expect(h.updates).toHaveLength(2);
  });

  it('asks before a change that exceeds the threshold', async () => {
    const h = harness();
    h.setThreshold(2);
    const patches = ['a.md', 'b.md', 'c.md'].map((p) => patch(p));
    await h.writer.apply(patches, { label: 'Cascade' });
    expect(h.confirmCalls).toHaveLength(1);
    expect(h.confirmCalls[0]?.descriptions).toHaveLength(3);
    expect(h.updates).toHaveLength(3);
  });

  it('writes nothing when the user declines', async () => {
    const h = harness();
    h.setThreshold(1);
    h.setConfirmResult(false);
    const result = await h.writer.apply([patch('a.md'), patch('b.md')], { label: 'Cascade' });
    expect(result.cancelled).toBe(true);
    expect(h.updates).toHaveLength(0);
    expect(h.writer.canUndo).toBe(false);
  });

  it('skips the prompt when the caller already confirmed', async () => {
    const h = harness();
    h.setThreshold(1);
    await h.writer.apply([patch('a.md'), patch('b.md')], {
      label: 'Cascade',
      preconfirmed: true
    });
    expect(h.confirmCalls).toHaveLength(0);
    expect(h.updates).toHaveLength(2);
  });
});

describe('undo', () => {
  it('restores the previous values', async () => {
    const h = harness();
    await h.writer.apply([patch('a.md', '2026-04-20')], { label: 'Reschedule T' });
    expect(h.writer.canUndo).toBe(true);
    expect(h.writer.nextUndoLabel).toBe('Reschedule T');

    await h.writer.undo();
    expect(h.updates).toHaveLength(2);
    expect(h.updates[1]?.fields).toEqual({ scheduled: '2026-04-14' });
    expect(h.writer.canUndo).toBe(false);
  });

  it('unwinds several changes in reverse order', async () => {
    const h = harness();
    await h.writer.apply([patch('a.md')], { label: 'first' });
    await h.writer.apply([patch('b.md')], { label: 'second' });
    expect(h.writer.nextUndoLabel).toBe('second');
    await h.writer.undo();
    expect(h.writer.nextUndoLabel).toBe('first');
  });

  it('keeps the entry when undo is blocked, so the change stays reversible later', async () => {
    const h = harness();
    await h.writer.apply([patch('a.md')], { label: 'Reschedule' });
    h.setSafeMode(true);
    const result = await h.writer.undo();
    expect(result.cancelled).toBe(true);
    expect(h.writer.canUndo).toBe(true);
  });

  it('does nothing when there is nothing to undo', async () => {
    const h = harness();
    expect((await h.writer.undo()).cancelled).toBe(true);
  });
});

describe('echo suppression', () => {
  it('recognises an event carrying its own correlation id', async () => {
    const h = harness();
    await h.writer.apply([patch('a.md')], { label: 'Reschedule' });
    const correlationId = h.updates[0]?.correlationId;
    expect(correlationId).toBeTruthy();
    expect(h.writer.isOwnEcho(correlationId, undefined)).toBe(true);
  });

  it('recognises an event by path when no context comes back', async () => {
    // TaskNotes is not guaranteed to echo our context, so the path is a fallback.
    const h = harness();
    await h.writer.apply([patch('a.md')], { label: 'Reschedule' });
    expect(h.writer.isOwnEcho(undefined, 'a.md')).toBe(true);
  });

  it('does not claim a change someone else made', async () => {
    const h = harness();
    await h.writer.apply([patch('a.md')], { label: 'Reschedule' });
    expect(h.writer.isOwnEcho('someone-else', 'other.md')).toBe(false);
  });

  it('stops claiming a path once the echo window has passed', async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      await h.writer.apply([patch('a.md')], { label: 'Reschedule' });
      expect(h.writer.isOwnEcho(undefined, 'a.md')).toBe(true);
      vi.advanceTimersByTime(5000);
      expect(h.writer.isOwnEcho(undefined, 'a.md')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('failures', () => {
  it('reports which writes failed while keeping the ones that worked', async () => {
    const h = harness();
    h.failOn('b.md');
    const result = await h.writer.apply([patch('a.md'), patch('b.md'), patch('c.md')], {
      label: 'Cascade'
    });
    expect(result.written).toBe(2);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]?.path).toBe('b.md');
    expect(notices.join(' ')).toContain('failed');
  });

  it('still records an undo entry when some writes succeeded', async () => {
    const h = harness();
    h.failOn('b.md');
    await h.writer.apply([patch('a.md'), patch('b.md')], { label: 'Cascade' });
    expect(h.writer.canUndo).toBe(true);
  });
});

describe('undo across changes', () => {
  it('undoes only successful changes, and retries only failed inverses', async () => {
    const h = harness();
    h.failOn('b.md');
    await h.writer.apply(['a.md', 'b.md', 'c.md'].map((p) => patch(p)), { label: 'batch' });
    h.updates.length = 0;
    h.failOn('c.md');
    expect((await h.writer.undo()).failed).toHaveLength(1);
    expect(h.updates.map((u) => u.path)).toEqual(['a.md']);
    expect(h.writer.canUndo).toBe(true);
    h.failOn(null);
    await h.writer.undo();
    expect(h.updates.map((u) => u.path)).toEqual(['a.md', 'c.md']);
    expect(h.writer.canUndo).toBe(false);
  });

  it('undoes dependency creation before an older date change', async () => {
    const h = harness();
    await h.writer.apply([patch('a.md')], { label: 'dates' });
    await h.writer.addDependency('b.md', 'a.md', 'FINISHTOSTART');
    await h.writer.undo();
    expect(h.links).toEqual(['b.md:a:FINISHTOSTART:', 'b.md:a']);
    expect(h.writer.nextUndoLabel).toBe('dates');
  });

  it('restores a batch of removed edges with their authored UIDs, types and lag', async () => {
    const h = harness();
    const x: RawDependency = { uid: 'folder/y', reltype: 'STARTTOSTART', gap: '-PT4H' };
    const y: RawDependency = { uid: 'x', reltype: 'FINISHTOFINISH' };
    h.stored.set('x.md', [x]);
    h.stored.set('folder/y.md', [y]);
    await h.writer.removeDependencies([
      { successor: 'x.md', predecessor: 'folder/y.md', dependency: x },
      { successor: 'folder/y.md', predecessor: 'x.md', dependency: y }
    ]);
    expect((await h.writer.undo()).written).toBe(2);
    expect(h.links).toEqual(['x.md:folder/y', 'folder/y.md:x', 'folder/y.md:x:FINISHTOFINISH:', 'x.md:folder/y:STARTTOSTART:-PT4H']);
    expect(h.writer.canUndo).toBe(false);
  });
});

describe('dependency editing', () => {
  const original: RawDependency = { uid: 'A', reltype: 'FINISHTOSTART', gap: 'P2D' };
  const other: RawDependency = { uid: 'B.md', reltype: 'FINISHTOFINISH', gap: 'PT4H' };
  const path = 'Delivery.md';
  const link = { successor: path, predecessor: 'A.md', dependency: original };
  const changed: RawDependency = { uid: 'A', reltype: 'STARTTOSTART', gap: '-PT30M' };

  it('blocks a cycle through an intermediate task outside a Bases query', async () => {
    const h = harness();
    h.stored.set('B.md', [original]);
    h.stored.set('C.md', [other]);
    expect(await h.writer.addDependency('A.md', 'C.md', 'FINISHTOSTART')).toBe(false);
    expect(await h.writer.addDependency('A.md', 'A.md', 'FINISHTOSTART')).toBe(false);
    expect(h.links).toEqual([]);
    expect(h.writer.canUndo).toBe(false);
  });

  it('rechecks the live chain on Redo, including when the successor is unchanged', async () => {
    const h = harness();
    h.stored.set('C.md', [other]);
    expect(await h.writer.addDependency('A.md', 'C.md', 'FINISHTOSTART')).toBe(true);
    await h.writer.undo();
    h.stored.set('B.md', [original]);
    expect((await h.writer.redo()).failed).toHaveLength(1);
    expect(h.stored.get('A.md')).toEqual([]);
    h.stored.set('B.md', []);
    expect((await h.writer.redo()).written).toBe(1);
    expect(h.links).toHaveLength(3);
  });

  it('retries a transient verification read on save, undo and redo without repeating the write', async () => {
    const h = harness();
    h.stored.set(path, [original, other]);
    h.failVerification(1);
    expect((await h.writer.updateDependency(link, changed.reltype, changed.gap)).written).toBe(1);
    h.failVerification(1);
    expect((await h.writer.undo()).written).toBe(1);
    h.failVerification(1);
    expect((await h.writer.redo()).written).toBe(1);
    expect(h.stored.get(path)).toEqual([changed, other]);
    expect(h.updates).toHaveLength(3);
  });

  it('undoes the first removal after both verification reads fail without deleting twice', async () => {
    const h = harness();
    h.stored.set(path, [original, other]);
    h.failVerification(2);
    const removal = await h.writer.removeDependencies([link]);
    expect(removal.written).toBe(0);
    expect(removal.failed).toHaveLength(1);
    expect(notices[notices.length - 1]).toContain('Use Undo');
    expect(h.stored.get(path)).toEqual([other]);
    expect(h.writer.canUndo).toBe(true);
    expect((await h.writer.undo()).written).toBe(1);
    expect(h.stored.get(path)).toEqual([original, other]);
    expect(h.links).toEqual([path + ':A']);
    expect(h.updates).toHaveLength(1);
    expect((await h.writer.redo()).written).toBe(1);
    expect(h.stored.get(path)).toEqual([other]);
  });

  it('keeps the uncertain removal ahead of older history until a safe Undo is possible', async () => {
    const h = harness();
    await h.writer.apply([patch('earlier.md')], { label: 'Earlier move' });
    h.stored.set(path, [other, original]);
    h.failVerification(3);
    await h.writer.removeDependencies([link]);
    expect((await h.writer.undo()).failed).toHaveLength(1);
    h.setSafeMode(true);
    expect((await h.writer.undo()).cancelled).toBe(true);
    h.setSafeMode(false);
    h.stored.set(path, [other, changed]);
    expect((await h.writer.undo()).failed).toHaveLength(1);
    expect(h.stored.get(path)).toEqual([other, changed]);
    expect(h.writer.canRedo).toBe(false);
    h.stored.set(path, [other]);
    expect((await h.writer.undo()).written).toBe(1);
    expect(h.stored.get(path)).toEqual([other, original]);
    expect(h.updates).toHaveLength(1);
    expect(h.links).toEqual([path + ':A', path + ':A:FINISHTOSTART:P2D']);
    expect(h.writer.nextUndoLabel).toBe('Earlier move');
  });

  it('drops an uncertain no-op without changing the note or undoing an earlier action', async () => {
    const h = harness();
    await h.writer.apply([patch('earlier.md')], { label: 'Earlier move' });
    await h.writer.apply([patch('later.md')], { label: 'Later move' });
    await h.writer.undo();
    h.updates.length = 0;
    h.stored.set(path, [original, other]);
    h.failOn(path);
    h.failVerification(2);
    await h.writer.removeDependencies([link]);
    h.failOn(null);
    expect(h.writer.canRedo).toBe(false);
    expect((await h.writer.undo()).written).toBe(0);
    expect(h.links).toEqual([]);
    expect(h.stored.get(path)).toEqual([original, other]);
    expect(h.updates).toHaveLength(0);
    expect(h.writer.nextRedoLabel).toBe('Later move');
    expect(h.writer.nextUndoLabel).toBe('Earlier move');
  });

  it('keeps the uncertain link below a newer successful move', async () => {
    const h = harness();
    h.stored.set(path, [original]);
    h.failVerification(2);
    await h.writer.removeDependencies([link]);
    await h.writer.apply([patch('later.md')], { label: 'Later move' });
    expect((await h.writer.undo()).written).toBe(1);
    expect(h.stored.get(path)).toEqual([]);
    expect((await h.writer.undo()).written).toBe(1);
    expect(h.stored.get(path)).toEqual([original]);
    expect((await h.writer.redo()).written).toBe(1);
    expect(h.writer.nextRedoLabel).toBe('Later move');
  });

  it('keeps confirmed and unverified removals together in the same batch', async () => {
    const h = harness();
    h.stored.set(path, [original, other]);
    h.stored.set('Next.md', [original]);
    h.failVerification(2);
    const result = await h.writer.removeDependencies([link, { ...link, successor: 'Next.md' }]);
    expect(result.written).toBe(1);
    expect(result.failed).toHaveLength(1);
    expect((await h.writer.undo()).written).toBe(2);
    expect(h.stored.get(path)).toEqual([original, other]);
    expect(h.stored.get('Next.md')).toEqual([original]);
    expect(h.writer.canUndo).toBe(false);
    expect((await h.writer.redo()).written).toBe(2);
  });

  it('can undo an unverified creation or relationship change, including after an interrupted Undo', async () => {
    const h = harness();
    h.stored.set(path, [other]);
    h.failVerification(2);
    expect(await h.writer.addDependency(path, 'A.md', original.reltype)).toBe(false);
    expect((await h.writer.undo()).written).toBe(1);
    expect(h.stored.get(path)).toEqual([other]);
    h.stored.set(path, [original, other]);
    h.failVerification(2);
    await h.writer.updateDependency(link, changed.reltype, changed.gap);
    expect(h.stored.get(path)).toEqual([changed, other]);
    h.failVerification(2);
    expect((await h.writer.undo()).failed).toHaveLength(1);
    expect((await h.writer.undo()).written).toBe(1);
    expect(h.stored.get(path)).toEqual([original, other]);
    expect(h.updates).toHaveLength(2);
    expect((await h.writer.redo()).written).toBe(1);
    expect(h.stored.get(path)).toEqual([changed, other]);
  });

  it('reconciles the exact saved list on a later retry of Undo or Redo', async () => {
    const h = harness();
    h.stored.set(path, [other, original]);
    await h.writer.removeDependencies([link]);
    for (const action of ['undo', 'redo'] as const) {
      h.failVerification(2);
      expect((await h.writer[action]()).failed).toHaveLength(1);
      expect(h.stored.get(path)).toEqual(action === 'undo' ? [other, original] : [other]);
      expect((await h.writer[action]()).written).toBe(1);
    }
    expect(h.links).toHaveLength(3);
    expect(h.writer.canUndo).toBe(true);
    expect(h.writer.canRedo).toBe(false);
  });

  it('cannot reconcile an unverified Undo with a different manually edited link', async () => {
    const h = harness();
    h.stored.set(path, [original]);
    await h.writer.removeDependencies([link]);
    h.failVerification(2);
    await h.writer.undo();
    h.stored.set(path, [changed]);
    expect((await h.writer.undo()).failed).toHaveLength(1);
    expect(h.stored.get(path)).toEqual([changed]);
    expect(h.writer.canRedo).toBe(false);
  });

  it('edits in one update, then removes, undoes twice and redoes twice in order', async () => {
    const h = harness();
    h.stored.set(path, [original, other]);
    await h.writer.updateDependency(link, changed.reltype, changed.gap);
    expect(h.updates.map(u => u.fields)).toEqual([{ blockedBy: [changed, other] }]);
    expect(h.links).toEqual([]);
    await h.writer.removeDependencies([{ ...link, dependency: changed }]);
    expect(h.stored.get(path)).toEqual([other]);
    await h.writer.undo();
    expect(h.stored.get(path)).toEqual([changed, other]);
    await h.writer.undo();
    expect(h.stored.get(path)).toEqual([original, other]);
    await h.writer.redo();
    await h.writer.redo();
    expect(h.stored.get(path)).toEqual([other]);
    expect(h.writer.canRedo).toBe(false);
  });

  it('rejects a stale target, duplicate UID, changed resolution or silently ignored removal', async () => {
    const h = harness();
    for (const list of [[], [changed], [original, changed], [{ ...original, gap: 'PT48H' }]]) {
      h.stored.set(path, list);
      expect((await h.writer.removeDependencies([link])).failed).toHaveLength(1);
    }
    h.stored.set(path, [original]);
    expect((await h.writer.removeDependencies([{ ...link, predecessor: 'renamed.md' }])).failed).toHaveLength(1);
    h.failOn(path);
    expect((await h.writer.removeDependencies([link])).failed).toHaveLength(1);
    expect(h.writer.canUndo).toBe(false);
    expect(h.links).toHaveLength(0);
  });

  it('preserves a neighbouring manual edit and refuses replay over a re-created link', async () => {
    const h = harness();
    h.stored.set(path, [other, original]);
    await h.writer.removeDependencies([link]);
    const manual = { ...other, gap: 'PT3H' };
    h.stored.set(path, [manual, changed]);
    expect((await h.writer.undo()).failed).toHaveLength(1);
    expect(h.stored.get(path)).toEqual([manual, changed]);
    h.stored.set(path, [manual]);
    expect((await h.writer.undo()).written).toBe(1);
    expect(h.stored.get(path)).toEqual([manual, original]);
    h.stored.set(path, [manual, changed]);
    expect((await h.writer.redo()).failed).toHaveLength(1);
    expect(h.stored.get(path)).toEqual([manual, changed]);
  });

  it('leaves history and the original note alone on no-op, blocked or failed edits', async () => {
    const h = harness();
    h.stored.set(path, [original]);
    await h.writer.updateDependency(link, original.reltype, original.gap);
    h.setSafeMode(true);
    await h.writer.removeDependencies([link]);
    await h.writer.updateDependency(link, changed.reltype);
    h.setSafeMode(false);
    h.failOn(path);
    expect((await h.writer.updateDependency(link, changed.reltype)).failed).toHaveLength(1);
    expect(h.stored.get(path)).toEqual([original]);
    expect(h.updates).toHaveLength(0);
    expect(h.writer.canUndo).toBe(false);
  });
});

describe('redo across changes', () => {
  it('replays successful edits in order and keeps each batch as one action', async () => {
    const h = harness();
    expect((await h.writer.redo()).cancelled).toBe(true);
    h.failOn('b.md');
    await h.writer.apply(['a.md', 'b.md', 'c.md'].map((p) => patch(p)), { label: 'Cascade' });
    h.failOn(null);
    await h.writer.addDependency('d.md', 'c.md', 'FINISHTOSTART');
    await h.writer.undo();
    await h.writer.undo();
    expect(h.writer.nextRedoLabel).toBe('Cascade');
    h.updates.length = 0;
    expect((await h.writer.redo()).written).toBe(2);
    expect(h.updates.map((u) => [u.path, u.fields])).toEqual([
      ['a.md', { scheduled: '2026-04-15' }], ['c.md', { scheduled: '2026-04-15' }]
    ]);
    expect(h.writer.nextUndoLabel).toBe('Cascade');
    expect(h.writer.nextRedoLabel).toBe('Link dependency');
    await h.writer.redo();
    expect(h.links).toEqual(['d.md:c:FINISHTOSTART:', 'd.md:c', 'd.md:c:FINISHTOSTART:']);
    expect(h.writer.canRedo).toBe(false);
    await h.writer.undo();
    expect((await h.writer.undo()).written).toBe(2);
    expect(h.writer.canUndo).toBe(false);
  });

  it('retains redo after blocked, cancelled or failed writes, then drops it after a new edit', async () => {
    const h = harness();
    await h.writer.apply([patch('a.md')], { label: 'First' });
    await h.writer.undo();
    h.setSafeMode(true);
    expect((await h.writer.redo()).cancelled).toBe(true);
    h.setSafeMode(false);
    h.setThreshold(0);
    h.setConfirmResult(false);
    await h.writer.apply([patch('b.md')], { label: 'Cancelled' });
    h.setConfirmResult(true);
    h.failOn('b.md');
    await h.writer.apply([patch('b.md')], { label: 'Failed' });
    expect(h.writer.nextRedoLabel).toBe('First');
    expect(h.updates).toHaveLength(2);
    h.failOn(null);
    await h.writer.apply([patch('b.md')], { label: 'Second' });
    expect(h.writer.canRedo).toBe(false);
    expect(h.writer.nextUndoLabel).toBe('Second');
  });

  it('retries only failed parts of redo and reunites the group on undo', async () => {
    const h = harness();
    await h.writer.apply([patch('a.md'), patch('b.md')], { label: 'Group' });
    await h.writer.undo();
    h.updates.length = 0;
    h.failOn('b.md');
    expect((await h.writer.redo()).written).toBe(1);
    expect(h.writer.nextRedoLabel).toBe('Group');
    expect(h.writer.nextUndoLabel).toBe('Group');
    h.failOn(null);
    expect((await h.writer.redo()).written).toBe(1);
    expect(h.writer.canRedo).toBe(false);
    expect((await h.writer.undo()).written).toBe(2);
    expect(h.updates.map((u) => u.path)).toEqual(['a.md', 'b.md', 'b.md', 'a.md']);
  });

  it('discards the undone portion of a split group when branching history', async () => {
    const h = harness();
    await h.writer.apply([patch('a.md'), patch('b.md')], { label: 'Group' });
    h.failOn('b.md');
    expect((await h.writer.undo()).written).toBe(1);
    h.failOn(null);
    await h.writer.apply([patch('c.md')], { label: 'New' });
    await h.writer.undo();
    await h.writer.undo();
    h.updates.length = 0;
    await h.writer.redo();
    await h.writer.redo();
    expect(h.updates.map((u) => u.path)).toEqual(['b.md', 'c.md']);
  });

  it('keeps the last 50 actions and does not grow the history through replays', async () => {
    const h = harness();
    for (let i = 1; i <= 51; i++) {
      await h.writer.apply([patch(i + '.md')], { label: 'Move ' + i });
    }
    for (let i = 0; i < 50; i++) await h.writer.undo();
    expect(h.writer.canUndo).toBe(false);
    expect(h.writer.nextRedoLabel).toBe('Move 2');
    for (let i = 0; i < 50; i++) await h.writer.redo();
    expect(h.writer.canRedo).toBe(false);
    expect(h.writer.nextUndoLabel).toBe('Move 51');
  });

  it('notifies controls while busy and rejects overlapping replays', async () => {
    const h = harness();
    await h.writer.apply([patch('a.md')], { label: 'Move' });
    await h.writer.undo();
    const states: boolean[] = [];
    const dispose = h.writer.history.onChange(() => states.push(h.writer.history.isBusy));
    const first = h.writer.redo();
    expect((await h.writer.redo()).cancelled).toBe(true);
    await first;
    dispose();
    await h.writer.undo();
    expect(states).toEqual([true, false]);
    expect(h.updates).toHaveLength(4);
  });
});
