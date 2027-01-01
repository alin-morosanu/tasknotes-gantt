# Two teams, one plan

A studio works Monday to Friday. A workshop also works on Saturdays. Both close
on Friday 1 January 2027, and Avery works for both teams. All the data is made up.

## Set it up

1. Copy `Calendars`, `Projects` and `TaskNotes` into an empty vault with
   TaskNotes and TaskNotes Gantt Planner installed.
2. Open **Settings → TaskNotes Gantt Planner → Working calendar**. Turn on
   **Schedule in working time** and **Project and task calendars**.
3. Under **Project calendars**, click **Add project** and enter these pairs,
   then click **Apply**.

   | Project note | Calendar note |
   | --- | --- |
   | `Projects/Studio work.md` | `Calendars/Studio.md` |
   | `Projects/Workshop work.md` | `Calendars/Workshop.md` |

4. Enter `calendar` as the **Task calendar property**.
5. Open the chart at **Day**, group by **Project** and turn on the critical
   path and the load chart.

## What you should see

| Task | Calendar | Why | Date |
| --- | --- | --- | --- |
| Design | Studio | from Studio work | Thu 31 Dec |
| Build | Workshop | from Workshop work | Sat 2 Jan |
| Delivery | Studio | set on this task | Mon 4 Jan |
| Review | Studio | from Studio work | Mon 4 Jan |
| Brief | Studio | from Studio work | Tue 5 Jan |
| Repairs | Workshop | from Workshop work | Tue 5 Jan |

- Build and Delivery both wait for Design. Build starts on Saturday. Delivery
  belongs to the workshop too, but it follows the studio, so it waits for Monday.
- Avery has five hours of Brief and five hours of Repairs on Tuesday. That is two
  hours over an eight-hour limit, even though neither team is too busy.

## Things to try

**Move Build to the studio's hours.** Add `calendar: "[[Calendars/Studio]]"` to
`Build.md`. Its saved date stays on Saturday, and the load chart reports 8h with
no working time. Turn on **Cascade** and drag Build to Monday. Review moves to
Tuesday 5 January and Brief to Wednesday 6 January. One **Undo** puts all three back.

**Close one team for a day.** Add `2027-01-05` to `non_working` in `Studio.md`.
Avery's Tuesday drops to the five hours of Repairs. Brief stays where it is, and
its five hours are reported as having no working time.

**Make two projects disagree.** Add `"[[Projects/Studio work]]"` to Build's
`projects`. The chart asks for a calendar and names both projects. Link one from
the task to settle it.

**Go back to one calendar.** Turn off **Project and task calendars**. Every task
follows the vault's working calendar again. No note changes, and your choices
are kept in case you turn it back on.
