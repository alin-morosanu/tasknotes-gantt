import { dateText as date, type AgentSnapshot, type SnapshotCalendar, type SnapshotTask, type SnapshotTaskCalendar } from './snapshot';

/**
 * A snapshot rendered for reading.
 *
 * Ordered so that a truncated read still contains what matters: scope, then what is
 * wrong, then what is uncertain, then the critical chain, then the tasks. A model that
 * runs out of context halfway down has still seen the problems.
 *
 * Dates carry a marker rather than a word — `~` means the chart inferred it — because
 * the flag appears on nearly every row and spelling it out would double the table.
 */

export interface BriefOptions {
  /** Ids to expand with full detail beneath the table. */
  detail?: readonly string[];
  /** Omit the task table entirely, for a problems-only view. */
  summaryOnly?: boolean;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export function renderBrief(snapshot: AgentSnapshot, options: BriefOptions = {}): string {
  const out: string[] = [];
  const push = (line = '') => out.push(line);

  push(`# Gantt snapshot — ${snapshot.scope.description}`);
  push();
  push(
    `${snapshot.scope.taskCount} of ${snapshot.scope.totalInVault} tasks in the vault. ` +
      (snapshot.timeline.start === null
        ? 'No dated work.'
        : `Timeline ${snapshot.timeline.start} to ${snapshot.timeline.end}.`)
  );
  push();
  push(
    `Working week: ${hoursOf(snapshot.calendar, snapshot.calendar.hoursPerDay)}. ` +
      `A due date means end of that day: ${snapshot.calendar.dueDateInclusive ? 'yes' : 'no'}.`
  );
  push();
  renderCalendars(snapshot, push);

  renderProblems(snapshot, push);
  renderUnknowns(snapshot, push);
  renderResources(snapshot, push);
  renderCritical(snapshot, push);

  if (options.summaryOnly !== true) renderTable(snapshot, push);
  renderDetail(snapshot, options.detail ?? [], push);

  renderLegend(snapshot, push);

  return out.join('\n');
}

/** Hours beside days, for a calendar whose days have different lengths. */
const floatHours = ({ floatMinutes }: SnapshotTask) => floatMinutes ? ` (${round(floatMinutes / 60)}h)` : '';

type Hours = Pick<SnapshotCalendar, 'workdays' | 'workingHours' | 'hoursPerDay' | 'hoursByDay'>;

function hoursOf({ workdays, workingHours, hoursPerDay, hoursByDay }: Hours, perDay = round(hoursPerDay)): string {
  const spans = (hours: string[]) => hours.map((span) => span.replace('-', '–')).join(', ');
  if (!hoursByDay) return `${workdays.join(', ')}, ${spans(workingHours)} (${perDay}h/day)`;
  // Days that share their hours share an entry.
  const groups = new Map<string, string[]>();
  for (const [day, hours] of Object.entries(hoursByDay)) groups.set(spans(hours), [...(groups.get(spans(hours)) ?? []), day]);
  return `${[...groups].map(([hours, days]) => `${days.join(', ')} ${hours}`).join('; ')} (${round(hoursPerDay * workdays.length)}h/week)`;
}

function renderCalendars({ calendars }: AgentSnapshot, push: (line?: string) => void): void {
  if (!calendars) return;
  push('Tasks follow their own calendars. Durations, float and load use the hours of each task:');
  push();
  for (const c of calendars) {
    const days = c.holidays.length > 0 ? `, ${c.holidays.length} day(s) off` : '';
    push(`- **${c.name}**${c.note === null ? '' : ` (\`${c.note}\`)`}: ${hoursOf(c)}${days}. ${c.taskCount} task(s).`);
  }
  push();
}

function renderProblems(snapshot: AgentSnapshot, push: (line?: string) => void): void {
  const { conflicts, cycles } = snapshot.problems;
  if (conflicts.length === 0 && cycles.length === 0) {
    push('## Problems');
    push();
    push('None. Every task starts after the things it depends on, and there are no loops.');
    push();
    return;
  }

  push('## Problems');
  push();

  if (cycles.length > 0) {
    push(
      `**${cycles.length} circular dependenc${cycles.length === 1 ? 'y' : 'ies'}.** ` +
        'These tasks each wait on the other, so none of them can start. They are excluded ' +
        'from scheduling entirely, which is why they have no float below.'
    );
    for (const cycle of cycles) push(`- ${cycle.join(' → ')} → ${cycle[0]}`);
    push();
  }

  if (conflicts.length > 0) {
    const affected = new Set(conflicts.map(c => c.task)).size;
    push(
      `**${conflicts.length} dependency conflict${conflicts.length === 1 ? '' : 's'} ` +
        `across ${affected} task${affected === 1 ? '' : 's'}.**`
    );
    push();
    push('| Task | Must follow | Type | Too early by |');
    push('| --- | --- | --- | --- |');
    for (const c of conflicts) {
      push(`| ${c.task} | ${c.blockedBy} | ${shortRel(c.type)} | ${c.overlapDays}d |`);
    }
    push();
  }
}

function renderUnknowns(snapshot: AgentSnapshot, push: (line?: string) => void): void {
  const u = snapshot.unknowns;
  const lines: string[] = [];

  if (u.tasksWithInferredDates > 0) {
    lines.push(
      `${u.tasksWithInferredDates} task(s) have at least one date the chart worked out ` +
        `rather than read from the note — marked \`~\` below. ${u.tasksWithoutDates} have ` +
        'no dates at all.'
    );
  }
  if (u.tasksWithoutEstimate > 0) {
    lines.push(
      `${u.tasksWithoutEstimate} task(s) have no time estimate. They contribute nothing to ` +
        'the resource totals, so those totals understate the real load.'
    );
  }
  for (const { task, problem } of u.unsettledCalendars ?? []) {
    lines.push(
      `${task} needs a calendar. It is drawn on the vault default until then, and nothing moves it automatically. ${problem}`
    );
  }
  if (u.danglingDependencies.length > 0) {
    lines.push(
      `${u.danglingDependencies.length} dependenc(y/ies) point at notes that do not exist: ` +
        u.danglingDependencies.map((d) => `${d.task} → \`${d.link}\``).join(', ') +
        '. They are not part of the schedule.'
    );
  }
  if (u.danglingProjects.length > 0) {
    lines.push(
      `${u.danglingProjects.length} project link(s) point at missing notes: ` +
        u.danglingProjects.map((p) => `\`${p.project}\` (${p.taskCount} tasks)`).join(', ') +
        '.'
    );
  }

  if (lines.length === 0) return;
  push('## What this snapshot does not know');
  push();
  for (const line of lines) push(`- ${line}`);
  push();
}

function renderResources(snapshot: AgentSnapshot, push: (line?: string) => void): void {
  const loaded = snapshot.resources.filter((r) => r.totalHours > 0 || r.overloadedDays > 0 || r.unallocatedHours);
  if (loaded.length === 0) return;

  push('## Load');
  push();
  push('| Resource | Tasks | Total | Capacity | Days over |');
  push('| --- | --- | --- | --- | --- |');
  for (const r of loaded) {
    const capacity = r.capacityHoursPerDay === null ? 'unbounded' : `${r.capacityHoursPerDay}h/day`;
    const missing = r.unestimatedCount > 0 ? ` (${r.unestimatedCount} unestimated)` : '';
    push(
      `| ${r.name} | ${r.taskCount}${missing} | ${r.totalHours}h | ${capacity} | ${
        r.capacityHoursPerDay === null ? '—' : r.overloadedDays
      } |`
    );
  }
  push();

  for (const r of loaded) {
    if (r.unallocatedHours) {
      push(`- **${r.name}**: ${r.unallocatedHours}h of estimates have no working time between their dates, so no day counts them.`);
    }
    if (r.excessHours) {
      push(`- **${r.name}**: ${r.excessHours}h of estimates do not fit between their dates. The days still count them.`);
    }
  }
  if (loaded.some((r) => r.unallocatedHours || r.excessHours)) push();

  const worst = loaded.filter((r) => r.overloads.length > 0).slice(0, 3);
  for (const r of worst) {
    const days = r.overloads
      .slice(0, 6)
      .map((d) => `${d.date} (${d.hours}h)`)
      .join(', ');
    push(
      `- **${r.name}** is over ${r.capacityHoursPerDay}h on: ${days}` +
        (r.overloads.length > 6 ? `, and ${r.overloads.length - 6} more days` : '')
    );
  }
  if (worst.length > 0) push();
}

function renderCritical(snapshot: AgentSnapshot, push: (line?: string) => void): void {
  if (snapshot.criticalPath.length === 0) return;
  push('## Critical path');
  push();
  push(
    'These tasks have no slack: any of them slipping pushes the end of the plan they ' +
      'belong to. Measured per connected group of dependencies, not across the whole vault.'
  );
  push();
  push(snapshot.criticalPath.join(' → '));
  push();
}

function shortRel(type: string): string {
  switch (type) {
    case 'FINISHTOSTART':
      return 'FS';
    case 'STARTTOSTART':
      return 'SS';
    case 'FINISHTOFINISH':
      return 'FF';
    case 'STARTTOFINISH':
      return 'SF';
    default:
      return type;
  }
}

function dependencyCell(task: SnapshotTask): string {
  if (task.dependencies.length === 0) return '';
  return task.dependencies
    .map((d) => {
      const suffix = d.type === 'FINISHTOSTART' ? '' : `:${shortRel(d.type)}`;
      return `${d.blockedBy}${suffix}${d.unresolved === true ? '?' : ''}`;
    })
    .join(' ');
}

function renderTable(snapshot: AgentSnapshot, push: (line?: string) => void): void {
  push('## Tasks');
  push();
  const own = snapshot.tasks.some((t) => t.calendar);
  push(`| id | task | status | pri | start | end | est | float | blocked by |${own ? ' calendar |' : ''}`);
  push(`| --- | --- | --- | --- | --- | --- | --- | --- | --- |${own ? ' --- |' : ''}`);

  for (const t of snapshot.tasks) {
    const flags = [t.critical ? '!' : '', t.milestone === true ? '◆' : ''].join('');
    const estimate = t.estimateMinutes === null ? '' : `${round(t.estimateMinutes / 60)}h`;
    const float = t.floatDays === null ? '—' : `${t.floatDays}d${floatHours(t)}`;
    push(
      `| ${t.id}${flags} | ${truncate(t.title, 44)} | ${t.status} | ${t.priority} | ` +
        `${date(t.start)} | ${date(t.end)} | ${estimate} | ${float} | ${dependencyCell(t)} |` +
        (t.calendar ? ` ${t.calendar.problem ? '?' : t.calendar.name} |` : '')
    );
  }
  push();
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

function calendarReason({ name, source, projects, problem }: SnapshotTaskCalendar): string {
  if (problem) return `not settled. ${problem}`;
  if (source === 'task') return `${name}, set on this task`;
  return source === 'project' ? `${name}, from ${(projects ?? []).join(' and ')}` : `${name}, the vault default`;
}

function renderDetail(
  snapshot: AgentSnapshot,
  ids: readonly string[],
  push: (line?: string) => void
): void {
  if (ids.length === 0) return;
  const wanted = new Set(ids.map((id) => id.toUpperCase()));
  const tasks = snapshot.tasks.filter((t) => wanted.has(t.id.toUpperCase()));
  if (tasks.length === 0) return;

  push('## Detail');
  push();
  for (const t of tasks) {
    push(`### ${t.id} — ${t.title}`);
    push();
    push(`- path: \`${t.path}\``);
    push(`- status: ${t.status}${t.done ? ' (complete)' : ''}, priority: ${t.priority}`);
    push(`- start: ${date(t.start)}, end: ${date(t.end)}, ${t.durationDays} working days`);
    if (t.estimateMinutes !== null) push(`- estimate: ${t.estimateMinutes} minutes`);
    if (t.unallocatedMinutes) push(`- no working time between its dates for ${t.unallocatedMinutes} minutes`);
    if (t.excessMinutes) push(`- ${t.excessMinutes} minutes do not fit between its dates`);
    if (t.calendar) push(`- calendar: ${calendarReason(t.calendar)}`);
    if (t.progress !== null) push(`- progress: ${Math.round(t.progress * 100)}%`);
    if (t.projects.length > 0) push(`- projects: ${t.projects.join(', ')}`);
    if (t.contexts.length > 0) push(`- contexts: ${t.contexts.join(', ')}`);
    if (t.assignee !== undefined) push(`- assignee: ${t.assignee}`);
    for (const [key, value] of Object.entries(t.fields)) push(`- ${key}: ${value}`);
    if (t.dependencies.length > 0) push(`- blocked by: ${dependencyCell(t)}`);
    push(`- float: ${t.floatDays === null ? 'not scheduled (in a cycle)' : `${t.floatDays} days`}${floatHours(t)}`);
    push();
  }
}

function renderLegend(snapshot: AgentSnapshot, push: (line?: string) => void): void {
  push('## Legend');
  push();
  push('- `~2026-04-15` — the chart inferred this date. **Nothing in the note says it.**');
  push('- `!` after an id — on the critical path. `◆` — a milestone.');
  push('- `float` — working days the task can slip before it delays its plan. `—` means it is in a cycle and not scheduled.');
  push('- `blocked by` — ids this task waits for. `FS`/`SS`/`FF`/`SF` mark a relation other than finish-to-start; `?` means the link does not resolve.');
  push('- `too early by 0d` — the order is wrong but the overlap falls entirely on non-working days, so no actual work collides.');
  if (snapshot.calendars || snapshot.unknowns.unsettledCalendars) {
    push('- `calendar` — the working hours a task follows. `?` means it needs one. `est` can be more than fits between the dates.');
  }
  push(
    `- statuses that mean done: ${
      snapshot.vocabulary.statuses
        .filter((s) => s.done)
        .map((s) => s.value)
        .join(', ') || 'none configured'
    }.`
  );
  push();
}
