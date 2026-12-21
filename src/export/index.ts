import { Notice, normalizePath, type TFile, type App } from 'obsidian';

/**
 * Saving an export into the vault.
 *
 * A file rather than a download: Obsidian's viewer blocks script-driven downloads in
 * several contexts, and an artifact that lands beside the notes it describes is more
 * useful anyway — an SVG or a Mermaid block can be embedded straight into a project
 * note.
 */

export type ExportFormat = 'svg' | 'png' | 'csv' | 'mermaid';

export const EXPORT_LABELS: Record<ExportFormat, string> = {
  svg: 'SVG image',
  png: 'PNG image',
  csv: 'CSV table',
  mermaid: 'Mermaid diagram'
};

export const EXPORT_EXTENSIONS: Record<ExportFormat, string> = {
  svg: 'svg',
  png: 'png',
  csv: 'csv',
  mermaid: 'md'
};

/** A filename-safe stamp, so repeated exports do not overwrite each other. */
export function timestampSuffix(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())} ${p(
    now.getHours()
  )}${p(now.getMinutes())}`;
}

/** Strip characters that are illegal or awkward in a vault path. */
export function sanitiseFileName(name: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|#^[\]]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned === '' ? 'Gantt export' : cleaned.slice(0, 80);
}

export function exportPath(folder: string, baseName: string, format: ExportFormat): string {
  const file = `${sanitiseFileName(baseName)} ${timestampSuffix()}.${EXPORT_EXTENSIONS[format]}`;
  const trimmed = folder.trim().replace(/^\/+|\/+$/g, '');
  return normalizePath(trimmed === '' ? file : `${trimmed}/${file}`);
}

/** Create only. Another export can win the same name between lookup and create. */
async function saveNewFile(app: App, path: string, data: string | ArrayBuffer): Promise<TFile | null> {
  try {
    path = normalizePath(path);
    const parts = path.split('/');
    if (parts.some((part) => !part.trim() || part.trim().startsWith('.') ||
        /[\\:*?"<>|]/.test(part) || Array.from(part).some((c) => c.charCodeAt(0) < 32)) ||
        parts[0]?.toLowerCase() === app.vault.configDir.toLowerCase()) {
      throw new Error('Choose a folder inside the vault, outside its configuration folder.');
    }
    const slash = path.lastIndexOf('/');
    if (slash > 0) {
      const parent = path.slice(0, slash);
      if (!app.vault.getFolderByPath(parent)) {
        try {
          await app.vault.createFolder(parent);
        } catch (error) {
          if (!app.vault.getFolderByPath(parent)) throw error;
        }
      }
    }
    const dot = path.lastIndexOf('.');
    for (let n = 1; ; n++) {
      const candidate = n === 1 ? path : path.slice(0, dot) + ' (' + n + ')' + path.slice(dot);
      if (app.vault.getAbstractFileByPath(candidate)) continue;
      try {
        return typeof data === 'string'
          ? await app.vault.create(candidate, data)
          : await app.vault.createBinary(candidate, data);
      } catch (error) {
        if (!app.vault.getAbstractFileByPath(candidate)) throw error;
      }
    }
  } catch (error) {
    new Notice('TaskNotes Gantt: could not write ' + path + '. ' +
      (error instanceof Error ? error.message : String(error)), 8000);
    return null;
  }
}

export function saveTextExport(app: App, path: string, contents: string): Promise<TFile | null> {
  return saveNewFile(app, path, contents);
}

export function saveBinaryExport(app: App, path: string, data: ArrayBuffer): Promise<TFile | null> {
  return saveNewFile(app, path, data);
}

/**
 * Rasterise an SVG string to PNG bytes.
 *
 * Goes through an Image and a canvas rather than a library. The SVG is inlined as a
 * data URL so nothing is fetched — an external reference would be blocked, and would
 * make the export depend on the network.
 */
export async function svgToPng(svg: string, scale = 2): Promise<ArrayBuffer | null> {
  const widthMatch = /width="(\d+(?:\.\d+)?)"/.exec(svg);
  const heightMatch = /height="(\d+(?:\.\d+)?)"/.exec(svg);
  const width = Number(widthMatch?.[1] ?? 0);
  const height = Number(heightMatch?.[1] ?? 0);
  if (width <= 0 || height <= 0) return null;

  // Very large charts exceed the browser's maximum canvas dimension and would come
  // back blank; step the scale down rather than produce an empty image.
  const maxSide = 8000;
  const safeScale = Math.min(scale, maxSide / Math.max(width, height));
  const canvasWidth = Math.max(1, Math.floor(width * safeScale));
  const canvasHeight = Math.max(1, Math.floor(height * safeScale));

  const encoded = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

  const image = await new Promise<HTMLImageElement | null>((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = encoded;
  });
  if (!image) return null;

  const canvas = document.createElement('canvas');
  canvas.width = canvasWidth;
  canvas.height = canvasHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(image, 0, 0, canvasWidth, canvasHeight);

  const blob = await new Promise<Blob | null>((resolve) => {
    canvas.toBlob((b) => resolve(b), 'image/png');
  });
  return blob ? await blob.arrayBuffer() : null;
}
