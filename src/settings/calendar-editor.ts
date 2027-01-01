import { ButtonComponent, DropdownComponent, TextComponent, type Setting } from 'obsidian';
import { clockLabel, DAY_NAMES, parseHolidays, parseWorkingHours, WEEK } from '../model/calendar-input';
import { dayLengthsVary, minutesPerDay, shifts, weekMinutes, type WorkInterval, type WorkingCalendar } from '../model/calendar';
import { formatTime } from '../render/daily-time';
import type { CalendarNote } from '../data/calendar-note';
import { basename } from '../data/normalize';
import { applyWorkingHours, localCalendarFrom, type GanttSettings } from './defaults';

type Pair = [string, string];

export function weekSummary(calendar: WorkingCalendar): string {
  const days = calendar.workdays.filter(Boolean).length;
  const each = dayLengthsVary(calendar) ? 'hours vary by day' : `${formatTime(minutesPerDay(calendar))} per day`;
  return `${days} working ${days === 1 ? 'day' : 'days'} · ${each} · ${formatTime(weekMinutes(calendar))} per week`;
}

/** Both the source and path stay drafts until a valid choice is explicitly applied. */
export function editCalendarSource(
  setting: Setting, settings: GanttSettings, read: (path: string) => CalendarNote, save: () => Promise<void>
): void {
  const root = setting.controlEl.createDiv({ cls: 'tng-calendar-editor tng-calendar-source' });
  const row = root.createDiv({ cls: 'tng-calendar-row' });
  const source = new DropdownComponent(row).addOptions({ local: 'Local settings', note: 'Calendar note' })
    .setValue(settings.calendarSource);
  source.selectEl.setAttribute('aria-label', 'Calendar source');
  const path = new TextComponent(row).setValue(settings.calendarNote).setPlaceholder('Calendars/Team.md');
  path.inputEl.setAttribute('aria-label', 'Calendar note path');
  const message = root.createDiv({ cls: 'tng-calendar-message', attr: { role: 'status' } });
  const apply = new ButtonComponent(root.createDiv({ cls: 'tng-calendar-actions' })).setButtonText('Apply').setCta();

  function validate(): boolean {
    const note = source.getValue() === 'note';
    path.inputEl.toggle(note);
    try {
      const preview = note ? read(path.getValue().trim()) : undefined;
      const calendar = preview?.calendar ?? localCalendarFrom(settings);
      message.setText(calendarSummary({ description: preview?.description, calendar }));
      message.removeClass('mod-warning');
      apply.setDisabled(settings.calendarSource === source.getValue() &&
        (!note || path.getValue().trim() === settings.calendarNote));
      return true;
    } catch (error) {
      message.setText(error instanceof Error ? error.message : String(error));
      message.addClass('mod-warning');
      apply.setDisabled(true);
      return false;
    }
  }
  source.onChange(() => { validate(); });
  path.onChange(() => { validate(); });
  apply.onClick(async () => {
    if (!validate()) return;
    settings.calendarSource = source.getValue() === 'note' ? 'note' : 'local';
    if (settings.calendarSource === 'note') settings.calendarNote = path.getValue().trim();
    apply.setDisabled(true);
    await save();
  });
  validate();
}

export function calendarSummary(note: CalendarNote): string {
  const closed = note.calendar.holidays.size;
  return [note.description, weekSummary(note.calendar), `${closed} ${closed === 1 ? 'holiday' : 'holidays'}`, note.notice]
    .filter(Boolean).join(' · ');
}

/** Rows of days and hours, such as `SA` and `06:00-09:00, 15:00-19:00`. `Sat` works too. */
export function parseDayHours(rows: readonly Pair[]): Record<string, WorkInterval[]> {
  const found: Record<string, WorkInterval[]> = {};
  for (const [i, [daysText, hoursText]] of rows.entries()) {
    const fail = (reason: string) => new Error(`Row ${i + 1}${reason}`);
    const days = daysText.toUpperCase().split(',').map(text => text.trim())
      .map(text => DAY_NAMES.findIndex(name => text.length > 1 && name.toUpperCase().startsWith(text)));
    if (days.includes(-1)) throw fail(' needs days such as SA or TH, FR. Use MO, TU, WE, TH, FR, SA and SU.');
    let hours: WorkInterval[];
    try {
      hours = parseWorkingHours(hoursText.split(','));
    } catch (error) {
      throw fail(`: ${error instanceof Error ? error.message : String(error)}`);
    }
    for (const day of days) {
      const code = WEEK[day]!;
      if (found[code]) throw fail(`: ${DAY_NAMES[day]} already has hours.`);
      found[code] = hours;
    }
  }
  return found;
}

/** Say when hours have no effect yet, because their day is switched off. */
export function dayHoursSummary(hoursByDay: Record<string, WorkInterval[]>, workdays: readonly boolean[]): string {
  const count = Object.keys(hoursByDay).length;
  if (!count) return 'Every working day uses the hours above';
  const off = DAY_NAMES.filter((_, day) => hoursByDay[WEEK[day]!] && !workdays[day]);
  return `${count} ${count === 1 ? 'day has its' : 'days have their'} own hours` +
    (off.length ? `. Not used while off under Working days: ${off.join(', ')}` : '');
}

/** Days with the same hours share a row, in the order of the week from Monday. */
function dayHourRows(settings: GanttSettings): Pair[] {
  const rows = new Map<string, string[]>();
  for (const day of [...WEEK.slice(1), WEEK[0]!]) {
    const hours = settings.hoursByDay[day]?.map(span => clockLabel(span.start) + '-' + clockLabel(span.end)).join(', ');
    if (hours) rows.set(hours, [...rows.get(hours) ?? [], day]);
  }
  return [...rows].map(([hours, days]) => [days.join(', '), hours]);
}

/** Check every pair before any of them is saved. Both paths must already exist. */
export function parseProjectCalendars(
  rows: readonly Pair[], exists: (path: string) => boolean, read: (path: string) => CalendarNote
): { assigned: Record<string, string>; summary: string } {
  const assigned: Record<string, string> = {};
  const lines = rows.map(([projectText, noteText], i) => {
    const project = projectText.trim();
    const note = noteText.trim();
    if (!project || !note) throw new Error(`Row ${i + 1} needs a project note and a calendar note.`);
    if (!exists(project)) throw new Error(`${project}: project note not found. Enter its full path, such as Projects/Website.md.`);
    if (assigned[project]) throw new Error(`${project} appears more than once.`);
    assigned[project] = note;
    return `${basename(project)} — ${calendarSummary(read(note))}`;
  });
  return { assigned, summary: lines.join('\n') || 'No project calendars' };
}

interface RowEditor {
  rows: Pair[];
  labels: Pair;
  hints: Pair;
  noun: string;
  /** Refuse to remove the last row. */
  required?: boolean;
  /** Validate the draft. Returns what to show, and how to keep it. */
  parse: () => { summary: string; commit: () => void };
}

/** Keep partially typed times and dates out of the live chart until the user applies them. */
export function editCalendarRows(
  setting: Setting, kind: 'hours' | 'day-hours' | 'holidays', settings: GanttSettings, save: () => Promise<void>
): void {
  if (kind === 'hours') {
    const local = localCalendarFrom({ ...settings, hoursByDay: {} });
    const rows = shifts(local).map((span): Pair => [clockLabel(span.start), clockLabel(span.end)]);
    editRows(setting, {
      rows, labels: ['Start time', 'End time'], hints: ['08:00', '13:00'], noun: 'interval', required: true,
      parse: () => {
        const intervals = parseWorkingHours(rows.map(([start, end]) => start + '-' + end));
        return {
          summary: `${formatTime(minutesPerDay({ ...local, intervals }))} per working day`,
          commit: () => applyWorkingHours(settings, intervals)
        };
      }
    }, save);
    return;
  }
  if (kind === 'day-hours') {
    const rows = dayHourRows(settings);
    // Two shifts do not fit beside the description.
    setting.settingEl.addClass('tng-setting-stacked');
    editRows(setting, {
      rows, labels: ['Days', 'Hours'], hints: ['SA', '06:00-09:00, 15:00-19:00'], noun: 'day',
      parse: () => {
        const hoursByDay = parseDayHours(rows);
        return {
          summary: dayHoursSummary(hoursByDay, settings.workdays),
          commit: () => { settings.hoursByDay = hoursByDay; }
        };
      }
    }, save);
    return;
  }
  const rows = settings.holidays.map((date): Pair => [date, settings.holidayNames[date] ?? '']);
  editRows(setting, {
    rows, labels: ['Holiday date', 'Holiday name'], hints: ['YYYY-MM-DD', 'Name (optional)'], noun: 'holiday',
    parse: () => {
      const holidays = parseHolidays(rows.map(([date, name]) => ({ date: date.trim(), name })));
      return {
        summary: rows.length ? `${rows.length} ${rows.length === 1 ? 'holiday' : 'holidays'}` : 'No holidays',
        commit: () => Object.assign(settings, holidays)
      };
    }
  }, save);
}

export function editProjectCalendars(
  setting: Setting, settings: GanttSettings, exists: (path: string) => boolean,
  read: (path: string) => CalendarNote, save: () => Promise<void>
): void {
  const rows: Pair[] = Object.entries(settings.projectCalendars);
  // Two vault paths side by side need the whole width to stay readable.
  setting.settingEl.addClass('tng-setting-stacked');
  editRows(setting, {
    rows, labels: ['Project note path', 'Calendar note path'],
    hints: ['Projects/Website.md', 'Calendars/Team.md'], noun: 'project',
    parse: () => {
      const { assigned, summary } = parseProjectCalendars(rows, exists, read);
      return { summary, commit: () => { settings.projectCalendars = assigned; } };
    }
  }, save);
}

function editRows(setting: Setting, editor: RowEditor, save: () => Promise<void>): void {
  const { rows, labels, hints, noun } = editor;
  const root = setting.controlEl.createDiv({ cls: 'tng-calendar-editor' });
  const list = root.createDiv();
  const message = root.createDiv({ cls: 'tng-calendar-message', attr: { role: 'status' } });
  const actions = root.createDiv({ cls: 'tng-calendar-actions' });
  const add = new ButtonComponent(actions).setButtonText(`Add ${noun}`);
  const apply = new ButtonComponent(actions).setButtonText('Apply').setCta().setDisabled(true);

  function validate(): (() => void) | null {
    try {
      const { summary, commit } = editor.parse();
      message.setText(summary);
      message.removeClass('mod-warning');
      apply.setDisabled(false);
      return commit;
    } catch (error) {
      message.setText(error instanceof Error ? error.message : String(error));
      message.addClass('mod-warning');
      apply.setDisabled(true);
      return null;
    }
  }

  function render(): void {
    list.empty();
    rows.forEach((pair, i) => {
      const row = list.createDiv({ cls: 'tng-calendar-row' });
      for (const col of [0, 1] as const) {
        const input = new TextComponent(row).setValue(pair[col]).setPlaceholder(hints[col])
          .onChange(value => {
            pair[col] = value;
            validate();
          });
        input.inputEl.setAttribute('aria-label', `${labels[col]} ${i + 1}`);
      }
      new ButtonComponent(row).setIcon('x').setTooltip(`Remove ${noun} ${i + 1}`)
        .setDisabled(editor.required === true && rows.length === 1).onClick(() => {
          rows.splice(i, 1);
          render();
          validate();
        });
    });
  }
  add.onClick(() => {
    rows.push(['', '']);
    render();
    validate();
    list.lastElementChild?.querySelector('input')?.focus();
  });
  apply.onClick(async () => {
    const commit = validate();
    if (!commit) return;
    commit();
    apply.setDisabled(true);
    await save();
  });
  render();
  validate();
  apply.setDisabled(true);
}
