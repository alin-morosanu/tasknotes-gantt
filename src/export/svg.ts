import type { Bar, Edge, StatusDef, TaskPath } from '../types';
import type { DailyLoad } from '../model/capacity';
import { showDailyTime, timeCell, timeHeading } from '../render/daily-time';
import type { Row } from '../render/layout';
import { hourRange } from '../render/bar-label';
import { anchorsFor, barRect, insideBreak, routeBetweenRows, type ChartMetrics } from '../render/canvas';
import {
  barBreaks, calendarDividers, majorTicks, minorTicks, rulerLabel, xOf, MAX_TICKS, type Timescale
} from '../render/timescale';
import { Closures } from '../render/closures';
import type { Palette } from '../render/theme';

/**
 * The chart as vector graphics.
 *
 * Built from the same geometry the canvas painter uses, so an export matches what was
 * on screen rather than being a second, subtly different drawing. Unlike the PNG it
 * scales and prints cleanly, and the task names are real text.
 */

export interface SvgOptions {
  rows: readonly Row[];
  dailyLoad?: DailyLoad | null;
  baselines?: ReadonlyMap<TaskPath, { startMs: number; endMs: number }>;
  bars: ReadonlyMap<TaskPath, Bar>;
  edges: readonly Edge[];
  scale: Timescale;
  metrics: ChartMetrics;
  palette: Palette;
  statuses: readonly StatusDef[];
  critical: ReadonlySet<TaskPath>;
  /** Horizontal extent to draw, in timeline pixels. */
  startX: number;
  endX: number;
  /** Width of the task-name column. */
  labelWidth: number;
  todayMs: number;
  title?: string;
  /** Match the chart: heads are drawn only when the view is showing them. */
  showArrowheads?: boolean;
}

/** Stop before building a partial ruler or downsampling a PNG beyond readable text. */
export function graphicSizeProblem(
  scale: Timescale, range: { startX: number; endX: number }, format: 'svg' | 'png'
): string | null {
  if (scale.zoom !== 'hour') return null;
  const hours = (range.endX - range.startX) * 24 / scale.pxPerDay;
  if (hours >= MAX_TICKS || (scale.axis && minorTicks(scale, range.startX, range.endX).length === MAX_TICKS) ||
      (format === 'png' && range.endX - range.startX + 260 > 16_000)) {
    return 'The hourly chart is too wide to export. Filter to fewer dates or zoom out to Day.';
  }
  return null;
}

/** Escape text for inclusion in XML content or an attribute. */
export function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function statusColour(
  value: string,
  statuses: readonly StatusDef[],
  fallback: string
): string {
  return statuses.find((s) => s.value === value)?.color ?? fallback;
}


export function exportSvg(options: SvgOptions): string {
  const {
    rows,
    bars,
    edges,
    scale,
    metrics,
    palette,
    statuses,
    critical,
    startX,
    endX,
    labelWidth,
    todayMs
  } = options;

  const drawable = rows.filter((row) => row.kind !== 'capacity');
  const chartWidth = Math.max(1, endX - startX);
  const width = labelWidth + chartWidth;
  const daily = showDailyTime(scale) ? options.dailyLoad : null;
  const bodyEnd = metrics.headerHeight + drawable.length * metrics.rowHeight;
  const height = bodyEnd + (daily ? 30 : 0);
  const parts: string[] = [];

  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" ` +
      `viewBox="0 0 ${width} ${height}" font-family="sans-serif" font-size="11">`
  );
  parts.push(`<rect width="${width}" height="${height}" fill="${palette.background}"/>`);
  if (options.title !== undefined && options.title !== '') {
    parts.push(`<title>${escapeXml(options.title)}</title>`);
  }

  // Everything on the timeline is drawn in a group shifted by the viewport origin, so
  // the same x maths as the canvas applies unchanged.
  const shift = labelWidth - startX;

  parts.push(`<g transform="translate(${shift} 0)">`);
  const closures = new Closures(scale, startX, endX);
  for (const run of closures.runs(drawable)) {
    const top = metrics.headerHeight + run.start * metrics.rowHeight;
    for (const band of run.bands) {
      const left = band.width ? band.x : Math.max(startX, band.x - 2);
      const bandWidth = band.width || Math.min(endX, band.x + 2) - left;
      parts.push(
        `<rect x="${left}" y="${top}" width="${bandWidth}" height="${(run.end - run.start) * metrics.rowHeight}" ` +
          `fill="${band.holiday ? palette.accent : palette.text}" opacity="${!band.width || band.holiday ? 0.14 : 0.075}">` +
          `<title>${escapeXml(band.label)}</title></rect>`
      );
    }
  }
  for (const band of closures.shared) {
    const color = band.holiday ? palette.accent : palette.text;
    const y = metrics.headerHeight - 1;
    // The canvas clips at the task list. SVG has both columns on one surface.
    if (!band.width && band.x >= startX + 5 && band.x <= endX - 5) {
      parts.push(`<path d="M${band.x - 4} ${y} l3 -6 M${band.x} ${y} l3 -6" stroke="${color}" stroke-width="1.5"/>`);
    } else if (band.width && band.holiday) {
      parts.push(`<rect x="${band.x}" y="${y - 1}" width="${band.width}" height="2" fill="${color}"/>`);
    }
  }
  const ticks = minorTicks(scale, startX, endX).filter((tick) => tick.x < endX);
  for (const tick of ticks) {
    parts.push(
      `<line x1="${tick.x}" y1="${tick.day ? 16 : scale.zoom === 'hour' && !tick.midnight ? metrics.headerHeight / 2 : 0}" x2="${tick.x}" y2="${bodyEnd}" ` +
        `stroke="${tick.midnight ? palette.textMuted : palette.gridLine}" stroke-width="${tick.midnight ? 1.5 : 1}"/>`
    );
    if (tick.day) {
      const centre = tick.x + tick.day.width / 2;
      if (tick.day.width >= 26) {
        parts.push(
          `<text x="${centre}" y="26" text-anchor="middle" fill="${palette.textMuted}">` +
            `${tick.day.weekday}</text>`
        );
      }
      if (tick.day.width >= 14) {
        parts.push(
          `<text x="${centre}" y="${metrics.headerHeight - 3}" text-anchor="middle" ` +
            `font-size="12" font-weight="600" fill="${palette.text}">${tick.label}</text>`
        );
      }
    } else {
      parts.push(
        `<text x="${tick.x + 4}" y="${metrics.headerHeight - 6}" fill="${palette.textMuted}">` +
          `${escapeXml(tick.label)}</text>`
      );
    }
  }
  for (const divider of calendarDividers(scale, startX, endX)) {
    const annual = scale.zoom === 'month' || scale.zoom === 'quarter';
    const top = annual && !divider.year ? metrics.headerHeight / 2 : 0;
    const headEnd = scale.zoom === 'week' ? metrics.headerHeight / 2 : metrics.headerHeight;
    parts.push(
      `<path d="M${divider.x} ${top} V${headEnd} M${divider.x} ${metrics.headerHeight} V${bodyEnd}" ` +
        `stroke="${palette.textMuted}" stroke-width="${divider.width}" opacity="${divider.opacity}"/>`
    );
  }
  const majors = majorTicks(scale, startX, endX);
  for (const [index, tick] of majors.entries()) {
    // The first month usually starts to the left of the exported date range.
    const x = Math.max(startX, tick.x) + 4;
    const label = rulerLabel(tick, (majors[index + 1]?.x ?? endX) - x, text => text.length * 6);
    if (!label) continue;
    parts.push(
      `<text x="${x}" y="12" fill="${palette.text}" font-weight="600">` +
        `${escapeXml(label)}</text>`
    );
  }
  const todayX = xOf(scale, todayMs);
  if (todayX >= startX && todayX <= endX) {
    parts.push(
      `<line x1="${todayX}" y1="${metrics.headerHeight}" x2="${todayX}" y2="${bodyEnd}" ` +
        `stroke="${palette.today}" stroke-width="1.5"` +
        (scale.axis?.closedAt(todayMs) ? ' stroke-dasharray="4 3"><title>Current time in closed hours</title></line>' : '/>')
    );
  }
  parts.push('</g>');

  const rowIndex = new Map<string, number>();
  drawable.forEach((row, i) => rowIndex.set(row.id, i));

  // Dependency arrows, using the identical routing as on screen.
  parts.push(`<g transform="translate(${shift} ${metrics.headerHeight})" fill="none">`);
  for (const edge of edges) {
    const fromIdx = rowIndex.get(edge.from);
    const toIdx = rowIndex.get(edge.to);
    if (fromIdx === undefined || toIdx === undefined) continue;
    const fromBar = bars.get(edge.from);
    const toBar = bars.get(edge.to);
    if (!fromBar || !toBar) continue;

    const { from, to } = anchorsFor(
      edge,
      fromBar,
      toBar,
      barRect(fromBar, fromIdx, scale, metrics),
      barRect(toBar, toIdx, scale, metrics),
      metrics
    );
    const points = routeBetweenRows(from, to, fromIdx, toIdx, drawable, scale, metrics);
    const d = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x} ${p.y}`).join(' ');
    const isCritical = critical.has(edge.from) && critical.has(edge.to);
    parts.push(
      `<path d="${d}" stroke="${isCritical ? palette.critical : palette.textMuted}" ` +
        `stroke-width="${isCritical ? 1.75 : 1}" opacity="${isCritical ? 0.85 : 0.45}"/>`
    );
    if (options.showArrowheads !== false) {
      const head = 5;
      parts.push(
        `<path d="M${to.x} ${to.y} L${to.x - to.dir * head} ${to.y - head * 0.65} ` +
          `L${to.x - to.dir * head} ${to.y + head * 0.65} Z" ` +
          `fill="${isCritical ? palette.critical : palette.textMuted}" opacity="0.8"/>`
      );
    }
  }
  parts.push('</g>');

  // Rows: label on the left, bar on the timeline.
  drawable.forEach((row, i) => {
    const y = metrics.headerHeight + i * metrics.rowHeight;
    const textY = y + metrics.rowHeight / 2 + 4;

    if (row.kind === 'group') {
      parts.push(
        `<rect x="0" y="${y}" width="${width}" height="${metrics.rowHeight}" ` +
          `fill="${palette.textMuted}" opacity="0.07"/>`
      );
    }
    parts.push(
      `<line x1="0" y1="${y + metrics.rowHeight}" x2="${width}" y2="${y + metrics.rowHeight}" ` +
        `stroke="${palette.gridLine}" stroke-width="0.5"/>`
    );

    const indent = 6 + row.depth * 12;
    const label = row.label.length > 60 ? `${row.label.slice(0, 57)}…` : row.label;
    parts.push(
      `<text x="${indent}" y="${textY}" fill="${palette.text}" ` +
        `${row.kind === 'group' ? 'font-weight="600"' : ''}>${escapeXml(label)}</text>`
    );

    const bar = row.bar;
    if (!bar) return;
    const rect = barRect(bar, i, scale, metrics);
    const barX = rect.x + shift;
    const barW = rect.width;
    const barY = rect.y + metrics.headerHeight;
    const baseline = options.baselines?.get(row.id);
    if (baseline) {
      const start = Math.max(startX, xOf(scale, baseline.startMs));
      const end = Math.min(endX, xOf(scale, baseline.endMs));
      if (end >= start) parts.push(`<rect x="${start + shift}" y="${barY + metrics.barHeight - 1}" ` +
        `width="${Math.max(2, end - start)}" height="3" fill="${palette.textMuted}" opacity="0.55"/>`);
    }
    if (scale.zoom === 'hour' && row.task) {
      const hidden = insideBreak(bar, scale) ? ' (outside working hours)' : '';
      parts.push(`<g><title>${escapeXml(row.label + ' — ' + hourRange(row.task, bar) + hidden)}</title>`);
    }
    const colour =
      row.kind === 'group'
        ? palette.textMuted
        : statusColour(row.task?.status ?? '', statuses, palette.accent);
    const inferred =
      bar.kind === 'inferred-start' || bar.kind === 'inferred-end' || bar.kind === 'unplanned';

    if (bar.kind === 'milestone') {
      const r = metrics.barHeight / 2;
      const cy = y + metrics.rowHeight / 2;
      parts.push(
        `<path d="M${barX} ${cy - r} L${barX + r} ${cy} L${barX} ${cy + r} L${barX - r} ${cy} Z" ` +
          `fill="${colour}"/>`
      );
      if (scale.zoom === 'hour' && row.task) parts.push('</g>');
      return;
    }

    parts.push(
      `<rect x="${barX}" y="${barY}" width="${barW}" height="${metrics.barHeight}" rx="3" ` +
        `fill="${colour}" fill-opacity="${inferred ? 0.15 : 1}" ` +
        `stroke="${colour}" stroke-width="1" ` +
        `${inferred ? 'stroke-dasharray="3 3"' : ''}/>`
    );
    if (scale.zoom === 'hour' && row.kind === 'task') {
      const breaks = insideBreak(bar, scale) ? [{ x: rect.x + 2, width: 4 }]
        : barBreaks(closures.of(row.calendars), rect.x, rect.width);
      for (const gap of breaks) {
        parts.push(`<rect x="${gap.x + shift}" y="${barY + 2}" width="${gap.width}" ` +
          `height="${metrics.barHeight - 4}" fill="${palette.background}" opacity="0.45"/>`);
      }
    }
    if (critical.has(row.id)) {
      parts.push(
        `<rect x="${barX - 1}" y="${barY - 1}" width="${barW + 2}" height="${metrics.barHeight + 2}" ` +
          `rx="4" fill="none" stroke="${palette.critical}" stroke-width="2"/>`
      );
    }
    if (scale.zoom === 'hour' && row.task) parts.push('</g>');
  });

  if (daily) {
    parts.push(
      `<rect y="${bodyEnd}" width="${width}" height="30" fill="${palette.backgroundAlt}"/>`,
      `<text x="6" y="${bodyEnd + 19}" fill="${palette.text}" font-weight="600">` +
        `${escapeXml(timeHeading(daily))}</text>`
    );
    for (const tick of ticks) {
      if (!tick.day) continue;
      const x = shift + tick.x;
      const { label, over } = timeCell(daily, tick.ms);
      if (over) {
        parts.push(
          `<rect x="${x}" y="${bodyEnd}" width="${tick.day.width}" height="30" ` +
            `fill="${palette.error}" opacity="0.12"/>`
        );
      }
      parts.push(
        `<text x="${x + tick.day.width / 2}" y="${bodyEnd + 19}" text-anchor="middle" ` +
          `fill="${over ? palette.error : palette.text}" font-weight="${over ? 700 : 500}">` +
          `${escapeXml(label)}</text>`
      );
    }
  }

  parts.push(
    `<line x1="${labelWidth}" y1="0" x2="${labelWidth}" y2="${height}" ` +
      `stroke="${palette.border}" stroke-width="1"/>`
  );
  parts.push('</svg>');

  return parts.join('\n');
}
