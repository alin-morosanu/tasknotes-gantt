/**
 * Minimal stand-in for the `obsidian` module.
 *
 * Only what the modules under test actually touch. Obsidian's real module exists only
 * inside the app, so unit tests alias it here (see vitest.config.ts) rather than
 * mocking it per test file.
 */

/** Notices raised during a test, so assertions can check what the user was told. */
export const notices: string[] = [];

export class Notice {
  constructor(public message: string) {
    notices.push(message);
  }
}

export function clearNotices(): void {
  notices.length = 0;
}

export class Modal {}

/** Obsidian collapses duplicate slashes and strips leading/trailing ones. */
export function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/^\/+|\/+$/g, '');
}
export class Setting {}
export class ItemView {}
export class BasesView {}
export class MarkdownRenderChild {}

/** Enough of a host to start the plugin. Each test supplies the app it runs in. */
export class Plugin {
  saved: unknown[] = [];
  constructor(public app: unknown, public manifest: unknown) {}
  async loadData(): Promise<unknown> { return {}; }
  async saveData(data: unknown): Promise<void> { this.saved.push(JSON.parse(JSON.stringify(data))); }
  addSettingTab(): void {}
  addRibbonIcon(): void {}
  addCommand(): void {}
  registerView(): void {}
  registerMarkdownCodeBlockProcessor(): void {}
  registerBasesView(): boolean { return true; }
  registerEvent(): void {}
  register(): void {}
  registerInterval(id: number): number { return id; }
}
export class PluginSettingTab {}
export class TFile {}
export function setIcon(): void {}
export function setTooltip(): void {}
