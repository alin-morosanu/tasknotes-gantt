import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyScope, evaluateProposal, scheduleFor, snapshotFor } from '../scripts/cli/session';
import { readVault } from '../scripts/cli/vault';
import { parseTaskDate } from '../src/model/dates';
import { removeScratchVaults, scratchVault } from './fixtures/vault';

/** The example that the user guide walks through. These are the results it promises. */
const EXAMPLE = 'docs/examples/two-teams';
const files = Object.fromEntries((fs.readdirSync(EXAMPLE, { recursive: true }) as string[])
  .filter(file => fs.statSync(path.join(EXAMPLE, file)).isFile())
  .map(file => [file, fs.readFileSync(path.join(EXAMPLE, file), 'utf8')]));
const settings = {
  taskCalendars: true, calendarField: 'calendar', workingDayScheduling: true,
  projectCalendars: { 'Projects/Studio work.md': 'Calendars/Studio.md', 'Projects/Workshop work.md': 'Calendars/Workshop.md' }
};
const make = (over: Record<string, unknown> = {}) => scratchVault({}, files, { ...settings, ...over });
const edit = (root: string, file: string, change: (text: string) => string) => {
  const before = fs.readFileSync(path.join(root, file), 'utf8');
  expect(change(before)).not.toBe(before);
  fs.writeFileSync(path.join(root, file), change(before));
};
const NOON = new Date(2027, 0, 4, 12).getTime();
const look = (root: string) => { const vault = readVault(root); const scope = applyScope(vault, {}); return snapshotFor(vault, scope, scope.tasks, NOON); };
const days = (root: string) => Object.fromEntries(look(root).tasks.map(task => [task.title, [task.calendar?.name, task.start.date, task.end.date]]));
/** The dates a generated plan would write, for the tasks it would move. */
const replan = (root: string) => {
  const vault = readVault(root); const scope = applyScope(vault, {});
  const { report } = evaluateProposal(vault, scope, scheduleFor(vault, scope, { start: parseTaskDate('2026-12-31'), deadline: null, level: false }).proposal);
  expect(report.errors).toEqual([]);
  return Object.fromEntries(report.changes.map(change => [change.title, change.fields.find(field => field.field === 'start')!.after]));
};
const link = (to: string) => (text: string) => text.replace('tags:\n', `calendar: "[[Calendars/${to}]]"\ntags:\n`);
afterEach(removeScratchVaults);

describe('the two-team example', () => {
  it('hands over on Saturday, except for the task that follows the studio', () => {
    const root = make();
    expect(days(root)).toEqual({
      Design: ['Studio', '2026-12-31', '2026-12-31'],
      Build: ['Workshop', '2027-01-02', '2027-01-02'],
      Delivery: ['Studio', '2027-01-04', '2027-01-04'],
      Review: ['Studio', '2027-01-04', '2027-01-04'],
      Brief: ['Studio', '2027-01-05', '2027-01-05'],
      Repairs: ['Workshop', '2027-01-05', '2027-01-05']
    });
    expect(look(root).problems.conflicts).toEqual([]);
    expect(replan(root)).toEqual({});
  });

  it('moves the whole chain when Build follows the studio, and only in a new plan', () => {
    const root = make();
    edit(root, 'TaskNotes/Tasks/Build.md', link('Studio'));
    expect(days(root)['Build']).toEqual(['Studio', '2027-01-02', '2027-01-02']);
    expect(look(root).resources.find(r => r.name === 'Casey')!.unallocatedHours).toBe(8);
    expect(replan(root)).toEqual({ Build: '2027-01-04', Review: '2027-01-05', Brief: '2027-01-06' });
    edit(root, 'TaskNotes/Tasks/Build.md', text => text.replace('calendar: "[[Calendars/Studio]]"\n', ''));
    expect(replan(root)).toEqual({});
  });

  it('adds up both teams for one person, and drops only the closed team', () => {
    const root = make();
    const avery = () => look(root).resources.find(r => r.name === 'Avery')!;
    expect(avery().overloads).toEqual([expect.objectContaining({ date: '2027-01-05', hours: 10, capacityHours: 8 })]);
    edit(root, 'Calendars/Studio.md', text => text.replace('non_working:\n', 'non_working:\n  - date: "2027-01-05"\n    name: Training\n'));
    expect([avery().totalHours, avery().overloads, avery().unallocatedHours]).toEqual([5, [], 5]);
  });

  it('asks for a choice when two projects disagree', () => {
    const root = make();
    edit(root, 'TaskNotes/Tasks/Build.md', text => text.replace('projects:\n', 'projects:\n  - "[[Projects/Studio work]]"\n'));
    expect(look(root).tasks.find(task => task.title === 'Build')!.calendar!.problem).toContain('Studio work');
  });

  it('returns to one calendar for the vault', () => {
    const snapshot = look(make({ taskCalendars: false }));
    expect(snapshot.calendars).toBeUndefined();
    expect(snapshot.tasks.every(task => !('calendar' in task))).toBe(true);
    // The local settings have no holidays, so a new plan would use Friday 1 January.
    expect(replan(make({ taskCalendars: false }))['Build']).toBe('2027-01-01');
  });
});
