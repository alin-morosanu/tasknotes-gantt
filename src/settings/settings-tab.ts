import { editCalendarRows, editCalendarSource, editProjectCalendars, weekSummary } from './calendar-editor';
import { calendarFrom } from './defaults';
import { baselineFieldError, calendarFieldError } from '../bridge/frontmatter';
import { App, Notice, PluginSettingTab, Setting } from 'obsidian';
import type TaskNotesGanttPlugin from '../main';
import { DAY_NAMES } from '../model/calendar-input';
import { addChangelogToggle } from '../ui/changelog';
import { PROGRESS_LABELS, PROGRESS_SOURCES, type ProgressSource } from '../model/progress';

// Structural types keep this file compatible with the pre-1.13 API declarations.
interface SettingsGroup {
  type: 'group';
  heading?: string;
  items: { name: string; desc: string; render: (setting: Setting) => void }[];
}

export class GanttSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private plugin: TaskNotesGanttPlugin
  ) {
    super(app, plugin);
  }

  private async save(): Promise<void> {
    await this.plugin.saveSettings();
    this.plugin.refreshAllViews();
  }

  private async saveBaselineName(
    key: 'baselineStartField' | 'baselineEndField', input: HTMLInputElement
  ): Promise<void> {
    const s = this.plugin.settings;
    const next = { ...s, [key]: input.value.trim() };
    const problem = baselineFieldError(
      { start: next.baselineStartField, end: next.baselineEndField },
      this.plugin.bridge.baselineCatalog ?? this.plugin.bridge.catalog,
      key === 'baselineStartField' ? 'start' : 'end', s.calendarField
    );
    if (problem) {
      new Notice(problem);
      input.value = s[key];
      return;
    }
    s[key] = next[key];
    await this.save();
  }

  private async saveCalendarField(input: HTMLInputElement): Promise<void> {
    const s = this.plugin.settings;
    const name = input.value.trim();
    const problem = calendarFieldError(name, this.plugin.bridge.catalog,
      { start: s.baselineStartField, end: s.baselineEndField });
    if (problem) {
      new Notice(problem);
      input.value = s.calendarField;
      return;
    }
    s.calendarField = name;
    await this.save();
  }

  /** Obsidian 1.10–1.12 calls display directly. Share the same controls with search. */
  display(): void {
    this.containerEl.empty();
    for (const group of this.getSettingDefinitions()) {
      if (group.heading) new Setting(this.containerEl).setName(group.heading).setHeading();
      for (const item of group.items) {
        const setting = new Setting(this.containerEl).setName(item.name);
        if (item.desc) setting.setDesc(item.desc);
        item.render(setting);
      }
    }
  }

  getSettingDefinitions(): SettingsGroup[] {
    const s = this.plugin.settings;
    const groups: SettingsGroup[] = [];
    let items: SettingsGroup['items'] = [];
    groups.push({ type: 'group', items });
    function section(heading: string) {
      items = [];
      groups.push({ type: 'group', heading, items });
    }
    function row(name: string, desc: string, render: (setting: Setting) => void) {
      items.push({ name, desc, render });
    }

    row('Safe mode', 'Make the chart read-only. Dragging a bar will not change any note. Turn this on if you want to explore without risk.', (setting) => {
      setting.addToggle((toggle) =>
        toggle.setValue(s.safeMode).onChange(async (value) => {
          s.safeMode = value;
          await this.save();
        })
      );
    });

    row('Confirm changes above', 'Ask before applying a change that touches more than this many tasks. The dialog lists every edit.', (setting) => {
      setting.addSlider((slider) =>
        slider
          .setLimits(1, 50, 1)
          .setValue(s.confirmThreshold)
          .onChange(async (value) => {
            s.confirmThreshold = value;
            await this.save();
          })
      );
    });

    row('Show changelog after updates', 'See what changed the first time a new version loads.', setting => {
      setting.addButton(button => button.setButtonText('View changelog').onClick(() => this.plugin.showChangelog()));
      addChangelogToggle(setting, this.plugin);
    });

    section('Working calendar');

    let preview: Setting | undefined;
    const week = () => this.plugin.calendarProblem ?? weekSummary(calendarFrom(s));
    const updateCalendar = async () => {
      await this.save();
      preview?.setDesc(week());
    };
    row('Calendar source', 'Choose local settings or a read-only Markdown note. A note replaces local holidays and can override weekdays and hours.',
      setting => editCalendarSource(setting, s, path => this.plugin.previewCalendar(path), updateCalendar));
    row('Working days', 'Local weekdays for estimates. Notes without a weekly pattern also use these days.', () => {});

    for (let day = 0; day < 7; day += 1) {
      row(DAY_NAMES[day] ?? String(day), '', (setting) => {
        setting.addToggle((toggle) =>
          toggle.setValue(s.workdays[day] === true).onChange(async (value) => {
            const next = [...s.workdays];
            next[day] = value;
            // Every day off would make duration arithmetic meaningless, so the last
            // one cannot be turned off.
            if (next.some(Boolean)) {
              s.workdays = next;
              await updateCalendar();
            } else {
              toggle.setValue(true);
            }
          })
        )
        .settingEl.addClass('tng-setting-compact');
      });
    }

    row('Working hours', 'Use local times in order. End at 24:00 for midnight. Leave gaps for breaks.',
      setting => editCalendarRows(setting, 'hours', s, updateCalendar));

    row('Hours for some days', 'Days that differ from the hours above. Enter days such as SA or TH, FR, then their hours. Separate shifts with commas.',
      setting => editCalendarRows(setting, 'day-hours', s, updateCalendar));

    row('Holidays', 'Close a whole date, with an optional name.',
      setting => editCalendarRows(setting, 'holidays', s, updateCalendar));

    // Obsidian 1.13 keeps these definitions between visits, so the text is set again each time.
    row('Working week', week(), setting => { preview = setting.setDesc(week()); });

    row('Project and task calendars', 'Let projects and tasks follow their own calendar notes. Everything else keeps the working calendar above. Saved dates stay in place.', setting => {
      setting.addToggle(toggle => toggle.setValue(s.taskCalendars).onChange(async value => {
        s.taskCalendars = value;
        await this.save();
      }));
    });

    row('Project calendars', 'Enter the full path of a project note and the calendar note its tasks follow. Project notes are never changed.',
      setting => editProjectCalendars(setting, s, path => this.app.vault.getFileByPath(path)?.path === path,
        path => this.plugin.previewCalendar(path), () => this.save()));

    row('Task calendar property', 'Property that links a calendar for one task, such as "[[Calendars/Evenings]]". It overrides the project. Leave empty to turn this off.', setting => {
      setting.addText(text => {
        text.setPlaceholder('calendar').setValue(s.calendarField);
        text.inputEl.onchange = () => void this.saveCalendarField(text.inputEl);
      });
    });

    row('Schedule in working time', 'Start new work and automatic pushes during open hours. Existing dates stay in place.', setting => {
      setting.addToggle(toggle => toggle.setValue(s.workingDayScheduling).onChange(async value => {
        s.workingDayScheduling = value;
        await this.save();
      }));
    });

    row('Snap moves to working time', 'Skip closed periods when you move or resize a task manually.', setting => {
      setting.addToggle(toggle => toggle.setValue(s.snapToWorkingDays).onChange(async value => {
        s.snapToWorkingDays = value;
        await this.save();
      }));
    });

    row('Hourly increment', 'Use this step for timed moves and resizes at the hourly scale.', setting => {
      setting.addDropdown(dropdown => dropdown.addOptions({ '15': '15 minutes', '30': '30 minutes', '60': '1 hour' })
        .setValue(String(s.hourStepMinutes)).onChange(async value => {
          s.hourStepMinutes = value === '60' ? 60 : value === '30' ? 30 : 15;
          await this.save();
        }));
    });

    section('Dates and durations');

    row('Due date is inclusive', 'A task due on the 16th finishes at the end of the 16th. Turn this off if a due date means "by the start of that day".', (setting) => {
      setting.addToggle((toggle) =>
        toggle.setValue(s.dueDateInclusive).onChange(async (value) => {
          s.dueDateInclusive = value;
          await this.save();
        })
      );
    });

    row('Default duration', 'Span given to a task that has a date but no time estimate, in working minutes.', (setting) => {
      setting.addText((text) =>
        text.setValue(String(s.defaultDurationMinutes)).onChange(async (value) => {
          const minutes = Number(value);
          if (!Number.isFinite(minutes) || minutes <= 0) return;
          s.defaultDurationMinutes = minutes;
          await this.save();
        })
      );
    });

    section('Dependencies');

    row('Show dependency lines', 'Draw the connectors between tasks that depend on each other.', (setting) => {
      setting.addToggle((toggle) =>
        toggle.setValue(s.showDependencies).onChange(async (value) => {
          s.showDependencies = value;
          await this.save();
        })
      );
    });

    row('Show arrowheads', 'Draw the head at the end of each connector. Turn this off if the heads add too much ink on a dense chart; the routing still shows which end is which.', (setting) => {
      setting.addToggle((toggle) =>
        toggle.setValue(s.showArrowheads).onChange(async (value) => {
          s.showArrowheads = value;
          await this.save();
        })
      );
    });

    section('Scheduling');

    row('Highlight the critical path', 'Outline the chain of tasks that determines the project end date, and show a float column.', (setting) => {
      setting.addToggle((toggle) =>
        toggle.setValue(s.showCriticalPath).onChange(async (value) => {
          s.showCriticalPath = value;
          await this.save();
        })
      );
    });

    row('Flag dependency conflicts', 'Mark open tasks whose dates conflict with their dependencies and show a warning above the chart.', (setting) => {
      setting.addToggle((toggle) =>
        toggle.setValue(s.showViolations).onChange(async (value) => {
          s.showViolations = value;
          await this.save();
        })
      );
    });

    row('Cascade dependents', 'When you drag a bar, also push the tasks that depend on it. Successors are only ever moved later, never earlier.', (setting) => {
      setting.addToggle((toggle) =>
        toggle.setValue(s.cascadeDependents).onChange(async (value) => {
          s.cascadeDependents = value;
          await this.save();
        })
      );
    });

    section('Appearance');

    row('Row height', '', (setting) => {
      setting.addSlider((slider) =>
        slider
          .setLimits(18, 48, 2)
          .setValue(s.rowHeight)
          .onChange(async (value) => {
            s.rowHeight = value;
            await this.save();
          })
      );
    });

    section('Baseline and progress');

    row('Show baseline', 'Draw a thin bar under each task showing where it was baselined, and a variance column.', (setting) => {
      setting.addToggle((toggle) =>
        toggle.setValue(s.showBaseline).onChange(async (value) => {
          s.showBaseline = value;
          await this.save();
        })
      );
    });

    row('Baseline properties', 'Choose separate start and end properties for baselines. TaskNotes properties are reserved.', (setting) => {
      setting.addText((text) => {
        text.setPlaceholder('ganttBaselineStart').setValue(s.baselineStartField);
        text.inputEl.onchange = () => void this.saveBaselineName('baselineStartField', text.inputEl);
      })
      .addText((text) => {
        text.setPlaceholder('ganttBaselineEnd').setValue(s.baselineEndField);
        text.inputEl.onchange = () => void this.saveBaselineName('baselineEndField', text.inputEl);
      });
    });

    row('Progress source', 'Which signal decides how far along a task is. The first that can answer wins; the rest are tried in order after it.', (setting) => {
      setting.addDropdown((dropdown) => {
        for (const source of PROGRESS_SOURCES) {
          dropdown.addOption(source, PROGRESS_LABELS[source]);
        }
        dropdown.setValue(s.progressOrder[0] ?? 'status');
        dropdown.onChange(async (value) => {
          const first = value as ProgressSource;
          s.progressOrder = [first, ...PROGRESS_SOURCES.filter((v) => v !== first)];
          await this.save();
        });
      });
    });

    section('Capacity');

    row('Show load histogram', 'Add a daily load bar chart beneath each group in the chart.', (setting) => {
      setting.addToggle((toggle) =>
        toggle.setValue(s.showCapacity).onChange(async (value) => {
          s.showCapacity = value;
          await this.save();
        })
      );
    });

    row('Capacity per day', 'Working minutes a resource can absorb in a day. 480 is an eight-hour day.', (setting) => {
      setting.addText((text) =>
        text.setValue(String(s.defaultCapacityMinutesPerDay)).onChange(async (value) => {
          const minutes = Number(value);
          if (!Number.isFinite(minutes) || minutes <= 0) return;
          s.defaultCapacityMinutesPerDay = minutes;
          await this.save();
        })
      );
    });

    row('Capacity overrides', 'One per line, as "name = minutes". For example "Team = 1920" for four people.', (setting) => {
      setting.addTextArea((text) =>
        text
          .setValue(
            Object.entries(s.capacityOverrides)
              .map(([key, value]) => `${key} = ${value}`)
              .join('\n')
          )
          .onChange(async (value) => {
            const overrides: Record<string, number> = {};
            for (const line of value.split('\n')) {
              const match = /^(.+?)\s*=\s*(\d+)\s*$/.exec(line.trim());
              if (!match?.[1] || !match[2]) continue;
              const minutes = Number(match[2]);
              if (minutes > 0) overrides[match[1].trim()] = minutes;
            }
            s.capacityOverrides = overrides;
            await this.save();
          })
      );
    });

    section('Export');

    row('Export folder', 'Vault folder exports are saved to. Leave empty for the vault root.', (setting) => {
      setting.addText((text) =>
        text.setPlaceholder('Exports').setValue(s.exportFolder).onChange(async (value) => {
          s.exportFolder = value.trim();
          await this.save();
        })
      );
    });

    section('Grouping');

    row('Resource property', 'Frontmatter property the load chart, resource grouping and levelling measure ' +
          'against — whoever or whatever owes the work. `assignee` for people; ' +
          '`contexts`, `projects` or any property of your own also work.', (setting) => {
      setting.addText((text) =>
        text.setValue(s.resourceField).onChange(async (value) => {
          s.resourceField = value.trim() || 'assignee';
          await this.save();
        })
      );
    });

    row('Show archived tasks', '', (setting) => {
      setting.addToggle((toggle) =>
        toggle.setValue(s.showArchived).onChange(async (value) => {
          s.showArchived = value;
          await this.save();
        })
      );
    });
    return groups;
  }
}
