import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, afterEach, vi } from 'vitest';
import type { BasesEntry } from 'obsidian';
import manifest from '../manifest.json';
import { readCalendarNote } from '../src/data/calendar-note';
import { tasksFromEntries } from '../src/data/adapter-bases';
import { matchesTaskMetadata } from '../src/data/identify';
import { DEFAULT_CALENDAR, minutesPerDay } from '../src/model/calendar';
import { calendarFrom, localCalendarFrom } from '../src/settings/defaults';
import { parseFrontmatter, readVault, splitNote } from '../scripts/cli/vault';
import { CATALOG } from './fixtures/tasks';
import { note, removeScratchVaults, scratchVault } from './fixtures/vault';

const sample = `---
tngantt: calendar
description: Workshop
pattern: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR,SA"
working_hours:
  - 08:00-13:00
  - 14:00-18:00
non_working:
  - date: 2027-01-01
    name: New Year
  - 2027-05-03
tags: [task]
custom: keep
---
Original body
`;
const parsed = parseFrontmatter(splitNote(sample).frontmatter);
const name = 'TaskNotes/Tasks/Workshop.md';
const ident = CATALOG.identification;
const load = (fm: Record<string, unknown>) => readCalendarNote(name, ident, DEFAULT_CALENDAR, () => fm);
afterEach(removeScratchVaults);

function setup(source: string, file = name): string {
  const root = scratchVault({ 'Workshop.md': source, 'Task.md': note('Task', {}) });
  const settingsDir = path.join(root, '.obsidian/plugins', manifest.id);
  fs.mkdirSync(settingsDir);
  fs.writeFileSync(path.join(settingsDir, 'data.json'), JSON.stringify({
    calendarSource: 'note', calendarNote: file, holidays: ['2027-08-01']
  }));
  return root;
}

describe('a single calendar note', () => {
  it('uses the same working calendar on disk and in the metadata cache, with no edits', () => {
    const root = setup(sample);
    const data = readVault(root);
    const loaded = load(parsed);
    expect(loaded.description).toBe('Workshop');
    expect(calendarFrom(data.settings)).toEqual(loaded.calendar);
    expect(loaded.calendar.workdays).toEqual([false, true, true, true, true, true, true]);
    expect(minutesPerDay(loaded.calendar)).toBe(540);
    expect([...loaded.calendar.holidays]).toEqual(['2027-01-01', '2027-05-03']);
    expect(loaded.calendar.holidayNames?.get('2027-01-01')).toBe('New Year');
    expect(localCalendarFrom(data.settings).holidays).toEqual(new Set(['2027-08-01']));
    expect(data.tasks.map(t => t.path)).toEqual(['TaskNotes/Tasks/Task.md']);
    expect(fs.readFileSync(path.join(root, name), 'utf8')).toBe(sample);
    expect(JSON.stringify(data.settings)).not.toContain('New Year');
  });

  it('inherits only missing weekdays and hours, never inferring a schedule from prose', () => {
    const data = readVault(setup('---\ntngantt: calendar\ndescription: Every Saturday\n---'));
    const cal = calendarFrom(data.settings);
    expect(cal.workdays).toEqual(DEFAULT_CALENDAR.workdays);
    expect(cal.holidays.size).toBe(0);
    expect(minutesPerDay(cal)).toBe(480);
    expect(load({ ...parsed, pattern: 'BYDAY=SU;FREQ=WEEKLY' }).calendar.workdays)
      .toEqual([true, false, false, false, false, false, false]);
  });

  it('never includes a calendar in vault tasks or Bases results', () => {
    expect(matchesTaskMetadata(parsed, ['task'], ident)).toBe(false);
    const entries = ['Selected.md', name].map(path => ({ file: { path } })) as BasesEntry[];
    expect(tasksFromEntries(entries, {
      calendars: { isCalendar: p => p === 'Selected.md', resolve: () => undefined }, catalog: CATALOG, resolveLink: () => null,
      getFrontmatter: p => p === name ? parsed : {}, getChecklist: () => undefined
    })).toEqual([]);
  });

  it.each(['../work.md', '/home/work.md', '.config/work.md', 'a//b.md', 'C:\\work.md',
    'work', 'archive/work.md', 'a/templates/name.md', ''])('rejects %s before lookup', p => {
    const read = vi.fn(() => parsed);
    expect(() => readCalendarNote(p, ident, DEFAULT_CALENDAR, read)).toThrow();
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    ['tngantt', 'task'], ['pattern', 'FREQ=MONTHLY;BYDAY=WE'], ['pattern', 'FREQ=WEEKLY;BYDAY=MO,MO'],
    ['pattern', 'FREQ=WEEKLY;BYDAY=TU;COUNT=9'], ['pattern', 'MO,TU'],
    ['pattern', 'FREQ=WEEKLY;BYDAY=XX'], ['working_hours', []], ['working_hours', '09:00-17:00'],
    ['non_working', ['2027-02-29']], ['non_working', 12], ['non_working', [{ name: 'Unknown' }]]
  ])('reports invalid %s with the exact path and field', (field, value) => {
    const key = String(field);
    expect(() => load({ ...parsed, [key]: value })).toThrow(name + ' (' + key + ')');
  });

  it('refuses an unavailable or malformed source before an agent plan', () => {
    expect(() => readVault(setup(sample, 'Unknown.md'))).toThrow('Unknown.md');
    expect(() => readVault(setup(sample.replace('    name:', '  name:')))).toThrow('Workshop.md');
    const root = setup(sample, 'Linked.md');
    fs.symlinkSync(path.join(root, name), path.join(root, 'Linked.md'));
    expect(() => readVault(root)).toThrow('Linked.md');
  });
});
