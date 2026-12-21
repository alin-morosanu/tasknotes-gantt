import { barRect, type ChartMetrics } from '../render/canvas';
import type { Row } from '../render/layout';
import type { Timescale } from '../render/timescale';

export interface Point { x: number; y: number }

/** Both points are in scrollable chart space, below the timescale. */
export function selectionRect(a: Point, b: Point) {
  return {
    x: Math.min(a.x, b.x), y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y)
  };
}

export function selectablePaths(rows: readonly Row[]): Set<string> {
  return new Set(rows.filter(row => row.kind === 'task' && row.bar).map(row => row.id));
}

/** Test actual bar geometry, including the two tips of a milestone. */
export function tasksInBox(
  rows: readonly Row[], scale: Timescale, metrics: ChartMetrics,
  box: ReturnType<typeof selectionRect>, keep?: ReadonlySet<string>
): Set<string> {
  const paths = new Set(keep);
  const first = Math.max(0, Math.floor(box.y / metrics.rowHeight));
  const last = Math.min(rows.length - 1, Math.floor((box.y + box.height) / metrics.rowHeight));
  for (let i = first; i <= last; i++) {
    const row = rows[i];
    if (row?.kind !== 'task' || !row.bar) continue;
    const r = barRect(row.bar, i, scale, metrics);
    if (row.bar.kind === 'milestone') {
      const dx = Math.max(0, box.x - r.x, r.x - box.x - box.width);
      const cy = r.y + r.height / 2;
      const dy = Math.max(0, box.y - cy, cy - box.y - box.height);
      if (dx + dy <= r.height / 2) paths.add(row.id);
    } else if (r.x <= box.x + box.width && r.x + r.width >= box.x &&
      r.y <= box.y + box.height && r.y + r.height >= box.y) {
      paths.add(row.id);
    }
  }
  return paths;
}
