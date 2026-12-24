import { describe, expect, it, vi } from 'vitest';
import { TFile, type App } from 'obsidian';
import { WriteHistory } from '../src/bridge/history';
import { BaselineWriter, baselineFieldError, type FrontmatterWriterHost } from '../src/bridge/frontmatter';
import { buildCatalog } from '../src/bridge/catalog';
import { DEFAULT_BASELINE_FIELDS as fields } from '../src/model/baseline';
import { saveTextExport, saveBinaryExport } from '../src/export';

const catalog = buildCatalog({ fieldMapping: { status: 'state' }, userFields: [
  { id: 'initiative', key: 'initiative', displayName: 'Initiative', type: 'text' }
] });
const patch = { path: 'a.md', start: '2026-12-01', end: '2026-12-05', previousStart: null,
  previousEnd: null, description: 'Set a baseline' };

function baselineHarness() {
  const file = new TFile();
  const data: Record<string, unknown> = {};
  const processFrontMatter = vi.fn(async (_: TFile, cb: (fm: typeof data) => void) => cb(data));
  const app = { vault: { getAbstractFileByPath: () => file }, fileManager: { processFrontMatter } };
  const host: FrontmatterWriterHost = { app: app as unknown as App, catalog: () => catalog,
    blockedReason: (): string | null => null, confirmThreshold: () => 10, confirm: async () => true };
  const history = new WriteHistory();
  return { writer: new BaselineWriter(host, history), history, host, data, processFrontMatter };
}

describe('baseline write safety', () => {
  it('lets the user repair two conflicting settings one at a time while writes stay blocked', () => {
    const names = { start: fields.start, end: 'due' };
    expect(baselineFieldError(names, catalog, 'start')).toBeNull();
    expect(baselineFieldError(names, catalog, 'end')).toBeTruthy();
    expect(baselineFieldError(names, catalog)).toBeTruthy();
    expect(baselineFieldError({ ...names, end: fields.start }, catalog, 'end')).toBeTruthy();
    expect(baselineFieldError(fields, catalog)).toBeNull();
  });
  it.each(['status', 'State', 'due', 'blockedBy', 'tags', 'aliases', 'isTask', 'initiative',
    'ganttMilestone', '__proto__', 'constructor', '', '  ', 'a\nb', 'GANTTBASELINEEND'])('rejects %j even from stored settings', async (start) => {
    const { writer, processFrontMatter } = baselineHarness();
    const names = { ...fields, start };
    expect(baselineFieldError(names, catalog)).toBeTruthy();
    expect((await writer.apply([patch], names, 'snapshot')).cancelled).toBe(true);
    expect(processFrontMatter).not.toHaveBeenCalled();
  });
  it('honours read-only mode even after confirmation', async () => {
    const { writer, host, processFrontMatter } = baselineHarness();
    host.confirmThreshold = () => 0;
    host.confirm = async () => { host.blockedReason = () => 'Disconnected'; return true; };
    await writer.apply([patch], fields, 'snapshot');
    expect(processFrontMatter).not.toHaveBeenCalled();
  });
  it('does not clobber a value changed since the preview', async () => {
    const { writer, data } = baselineHarness();
    data[fields.end] = 'other data';
    expect((await writer.apply([patch], fields, 'snapshot')).written).toBe(0);
    expect(data).toEqual({ [fields.end]: 'other data' });
  });
  it('skips a note if TaskNotes claims the property during confirmation', async () => {
    const { writer, host, data, history } = baselineHarness();
    host.confirmThreshold = () => 0;
    host.confirm = async () => {
      host.catalog = () => buildCatalog({ fieldMapping: { due: fields.end } });
      return true;
    };
    const result = await writer.apply([patch], fields, 'snapshot');
    expect(result.written).toBe(0);
    expect(result.failed[0]?.error).toContain('reserved');
    expect(data).toEqual({});
    expect(history.nextLabel).toBeNull();
  });
  it('refuses to write when current properties cannot be verified', async () => {
    const { writer, host, processFrontMatter } = baselineHarness();
    host.catalog = () => null;
    expect((await writer.apply([patch], fields, 'snapshot')).cancelled).toBe(true);
    expect(processFrontMatter).not.toHaveBeenCalled();
  });
});

describe('new vault files', () => {
  function vaultHarness() {
    const names = new Set<string>();
    const create = async (path: string) => {
      if (names.has(path)) throw Error('already exists');
      names.add(path);
      return { path };
    };
    const vault = { configDir: '.obsidian', getFolderByPath: () => null, createFolder: vi.fn(),
      getAbstractFileByPath: (path: string) => names.has(path) ? new TFile() : null,
      create, createBinary: create };
    return { app: { vault } as unknown as App, names, vault };
  }
  it('keeps both reports and creates no folder in the root', async () => {
    const { app, names, vault } = vaultHarness();
    names.add('TaskNotes Gantt Planner report.md');
    const file = await saveTextExport(app, 'TaskNotes Gantt Planner report.md', 'new');
    expect(file?.path).toBe('TaskNotes Gantt Planner report (2).md');
    expect(vault.createFolder).not.toHaveBeenCalled();
  });
  it('handles simultaneous binary exports without overwriting', async () => {
    const { app, names } = vaultHarness();
    await Promise.all([1, 2].map(() => saveBinaryExport(app, 'Chart.png', new ArrayBuffer(2))));
    expect([...names]).toEqual(['Chart.png', 'Chart (2).png']);
  });
  it.each(['../notes/a.md', 'a/../b.md', '.obsidian/snippets/a.md', 'C:/vault/a.md'])('rejects %s', async (path) => {
    const { app, names, vault } = vaultHarness();
    expect(await saveTextExport(app, path, 'no')).toBeNull();
    expect(names.size).toBe(0);
    expect(vault.createFolder).not.toHaveBeenCalled();
  });
});

describe('baseline undo', () => {
  it('replays a baseline only if the original properties still match', async () => {
    const { writer, data, history } = baselineHarness();
    await writer.apply([patch], fields, 'snapshot');
    await history.undo();
    data[fields.start] = 'changed elsewhere';
    expect((await history.redo()).failed).toHaveLength(1);
    expect(data[fields.start]).toBe('changed elsewhere');
    expect(history.nextRedoLabel).toBe('snapshot');
    delete data[fields.start];
    expect((await history.redo()).written).toBe(1);
    expect(data).toEqual({ [fields.start]: patch.start, [fields.end]: patch.end });
    expect(history.nextLabel).toBe('snapshot');
    expect(history.nextRedoLabel).toBeNull();
  });

  it('uses the original field names, retains blocked entries and skips failed writes', async () => {
    const { writer, host, data, history, processFrontMatter } = baselineHarness();
    const names = { ...fields };
    processFrontMatter.mockRejectedValueOnce(new Error('read only'));
    const result = await writer.apply([{ ...patch, path: 'b.md' }, patch], names, 'two tasks');
    expect(result.written).toBe(1);
    names.start = 'other';
    data.other = 'untouched';
    host.blockedReason = () => 'Disconnected';
    expect((await history.undo()).written).toBe(0);
    expect(history.nextLabel).toBe('two tasks');
    host.blockedReason = () => null;
    expect((await history.undo()).written).toBe(1);
    expect(data).toEqual({ other: 'untouched' });
    expect(processFrontMatter).toHaveBeenCalledTimes(3);
    expect(history.nextLabel).toBeNull();
  });
});
