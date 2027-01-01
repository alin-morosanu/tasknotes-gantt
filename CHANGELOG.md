# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Release tags are bare versions (`0.1.0`, not `v0.1.0`), because Obsidian installs from
the release whose tag matches `manifest.json` exactly.

## [Unreleased]

## [0.3.10] - 2027-01-01

### Fixed

- The first drag, resize or link on a Bases chart works right after you use a note.
  Before, it did nothing and you had to do it again.

## [0.3.9] - 2027-01-01

### Fixed

- You can edit the chart again right after TaskNotes updates. Before, updating or
  switching off TaskNotes while the planner was running left the chart read-only,
  without a message, until you reloaded Obsidian. The chart now says when it is
  disconnected and reconnects by itself.
- An open Bases chart follows a change in the planner's settings straight away.

## [0.3.8] - 2027-01-01

### Added

- Set different working hours for some days, such as short weekday evenings and
  a longer Saturday with a break. Add them under **Hours for some days** in
  settings, or as `availability` blocks in a calendar note. Everything that uses
  working time follows them. Existing calendars give the same results as before.
- A full working day counts as one day, however long it is. Tooltips, the brief
  and the CSV export add hours when the days of a calendar differ.
- Try it with the [side project calendar](https://github.com/alin-morosanu/tasknotes-gantt/blob/0.3.8/docs/examples/Side-projects.md).

### Changed

- Calendar notes that already have `availability` blocks now follow them.
  Earlier versions ignored the blocks, so those days may open on your chart.
  Saved dates do not move.

### Fixed

- **Working week** in settings no longer shows an old total after you change the
  hours and come back to the page.

## [0.3.7] - 2027-01-01

### Added

- Give each project its own working hours and holidays, with exceptions for
  single tasks. Turn on **Project and task calendars** in settings. Shading,
  dependencies, critical path, float, scheduling and workload then follow the
  calendar of each task. If you leave it off, the chart shows the same dates
  and workload as before.
- See which calendar a task follows, and why, in its tooltip, its menu and the
  CSV export. If the calendar is missing or unclear, the chart explains how to
  fix it and automatic changes leave the task alone.
- A day job and a side project count towards one daily limit per person. The
  load chart also reports estimates that do not fit between their dates.
- The CLI and MCP tools follow the same calendars. If a calendar change alters a
  plan after you check it, they refuse to apply it and list the differences.
  Use `tng validate --out` to save a checked proposal.
- Try it with the [two-team example](https://github.com/alin-morosanu/tasknotes-gantt/blob/0.3.7/docs/examples/two-teams/README.md).

### Changed

- If the working calendar changes while the chart asks you to confirm an edit,
  nothing is written. Check the new dates and try again.

### Fixed

- Generated plans, **Cascade** and **Reschedule** no longer leave a conflict that
  they could have avoided. Before, whole-day dates could round a short delay
  away. Some generated plans get different dates as a result, even with one
  calendar. Dates you have already saved stay as they are.
- **Level them** no longer moves work into time when nobody is working, or past
  a link to a task that has to stay where it is.
- **Float** and the critical path are right for start-to-start and start-to-finish
  links, and for links with a lead. A task that set the end of its plan could show
  days of float and be left off the critical path. **Level them** uses float to
  choose what to move, so it may pick a different task in these plans.

## [0.3.6] - 2026-12-31

### Fixed

- Dependency warnings count each open task once. **Reschedule** shows how many
  tasks would move, leaves completed and archived tasks alone, and appears
  only when the chart can make a change.

## [0.3.5] - 2026-12-31

### Added

- See what changed after each update. Use **Show changelog** to read the
  release history offline. You can turn off automatic display in settings.

### Fixed

- In **Hour** view, hover over a bar and drag either handle to resize the
  task. This works for all-day tasks and tasks just a few minutes long.
  The chart asks before adding a time or saving an estimated start or end.

## [0.3.4] - 2026-12-31

### Added

- Zoom to **Hour** for timed tasks and estimates. Move or resize in 15, 30 or
  60-minute steps. **Working hours only** collapses breaks and days off, with
  markers to reveal tasks that fall inside them.
- Set split shifts, working days and named holidays in Settings or use a
  [calendar note](https://github.com/alin-morosanu/tasknotes-gantt/blob/0.3.4/docs/examples/Workshop.md).
  Choose whether automatic scheduling, manual moves or both should follow
  the calendar.
- The CLI and MCP snapshots include working intervals, holiday names and task
  durations in working minutes.

### Fixed

- The **Timescale** dropdown follows zoom gestures over the bars in both directions.
  Bases and embedded charts keep their own zoom.
- Shading follows the active calendar, including working Saturdays and weekday
  holidays. Work estimates, capacity and dependency checks account for breaks.
- Undo removes newly added date fields and restores blank template properties.
- Date edits, Undo and Redo check for newer changes before writing. A conflicting
  date stops the group so you can review the affected note.
- Invalid dates such as 31 February stay untouched when scheduling tasks.
- Moving a task across a holiday preserves its working duration. Scheduling a
  dependent uses the same milestone time that the chart reads from the note.

## [0.3.3] - 2026-12-30

### Added

- Click a dependency arrow to highlight both tasks. If arrows overlap, choose
  the connection by name. Press **Enter** to inspect it or open either note.
- Right-click an arrow to change the relationship, adjust the lead or lag, or
  remove the link. **Delete** and **Backspace** remove a selected link while
  the chart has focus. **Undo** and **Redo** keep the other dependencies intact.
- Drag the dots beside a task bar to link tasks by their start or finish.
  Shift-drag still works. The preview shows which relationship the drop creates.

### Fixed

- Undo can recover a dependency change when TaskNotes saves it but the chart
  cannot read the result. It checks the note again before restoring the link.
- Bases can reopen charts saved with a custom grouping. Gantt now uses its
  own `ganttGroupBy` setting so it leaves the built-in Bases grouping intact.

## [0.3.2] - 2026-12-24

### Added

- **Undo** and **Redo** now appear next to **Today** in the Gantt toolbar,
  above Bases charts and in editable embeds. Hover over a button to see
  which change it will affect.
- With the timeline focused, press **Ctrl/Cmd+Z** to undo and
  **Ctrl/Cmd+Shift+Z** to redo. Both actions are also in the command palette.
- Restore or reapply the last 50 changes to dates, dependencies and baselines
  across charts in the same vault. A group move or cascade counts as one
  action. Reloading the plugin clears the history.

## [0.3.1] - 2026-12-24

### Fixed

- Off-screen task arrows and their click targets stay clear of the vertical
  scrollbar, including overlay scrollbars on macOS.
- Task discovery skips folders excluded by TaskNotes before looking up cached
  metadata in Obsidian or opening notes in the CLI and MCP server.
- The CLI and MCP server support custom vault configuration folders through
  `TNG_CONFIG_DIR`. They also refuse to overwrite structured fields that Undo
  cannot restore.
- Screen-reader rows stay available and chart controls stay hidden in print
  without relying on partially supported CSS.

### Changed

- GitHub Actions now attests all three plugin files before publishing a release.
- The CLI and MCP server live under `scripts/` with their own type-aware checks.
  Their launch commands stay the same.

## [0.3.0] - 2026-12-24

### Changed

- **One-time migration for existing users.** TaskNotes Gantt is now
  **TaskNotes Gantt Planner**. Install it in `.obsidian/plugins/tasknotes-gantt-planner/`.
  Another community plugin uses the previous ID. Follow the
  [migration guide](https://github.com/alin-morosanu/tasknotes-gantt/blob/0.3.0/docs/user-guide.md#updating)
  to preserve your settings and reassign hotkeys. Existing task notes, Bases views
  and `tngantt` blocks continue to work.
- The standalone chart has its own view ID. The CLI and MCP server read settings
  only from the planner's folder.

## [0.2.0] - 2026-12-24

### Added

- Turn on **Select** to pick tasks individually or draw a box around bars.
  Drag a selected bar or press ← / → to move the group. One Undo restores the move.
- Hover over a dependency line to see which tasks it connects and in which
  direction. Click to inspect all connections that share the line.
- Right-click a task row or bar to open its note, find it on the timeline,
  inspect dependencies, change the selection or move tasks by a day.

### Changed

- Dependency lines now go around intervening bars. Monthly dividers are easier
  to see, with a heavier line at the start of each year, including in chart exports.

## [0.1.2] - 2026-12-21

### Added

- Day view now shows weekdays above the dates and planned time below the tasks.
  Days over the daily limit are highlighted. SVG and PNG exports include both rows.
- **Undo last change** covers date, baseline and dependency edits in the order you
  made them, most recent first. If part of an undo fails, retrying skips the tasks
  already restored.
- You can search for Gantt settings in Obsidian 1.13 and later.

### Fixed

- Project and group bars now line up with the first and last tasks, including tasks
  with exact times. All-day tasks no longer add an extra day to the group.
- Exports and data reports keep existing files and add a number to the new filename.
- Baselines reject reserved property names and skip notes whose values changed
  after the preview. Safe mode and read-only mode also block baseline changes.
- Disabling TaskNotes stops edits in open charts. Reloading the Gantt during startup
  no longer leaves a second connection behind.
- Chart rendering and input now use the chart's own window in pop-outs.

## [0.1.1] - 2026-11-02

### Added

- Screenshots in the README, taken from a vault of made-up projects that
  `scripts/demo-vault.mjs` builds.

### Changed

- The grouping that follows the resource property is named after it — "Resource
  (contexts)" — instead of always reading "Assignee", whatever the property was.

### Fixed

- A `tngantt` block could show its task list beside a blank timeline. The chart now
  redraws when its size changes, and when Obsidian's reading view briefly detaches a
  note's sections during layout.
- A `tngantt` block inherited the main view's switched-off groups, so a block with
  `groupBy: none` showed no tasks when the main view had hidden the ungrouped bucket.
- Error messages in a `tngantt` block show quoted options as code instead of literal
  backticks.
- Switching the load chart on from the toolbar now shows its banner and the **Level
  them** button straight away, instead of only after the next change to a note. The
  banners also follow filter changes.

## [0.1.0] - 2026-10-25

First public release.

### Added

- Gantt chart on two surfaces: a Bases view that inherits any `.base` file's filters,
  and a standalone tab covering the whole vault.
- `tngantt` code block that draws a live, scoped chart inside any note. Read-only
  unless the block says `editable: true`; a misspelt option is reported in place of
  the chart.
- Drag to reschedule, drag either end to resize, and Shift-drag to create a
  dependency, across all four ICS relation types.
- Critical path with float, dependency-conflict detection, cycle reporting and
  optional cascade, with one-click fixes for conflicts and circular chains.
- Daily load histogram per group against per-resource capacity, with a banner stating
  which property is being measured and how many tasks carry it.
- Resource levelling from the chart: push-only, dependency-safe, and undoable.
- Baselines with variance, and progress from checklists, tracked time or status.
- Filtering by project, status, priority, context, tag, the resource property and
  every TaskNotes user field — ANDed across facets, ORed within them.
- Export to SVG, PNG, CSV or Mermaid. CSV cells a spreadsheet would run as a formula
  are written as text.
- Safe mode, confirmation for bulk changes, and undo on every write path.
- Data report command listing what the plugin can see, including the filter facets it
  will offer.
- Headless CLI (`snapshot`, `doctor`, `validate`, `apply`, `schedule`) and an MCP
  server (`gantt_snapshot`, `gantt_validate`, `gantt_apply`, `gantt_schedule`) over the
  same scheduling engine, so an AI agent can read the plan, check a proposed change and
  write it. Writes are a dry run by default and return the proposal that undoes them;
  the MCP server is bound to one vault and never writes outside it.
- User guide, agent guide, tools reference, and architecture and development docs.

[unreleased]: https://github.com/alin-morosanu/tasknotes-gantt/compare/0.3.10...HEAD
[0.3.10]: https://github.com/alin-morosanu/tasknotes-gantt/compare/0.3.9...0.3.10
[0.3.9]: https://github.com/alin-morosanu/tasknotes-gantt/compare/0.3.8...0.3.9
[0.3.8]: https://github.com/alin-morosanu/tasknotes-gantt/compare/0.3.7...0.3.8
[0.3.7]: https://github.com/alin-morosanu/tasknotes-gantt/compare/0.3.6...0.3.7
[0.3.6]: https://github.com/alin-morosanu/tasknotes-gantt/compare/0.3.5...0.3.6
[0.3.5]: https://github.com/alin-morosanu/tasknotes-gantt/compare/0.3.4...0.3.5
[0.3.4]: https://github.com/alin-morosanu/tasknotes-gantt/compare/0.3.3...0.3.4
[0.3.3]: https://github.com/alin-morosanu/tasknotes-gantt/compare/0.3.2...0.3.3
[0.3.2]: https://github.com/alin-morosanu/tasknotes-gantt/compare/0.3.1...0.3.2
[0.3.1]: https://github.com/alin-morosanu/tasknotes-gantt/compare/0.3.0...0.3.1
[0.3.0]: https://github.com/alin-morosanu/tasknotes-gantt/compare/0.2.0...0.3.0
[0.2.0]: https://github.com/alin-morosanu/tasknotes-gantt/compare/0.1.2...0.2.0
[0.1.2]: https://github.com/alin-morosanu/tasknotes-gantt/compare/0.1.1...0.1.2
[0.1.1]: https://github.com/alin-morosanu/tasknotes-gantt/compare/0.1.0...0.1.1
[0.1.0]: https://github.com/alin-morosanu/tasknotes-gantt/releases/tag/0.1.0
