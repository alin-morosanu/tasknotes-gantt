import type { TaskCalendar, WorkingCalendar } from '../../src/model/calendar';

/** Fictional teams. Week starts on Sunday, as `Date.getDay()` does. */
const team = (name: string, days: string, start: number, end: number, holidays: Record<string, string>): TaskCalendar => {
  const calendar: WorkingCalendar = {
    workdays: [...days].map(day => day !== '-'), dayStartMinutes: start * 60, dayEndMinutes: end * 60,
    holidays: new Set(Object.keys(holidays)), holidayNames: new Map(Object.entries(holidays))
  };
  return { calendar, name, note: `Calendars/${name}.md`, source: 'project', projects: [`Projects/${name} work.md`] };
};
const newYear = { '2027-01-01': 'New Year' };

export const studio = team('Studio', '-MTWTF-', 9, 17, { ...newYear, '2027-01-06': 'Studio party' });
export const shop = team('Workshop', '-MTWTFS', 9, 17, newYear);
export const evenings = team('Evenings', '-MTWT--', 18, 21, {});
