import { getFrontMatterInfo, parseYaml, type App } from 'obsidian';
import { checkedDependencies } from './dependencies';
import { normalizeDependency } from '../data/normalize';
import manifest from '../../manifest.json';
import type { RawDependency, TaskNotesCatalog } from '../types';
import {
  buildCatalog,
  DEFAULT_FIELD_MAPPING,
  DEFAULT_IDENTIFICATION,
  DEFAULT_PRIORITIES,
  DEFAULT_STATUSES
} from './catalog';
import {
  getTaskNotesPlugin,
  TASKNOTES_PLUGIN_ID,
  type Capability,
  type TaskNotesPlugin,
  type TaskNotesRuntimeApi
} from './tasknotes-api';

/**
 * How the Gantt is talking to TaskNotes.
 *
 * - `api`      the runtime API is present and usable; reads and writes both work.
 * - `fallback` TaskNotes' data is readable from the vault but the API is not usable;
 *              the view runs read-only.
 * - `unavailable` nothing usable was found.
 */
export type BridgeMode = 'api' | 'fallback' | 'unavailable';

/** The API version this plugin was written against. */
export const SUPPORTED_API_VERSION = 1;

/** Capabilities the Gantt needs before it will enable writing. */
const WRITE_CAPABILITIES: Capability[] = ['tasks.read', 'tasks.write', 'catalog.read'];

export interface BridgeStatus {
  mode: BridgeMode;
  /** Human-readable explanation, shown in the view banner when not `api`. */
  reason: string;
  taskNotesVersion: string | null;
  apiVersion: number | null;
  writable: boolean;
}

const DISCONNECTED = 'TaskNotes disconnected. The chart is read-only until TaskNotes is running again.';

/** Relative to the vault's config folder, which users can rename from `.obsidian`. */
const TASKNOTES_DATA_FILE = `plugins/${TASKNOTES_PLUGIN_ID}/data.json`;

/**
 * Owns the connection to TaskNotes: discovery, capability negotiation, catalog
 * snapshotting, and graceful degradation when any of that fails.
 *
 * Nothing else in the plugin reaches into `app.plugins` — a single choke point keeps
 * the failure modes in one testable place and means a TaskNotes major version bump
 * degrades the Gantt to read-only rather than breaking it.
 */
export class TaskNotesBridge {
  private unloaded = false;
  private plugin: TaskNotesPlugin | null = null;
  /** Whether TaskNotes had its API in place when the last attempt to connect began. */
  private sawApi = false;
  private attempts = 0;
  private runtimeApi: TaskNotesRuntimeApi | null = null;
  private extensionHandle: { unregister(): void } | null = null;

  private connection: BridgeStatus = {
    mode: 'unavailable',
    reason: 'Not connected yet.',
    taskNotesVersion: null,
    apiVersion: null,
    writable: false
  };

  catalog: TaskNotesCatalog = {
    identification: DEFAULT_IDENTIFICATION,
    statuses: DEFAULT_STATUSES,
    priorities: DEFAULT_PRIORITIES,
    fieldMapping: { ...DEFAULT_FIELD_MAPPING },
    userFields: []
  };

  constructor(private app: App, private version: string) {}

  /** TaskNotes can be disabled or reloaded while this plugin stays active. */
  get status(): BridgeStatus {
    if (this.connection.mode === 'api' && !this.api) {
      return {
        ...this.connection, mode: 'unavailable', writable: false,
        reason: DISCONNECTED
      };
    }
    return this.connection;
  }

  /** The runtime API, or null when running in fallback mode. */
  get api(): TaskNotesRuntimeApi | null {
    if (!this.plugin || getTaskNotesPlugin(this.app) !== this.plugin || !this.plugin.api) return null;
    return this.runtimeApi;
  }

  get isWritable(): boolean {
    return this.status.writable;
  }

  /**
   * Whether TaskNotes was switched on, off or replaced since the last attempt to connect.
   *
   * An update gives it a new object, which is there before its API is. Both steps count,
   * so a connection made too early is made again.
   */
  get isOutdated(): boolean {
    if (this.unloaded) return false;
    const plugin = getTaskNotesPlugin(this.app);
    return plugin !== this.plugin || Boolean(plugin?.api) !== this.sawApi;
  }

  /** A TaskNotes field can be remapped while a baseline preview is open. */
  get baselineCatalog(): TaskNotesCatalog | null {
    const api = this.api;
    if (!api) return null;
    try {
      const fieldMapping = api.model.config().fieldMapping;
      const userFields = api.catalog.userFields();
      if (!fieldMapping || !Array.isArray(userFields) || !api.hasCapability('settings.snapshot')) return null;
      return buildCatalog({ fieldMapping, userFields, settings: api.settings.snapshot() });
    } catch {
      // A cached catalog is enough to draw the chart, but unsafe for direct writes.
      return null;
    }
  }

  /**
   * Connect to TaskNotes, waiting for it to finish loading.
   *
   * `lifecycle.ready()` also resolves immediately when TaskNotes is already up, so this
   * is safe against either load order. Call it again when `isOutdated`. A newer call takes
   * over from one that is still waiting, because a TaskNotes that was unloaded while it
   * started may never become ready.
   */
  async connect(): Promise<BridgeStatus> {
    if (this.unloaded) return this.status;
    const attempt = ++this.attempts;
    const lost = this.connection.mode === 'api' || this.connection.reason === DISCONNECTED;
    const plugin = getTaskNotesPlugin(this.app);
    const api = plugin?.api;
    this.release();
    this.plugin = plugin;
    this.sawApi = Boolean(api);
    const current = () => !this.unloaded && attempt === this.attempts && getTaskNotesPlugin(this.app) === plugin;

    if (!plugin) {
      this.connection = {
        mode: 'unavailable',
        reason: lost ? DISCONNECTED : 'TaskNotes is not installed or not enabled.',
        taskNotesVersion: null,
        apiVersion: null,
        writable: false
      };
      await this.loadCatalogFromDisk(current);
      return this.status;
    }

    const version = plugin.manifest?.version ?? null;

    if (!api) {
      this.connection = {
        mode: 'fallback',
        reason: `TaskNotes ${version ?? 'installed'} does not expose a runtime API. Running read-only.`,
        taskNotesVersion: version,
        apiVersion: null,
        writable: false
      };
      await this.loadCatalogFromDisk(current);
      return this.status;
    }

    try {
      await api.lifecycle.ready();
    } catch {
      if (!current()) return this.status;
      // A failed ready() means TaskNotes is present but unhealthy; fall back rather
      // than leaving the view stuck waiting on a promise that will not resolve.
      this.connection = {
        mode: 'fallback',
        reason: 'TaskNotes did not finish initializing. Running read-only.',
        taskNotesVersion: version,
        apiVersion: api.apiVersion ?? null,
        writable: false
      };
      await this.loadCatalogFromDisk(current);
      return this.status;
    }

    if (!current()) return this.status;
    if (api.apiVersion !== SUPPORTED_API_VERSION) {
      this.connection = {
        mode: 'fallback',
        reason: `TaskNotes API v${api.apiVersion} is not supported (this plugin targets v${SUPPORTED_API_VERSION}). Running read-only.`,
        taskNotesVersion: version,
        apiVersion: api.apiVersion ?? null,
        writable: false
      };
      await this.loadCatalogFromDisk(current);
      return this.status;
    }

    const missing = WRITE_CAPABILITIES.filter((cap) => !api.hasCapability(cap));
    await this.loadCatalogFromApi(api, current);
    if (!current()) return this.status;
    this.runtimeApi = api;

    this.connection = {
      mode: 'api',
      reason:
        missing.length === 0
          ? 'Connected to the TaskNotes runtime API.'
          : `Connected read-only; TaskNotes is missing: ${missing.join(', ')}.`,
      taskNotesVersion: version,
      apiVersion: api.apiVersion,
      writable: missing.length === 0
    };

    this.registerExtension(api);
    return this.status;
  }

  /**
   * Announce ourselves to TaskNotes so other integrations can see the Gantt is loaded.
   * Namespace `gantt` is not on TaskNotes' reserved list. Failure here is cosmetic.
   */
  private registerExtension(api: TaskNotesRuntimeApi): void {
    if (!api.extensions || !api.hasCapability('extensions.register')) return;
    try {
      this.extensionHandle = api.extensions.register({
        id: manifest.id,
        namespace: 'gantt',
        version: this.version,
        api: {}
      });
    } catch {
      this.extensionHandle = null;
    }
  }

  private async loadCatalogFromApi(api: TaskNotesRuntimeApi, current: () => boolean): Promise<void> {
    try {
      const settings = api.hasCapability('settings.snapshot') ? api.settings.snapshot() : {};
      this.catalog = buildCatalog({
        statuses: api.catalog.statuses(),
        priorities: api.catalog.priorities(),
        userFields: api.catalog.userFields(),
        fieldMapping: api.model.config()?.fieldMapping,
        settings
      });
    } catch {
      // A catalog read failure is not fatal: the defaults still render a chart, they
      // just may not match the user's custom statuses.
      await this.loadCatalogFromDisk(current);
    }
  }

  /**
   * Read the catalog straight out of TaskNotes' `data.json`.
   *
   * This is what keeps the fallback mode genuinely useful rather than a blank chart:
   * the user's real statuses, priorities and field mapping are all in that file even
   * when the plugin object is unreachable.
   */
  private async loadCatalogFromDisk(current: () => boolean): Promise<void> {
    try {
      // The adapter, not the Vault API: the config folder is not part of the indexed
      // vault, so `getFileByPath` cannot see another plugin's data file.
      const path = `${this.app.vault.configDir}/${TASKNOTES_DATA_FILE}`;
      if (!(await this.app.vault.adapter.exists(path))) return;
      if (!current()) return;
      const raw = await this.app.vault.adapter.read(path);
      if (!current()) return;
      const data = JSON.parse(raw) as Record<string, unknown>;
      this.catalog = buildCatalog({
        statuses: data['customStatuses'],
        priorities: data['customPriorities'],
        userFields: data['userFields'],
        fieldMapping: data['fieldMapping'],
        settings: data
      });
    } catch {
      // Leave the defaults in place; the banner already tells the user we degraded.
    }
  }

  /** Read the actual note, since the metadata cache may lag behind an editor or sync. */
  private async taskFrontmatter(
    path: string, keys: ('scheduled' | 'due' | 'blockedBy')[]
  ): Promise<Record<string, unknown>> {
    const api = this.api;
    const file = this.app.vault.getFileByPath(path);
    if (!api || !file || file.extension !== 'md') throw new Error('TaskNotes or the task is unavailable.');
    const info = getFrontMatterInfo(await this.app.vault.read(file));
    const mapping = api.model.config().fieldMapping;
    if (file.path !== path || api !== this.api ||
        keys.some(key => (mapping?.[key] ?? DEFAULT_FIELD_MAPPING[key]) !== this.catalog.fieldMapping[key])) {
      throw new Error('The task or field mapping changed. Refresh the chart before editing.');
    }
    const raw: unknown = info.exists ? parseYaml(info.frontmatter) : {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('Could not verify the task properties. Check the task note.');
    }
    return raw as Record<string, unknown>;
  }

  async readDates(path: string): Promise<{ scheduled: unknown; due: unknown }> {
    const data = await this.taskFrontmatter(path, ['scheduled', 'due']);
    const { scheduled, due } = this.catalog.fieldMapping;
    if (scheduled === due) throw new Error('The start and due properties must have different names.');
    return { scheduled: data[scheduled], due: data[due] };
  }

  /** Read the upstream links without requiring unrelated notes to be writable. */
  async readPredecessors(path: string): Promise<string[]> {
    const frontmatter = await this.taskFrontmatter(path, ['blockedBy']);
    const raw = frontmatter[this.catalog.fieldMapping.blockedBy];
    const parents: string[] = [];
    for (const entry of Array.isArray(raw) ? raw : [raw]) {
      const dep = normalizeDependency(entry);
      const parent = dep && this.resolveLink(dep.uid, path);
      if (parent) parents.push(parent);
    }
    return parents;
  }

  /** Compare the complete live note with TaskNotes before a list mutation or replay. */
  async readDependencies(path: string): Promise<RawDependency[]> {
    const api = this.api;
    if (!api) throw new Error('TaskNotes is unavailable.');
    const task = await api.tasks.get(path);
    const frontmatter = await this.taskFrontmatter(path, ['blockedBy']);
    return checkedDependencies(path, task, frontmatter, this.catalog.fieldMapping.blockedBy);
  }

  /** Resolve a link target to a vault path, or null when the link is dangling. */
  resolveLink = (target: string, sourcePath: string): string | null => {
    const file = this.app.metadataCache.getFirstLinkpathDest(target, sourcePath);
    return file ? file.path : null;
  };

  /** Let go of the TaskNotes we were connected to, which may have unloaded already. */
  private release(): void {
    const handle = this.extensionHandle;
    this.extensionHandle = null;
    this.runtimeApi = null;
    try {
      handle?.unregister();
    } catch {
      // Its registry went away with it.
    }
  }

  unload(): void {
    this.unloaded = true;
    this.connection = { ...this.status, mode: 'unavailable', writable: false, reason: 'Plugin unloaded.' };
    this.release();
    this.plugin = null;
  }
}
