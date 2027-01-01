# Architecture

This document covers the shape of the code and the decisions that are not obvious from
reading it.

- [The core principle](#the-core-principle)
- [Module map](#module-map)
- [The data pipeline](#the-data-pipeline)
- [Load-bearing invariants](#load-bearing-invariants)
- [Rendering](#rendering)
- [The two views](#the-two-views)

## The core principle

**Pure core, effectful shell.** Every scheduling algorithm is a pure function over
plain data with no Obsidian import. Only the bridge, adapter and UI layers touch the
app.

This is not stylistic. It is what makes the hard parts — critical path, working-time
arithmetic, cascade, capacity — testable at all. A Gantt's correctness lives in
arithmetic that is tedious to verify by looking at pixels, and every real bug found
during development was caught by a unit test or by running the model over the real
vault, never by staring at the chart.

The layering rule: `model/` imports only from `model/` and `types.ts`. `render/` may
import `model/`. `data/` and `bridge/` may import `model/`. `ui/` may import anything.
Nothing imports upward.

## Module map

```
src/
  types.ts              Pure data contracts. No imports.
  main.ts               Plugin entry: registration, commands, wiring.
  diagnostics.ts        The "Write data report" artifact.

  bridge/               Everything that touches TaskNotes.
    tasknotes-api.ts    Structural types for TaskNotes' runtime API.
    tasknotes.ts        Discovery, capability negotiation, graceful degradation.
    catalog.ts          Statuses, priorities, field mapping, task identification.
    events.ts           Change subscription with echo suppression.
    writer.ts           TaskNotes date and dependency edits.
    history.ts          Shared session history for task and baseline edits.
    frontmatter.ts      Fields this plugin owns, written directly.

  data/
    normalize.ts        Raw frontmatter -> GanttTask. Pure.
    calendar-note.ts    Validate a selected calendar from the cache or CLI reader.
    task-calendars.ts   Which calendar each task follows, and why one is unsettled.
    adapter-vault.ts    Reads from the metadata cache.
    adapter-bases.ts    Reads from Bases query results.

  model/                All pure. All unit tested.
    dates.ts            Parsing, formatting, DST-safe day arithmetic.
    calendar.ts         Working days, local intervals, holidays and elapsed work.
    calendar-input.ts   Shared interval and holiday validation.
    placement.ts        Place working minutes at representable date/time boundaries.
    move.ts             One preview, write and inverse for selected task paths.
    minute-move.ts      Hour increments, offsets and edge-specific snapping.
    geometry.ts         Dates -> bars, including inference.
    graph.ts            Edges, cycles, topological order, components.
    constraints.ts      The four ICS relation types as bounds.
    schedule.ts         Critical path: forward/backward passes, float, violations.
    reschedule.ts       Drag -> reversible patches; cascade.
    resource.ts         Reads the configurable resource property off a task.
    capacity.ts         Per-resource daily load; levelling proposals.
    progress.ts         Progress resolution chain.
    baseline.ts         Baselines and variance.
    filter.ts           Facets, matching, counts.
    autofix.ts          Proposals for conflicts and cycles. Preview-only.
    levelling.ts        Push work off over-capacity days, dependency-safe.

  render/               Pure geometry plus one canvas painter.
    timescale.ts        Time <-> pixels, ruler ticks.
    working-axis.ts     Map collapsed closed periods to shared coordinates.
    closures.ts         Closed time per row, shared between rows on one calendar.
    calendar-label.ts   A task's calendar and its source in words.
    handoff.ts          Why a linked task waits, and its first usable time.
    layout.ts           Tasks -> rows; virtualization.
    canvas.ts           The painter, hit-testing, edge routing.
    theme.ts            Obsidian CSS variables -> a concrete palette.

  ui/                   The effectful shell.
    controller.ts       State, orchestration, interaction. The largest file.
    zoom.ts             Apply zoom immediately and persist settled gestures.
    selection.ts        Box geometry and unique task paths for selection.
    dependencies.ts     Connector labels, hover card and dependency dialog.
    view-standalone.ts  ItemView.
    view-bases.ts       BasesView.
    grid.ts             The task list beside the chart.
    view-embed.ts       A chart inside a note, from a ```tngantt``` block.
    toolbar.ts filter-bar.ts confirm-modal.ts export-modal.ts

  export/               svg, png, csv, mermaid.
  settings/             Defaults, migration, settings tab, code-block config.

  agent/                Pure. Shared by the plugin and the headless CLI.
    ids.ts              Stable short ids (BEL-0002) with collision handling.
    snapshot.ts         Tasks + schedule + capacity -> AgentSnapshot.
    brief.ts            AgentSnapshot -> compact markdown.
    proposal.ts         Proposal parsing and reference resolution.
    simulate.ts         Apply a proposal to an in-memory copy. Writes nothing.
    diff.ts             Before/after: errors, regressions, improvements.
    basis.ts            What a plan was checked against, and whether it still holds.
    autoschedule.ts     Lay out a schedule forward, backward, or levelled.

scripts/cli/            Node only. Never imported by the plugin bundle.
  vault.ts              Read a vault from disk, the counterpart to adapter-vault.
  identify.ts           Task identification, shared with the plugin.
  frontmatter.ts        Surgical YAML key edits, in place.
  apply.ts              Simulated result -> file writes plus the inverse proposal.
  session.ts            Scope, snapshot, evaluate, plan. The pipeline both doors run.
  index.ts              Argument parsing and dispatch.

scripts/
  deploy.mjs            Copy a build into $OBSIDIAN_VAULT.
  changelog.mjs         Keep a Changelog: check, release, notes, lint.
  demo-vault.mjs        Build a vault of made-up projects, for README screenshots.

scripts/mcp/
  server.ts             Four tools over scripts/cli/session.ts.
  main.ts               serveStdio entry.
```

`scripts/cli/` and `scripts/mcp/` are separate esbuild entries producing `bin/tng.mjs`
and `bin/tng-mcp.mjs`. They use Node.js and share pure code from `src/` with
the plugin. Only `src/main.ts` is an entry point for the Obsidian bundle.

**`scripts/cli/session.ts` is the reason the two front doors cannot disagree.** The CLI maps
flags onto it and the MCP server maps tool arguments onto it; neither reasons about a
vault on its own. When `apply` writes, it writes the very simulation whose consequences
`validate` printed — there is no second implementation of what an operation means.

The MCP server re-reads the vault on every call. A cache would be faster and would
eventually answer from a plan that no longer exists on disk, which is the one failure
this whole design exists to prevent. Reading 1361 notes costs about 0.2 seconds.

### A plan is only good for the calendars it was checked on

A proposal names dates, but calendar notes decide how much work fits between them, and
anyone can edit those before the plan is applied. While tasks follow their own calendars,
an evaluation therefore produces a `basis`: for each task it places, the calendar's hours,
the start, the end and the working time, plus the conflicts left on them. `schedule` puts
it in the proposal and `tng validate --out` saves it. The MCP server also remembers the
last check of each proposal in the session, only to compare with it.

Applying evaluates the vault again. If a task would start, finish or hold work differently,
or a new conflict appears, the plan is refused and the differences are listed. A calendar
that changed without moving anything is only mentioned. The chart does the same after its
confirmation dialog, by comparing the hours before and after the question. Undo proposals
carry no basis, because they put saved values back whatever the calendars say now.

One evaluation uses one instant throughout. A task without dates is drawn at today, and
midnight must not look like a change.

## The data pipeline

```
TaskNotes API or metadata cache
  -> normalize.ts        raw frontmatter becomes GanttTask
  -> filter.ts           the visible set is chosen
  -> progress.ts         progress is resolved
  -> geometry.ts         bars are derived, dates inferred where missing
  -> graph.ts            edges built, cycles detected
  -> schedule.ts         critical path and conflicts
  -> capacity.ts         daily load per group
  -> layout.ts           rows built, grouped, sorted
  -> canvas.ts           painted
```

**Filtering happens early, before geometry and scheduling.** So the critical path, the
load histogram and every export describe the visible set rather than quietly including
work the user filtered away. A CSV exported while filtered contains what was on screen.

## Load-bearing invariants

These are the things that will break if changed carelessly. Each was a real bug.

### Bars carry two extents

`Bar.startMs` and `endMs` hold the instants used for duration, float and
variance. The canvas, hit tests, connectors and graphic exports use
`displayStartMs` and `displayEndMs`. Zooming reprojects the latter pair without
recomputing the task or writing its fields.

A task scheduled and due on the same date spans 09:00–17:00 — a third of a day column,
which is a 1–2px sliver at month zoom and invisible below it. Drawing the day-snapped
extent makes a one-day task read as one day. Conflating the two would either make short
tasks invisible or make a one-day task report three days of duration (24h ÷ 8h).

Explicit times retain their positions. At Hour a timed or estimated task with a
missing endpoint uses its calculated working-time extent. All-day bars still
fill their date columns.

### One zoom state per view

`TimelineZoom` keeps the pointer or pinch midpoint over the same instant within
the scroll range. The toolbar binding updates on each change. Persisting waits
until the gesture settles. A Bases chart saves its own option, the standalone
tab saves the default and a Markdown block keeps its changes in memory.

In compact Hour, `xOf` and `msOf` use an index of closed periods. A start at
a collapsed boundary means the next opening. A finish means the previous
closing. Tasks wholly inside a closed period retain a marker that reveals the
full day. The same projection feeds the ruler, bar geometry and exports.

### Writes go to two different places

| Field class | Examples | Written via |
| --- | --- | --- |
| TaskNotes-owned | `scheduled`, `due`, `blockedBy` | `api.tasks.*` |
| This plugin's own | `ganttBaselineStart`, `ganttBaselineEnd` | `processFrontMatter` |

Using the API for TaskNotes' fields gets `dateModified` maintenance, field-mapping
respect, cache invalidation and event emission for free. Using it for fields that are
not in its mapping would be meaningless — it has no opinion about them.

### Our own writes must not echo back

A write emits `task.updated`, which triggers a re-render, which can yank the bar out
from under a drag in progress. `GanttWriter` tags every mutation with a correlation id
and `TaskNotesEvents` drops matching events.

When TaskNotes omits the correlation ID, a 2.5-second window on recently edited
paths catches the same event. The writer checks timestamps on lookup and prunes
expired entries on subsequent writes, so it needs no background timers.

### The critical path is per component

The forward and backward passes run over **weakly-connected components** of the
dependency graph, each with its own end date.

Scheduling a whole vault as one network makes the backward pass cap every chain at the
latest task anywhere. On the reference vault that produced **2 critical tasks out of
165, with a median float of 293 days** — an April chain measuring its slack against an
August 2027 deadline it had nothing to do with. Per-component gives 64 of 165 critical
and a median float of 0.

The end date caps every task, not only the last ones. A start-to-start link holds a
predecessor's start and says nothing about its finish, and a lead lets it finish after
its successor. Without the cap such a task could show float past the end of its own plan.

A task with no dependencies is never critical: trivially so in a network of one, which
is noise rather than information.

### A day is a full working day, however long it is

Weekdays can keep different hours, so no single number turns minutes into days.
`workDaysBetween` adds up the share of each day that a span uses. `minutesPerDay` is an
average on such a calendar and is only for display. `settleHours` turns a week whose days
turn out equal back into an ordinary calendar. Those keep the arithmetic, the
`calendarKey` and the output they had before days could differ.

A task that moves keeps its `WorkLength`. That is minutes for a task with times. An all-day
task on uneven days carries `Bar.days` instead, because its dates only say how many days it
takes. In minutes, a one-day task would grow to three each time it went from a short day to
Saturday and back. Whole days run from an opening to a closing and are never split, so both
critical path passes stay exact.

The `availability` blocks come from the calendar notes of
[renatomen/tasknotes-gantt](https://github.com/renatomen/tasknotes-gantt). A block that is
valid there must never make a calendar fail here. It is followed, or skipped with a notice.

### A handoff counts on the receiving calendar

A task's duration and float use its own calendar. A lead or lag uses the calendar of the
task that waits, in both passes and in the conflict check. With one calendar, Monday's
close and Tuesday's opening are the same moment of work. With two, another task may be
open between them, so a component that mixes calendars follows three extra rules:

- A start or finish sits inside the task's own hours. A first task planned outside them
  counts from its next opening. Its saved date is untouched.
- Each result is checked against its links. When closed time breaks one, the task moves
  by a minute, as `placeWork` callers already do. A finish that waits for 17:00 on a
  day that opens at 18:00 lands at 18:01.
- `latestBound` lets a predecessor run on while the receiving team is shut, because a
  lead does not count down in closed time. `backwardBound` would stop at their close.

A component on a single calendar skips all three and keeps its earlier results. Free
float runs the same reverse step against the successors' early dates. `handoff` puts
the calendar and first usable time into words for the dependency inspector.

### Two different questions about the schedule

The CPM passes answer *what does the dependency network imply*. The violation check
answers *does the plan as written contradict its own dependencies*, and compares the
**planned** bars, not the computed early dates.

Conflating them would either hide conflicts the maths silently resolved, or report
ordinary slack as an error.

### Absence is not zero

- A task with no progress signal reports `null`, not `0`. "Nothing recorded" and "no
  work done" are different claims.
- A task with no `timeEstimate` contributes nothing to capacity, and the count of such
  tasks is surfaced, rather than inventing a number that would make the histogram look
  authoritative while being fiction.
- The Unassigned capacity lane is unbounded unless given an explicit override. Measuring
  141 unowned tasks against one person's working day reports a 38-hour day.

### Working-time arithmetic must terminate

`normalizeCalendar` repairs invalid legacy settings. The editor rejects
overlaps and empty weeks. `workWindows` resolves local shift boundaries into
intervals of actual elapsed time, including clock changes. Walks are bounded.

The vault default comes from local settings or one validated Markdown note.
The resolved note lives under a symbol on the in-memory settings object so
JSON persistence retains only the source choice, path and local preferences.
If the note fails validation, the plugin blocks writes and labels the local
fallback. The headless tools fail the request. The two readers share the same
calendar parser. They never treat a calendar as a task.

### A task has one calendar, or a reason it does not

`TaskCalendars` picks a calendar while a task is being normalized, before anything
filters or groups it. The task's own link wins, then its projects, then the vault
default. The plugin, Bases and headless readers share it, so a task in two project rows
has one answer. While the feature is off, `task.calendar` is absent.

Dependency links may settle for the nearest note with a matching name. Calendar links
may not, because a guess would choose the hours a task is scheduled in. A broken or
ambiguous link, or projects that disagree, returns the default with a `problem`. The
default is then only for drawing. `automaticExclusions` keeps those tasks out of
cascades, repairs and levelling, and `autoschedule` also leaves whatever it would place
from them. `calendarNeeded` refuses a move that would save a date worked out from the
fallback. A task with both dates saved can still be dragged.

Calendar sources and the file name index are cached. An edit drops that source and the
index. Renames, deletions and settings changes drop everything. Pointer movement never looks anything up.

Bars, durations and baseline variance use the task's own calendar through `calendarOf`.
A change of calendar can move an inferred end or the opening of an all-day date on the
chart. It never rewrites a saved date. Moves, cascades, repairs and generated plans
place each task on its own calendar too. `workingDayScheduling` only covers the vault
default. A push always keeps a task that has its own calendar inside that calendar's hours.

Capacity spreads each estimate over the open hours of its own task, then adds the days up
per person, so one daily limit covers work from every project. An estimate with no open
hours between its dates is reported as unallocated. One that is longer than its open hours
still counts in full, and the part that does not fit is reported beside it. Neither figure
appears while assignments are off.

### Rows differ, the date axis does not

An instant has one x coordinate on every row. `Timescale.calendars` holds every calendar
followed by the tasks that pass the filters, including those inside collapsed groups, so
folding a group or dragging a bar cannot shift the ruler. The ruler marks a day closed,
and **Working hours only** hides time, when all of those calendars are closed. It names
a holiday when they all have it.

`Closures` shades each row from its own calendar. Rows on the same calendar share one
list of bands, and canvas and SVG draw neighbouring rows with that list as one block. A
group whose tasks follow several calendars shades only the time they are all closed.
While a task's calendar is unsettled the chart keeps the full day, because collapsing
could hide hours that task works.

### Group moves operate on unique task paths

Each chart keeps its own selection. Rebuilding the rows drops paths that no longer
have a selectable row. Scrolling only changes the painted slice and keeps the
selection intact. Two rows for the same note share a single selection entry.

`planMove` resolves a common day or minute offset at the anchor task. With snapping on,
it counts that offset on the anchor's calendar and spends it on each task's own. The
controller uses its preview for confirmation and the final write. With automatic
cascading enabled, `planCascade` seeds all explicit moves before visiting successors
in topological order. This keeps selected tasks together. A successor moves only when a
moved predecessor requires it, and then clears its other incoming links as well. The
writer receives a single batch for confirmation and undo.

Nothing may push a task whose calendar is unresolved. If a batch would have to,
`planCascade` refuses it. `planConflictFixes` holds back that linked group, repairs the
others and returns the tasks it is waiting for.

### Dependency arrows follow the same paths for drawing and inspection

Right angles only. The vertical run sits just **before** the target, so the long
horizontal travels along the source's row — empty to the right of its own bar — rather
than along the target's row, where it would cross the target bar before reaching the
arrowhead.

Back-to-back bars get a midpoint step rather than the backward detour: a full stub each
side needs 22px, and a task starting the day after its predecessor has about two.

When a vertical run meets an intervening bar, `routeBetweenRows` turns in the
gutter above or below the bar. Canvas and SVG use the same routing function.
The controller keeps the last frame's paths for hit testing. A point on a shared
segment can match several edges, so the inspector identifies every matching pair.

### One reader for the resource property

The resource axis is a property name the user chooses, and three places resolve it: the
load histogram, the filter facet, and the resource grouping. Each once read
`task.extra[field]` on its own — correct only for properties TaskNotes does not map.
Choosing `contexts`, the field most tasks in the reference vault actually carry, made
capacity work and left the other two silently empty: one lane, one facet with no
values, one ungrouped lump.

`resourceValuesOf` in `model/resource.ts` is now the only reader, so a chosen property
either works everywhere or nowhere. Each caller applies its own empty-bucket sentinel
on top — `UNASSIGNED`, `NO_VALUE`, `UNGROUPED` — because those three mean different
things to their own layers.

### Levelling is a loop, and it is push-only

`planLevelling` picks one victim per overloaded day. Running it once trades an overload
for a set of dependency conflicts, because the task it pushed has moved past its own
successors. So `planLevellingRun` loops: level, restore dependency order, measure
again. The headless scheduler learned the same lesson independently in `autoschedule`.

Two constraints keep it honest. It only ever pushes tasks **later**, because a gap is
usually deliberate and the problem being solved is a full day. And it only restores
dependencies for tasks whose predecessors actually moved — a conflict that predates the
run belongs to `planConflictFixes`, and fixing it here would mean a click labelled
"level resources" rewrote dates about something else. On the reference vault that
distinction is the difference between moving 45 tasks and moving 11.

A move has to leave the plan better off. A task goes to a day its own calendar is open,
because work parked on a closed day only drops out of the count. If a push runs into a
successor that cannot follow, such as a milestone or a task without a settled calendar,
that round is taken back and the tasks behind it are held. The loop stops after a fixed
number of rounds. With assigned calendars the lightest round is kept, so linked tasks that
chase each other do not drift for months. The days still over the limit are always stated.

Every patch is built against the task's **original** bar with a cumulative day delta,
never composed from intermediate ones, or `inverse` would restore a position that never
existed and undo would land somewhere the user has never seen.

### Durations and overlaps are working time

Every figure a reader might act on — a task's duration, a conflict's magnitude, float —
is measured in **working** minutes, not elapsed ones. Dividing wall-clock time by the
length of a working day inflates everything by roughly three and is wrong in a way that
looks plausible: a Saturday-to-Monday task read as seven working days, and a task ten
working days early was reported as forty.

Zero is a legitimate answer. Two tasks on the same closed weekend, one waiting on the
other, overlap by no work at all — but the order is still contradictory, so the
violation is reported with a magnitude of `0d` rather than dropped.

### Schedule only dates the vault can represent

An all-day `scheduled` reads back as the opening of that working day, and an
inclusive `due` as its close. The default scheduler uses whole working days.
When `workingDayScheduling` is on, `placeWork` can place timed endpoints within
shifts. It still respects date-only endpoints. A date-only Tuesday finish
must clear Tuesday's closing time before its finish-to-start successor begins.

`autoschedule` therefore reads each proposed date back through `computeBar` and checks
the links against that bar. If rounding broke one, it tries the next opening, or the
previous one when it plans backwards. The span carries the dates that passed, and the
proposal writes those.

For the same reason `autoschedule` takes a task's duration from the working length of
its **current bar**, exactly as `computeSchedule` does, rather than from `timeEstimate`.
Laying a plan out again is not the same as re-estimating it. The one exception is a
span containing no working time at all — several tasks in the reference vault are
scheduled Saturday to Sunday — where the estimate answers instead, because a zero-length
task lets its finish-to-start successor start the same morning.

### Undo preserves empty date properties

The chart treats missing, null and empty string dates as undated. During
normalization, `blankDates` retains explicit empty values under the mapped
field names. An inverse patch uses this information to restore template
fields. TaskNotes receives an own key with value `undefined` only when Undo
should remove the newly added property. Untouched keys are omitted. The CLI
uses its own file writer and backup mechanism.

### The catalog is read live, never captured

`ControllerHost.catalog` is a function, `() => TaskNotesCatalog`, and every use calls
it. A view is built before the TaskNotes bridge has connected, so a catalog captured at
construction is TaskNotes' shipped defaults: no user fields, and custom statuses
falling back to raw values. The chart reloaded correctly afterwards and the filter bar
did not, so a filter for the user's own `initiative` field never appeared — while the
data report, reading the live catalog, insisted it existed. A function makes capturing
the value a type error rather than a review comment.

### An embedded chart owns its state

A `tngantt` block inherits the user's calendar, capacity and display preferences, but
not the main chart's state: filters, switched-off groups, collapsed groups. Each block
builds its own settings object (`{ ...plugin.settings, ...block, hiddenGroups: [] }`),
for the same reason a second Bases view must not share the first one's. Inheriting
`hiddenGroups` once made a `groupBy: none` block render empty, because the main view
had switched off the ungrouped bucket every task fell into.

### A chart redraws when it is resized, and retries when detached

The controller observes its own timeline with a `ResizeObserver`, because a chart can
be built before its container has a size — a code block is rendered before Obsidian
inserts it. And `render()` retries on the next frame, for about a second, when it finds
the timeline detached: Obsidian's reading view detaches and re-attaches a note's
sections within a single frame during layout, so a draw can land in that gap, and the
chart comes back at exactly the size last reported, so the observer never fires again.
A timeline that is attached but zero-sized is hidden, and waits for the observer.

### Nothing an agent sends is trusted

An agent reads note text, and note text can steer it. So the MCP server is bound to the
vault it was started with and never takes a file path from the agent; and the
frontmatter writer is safe on its own, whatever reaches it — it escapes every control
character in a value, so `\n---\n` cannot close the block, and it refuses any key that
could begin a line of its own. `parseProposal` refuses the same inputs earlier, with a
reason the agent can act on, but the writer does not rely on that.

### An undo must be applicable

Breaking a dependency cycle is a legitimate change, and so is undoing it — but undoing
it necessarily puts the cycle back, and a proposal that creates a cycle is a blocking
error. Without a way through, every `--undo-out` file from a cycle-breaking apply would
be permanently unapplicable, which is worse than useless: it looks like a safety net
and is not one.

So the cycle error carries `kind: 'cycle'`, and `apply --allow-cycles` accepts errors
of that kind and no other. Parse and simulation errors stay absolute: when an operation
did not apply, writing would commit a change set nobody described.

## Rendering

**Canvas plus a sparse DOM overlay.** The canvas paints grid, bars, arrows and
histograms in one culled pass per animation frame. A DOM node per bar dies at a few
hundred rows; this handles thousands.

What DOM does carry:

- The **task grid** — virtualized rows, sharing the canvas's row height exactly so the
  panes stay aligned at any scroll position.
- The **scroll layer**, which sits *above* the canvas and owns both scrolling and
  pointer input. Listeners belong there; a listener on the canvas beneath it never
  fires.
- An **off-screen `role="grid"` mirror** of the visible rows. Canvas is invisible to
  assistive technology, so without this the chart would be unusable with a screen
  reader.

Colours come from Obsidian CSS variables resolved once per render, since canvas cannot
use them directly. Status colours come from the user's TaskNotes catalog, never
hardcoded.

## The two views

Both construct the same `GanttController` and differ only in their data adapter and
chrome.

`GanttStandaloneView` reads the whole vault and owns the filter bar and toolbar.

`GanttBasesView` extends Obsidian's `BasesView`, so a `.base` file's filters and
formulas decide which rows arrive. Registration retries, because the core Bases plugin
may load after this one.

**Each view owns its own settings object.** The Bases view used to write per-view
options straight into the shared plugin settings, so opening a second Gantt silently
reconfigured the first.
