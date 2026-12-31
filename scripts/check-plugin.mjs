import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { publishedReleases } from './changelog.mjs';

const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const manifest = read('manifest.json');
const pkg = read('package.json');
const lock = read('package-lock.json');
assert.equal(manifest.id, 'tasknotes-gantt-planner');
assert.equal(manifest.name, 'TaskNotes Gantt Planner');
assert.equal(pkg.name, manifest.id);
assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
assert.equal(pkg.version, manifest.version);
assert.equal(lock.version, pkg.version);
assert.equal(lock.packages[''].version, pkg.version);
assert.equal(read('versions.json')[manifest.version], manifest.minAppVersion);
assert.equal(read('tools/obsidian-lint/node_modules/obsidian/package.json').version, manifest.minAppVersion);
assert.equal(manifest.isDesktopOnly, false);
for (const file of ['main.js', 'manifest.json', 'styles.css', 'bin/tng.mjs', 'bin/tng-mcp.mjs']) {
  assert.ok(statSync(file).size, file + ' is empty');
}

// Load the actual release bundle with just the host API, no Node globals or real vault.
const commands = new Map();
const cleanup = [];
class Plugin {
  manifest = manifest;
  loadData() { return Promise.resolve({}); }
  addSettingTab(tab) { this.settingsTab = tab; }
  addCommand(command) {
    assert.ok(!command.id.includes(manifest.id) && !commands.has(command.id));
    commands.set(command.id, command);
  }
  addRibbonIcon() {}
  registerView(type) { this.view = type; }
  registerMarkdownCodeBlockProcessor(language) { this.language = language; }
  registerBasesView(type, registration) { this.bases = type; this.basesOptions = registration.options; return true; }
  registerEvent() {}
  register(callback) { cleanup.push(callback); }
}
class TFile { path = 'Example.md'; }
class Component {}
const obsidian = {
  Plugin, TFile, PluginSettingTab: Component, MarkdownRenderChild: Component,
  BasesView: Component, Modal: Component, Notice: Component, ItemView: Component
};
const bundle = { exports: {} };
runInNewContext(readFileSync('main.js', 'utf8'), {
  module: bundle, exports: bundle.exports,
  require(name) {
    assert.equal(name, 'obsidian', 'Unexpected plugin runtime dependency: ' + name);
    return obsidian;
  }
}, { filename: 'main.js', timeout: 5000 });
const plugin = new bundle.exports.default();
const file = new TFile();
let writes = 0;
const local = new Map();
const versionKey = manifest.id + ':last-version';
plugin.app = {
  loadLocalStorage: key => local.get(key) ?? null,
  saveLocalStorage: (key, value) => local.set(key, value),
  vault: {
    configDir: '.config', adapter: { exists: async () => false }, on() {},
    getMarkdownFiles: () => [file], getAbstractFileByPath: () => file
  },
  fileManager: { processFrontMatter() { writes++; } },
  metadataCache: {
    on() {},
    getFileCache: () => ({ frontmatter: { tags: ['task'], scheduled: '2026-12-01', due: '2026-12-02' } })
  },
  workspace: { onLayoutReady: queueMicrotask, getLeavesOfType: () => [], trigger() {} }
};
await plugin.onload();
await plugin.whenReady();
assert.equal(plugin.view, `${manifest.id}-view`);
assert.equal(plugin.bases, 'tasknotesGanttChart');
const keys = plugin.basesOptions().flatMap(group => group.items.map(item => item.key));
assert.ok(keys.includes('ganttGroupBy'));
assert.ok(!keys.includes('groupBy'), 'Bases reserves groupBy for a structured value');
assert.ok(plugin.settingsTab);
assert.equal(plugin.language, 'tngantt');
assert.ok(commands.has('open-gantt-view') && commands.has('undo-last-change'));
assert.ok(commands.has('redo-last-change'));
assert.ok(commands.has('show-changelog'));
assert.equal(local.get(versionKey), manifest.version);
assert.equal(plugin.changelog, undefined, 'A fresh installation should open quietly');
assert.equal(plugin.bridge.isWritable, false);
assert.equal(plugin.readTasks().length, 1);
await plugin.setBaseline();
assert.equal(writes, 0, 'Read-only mode must prevent baseline changes');
plugin.onunload();
for (const fn of cleanup.splice(0)) fn();

// Verify the notes actually made it into main.js and the update gate works
// without a DOM. Reuse this vault's storage across plugin reloads.
const displayed = [];
async function reload(settings) {
  commands.clear();
  const next = new bundle.exports.default();
  next.app = plugin.app;
  next.loadData = async () => settings;
  next.showChangelog = notes => displayed.push(notes);
  await next.onload();
  await next.whenReady();
  assert.equal(local.get(versionKey), manifest.version);
  next.onunload();
  for (const fn of cleanup.splice(0)) fn();
}
const history = publishedReleases(readFileSync('CHANGELOG.md', 'utf8'));
local.delete(versionKey);
await reload({ zoom: 'day' });
assert.equal(displayed.length, 1, 'Existing installs should see the latest release');
assert.deepEqual(structuredClone(displayed[0]), history.slice(0, 1));
await reload({ zoom: 'day' });
assert.equal(displayed.length, 1, 'Reloading should stay quiet');
local.set(versionKey, '0.0.0');
await reload({ showChangelogOnUpdate: false });
assert.equal(displayed.length, 1, 'Opting out should suppress the dialog');
local.set(versionKey, '0.0.0');
await reload({ showChangelogOnUpdate: true });
assert.deepEqual(structuredClone(displayed[1]), history, 'Skipped releases should be available offline');
console.log('Plugin metadata, assets, startup, changelog and read-only checks passed.');
