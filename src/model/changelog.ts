export interface Release {
  version: string;
  date: string;
  body: string;
}

/** Obsidian can treat a source line wrap as a hard break. Let the dialog
 * width wrap list items, keeping headings, paragraphs and nested lists. */
export function changelogMarkdown(releases: readonly Release[]): string {
  return releases.map(({ version, date, body }) => {
    const published = new Date(date + 'T00:00:00').toLocaleDateString(undefined, {
      year: 'numeric', month: 'short', day: 'numeric'
    });
    const text = body.replace(/\n {2}(?![-*+] |\d+\. )(?=\S)/g, ' ');
    return `## ${version} · ${published}\n\n${text}`;
  }).join('\n\n');
}

/** Planner release tags are always three numeric components. */
function isVersion(value: unknown): value is string {
  return typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value);
}

function newer(version: string, previous: string): boolean {
  const before = previous.split('.');
  for (const [i, part] of version.split('.').entries()) {
    const difference = Number(part) - Number(before[i]);
    if (difference) return difference > 0;
  }
  return false;
}

/** A null result keeps the marker. An empty list records a version quietly.
 * Keep the highest installed version even if the user temporarily rolls back.
 * Older installations have saved settings but no version marker. With no
 * evidence of an earlier install, quietly establish the first version. */
export function updateNotes(
  releases: readonly Release[], version: string, previous: unknown, stored: unknown
): readonly Release[] | null {
  if (!isVersion(version)) return null;
  if (isVersion(previous)) {
    if (!newer(version, previous)) return null;
    return releases.filter(note => newer(note.version, previous) && !newer(note.version, version));
  }
  const legacy = previous == null && typeof stored === 'object' && stored !== null &&
    'zoom' in stored && !('showChangelogOnUpdate' in stored);
  return legacy ? releases.filter(note => note.version === version) : [];
}
