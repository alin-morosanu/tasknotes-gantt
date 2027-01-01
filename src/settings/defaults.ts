import { normalizeCalendar, settleHours, validIntervals, type WorkInterval, type WorkingCalendar } from '../model/calendar';
import { WEEK } from '../model/calendar-input';
import type { GroupBy, SortKey } from '../render/layout';
import { ZOOM_LEVELS, type ZoomLevel } from '../render/timescale';
import { DEFAULT_PROGRESS_ORDER, PROGRESS_SOURCES, type ProgressSource } from '../model/progress';
import { EMPTY_FILTER, type FilterState } from '../model/filter';

/** A resolved calendar follows per-view copies but never gets serialized to data.json. */
export const NOTE_CALENDAR = Symbol('noteCalendar');

export interface GanttSettings {
  calendarSource: 'local' | 'note';
  calendarNote: string;
  [NOTE_CALENDAR]?: WorkingCalendar;
  /** Let projects and tasks follow their own calendar notes. */
  taskCalendars: boolean;
  /** Calendar note for each project, keyed by project path. */
  projectCalendars: Record<string, string>;
  /** Task property that links one calendar. Empty turns task overrides off. */
  calendarField: string;
  /** Weekly working pattern, indexed from Sunday. */
  workdays: boolean[];
  dayStartMinutes: number;
  dayEndMinutes: number;
  /** Empty preserves the legacy single working window. */
  workingHours: WorkInterval[];
  /** Weekdays with hours of their own, keyed as `MO` to `SU`. Every other day uses the ones above. */
  hoursByDay: Record<string, WorkInterval[]>;
  /** Non-working dates as `YYYY-MM-DD`. */
  holidays: string[];
  holidayNames: Record<string, string>;
  workingDayScheduling: boolean;
  snapToWorkingDays: boolean;
  hourStepMinutes: 15 | 30 | 60;

  /** Whether an all-day due date means end of that day. */
  dueDateInclusive: boolean;
  /** Span for a task with dates but no estimate, in working minutes. */
  defaultDurationMinutes: number;

  groupBy: GroupBy;
  sortKey: SortKey;
  zoom: ZoomLevel;
  rowHeight: number;
  /** Width of the task-name grid beside the chart, in pixels. */
  gridWidth: number;
  /** Draw the connector lines between dependent tasks. */
  showDependencies: boolean;
  /**
   * Draw the arrowhead at the end of each connector.
   *
   * Separate from the lines: the heads carry the direction, but at density they add a
   * lot of ink, and some people would rather read the routing alone.
   */
  showArrowheads: boolean;
  /** Outline the chain that determines the project end date. */
  showCriticalPath: boolean;
  /** Badge tasks whose dates contradict a dependency. */
  showViolations: boolean;
  /** Also push dependents when a bar is dragged. */
  cascadeDependents: boolean;
  showCompleted: boolean;
  showArchived: boolean;

  /** Frontmatter property used as the resource axis: who or what owes the work. */
  resourceField: string;
  /** Working minutes a resource can absorb per day, before overrides. */
  defaultCapacityMinutesPerDay: number;
  /** Per-resource capacity, in working minutes per day, keyed by resource name. */
  capacityOverrides: Record<string, number>;
  /** Show a daily load histogram beneath each group. */
  showCapacity: boolean;

  /** Draw a thin baseline bar under each task and a variance column. */
  showBaseline: boolean;
  /** Frontmatter property holding the baselined start. */
  baselineStartField: string;
  /** Frontmatter property holding the baselined end. */
  baselineEndField: string;
  /** Order in which progress sources are consulted. */
  progressOrder: ProgressSource[];

  /** Which tasks the chart shows. Persisted so a view survives a reload. */
  filter: FilterState;
  /** Group rows switched off by their checkbox, by group id. */
  hiddenGroups: string[];

  /** Vault folder exports are written to. Empty means the vault root. */
  exportFolder: string;

  /** Blocks every write path when true. */
  safeMode: boolean;
  showChangelogOnUpdate: boolean;
  /** Operations touching more than this many tasks require confirmation. */
  confirmThreshold: number;
}

export const DEFAULT_SETTINGS: GanttSettings = {
  calendarSource: 'local',
  calendarNote: '',
  taskCalendars: false,
  projectCalendars: {},
  calendarField: '',
  workdays: [false, true, true, true, true, true, false],
  dayStartMinutes: 9 * 60,
  dayEndMinutes: 17 * 60,
  workingHours: [],
  hoursByDay: {},
  holidays: [],
  holidayNames: {},
  workingDayScheduling: false,
  snapToWorkingDays: false,
  hourStepMinutes: 15,

  dueDateInclusive: true,
  defaultDurationMinutes: 480,

  groupBy: 'project',
  sortKey: 'start',
  zoom: 'week',
  rowHeight: 28,
  gridWidth: 320,
  showDependencies: true,
  showArrowheads: true,
  showCriticalPath: false,
  showViolations: true,
  cascadeDependents: false,
  showCompleted: true,
  showArchived: false,

  resourceField: 'assignee',
  defaultCapacityMinutesPerDay: 480,
  capacityOverrides: {},
  showCapacity: false,

  showBaseline: true,
  baselineStartField: 'ganttBaselineStart',
  baselineEndField: 'ganttBaselineEnd',
  progressOrder: [...DEFAULT_PROGRESS_ORDER],

  filter: { text: '', facets: {} },
  hiddenGroups: [],

  exportFolder: '',

  safeMode: false,
  showChangelogOnUpdate: true,
  confirmThreshold: 10
};

/** Merge stored settings over the defaults, dropping anything malformed. */
export function mergeSettings(stored: unknown): GanttSettings {
  if (typeof stored !== 'object' || stored === null) return { ...DEFAULT_SETTINGS };
  const s = stored as Partial<GanttSettings>;
  const merged: GanttSettings = { ...DEFAULT_SETTINGS };

  function restore<K extends keyof GanttSettings>(key: K): void {
    const value = s[key];
    if (value !== undefined && value !== null && typeof value === typeof DEFAULT_SETTINGS[key]) {
      merged[key] = value;
    }
  }
  for (const key of Object.keys(DEFAULT_SETTINGS) as (keyof GanttSettings)[]) restore(key);

  if (merged.calendarSource !== 'note') merged.calendarSource = 'local';
  merged.projectCalendars = Object.fromEntries(Object.entries(merged.projectCalendars)
    .filter(([project, note]) => project && typeof note === 'string' && note.trim()));
  merged.calendarField = merged.calendarField.trim();
  // A seven-day pattern is assumed everywhere; a truncated array would silently make
  // some weekdays non-working.
  if (!Array.isArray(merged.workdays) || merged.workdays.length !== 7 ||
    merged.workdays.some(v => typeof v !== 'boolean') || !merged.workdays.some(Boolean)) {
    merged.workdays = [...DEFAULT_SETTINGS.workdays];
  }
  if (Array.isArray(merged.workingHours) && validIntervals(merged.workingHours)) {
    applyWorkingHours(merged, merged.workingHours);
  } else {
    merged.workingHours = [];
    if (!validIntervals([{ start: merged.dayStartMinutes, end: merged.dayEndMinutes }])) {
      merged.dayStartMinutes = DEFAULT_SETTINGS.dayStartMinutes;
      merged.dayEndMinutes = DEFAULT_SETTINGS.dayEndMinutes;
    }
  }
  merged.hoursByDay = Object.fromEntries(Object.entries(merged.hoursByDay)
    .filter(([day, hours]) => WEEK.includes(day) && Array.isArray(hours) && validIntervals(hours)));
  merged.holidays = Array.isArray(merged.holidays) ? merged.holidays.filter(d => typeof d === 'string') : [];
  merged.holidayNames = Object.fromEntries(Object.entries(merged.holidayNames)
    .filter(([date, name]) => merged.holidays.includes(date) && typeof name === 'string'));
  if (![15, 30, 60].includes(merged.hourStepMinutes)) merged.hourStepMinutes = DEFAULT_SETTINGS.hourStepMinutes;
  if (!ZOOM_LEVELS.includes(merged.zoom)) merged.zoom = DEFAULT_SETTINGS.zoom;
  if (!Array.isArray(merged.hiddenGroups)) merged.hiddenGroups = [];
  // A malformed stored filter would silently hide every task with no way to tell why.
  if (
    typeof merged.filter !== 'object' ||
    merged.filter === null ||
    typeof merged.filter.text !== 'string' ||
    typeof merged.filter.facets !== 'object' ||
    merged.filter.facets === null
  ) {
    merged.filter = { ...EMPTY_FILTER, facets: {} };
  }
  // A truncated or misspelt order would silently disable progress sources.
  if (
    !Array.isArray(merged.progressOrder) ||
    merged.progressOrder.some((v) => !PROGRESS_SOURCES.includes(v))
  ) {
    merged.progressOrder = [...DEFAULT_PROGRESS_ORDER];
  }
  if (typeof merged.capacityOverrides !== 'object' || merged.capacityOverrides === null) {
    merged.capacityOverrides = {};
  }
  if (merged.rowHeight < 16 || merged.rowHeight > 80) merged.rowHeight = DEFAULT_SETTINGS.rowHeight;

  migrateNulSentinels(merged);

  // `assigneeField` before the axis was understood to be any property, not just a
  // person. Without this, everyone's configured resource silently reverts to the
  // default and their load chart quietly measures nothing.
  const legacy = (s as Record<string, unknown>)['assigneeField'];
  if (typeof legacy === 'string' && legacy.trim() !== '' && s.resourceField === undefined) {
    merged.resourceField = legacy;
  }

  return merged;
}

/**
 * Rewrite the old NUL-byte sentinels in stored selections.
 *
 * `NO_VALUE` and the ungrouped-group key were once a literal `\0` prefix, and both end
 * up on disk: facet selections in `filter.facets`, and the catch-all group id in
 * `hiddenGroups`. Without this, upgrading silently orphans a saved "No project" filter
 * or a group the user had switched off — it would simply stop matching, with nothing
 * to explain why.
 */
function migrateNulSentinels(settings: GanttSettings): void {
  // Written as an escape, never as a literal: a raw NUL in the source is what made
  // `filter.ts` and `layout.ts` read as binary to every search tool in the first place.
  const fix = (value: string) =>
    typeof value === 'string' ? value.replaceAll('\u0000', ' ') : value;

  settings.hiddenGroups = settings.hiddenGroups.map(fix);
  for (const [id, values] of Object.entries(settings.filter.facets)) {
    if (Array.isArray(values)) settings.filter.facets[id] = values.map(fix);
  }
}

export function applyWorkingHours(settings: GanttSettings, intervals: WorkInterval[]): void {
  if (!validIntervals(intervals)) throw new Error('Check the working intervals.');
  settings.workingHours = intervals;
  settings.dayStartMinutes = intervals[0]!.start;
  settings.dayEndMinutes = intervals[intervals.length - 1]!.end;
}

export function calendarFrom(settings: GanttSettings): WorkingCalendar {
  return settings.calendarSource === 'note' && settings[NOTE_CALENDAR]
    ? settings[NOTE_CALENDAR] : localCalendarFrom(settings);
}

export function localCalendarFrom(settings: GanttSettings): WorkingCalendar {
  return settleHours(normalizeCalendar({
    workdays: settings.workdays,
    dayStartMinutes: settings.dayStartMinutes,
    dayEndMinutes: settings.dayEndMinutes,
    intervals: settings.workingHours.length ? settings.workingHours : undefined,
    ...(Object.keys(settings.hoursByDay).length ? { hoursByDay: WEEK.map(day => settings.hoursByDay[day]) } : {}),
    holidays: new Set(settings.holidays),
    holidayNames: new Map(Object.entries(settings.holidayNames))
  }));
}
