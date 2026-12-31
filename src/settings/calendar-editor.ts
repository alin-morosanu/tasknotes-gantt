import { ButtonComponent, DropdownComponent, TextComponent, type Setting } from 'obsidian';
import { clockLabel, parseHolidays, parseWorkingHours } from '../model/calendar-input';
import { minutesPerDay, shifts, type WorkingCalendar } from '../model/calendar';
import { formatTime } from '../render/daily-time';
import type { CalendarNote } from '../data/calendar-note';
import { applyWorkingHours, localCalendarFrom, type GanttSettings } from './defaults';

type Pair = [string, string];

export function weekSummary(calendar: WorkingCalendar): string {
  const days = calendar.workdays.filter(Boolean).length;
  const minutes = minutesPerDay(calendar);
  return `${days} working ${days === 1 ? 'day' : 'days'} · ${formatTime(minutes)} per day · ${formatTime(days * minutes)} per week`;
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
      message.setText([preview?.description, weekSummary(calendar),
        `${calendar.holidays.size} holidays`].filter(Boolean).join(' · '));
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

/** Keep partially typed times and dates out of the live chart until the user applies them. */
export function editCalendarRows(
  setting: Setting, kind: 'hours' | 'holidays', settings: GanttSettings, save: () => Promise<void>
): void {
  const hours = kind === 'hours';
  const local = localCalendarFrom(settings);
  const rows: Pair[] = hours
    ? shifts(local).map(span => [clockLabel(span.start), clockLabel(span.end)])
    : settings.holidays.map(date => [date, settings.holidayNames[date] ?? '']);
  const labels = hours ? ['Start time', 'End time'] : ['Holiday date', 'Holiday name'];
  const hints = hours ? ['08:00', '13:00'] : ['YYYY-MM-DD', 'Name (optional)'];
  const noun = hours ? 'interval' : 'holiday';
  const root = setting.controlEl.createDiv({ cls: 'tng-calendar-editor' });
  const list = root.createDiv();
  const message = root.createDiv({ cls: 'tng-calendar-message', attr: { role: 'status' } });
  const actions = root.createDiv({ cls: 'tng-calendar-actions' });
  const add = new ButtonComponent(actions).setButtonText(hours ? 'Add interval' : 'Add holiday');
  const apply = new ButtonComponent(actions).setButtonText('Apply').setCta().setDisabled(true);

  function validate(): (() => void) | null {
    try {
      let commit: () => void;
      if (hours) {
        const intervals = parseWorkingHours(rows.map(([start, end]) => start + '-' + end));
        commit = () => applyWorkingHours(settings, intervals);
        message.setText(`${formatTime(minutesPerDay({ ...local, intervals }))} per working day`);
      } else {
        const holidays = parseHolidays(rows.map(([date, name]) => ({ date: date.trim(), name })));
        commit = () => Object.assign(settings, holidays);
        message.setText(rows.length ? `${rows.length} ${rows.length === 1 ? 'holiday' : 'holidays'}` : 'No holidays');
      }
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
        const input = new TextComponent(row).setValue(pair[col]).setPlaceholder(hints[col]!)
          .onChange(value => {
            pair[col] = value;
            validate();
          });
        input.inputEl.setAttribute('aria-label', `${labels[col]} ${i + 1}`);
      }
      new ButtonComponent(row).setIcon('x').setTooltip(`Remove ${noun} ${i + 1}`)
        .setDisabled(hours && rows.length === 1).onClick(() => {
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
