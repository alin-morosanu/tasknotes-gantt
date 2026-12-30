import { describe, expect, it } from 'vitest';
import { checkedDependencies } from '../src/bridge/dependencies';
import { dependencyLink, editedGap, gapInput, sameEdge } from '../src/model/dependencies';
import { buildEdges } from '../src/model/graph';
import { makeTask } from './fixtures/build';
import { REL_TYPES, type RawDependency } from '../src/types';

const path = 'Project/Delivery.md';
const first: RawDependency = { uid: 'Supplier', reltype: 'FINISHTOSTART' };
const second: RawDependency = { uid: 'Work/B.md', reltype: 'STARTTOSTART', gap: 'P2D' };
const task = { path, blockedBy: [first, second] };

describe('matching the saved note to TaskNotes', () => {
  it('matches both supported YAML shapes in a remapped field, including a hidden neighbour', () => {
    const note = { waitsFor: ['[[Supplier]]', { ...second, uid: '[[Work/B.md]]' }] };
    expect(checkedDependencies(path, task, note, 'waitsFor')).toEqual(task.blockedBy);
    expect(() => checkedDependencies(path, task, note, 'blockedBy')).toThrow();
    expect(checkedDependencies(path, { path }, {}, 'waitsFor')).toEqual([]);
  });

  it.each(['  [[Supplier|Important]]  ', '[Important supplier](Supplier)',
    { ...first, uid: '[Important supplier](Supplier)' }
  ])('does not silently drop an authored label on a hidden dependency %#', entry => {
    expect(() => checkedDependencies(path, task, { blockedBy: [entry, second] }, 'blockedBy')).toThrow();
  });

  it('allows Markdown links with the ordinary filename as their label', () => {
    const note = { blockedBy: ['[Supplier](Supplier)', { ...second, uid: '[B](Work/B.md)' }] };
    expect(checkedDependencies(path, task, note, 'blockedBy')).toEqual(task.blockedBy);
  });

  it.each([null, { path: 'moved.md' }, { path }, { path, blockedBy: [first] },
    { path, blockedBy: [first, { ...second, gap: 'PT48H' }] }
  ])('blocks missing or outdated TaskNotes data %#', current => {
    expect(() => checkedDependencies(path, current, task, 'blockedBy')).toThrow();
  });

  it.each([null, { ...first, reltype: 'BAD' }, { ...first, custom: true },
    { ...first, gap: 12 }, '[[Supplier|alias]]', { id: 'Supplier' }
  ])('refuses to discard unrecognised values on a neighbouring entry %#', entry => {
    expect(() => checkedDependencies(path, task, { blockedBy: [entry, second] }, 'blockedBy')).toThrow();
  });

  it.each(REL_TYPES)('round-trips %s by authored UID and resolved endpoint', reltype => {
    const source = makeTask({ path: second.uid });
    const dep = { ...second, path: source.path, reltype };
    const target = makeTask({ path, dependencies: [dep] });
    const tasks = [source, target];
    const edge = buildEdges(tasks).edges[0];
    if (!edge) throw new Error('Missing edge');
    expect(dependencyLink(edge, tasks)).toEqual({
      successor: path, predecessor: source.path, dependency: { ...second, reltype }
    });
    expect(sameEdge(edge, { ...edge })).toBe(true);
    expect(sameEdge(edge, { ...edge, gap: 'PT48H' })).toBe(false);
    expect(dependencyLink({ ...edge, from: 'renamed.md' }, tasks)).toBeNull();
    expect(dependencyLink({ ...edge, gap: 'PT48H' }, tasks)).toBeNull();
    target.dependencies.push({ ...dep });
    expect(buildEdges(tasks).edges).toHaveLength(1);
    expect(dependencyLink(edge, tasks)).toBeNull();
  });
});

describe('lead and lag editing', () => {
  it('keeps an untouched ISO duration and allows clearing it', () => {
    expect(editedGap(gapInput('P2D'), 'P2D')).toBe('P2D');
    expect(editedGap('48h', 'P2D')).toBe('P2D');
    expect(editedGap('', 'P2D')).toBeUndefined();
    expect(editedGap('0', 'PT30M')).toBeUndefined();
    expect(editedGap('')).toBeUndefined();
  });

  it('accepts signed hours and minutes', () => {
    expect(editedGap('+2h')).toBe('PT2H');
    expect(editedGap(' -30 m ')).toBe('-PT30M');
    expect(editedGap('1.5h')).toBe('PT1H30M');
    expect(editedGap('90')).toBe('PT1H30M');
    expect(editedGap('2.05h')).toBe('PT2H3M');
    expect(editedGap('-2.05000h')).toBe('-PT2H3M');
    expect(editedGap('+2.05 H', 'PT123M')).toBe('PT123M');
    expect(editedGap('123.000m')).toBe('PT2H3M');
  });

  it.each(['h', 'P2D', '--1', '2 days', '3.4m', 'Infinity', '1e99', '1.001h', '2.04h', '1.00000000000000001m'])(
    'rejects an invalid or fractional-minute offset %s', text => expect(() => editedGap(text)).toThrow());
});
