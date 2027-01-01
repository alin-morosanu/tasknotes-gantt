# User guide

TaskNotes gives every task a note, real dates and real dependencies. This plugin draws
the plan those fields already describe, and lets you change it by dragging.

- [Getting started](#getting-started)
- [Reading the chart](#reading-the-chart)
- [Zooming to hours](#zooming-to-hours)
- [Setting up a working calendar](#setting-up-a-working-calendar)
- [Filtering and grouping](#filtering-and-grouping)
- [Editing the plan](#editing-the-plan)
- [Critical path and conflicts](#critical-path-and-conflicts)
- [Capacity](#capacity)
- [Charts inside a note](#charts-inside-a-note)
- [Baselines and progress](#baselines-and-progress)
- [Export](#export)
- [Keyboard and touch](#keyboard-and-touch)
- [Settings reference](#settings-reference)
- [Troubleshooting](#troubleshooting)
- [Updating](#updating)

## Getting started

**Requirements:** Obsidian 1.10.0 or later, and TaskNotes 4.12 or later for editing.
Your TaskNotes release may require a newer Obsidian version. Older TaskNotes
versions, or TaskNotes disabled, give you a read-only chart.

There are three ways to see a chart.

**The standalone tab** — the Gantt icon in the ribbon, or the command **Open chart**.
It covers the whole vault and has its own filter bar. Use it for planning across
projects.

**A Bases view** — open any `.base` file and switch its view type to **Gantt**. It
inherits that base's filters, formulas and saved views, so a board you already use as a
Kanban can be looked at as a timeline without configuring anything. Use it when you
want a chart of a query you have already written.

Per-view options — grouping, sort, timescale, dependency lines and arrowheads — are
stored in the `.base` file, so two Gantt views of different bases can be configured
differently without affecting each other.

If an older base fails to open because `groupBy` must be an object, back up
the file and open it in a text editor. Under `type: tasknotesGanttChart`,
rename only the Gantt string setting, for example from `groupBy: none` to
`ganttGroupBy: none`. Leave structured Bases grouping and `tngantt` blocks
unchanged.

**A `tngantt` block in a note** — a live, scoped chart wherever you put it, such as a
project note. It is read-only by default. See
[Charts inside a note](#charts-inside-a-note).

## Reading the chart

### Bars

| Appearance | Meaning |
| --- | --- |
| Solid bar | Both `scheduled` and `due` are set. This is a real plan. |
| Hollow, dashed bar | At least one date was **inferred**. Nothing in the note says this. |
| Diamond | A milestone, usually `timeEstimate: 0` or `ganttMilestone: true`. |
| Red bar with a warning | `due` falls before `scheduled`. Only you know which is wrong. |

Bar colour comes from **your** TaskNotes statuses, so a chart matches the colours on
your Kanban board.

An all-day task scheduled and due on the same date fills one day column.
Explicit times keep their positions. At **Hour**, a bar with one date and a
time estimate also shows the calculated endpoint.

### Inferred dates

Most vaults are not fully scheduled. Where a date is missing, the chart works one out:

- **`due` but no `scheduled`** — the start is calculated backwards from `timeEstimate`.
- **`scheduled` but no `due`** — the end is calculated forwards from `timeEstimate`.
- **Neither** — the bar is anchored at today.
- **No `timeEstimate` either** — the default duration from settings is used.

These bars are drawn hollow and dashed, and their dates appear dimmed and italic in the
grid. Moving a timed task with only one date keeps the other end estimated.
Resize an inferred edge to set that date explicitly. Review the preview before saving.

### The rest of the chart

- A **red vertical line** marks today. At **Hour** it follows the current minute.
- **Month dividers** run from the ruler through the chart. A heavier line marks
  the start of each year. Both appear at every zoom level and in SVG and PNG exports.
- **Days off** follow the working calendar, or each row's own calendar if you
  [assign them](#giving-projects-and-tasks-their-own-calendars). At Hour you also see breaks and
  closed hours. Hover over the ruler to read the holiday name or closed period.
  Quarter omits the repeating weekly shading to keep the chart legible.
- At **Day** zoom the weekday sits above the date. **Planned time** below the
  chart adds up the estimates for unfinished tasks. For example, `2h25` means
  2 hours and 25 minutes. A dash means no estimated work falls on that day.
  The row highlights days above **Capacity per day**. It also appears in SVG and
  PNG exports.
- A task shared by two projects counts once in this total. Filtering or switching
  off a group updates the total. Collapsing a group keeps its work in the plan.
  Multi-day estimates are split by working time. Archived tasks and tasks without
  estimates add nothing. The row adds up everyone's work, so a day can pass the
  limit when nobody is overloaded. For separate limits per person, use
  [Capacity](#capacity).
- **Group rows** carry a grey summary bar spanning everything inside them.
- A task belonging to two projects appears under both, with a **link icon** so the
  repetition reads as one task shown twice.
- A group whose project note does not exist gets a **warning triangle**. Its tasks are
  still shown — losing work because a link is broken would be worse than the broken
  link.
- A task whose bar is off screen gets a **small arrow** at that edge of the timeline,
  in its status colour. Click it to scroll there.

## Zooming to hours

Use the **Timescale** dropdown or the zoom buttons. Over the bars, hold Ctrl or
Cmd while scrolling to zoom around the pointer. A two-finger pinch also zooms.
The dropdown follows the ruler both ways through **Quarter → Month → Week → Day
→ Hour**. Ordinary scrolling moves the viewport. Zooming keeps the current
selection and Undo history and leaves task notes untouched.

Hour starts at 48 pixels per hour. A task from 09:15 to 10:45 covers 90 minutes.
Clock labels follow local time, including skipped and repeated hours when the
clocks change. **Today** brings the current time into view. The daily
**Planned time** row is available at **Day**.

In this example, **Assemble the frame** runs from 12:00 to 15:00. The shaded
hour in the middle is lunch. The team has two hours of work to do.

![Full-day timeline showing the 09:15–10:45 review and the 13:00–14:00 break during assembly.](images/workshop-full.png)

**Working hours only** appears at Hour. Turn it on to collapse closed periods
in this chart. If tasks follow different calendars, only time closed to all of
them collapses. A task entirely inside a break still has a marker. Click it to
reveal the full day. If an edit needs a time hidden by the break, the chart
reveals that time so you can try again. Click **Working hours only** again or
zoom out to return to a continuous timeline.

![The same workshop with working hours only. A double slash marks the jump from 13:00 to 14:00, and assembly occupies two working hours.](images/workshop-compact.png)

The standalone tab remembers its timescale. A Bases chart saves it in its own
view. Zooming an embedded chart is temporary and leaves its Markdown unchanged.
To open an embedded chart at Hour, use this block.

```tngantt
zoom: hour
groupBy: none
```

## Setting up a working calendar

Open **Settings → TaskNotes Gantt Planner → Working calendar**. One calendar
applies to the vault. Switching calendars recalculates the chart without
rescheduling existing tasks. Projects and tasks can also
[follow their own calendars](#giving-projects-and-tasks-their-own-calendars).

### Using local settings

1. Choose **Local settings** under **Calendar source** and click **Apply** if
   you changed the source. Under **Working days**, select Monday to Saturday.
2. Set **Working hours** to 08:00–13:00. Click **Add interval** and enter
   14:00–18:00, then **Apply**. Use ordered intervals within a day, with no
   overlap. Only an end time may be 24:00. Leave gaps for breaks.
3. In **Holidays**, click **Add holiday** and enter `2027-01-01`. The name
   `New Year` is optional. Click **Apply**. A holiday closes the entire date.

The regular week now has six working days of nine hours each. Two hours of
estimated work starting at noon on Thursday 31 December 2026 finish at 15:00,
after the lunch break. **Capacity per day** is a separate workload limit.
Set it to 540 minutes if you want a nine-hour limit.

### Using a Markdown calendar

Copy [Workshop.md](examples/Workshop.md) into the vault as
`Calendars/Workshop.md`. Select **Calendar note**, enter that full vault-relative
path, check the preview for 54 hours per week and click **Apply**. The chart
reads the note and follows edits and renames made inside Obsidian. Keep it
outside hidden folders and folders excluded by TaskNotes.

The YAML frontmatter at the top of the file defines the same calendar.

```yaml
---
tngantt: calendar
description: Workshop
pattern: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR,SA"
working_hours:
  - "08:00-13:00"
  - "14:00-18:00"
non_working:
  - date: "2027-01-01"
    name: New Year
---
```

- `tngantt: calendar` identifies the note. `description` supplies an optional
  preview label. Calendar notes stay out of the task list even if tagged as tasks.
- `pattern` accepts a weekly rule with a list of unique weekdays from
  `MO,TU,WE,TH,FR,SA,SU`. Monthly rules, intervals, end dates and other
  recurrence options are unsupported. Omitting the rule uses local weekdays.
- `working_hours` replaces local hours. Omitting it uses local hours.
- `availability` adds days with [hours of their own](#setting-different-hours-for-some-days).
- `non_working` replaces local holidays. Supply dates such as `"2027-01-01"`
  or entries with a date and optional name. Omitting the list means no holidays.

An invalid draft cannot be applied. If the active note becomes unavailable or
invalid, the chart shows the problem and displays local settings read-only.
Correct the note or choose **Local settings → Apply** to resume editing. The
CLI and MCP tools report the problem and stop until the source is valid.

### Setting different hours for some days

Say you work on a side project for three hours on weekday evenings, longer on
Thursday and Friday, and in two sessions on Saturday.

**In local settings**, turn on every day you work under **Working days** and set
**Working hours** to the usual 18:00–21:00. Then click **Add day** in **Hours for
some days** for each day that differs, and click **Apply**.

| Days | Hours |
| --- | --- |
| `TH, FR` | `15:00-21:00` |
| `SA` | `06:00-09:00, 15:00-19:00` |
| `SU` | `06:00-09:00` |

**In a calendar note**, give those days an `availability` block each. Copy
[Side-projects.md](examples/Side-projects.md) for this week, which has 31 hours.

```yaml
---
tngantt: calendar
description: Side projects
pattern: "FREQ=WEEKLY;BYDAY=MO,TU,WE"
working_hours:
  - "18:00-21:00"
availability:
  - pattern: "FREQ=WEEKLY;BYDAY=TH,FR"
    hours:
      - "15:00-21:00"
  - pattern: "FREQ=WEEKLY;BYDAY=SA"
    hours:
      - "06:00-09:00"
      - "15:00-19:00"
  - pattern: "FREQ=WEEKLY;BYDAY=SU"
    hours:
      - "06:00-09:00"
---
```

- A block opens its days, so leave them out of the main `pattern`. A day in both
  has both sets of hours.
- With blocks and no main `pattern`, only the days in the blocks are open.
- A block without `hours` uses `working_hours`.
- A date in `non_working` stays closed.
- Blocks need a weekly rule with a list of days. Others, such as every second
  week, are ignored and the preview says so.

**A full working day counts as one day**, whether it has three hours or seven.
Half of Saturday and half of Monday evening are both half a day. Tooltips show the
hours next to durations and float when days differ, and the CSV export adds them.

**Moving work between long and short days.** A task with times keeps its hours, so
seven hours on Saturday become three weekday evenings. A task with dates only
keeps its number of days. Turn on **Snap moves to working time** for this. Without
it, a dragged task keeps its clock times even if the new day is closed then.

Versions 0.3.4 to 0.3.7 ignore `availability` and treat those days as closed.
Update every device, and the CLI, before you rely on it. If an older version saves
its settings, it also drops the entries in **Hours for some days**.

### Choosing when to skip time off

Both controls start off and can be used independently.

- **Schedule in working time** places generated work and automatic pushes
  within the working calendar. Turning it on leaves existing dates alone.
- **Snap moves to working time** skips closed periods during manual moves
  and resizes. With the Workshop calendar, moving an all-day task one day
  forward from Thursday 31 December lands on Saturday 2 January. Friday is
  a holiday.

Upgrading preserves an existing single working interval, weekday selection
and unnamed holidays. Previously the chart shaded Saturday and Sunday even
when you worked those days. It now shades your actual days off.

### Giving projects and tasks their own calendars

Teams can keep different weeks, and a side project can run in the evenings.
Write one [calendar note](#using-a-markdown-calendar) for each set of hours. This
one covers Monday to Thursday evenings.

```yaml
---
tngantt: calendar
description: Evenings
pattern: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH"
working_hours:
  - "18:00-21:00"
---
```

1. Under **Working calendar** in settings, turn on **Project and task calendars**.
2. In **Project calendars**, click **Add project**. Enter the full path of the
   project note, such as `Projects/Side project.md`, and of its calendar note,
   such as `Calendars/Evenings.md`. Check the summary and click **Apply**.
3. To allow exceptions, enter a property name such as `calendar` in **Task
   calendar property**. Then link a calendar from any task that needs one.

```yaml
calendar: "[[Calendars/Evenings]]"
```

Each task follows one calendar. A link on the task comes first, then the calendar
of its project, then the vault's working calendar. Hover over a bar or open the
task menu to see which one applies and why. Shading, durations, dependencies,
float, workload and exports all use it.

**When a task needs a calendar.** A task in two projects with different calendars
has no clear answer. The same goes for a link that is broken or matches several
notes. The row gets a warning with the reason and the remedy. Until you fix it,
the chart draws the task on the vault's calendar and automatic changes leave it
alone. Linking a calendar from the task settles a disagreement between projects.

**Saved dates stay put.** Assigning a calendar or editing its note never moves a
task. If a task now sits on a closed day, drag it or ask for a new plan. If a
calendar changes while the chart is waiting for you to confirm an edit, the chart
writes nothing and asks you to check the new dates.

**Delays belong to the task that waits.** They count in its working hours. Say
Design ends on Monday at 17:00 and an evening task waits for it.

| Delay | The evening task can start |
| --- | --- |
| none | Monday 18:00 |
| `+2h` | Monday 20:00 |
| `+3h` | Tuesday 18:00 |

A delay stored as `P1D` always means 24 working hours. That is eight evenings on
this calendar.

**Going back to one calendar.** Turn off **Project and task calendars**. Every
task follows the vault's calendar again. No note changes, and your choices are
kept in case you turn it back on.

Everyone shares the same time zone. Calendars describe working hours only. They
create no events and do not block out time.

#### Example with two teams

The [two-team example](examples/two-teams/README.md) is a small made-up plan to
copy into an empty vault. A studio hands over to a workshop that is open on
Saturdays.

![Six tasks for two teams. The studio's Design ends on Thursday 31 December. The workshop's Build follows on Saturday 2 January, while Delivery waits for Monday because it follows the studio.](images/two-teams.png)

Design ends on Thursday and everyone is off on Friday. The workshop starts Build
on Saturday. Delivery is workshop work too, but its own link to the studio's
calendar moves it to Monday.

## Filtering and grouping

The filter row narrows the chart to what you care about.

- The **search box** matches task names.
- Each **facet menu** — project, status, priority, context, tag, the resource property,
  and every user field you have defined in TaskNotes — selects values to keep. A field
  of your own, such as `initiative`, gets its own menu automatically, after the
  built-in ones. When the window is narrow the menus wrap onto a second row.

The resource-property menu is named after the property: **Assignee** by default, or the
property's own name if you change it. If that property is one the bar already lists —
`contexts`, say — it is not offered twice.

Values within one facet are ORed; facets are ANDed. So *the in-progress and up-next
tasks, on these two projects, under the Company Growth initiative* is three facets,
each narrowing the last.

Each menu shows how many tasks a value would give you, counted against the **other**
facets — the number tells you what selecting it would actually do now. A value that
would return nothing is not listed. Absence is selectable: **No project** finds tasks
nobody has filed, **No initiative** finds the ones with that field blank.

**Grouping** is separate from filtering. Group by project, status, priority, context or
the resource property, or turn it off for a flat list. The resource grouping reads
**Assignee** by default, or **Resource (contexts)** — naming the property — if you have
pointed it at something else.

Every group has a **checkbox** to switch it out of the chart, and the toolbar has one
button to **collapse or expand every group** at once. A switched-off group keeps its
header, greyed, so you can switch it back on.

Filters, hidden groups and collapse state all persist across reloads.

## Editing the plan

Hover over an editable bar to see two vertical handles. The handle under the
pointer grows and the cursor changes to a double arrow. On very short tasks
the handles sit just outside the bar, leaving the centre free to drag.
The round dots farther out create dependencies. Turn off **Select** to resize.

![A task from 09:15 to 10:45 with its right resize handle highlighted and round dependency dots outside both ends.](images/resize-handles.png)

| Gesture | Effect |
| --- | --- |
| Drag the centre of a bar | Move the task and preview any dependent changes |
| Drag the left handle | Change the start (`scheduled`) |
| Drag the right handle | Change the finish (`due`) |
| Drag a connector dot or Shift-drag between bars | Create a dependency |
| Click a dependency arrow | Select the link or choose among overlapping links |
| Double-click an arrow | Inspect dependencies and open either note |
| Right-click an arrow | Inspect, edit or remove a dependency |
| Double-click a task | Open the task note |
| Ctrl/Cmd + scroll | Zoom the timescale |
| Click an edge arrow | Scroll to a task that is off screen |

At **Hour**, resizing a bar or moving a timed task uses the **Hourly increment**. The
default is 15 minutes. For example, drag 09:15–10:45 one step right to
preview 09:30–11:00. Release to save, or press Esc to cancel. Rounding applies
to the change, so a start at 09:07 moves to 09:22. Use **Undo** to restore the
previous times and **Redo** to reapply the move.

Dragging the centre of a date-only task still moves it by whole days. At
**Hour**, dragging its right handle one step left changes a midnight finish
to 23:45 with the default increment. With **Working hours only**, the same
gesture moves a 17:00 finish to 16:45. Other scales and the task menu use days.

For an estimated bar, the chart may propose saving both times to keep the
opposite end in place. The chart asks before adding clock times,
including when a timed group move affects an all-day task. Declining leaves
all notes unchanged. Undo restores the original dates and any missing fields.

### Moving several tasks together

1. Click **Select** beside the Task heading or press **S** with the chart focused.
2. Click rows or bars to add or remove individual tasks. To select a group, drag
   from empty space on the timeline. Every bar the box touches is selected.
   Hold Shift, Ctrl or Cmd while drawing another box to add to the selection.
3. Drag any selected bar or press ← or →. The dragged or focused task sets the
   step. With snapping enabled, spacing follows working time. **Undo last change** reverses the
   whole move, including any changes made by automatic cascading.
4. Press **Esc** or click the selection count to leave Select mode. During a
   drag, Esc cancels just that drag. Leave Select mode to resize or link tasks.

A task shown under several groups moves only once. Filtering or collapsing a
group removes a task from the selection if none of its rows remain in the chart.

### Task menu and dependencies

Right-click a task row or bar, or press **Shift + F10** on the focused task.
You can open the note, find its bar on the timeline, show its dependencies,
change the selection or move the task a day earlier or later. When you open
the menu on a selected task, the move applies to the whole selection.

**Find a link.** Outside task Select mode, hover over an arrow to see the
**predecessor → successor**, relationship and time gap. Click to keep the
link highlighted. If several arrows share a line, choose the pair you want.
Repeated names include the note paths. Press **Enter** or double-click the
line to inspect the connection and open either note. From the keyboard, focus
a task, press **Shift + F10** and choose **Show dependencies**.

**Remove a link.** Right-click the arrow and choose **Remove dependency**,
or press **Delete** or **Backspace** with a link selected and the chart
focused. The task notes, dates and other links stay in place. Hovering alone
never selects a link. Press **Esc** to clear the selection.

**Edit a link.** Choose **Edit dependency** from the arrow menu or use the
pencil in the inspector. Choose a relationship and enter a delay such as
`+2h` or a lead such as `-30m`. Decimal hours must equal whole minutes.
For example, `2.05h` means 2 hours and 3 minutes. Clear the field for no offset. A type-only
change keeps the original duration. Saving changes the link without moving
either task. Check the conflict indicators if the new rule affects your plan.

**Create a link.** Hover over a bar to reveal dots just beyond its ends.
Drag from a dot to the start or finish of another task. Right to left means
finish-to-start. Left to left means start-to-start. The preview shows the
relationship before you release. Shift-drag still works. A red line indicates
an invalid drop, including a duplicate, self-link or cycle. A chain can
include tasks outside the current Bases filter. Press **Esc** to cancel.

Read-only charts allow inspection. Each successful link change counts as one
Undo step. If a dependency has changed elsewhere, has duplicate entries or
cannot be saved safely, check the successor's properties and refresh before
trying again. TaskNotes can convert bare links into structured entries when
it saves the list. If saving would discard a custom link label anywhere in
that list, the chart leaves the note untouched.

### Undo and redo

Use **Undo** and **Redo** next to **Today** in the chart toolbar. Hover over
either button to see the change it will affect. The same controls appear above
Bases charts and editable embeds. You can also run **Undo last change** and
**Redo last change** from the command palette.

With the timeline focused, press **Cmd+Z** on Mac or **Ctrl+Z** on Windows and
Linux to undo. Add **Shift** to redo. **Ctrl+Y** also works for redo. These
shortcuts leave text editing in notes and filter fields alone.

All charts in this vault share the last 50 successful changes in the current
plugin session. Moves, resizes, dependency edits and baseline changes are
included. A group move, cascade or scheduling batch counts as one action.
Changing filters, zoom or selection leaves the history untouched.

If a change partly fails, fix the problem and use the same button again to
retry just the remaining tasks. A new successful edit clears Redo. Reloading
the plugin clears both histories.

If the chart cannot verify a dependency change, use **Undo** once the task
note is readable again. There's no need to repeat the removal. Undo checks
which links were saved and leaves the note alone if it finds a conflicting edit.

### Safety

These settings control writes to your notes.

- **Safe mode** is off by default. Turn it on from the command palette or settings
  to block task edits, including baseline changes, Undo and Redo. A banner shows when it is on.
- **Confirmation** for any change touching more than the threshold number of tasks
  (default 10). The dialog lists every edit, not just a count.

All date changes go through TaskNotes' own API, so it keeps `dateModified`, its caches
and its other views correct.

## Critical path and conflicts

Turn on **Highlight the critical path** (the ⚡ button) to outline the chain that
determines each project's end date, and to add a **Float** column showing the working
days a task can slip before it delays that end.

Float is measured **per connected group of dependencies**, not across the whole vault.
A vault is usually many independent plans, and measuring an April chain's slack against
an August deadline it has nothing to do with would make float meaningless. A task with
no dependencies at all is never called critical — being alone in a network of one is
not information.

If tasks [follow their own calendars](#giving-projects-and-tasks-their-own-calendars),
float counts in the working days of each task. Three days on a three-hour evening
calendar are nine hours. Hover over the value to see which calendar it uses.

**Conflicts.** A red marker flags an open task whose dates conflict with a dependency.
The banner counts that task once, even if several links conflict. Hover over the bar
to see all the conflicts. Completed and archived tasks still constrain later work.
Rescheduling leaves their dates alone and the chart skips warnings on those tasks.

In the standalone chart, **Reschedule** shows how many tasks would move later,
including any tasks further down the chain. For example, fixing one conflict can
move three tasks. The button appears only when editing is available and at least
one task can move. Review fixed milestones and invalid dates manually.

Changes above your confirmation threshold are listed before you approve them.
One **Undo** reverses the whole operation.

**Circular dependencies** are detected, excluded from scheduling, and named in a banner.
Nothing else surfaces these, and they are silent deadlocks: two tasks each blocked by
the other can never start.

The banner offers **Break the loop**, which removes one dependency from each circular
chain. It picks the entry the dates contradict most — where the predecessor finishes
furthest after the successor starts. In a two-task deadlock the task scheduled first is
almost never the one that genuinely waits, so the entry claiming it does is the error.

This always asks first, whatever your confirmation threshold, and names exactly which
dependency goes. Deleting one destroys a statement about the work, and no heuristic
should do that unasked.

**Cascade** (the → button, off by default) makes a drag also push the tasks that depend
on the one you moved. Successors are only ever pushed *later*, never pulled earlier — a
gap between two tasks is usually deliberate, and the dependency graph cannot know why.

## Capacity

The 📊 button adds a daily load histogram beneath each group: how many working minutes
that group is carrying each day, against the capacity you set. Days over capacity are
red, and a dashed line marks the limit.

Load comes from `timeEstimate`, spread across the working days each bar covers in
proportion to the hours available on each. **Tasks with no estimate contribute nothing**
and are counted in a banner — inventing a number would make the chart look
authoritative while being fiction.

If tasks [follow their own calendars](#giving-projects-and-tasks-their-own-calendars),
each one is spread over its own hours. A person's tasks still add up to one total.
Eight hours in the day job and three in the evening make eleven, measured against
the same limit. If one team is closed for a day, only its work drops out.

The banner also lists work that does not fit. An estimate with no working time
between its dates counts on no day. One that is longer than the time between its
dates still counts in full.

The **Unassigned** bucket is never flagged as over capacity. It holds every task nobody
owns, and measuring that pile against one person's working day reports arithmetic, not
information. Give it an explicit override if you do want it checked.

Set **Resource property** (default `assignee`) and per-resource capacity in settings —
`Team = 1920` for a team of four, for instance.

It does not have to be a person. `contexts`, `projects`, `tags`, `status`, `priority`
or any property of your own all work, and whichever you pick is used consistently: the
load chart measures it, the resource grouping groups by it, and the filter bar offers a
facet named after it.

A banner above the chart says which property is in use and how many tasks carry a value
for it. If none do — the default `assignee` in a vault where nothing is assigned — it
says so and points at the setting, because otherwise "nothing is over capacity" and
"there is nothing to measure" look identical.

### Levelling

When a resource is over capacity, a banner offers to **Level them**. It pushes the
least important task with the most slack off each overloaded day, repeating until
nothing is over capacity.

Three things it will not do:

- **It never moves a task earlier.** Closing a gap is a different decision, made for
  reasons the capacity numbers cannot see. The problem being solved is a day that is
  too full.
- **It never leaves a dependency broken.** Pushing a task past its successors is what a
  naive levelling pass does; after each round this one pushes whatever it displaced by
  the least amount that restores the constraint.
- **It leaves existing conflicts alone.** Use **Reschedule** on the dependency
  warning to resolve them separately.

It goes through the same gates as every other write: safe mode blocks it, anything over
the confirmation threshold lists every change first, and one undo reverses the lot.

The banner only appears while the load chart is on, because a button that fixes a
problem you cannot see is a trap.

## Charts inside a note

A fenced `tngantt` block draws a live chart wherever you put it — which is what to do
with a project note that has been carrying a hand-drawn timeline.

````markdown
```tngantt
project: PRJ-01 Website Relaunch
zoom: week
height: 320
groupBy: none
```
````

Filters are the same ones the filter bar offers: `project`, `status`, `priority`,
`context`, `tag`, `assignee` (the resource property), and any user field your TaskNotes setup defines
(`initiative:` in the reference vault). Comma-separate for several values, and use
`none` for the "no project" bucket. `text:` searches titles.

A project is matched by any part of its name, so `project: Relaunch` finds
*PRJ-01 Website Relaunch*. If a name exactly matches one project, only that one is
used.

Display options include `zoom` (hour, day, week, month, quarter), `groupBy`, `sort`, `height`,
`rowHeight`, `gridWidth`, and the toggles `dependencies`, `arrowheads`, `critical`,
`violations`, `completed`, `archived`, `capacity`, `baseline`.

The chart is **read-only** unless you add `editable: true`. An embedded chart is
usually being read rather than edited, and a stray drag would rewrite a date in a note
you were only scrolling past.

If a line cannot be read — a misspelt option, or a filter matching no task — the block
says so in place of the chart rather than quietly drawing the wrong thing.

**What a block takes from your settings.** Your working calendar, capacity and display
preferences, unless the block overrides them. Not the main chart's state: its filters,
switched-off groups and collapsed groups stay in the main chart. A block shows what its
own lines ask for, so the same block looks the same in every vault.

A few more examples:

````markdown
```tngantt
initiative: Company Growth
status: backlog, in-progress
zoom: month
critical: true
```
````

````markdown
```tngantt
project: none
groupBy: priority
height: 240
```
````

The first is one initiative's open work across all its projects, with the critical
path outlined. The second is every task nobody has filed under a project, grouped by
priority.

## Baselines and progress

**Set baseline for all tasks** snapshots where every task currently sits. Each bar then
carries a thin grey baseline beneath it, and the grid gains a **Δ** column showing
working days later (+) or earlier (−) than that snapshot. **Clear baseline from all
tasks** removes it.

Baselines are only ever written when you ask. Re-taking one automatically on every edit
would destroy the thing it exists to measure.

They live in your task frontmatter under `ganttBaselineStart` and `ganttBaselineEnd`
(renameable in settings). Those are this plugin's own properties, not TaskNotes', so
they are written directly rather than through its API — which is also why they survive
if you uninstall this plugin.

Choose two different properties dedicated to baselines. TaskNotes fields, including
custom mappings, and reserved properties such as `tags` and `ganttMilestone` are
protected. A note with incomplete or changed baseline values is skipped so you can
inspect it before trying again.

**Progress** shading comes from the first source that can answer:

1. The status is flagged complete → 100%
2. Body checklist items
3. Time tracked against the estimate
4. Position in your status list

A task where none of those know anything shows **no** progress rather than 0% —
"nothing recorded" and "no work done" are different claims. You can change which source
is tried first in settings.

## Export

**Export chart** saves what is currently on screen into your vault.

| Format | Use |
| --- | --- |
| SVG | Vector; scales and prints cleanly, task names are real text |
| PNG | A picture, for somewhere that cannot show SVG |
| CSV | The table behind the chart, with float, baseline and variance |
| Mermaid | A fenced ` ```mermaid ` block — Obsidian renders it, so a project note gets a live timeline |

Exports respect the current filter. SVG and PNG follow the current timescale
and working-hours view. If an hourly image would be too large, filter to a
shorter range or zoom out to Day and try again.
If the filename already exists, the new file gets a suffix such as ` (2)`. This also
applies to the data report at the vault root.

The CSV marks which dates were inferred, so a spreadsheet built from it cannot mistake
a guess for something you entered.

## Keyboard and touch

The chart is fully operable without a pointer. Click it, or tab to it, then:

| Key | Effect |
| --- | --- |
| ↑ / ↓ | Move between tasks |
| Home / End | First / last task |
| Ctrl/Cmd + Z | Undo the last chart edit |
| Ctrl/Cmd + Shift + Z or Ctrl + Y | Redo the last undone edit |
| S | Toggle Select mode |
| Space | In Select mode, add or remove the focused task |
| Shift + ↑ / ↓ | In Select mode, extend the selection by one task |
| Ctrl/Cmd + A | In Select mode, select all tasks in expanded groups, including those off screen |
| ← / → | Move the selection one step or pan the timeline when there is no selection |
| Shift + ← / → | Outside Select mode, move the focused task one step |
| Alt + ← / → | Outside Select mode, resize the end by one step |
| Alt + Shift + ← / → | Outside Select mode, resize the start by one step |
| Esc | Cancel a drag, clear the selected dependency or exit Select mode |
| Shift + F10 or Menu key | Open the focused task's menu |
| Enter | Inspect the selected dependency, open the task note or toggle the group |
| Delete or Backspace | Remove the explicitly selected dependency with the chart focused |

A step is one day, or the **Hourly increment** at Hour for resizes and timed moves.
On a touch screen, pinch to zoom the timescale.

## Settings reference

These options appear at the top of the tab.

| Setting | Default | What it does |
| --- | --- | --- |
| Safe mode | off | Makes the chart read-only |
| Confirm changes above | 10 | Ask before a change touching more tasks than this |
| Show changelog after updates | on | Show release notes once after an upgrade. Use **View changelog** to see the history at any time. |

### Working calendar

| Setting | Default | What it does |
| --- | --- | --- |
| Calendar source | Local settings | Use the local calendar or a [Markdown note](#using-a-markdown-calendar) |
| Working days | Mon–Fri | Weekdays that carry working hours |
| Working hours | 09:00–17:00 | One or more ordered time intervals per working day |
| Hours for some days | none | Weekdays with [hours of their own](#setting-different-hours-for-some-days) |
| Holidays | none | Closed dates in `YYYY-MM-DD` format with optional names |
| Working week | 40 hours | Summary of the active weekly pattern before holidays |
| Schedule in working time | off | Place automatically scheduled work in open periods |
| Snap moves to working time | off | Skip closed periods in manual moves and resizes |
| Hourly increment | 15 minutes | Choose 15 minutes, 30 minutes or 1 hour |
| Project and task calendars | off | Let projects and tasks [follow their own calendars](#giving-projects-and-tasks-their-own-calendars) |
| Project calendars | none | The calendar note for each project note |
| Task calendar property | none | Property that links a calendar for one task, such as `calendar` |

### Dates and durations

| Setting | Default | What it does |
| --- | --- | --- |
| Due date is inclusive | on | A task due the 16th finishes at the end of the 16th |
| Default duration | 480 min | Span for a task with a date but no estimate |

### Dependencies

| Setting | Default | What it does |
| --- | --- | --- |
| Show dependency lines | on | The connectors between tasks |
| Show arrowheads | on | The heads on their ends |

### Scheduling

| Setting | Default | What it does |
| --- | --- | --- |
| Highlight the critical path | off | Outline the critical chain, add a Float column |
| Flag dependency conflicts | on | Show markers and a banner for open tasks with conflicting dates |
| Cascade dependents | off | Dragging a bar also pushes what depends on it |

### Appearance

| Setting | Default | What it does |
| --- | --- | --- |
| Row height | 28 px | Height of each row in the chart and task list |

### Baseline and progress

| Setting | Default | What it does |
| --- | --- | --- |
| Show baseline | on | Ghost bar and Δ column |
| Baseline properties | `ganttBaselineStart` / `ganttBaselineEnd` | Where baselines are stored |
| Progress source | Status | Which signal is tried first |

### Capacity

| Setting | Default | What it does |
| --- | --- | --- |
| Show load histogram | off | Daily load bar chart per group |
| Capacity per day | 480 min | Working minutes a resource absorbs per day |
| Capacity overrides | none | `Name = minutes`, one per line |

### Export

| Setting | Default | What it does |
| --- | --- | --- |
| Export folder | vault root | Where exports are saved |

### Grouping

| Setting | Default | What it does |
| --- | --- | --- |
| Resource property | `assignee` | Property the load chart, resource grouping, resource filter and levelling measure against. Any property works — `contexts`, `projects`, or one of your own |
| Show archived tasks | off | Include tasks TaskNotes has archived |

## Troubleshooting

**Run the data report first.** The command **Write data report** creates a note
describing everything the plugin can see: the connection to TaskNotes, your statuses
and user fields, the filter menus it will offer and how many values each has, task
counts, date coverage, dependency types, dangling links and cycles. Most questions
below are answered by it.

**A filter for one of my own fields is missing.** Check the report's **Filter facets**
table. If the field is listed there, reload Obsidian. If it is not, the field is not
defined in TaskNotes' settings — a frontmatter property only becomes a filter once
TaskNotes knows about it as a user field.

**The levelling banner never appears.** It only appears while the load chart is on and
a resource is actually over capacity. The load-chart banner says which property is
being measured and how many tasks carry it; if that is very few, set **Resource
property** to something your tasks fill in, such as `contexts`.

**A `tngantt` block shows an error instead of a chart.** That is the block telling you
which line it could not use — a misspelt option, a value outside the allowed list, or a
filter that matches no task. Fix the line and the chart appears.

**A `tngantt` block shows no tasks.** Its filters match tasks that are all hidden by
something else in the block — `completed: false`, or `archived` left off for archived
work. Remove options one at a time to find which.

**A task is missing.** Check that it carries your TaskNotes task tag (`#task` by
default), is not in an excluded folder, and is not filtered out — the banner reports how
many tasks the filter is hiding. Archived tasks are hidden unless you turn them on.

**A task needs a calendar.** Hover over the warning on its row. Either its link does
not lead to one valid calendar note, or its projects follow different calendars. Fix
the link, or link one calendar from the task.

**Working hours only will not stay on.** A task on this chart needs a calendar. The
chart keeps the full day until it is fixed, so that no working time is hidden.

**A task has a name but no bar.** Its bar is off screen. Look for the small arrow at the
left or right edge of its row and click it.

**The chart says read-only.** Either safe mode is on, or the plugin could not reach
TaskNotes' API. The banner says which. Without the API the chart still renders from your
vault, but nothing can be edited. If TaskNotes was updated or disabled while the chart was open,
the chart reconnects by itself a moment after TaskNotes is running again.

**My `blockedBy` entries changed format.** TaskNotes accepts two shapes — a bare
`"[[link]]"` and a `{uid, reltype}` mapping — and its own serializer normalizes to the
second whenever it writes a task. So the first time you edit a task that used the bare
form, those entries get rewritten. No dependency is lost; only the formatting changes.
This is TaskNotes' behaviour, not this plugin's.

**Bars look a day out.** Check **Due date is inclusive**. On, a task due the 16th
finishes at the end of the 16th; off, at the start of it.

**A project group shows a warning triangle.** The project note that tasks link to does
not exist. The tasks are still shown — either create the note or fix the links.

**A banner reports a circular dependency.** Two or more tasks each block the other, so
none can start. Open the named tasks and remove one of the `blockedBy` entries.

## Updating

### Moving from TaskNotes Gantt 0.2.0 or earlier

Starting with 0.3.0, **TaskNotes Gantt Planner** uses the ID
`tasknotes-gantt-planner`. The old ID `tasknotes-gantt` belongs to a different
community plugin. The planner and its command-line tools leave that folder alone.

1. Check the old folder's `manifest.json`. Continue only if the name is
   **TaskNotes Gantt** and the author is **Alin Morosanu**. If the folder belongs
   to another project, leave it in place and install the planner separately.
2. Disable the old plugin, close Obsidian and move that old folder outside your
   vault as a backup.
3. Install the planner in `.obsidian/plugins/tasknotes-gantt-planner/` using
   the [manual installation steps](../README.md#install). If you use a custom
   configuration folder, substitute its name for `.obsidian`.
4. To keep your settings, copy only `data.json` from the verified backup into
   the new folder before enabling the planner. Back up any existing planner
   settings first. Check safe mode and your working calendar before editing.
5. Reopen Obsidian, enable **TaskNotes Gantt Planner** and run **Open chart**.
   Reassign custom hotkeys if needed. Existing notes, `tngantt` blocks and Bases
   views need no changes.

### Later updates

After an update, **What’s new** shows the changes since the last version you
used in this vault on this device. The notes are bundled with the plugin and
work offline. Use **Done** or Esc to close the dialog. Turn off **Show after
updates** in the dialog or **Show changelog after updates** in settings to
skip it in future.

Open the command palette and run **TaskNotes Gantt Planner: Show changelog**
to read the full history. You can also choose **View changelog** in settings.
Older versions did not record the installed version. On the first upgrade
from one of those versions, existing settings let the planner show the latest
release. Without saved settings it starts quietly, as on a fresh install.

What changed in each version is in [the changelog](../CHANGELOG.md). Versions follow
[Semantic Versioning](https://semver.org): while the version starts with `0.`, a change
to the second number (0.1 → 0.2) may need you to adjust something — a renamed option, a
changed block syntax — and the changelog says what. A change to the third number
(0.1.0 → 0.1.1) is safe to take: fixes and additions only.

Settings carry over within the same plugin ID. When an option is renamed, your saved value is
moved to the new name automatically.
