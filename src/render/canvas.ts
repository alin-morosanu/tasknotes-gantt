import type { Bar, Edge, StatusDef } from '../types';
import type { Violation } from '../model/constraints';
import type { MovePlan } from '../model/move';
import { parseTaskDate, startOfNextDay } from '../model/dates';
import type { Row } from './layout';
import { visibleRows, type Viewport } from './layout';
import {
  calendarDividers,
  majorTicks,
  minorTicks,
  rulerLabel,
  barBreaks,
  msOf,
  xOf,
  type Timescale
} from './timescale';
import type { Closures } from './closures';
import { statusColor, withAlpha, type Palette } from './theme';
import { isOver, type DailyLoad } from '../model/capacity';

/**
 * Paints the chart to a canvas.
 *
 * Everything is culled to the viewport and drawn in one pass per frame, which is what
 * keeps thousands of rows interactive where a DOM node per bar would not be.
 */

export interface ChartMetrics {
  rowHeight: number;
  barHeight: number;
  headerHeight: number;
  /** Left inset before the first pixel of timeline. */
  gutter: number;
}

export const DEFAULT_METRICS: ChartMetrics = {
  rowHeight: 28,
  barHeight: 16,
  headerHeight: 44,
  gutter: 0
};

export interface RenderInput {
  rows: readonly Row[];
  edges: readonly Edge[];
  scale: Timescale;
  closures: Closures;
  palette: Palette;
  metrics: ChartMetrics;
  statuses: readonly StatusDef[];
  viewport: Viewport;
  markers: OffscreenMarkers;
  scrollLeft: number;
  width: number;
  height: number;
  todayMs: number;
  hoveredId: string | null;
  /** Only interactive charts supply an index. Exports never draw edit controls. */
  connectorRow?: number;
  resize?: { index: number; zone: HitZone };
  inspectedEdges?: ReadonlySet<Edge>;
  selectedIds: ReadonlySet<string>;
  showDependencies: boolean;
  showArrowheads: boolean;
  /** Paths on the critical path. Empty when the overlay is off. */
  critical: ReadonlySet<string>;
  /** Edges with both ends critical, drawn more prominently. */
  criticalEdges: ReadonlySet<Edge>;
  /** Dependency conflicts grouped by open task. */
  violations: ReadonlyMap<string, readonly Violation[]>;
  /** Daily load per capacity row, keyed by row id. */
  loads: ReadonlyMap<string, DailyLoad>;
  /** Baselined extents per task, drawn as a ghost bar beneath the live one. */
  baselines: ReadonlyMap<string, { startMs: number; endMs: number }>;
  /** In-progress dependency link, drawn as a rubber band. */
  linkLine: { fromX: number; fromY: number; toX: number; toY: number; valid: boolean } | null;
}

/** Each marker has a 14px backing and a slightly wider click target. */
const MARKER_HIT_RADIUS = 9;
const OVERLAY_SCROLLBAR_WIDTH = 16;

interface OffscreenMarkers {
  /** Actual visible timeline width, used to decide whether a bar is off screen. */
  width: number;
  /** Marker centres in canvas coordinates. */
  left: number;
  right: number;
}

/** Native scrollbars reduce clientWidth. Overlay scrollbars cover the canvas
 * without changing it, so leave clearance whenever the chart scrolls vertically. */
export function offscreenMarkers(
  scroll: Pick<HTMLElement, 'offsetWidth' | 'clientWidth' | 'scrollHeight' | 'clientHeight'>
): OffscreenMarkers {
  const { offsetWidth, clientWidth, scrollHeight, clientHeight } = scroll;
  const clearance = scrollHeight > clientHeight ? OVERLAY_SCROLLBAR_WIDTH : 0;
  const rightEdge = Math.min(clientWidth, offsetWidth - clearance);
  const left = Math.min(MARKER_HIT_RADIUS, clientWidth / 2);
  return { width: clientWidth, left, right: Math.max(left, rightEdge - MARKER_HIT_RADIUS) };
}

export function hitsOffscreenMarker(
  markers: OffscreenMarkers, side: 'left' | 'right', x: number
): boolean {
  return Math.abs(x - markers[side]) <= MARKER_HIT_RADIUS;
}

/**
 * Is this bar outside the horizontal viewport, and if so which way?
 *
 * The task grid always shows the name, so without this a row reads as present but
 * blank, with nothing to say whether its bar is a week off-screen or a year.
 */
export function offscreenSide(
  bar: Bar,
  scale: Timescale,
  scrollLeft: number,
  width: number
): 'left' | 'right' | null {
  const left = xOf(scale, bar.displayStartMs) - scrollLeft;
  const right = xOf(scale, bar.displayEndMs) - scrollLeft;
  // A bar wider than the viewport still counts as visible.
  if (right >= 0 && left <= width) return null;
  return right < 0 ? 'left' : 'right';
}

/** Prepare a canvas for crisp painting on a HiDPI display. */
export function prepareCanvas(
  canvas: HTMLCanvasElement,
  width: number,
  height: number
): CanvasRenderingContext2D | null {
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const dpr = canvas.win.devicePixelRatio || 1;
  const w = Math.max(1, Math.floor(width * dpr));
  const h = Math.max(1, Math.floor(height * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return ctx;
}

/** Work wholly inside a break gets a centred marker. It is still selectable
 * and its arrows touch the marker, even though its open duration is zero. */
export function insideBreak(bar: Bar, scale: Timescale): boolean {
  const gap = scale.axis?.closedAt(bar.displayStartMs);
  return !!gap && bar.displayEndMs <= gap.endMs;
}

/** A visible bar can still have a handle hidden in a compressed interval.
 * Check both sides of each changed field, including automatically pushed tasks. */
export function hiddenEditTime(
  plan: MovePlan, bars: ReadonlyMap<string, Bar>, scale: Timescale
): number | null {
  if (!scale.axis) return null;
  for (const { patch, inverse } of plan.changes) {
    const current = bars.get(patch.path);
    const next = plan.bars.get(patch.path);
    if (current && insideBreak(current, scale)) return current.displayStartMs;
    if (next && insideBreak(next, scale)) return next.displayStartMs;
    for (const key of ['scheduled', 'due'] as const) {
      if (patch[key] === inverse[key]) continue;
      const edge = key === 'scheduled' ? 'start' : 'end';
      if (current && next) {
        const field = key === 'scheduled' ? 'displayStartMs' : 'displayEndMs';
        if (current[field] !== next[field] && xOf(scale, current[field]) === xOf(scale, next[field])) {
          return next[field];
        }
      }
      for (const value of [inverse[key], patch[key]]) {
        const date = parseTaskDate(value);
        if (date && !date.dateOnly && msOf(scale, xOf(scale, date.ms), edge) !== date.ms) return date.ms;
      }
    }
  }
  return null;
}

interface BarRect {
  x: number;
  width: number;
  y: number;
  height: number;
  /** Centres and hit radius of the two grips, in chart coordinates. */
  handles?: { start: number; end: number; radius: number };
}

function barHorizontal(bar: Bar, scale: Timescale): Omit<BarRect, 'y' | 'height'> {
  const x = xOf(scale, bar.displayStartMs);
  if (bar.kind !== 'milestone' && insideBreak(bar, scale)) return { x: x - 4, width: 8 };
  const rawWidth = xOf(scale, bar.displayEndMs) - x;
  // Preserve sub-minute geometry at Hour. Enlarge the hit area separately.
  const width = scale.zoom === 'hour' && rawWidth > 0 ? rawWidth : Math.max(rawWidth, 2);
  if (bar.kind === 'milestone' || bar.kind === 'invalid' ||
    (bar.kind === 'unplanned' && bar.startMs === bar.endMs) ||
    (scale.zoom !== 'hour' && width < HANDLE_PX * 3)) return { x, width };

  // Keep a four-pixel move target even on a sub-pixel task. As the bar
  // shrinks, move the six-pixel grips outwards instead of shrinking them.
  const inset = Math.min(HANDLE_PX, (width - 4) / 2);
  const radius = Math.max(3, (inset + 2) / 2);
  const offset = inset - radius;
  return { x, width, handles: { start: x + offset, end: x + width - offset, radius } };
}

function barRectFor(
  bar: Bar,
  scale: Timescale,
  y: number,
  metrics: ChartMetrics
): BarRect {
  return {
    ...barHorizontal(bar, scale),
    y: y + (metrics.rowHeight - metrics.barHeight) / 2,
    height: metrics.barHeight
  };
}

/** Which part of a bar a pointer is over. */
export type HitZone = 'start' | 'body' | 'end';

/** Width of the resize grab area at each end of a bar. */
export const HANDLE_PX = 7;
const MILESTONE_HIT_RADIUS = HANDLE_PX + 2;

/**
 * Hit-test a bar against a timeline x coordinate.
 *
 * The same bounds drive painting and grabbing. At coarse zoom a narrow bar
 * remains a single move target.
 */
export function hitZone(
  bar: Bar,
  scale: Timescale,
  x: number
): HitZone | null {
  const { x: left, width, handles } = barHorizontal(bar, scale);
  // Milestones are a diamond centred on their instant, so they get a fixed target.
  if (bar.kind === 'milestone') {
    return Math.abs(x - left) <= MILESTONE_HIT_RADIUS ? 'body' : null;
  }
  if (handles) {
    if (Math.abs(x - handles.start) <= handles.radius) return 'start';
    if (Math.abs(x - handles.end) <= handles.radius) return 'end';
  }
  return x >= left - 2 && x <= left + width + 2 ? 'body' : null;
}

/** Where a bar sits on screen, for hit-testing and for the DOM overlay. */
export function barRect(
  bar: Bar,
  rowIndex: number,
  scale: Timescale,
  metrics: ChartMetrics
): BarRect {
  return barRectFor(bar, scale, rowIndex * metrics.rowHeight, metrics);
}

function roundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function diamond(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(cx, cy - r);
  ctx.lineTo(cx + r, cy);
  ctx.lineTo(cx, cy + r);
  ctx.lineTo(cx - r, cy);
  ctx.closePath();
}

function drawRuler(ctx: CanvasRenderingContext2D, input: RenderInput): void {
  const { palette, metrics, scale, scrollLeft, width } = input;
  const fromX = scrollLeft;
  const toX = scrollLeft + width;
  const topHeight = scale.zoom === 'day' ? 16 : metrics.headerHeight / 2;

  ctx.save();
  ctx.fillStyle = palette.backgroundAlt;
  ctx.fillRect(0, 0, width, metrics.headerHeight);

  ctx.translate(-scrollLeft, 0);
  for (const band of input.closures.shared) {
    if (band.width === 0) {
      const y = metrics.headerHeight - 1;
      ctx.strokeStyle = band.holiday ? palette.accent : palette.textMuted;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      for (const left of [band.x - 4, band.x]) {
        ctx.moveTo(left, y);
        ctx.lineTo(left + 3, y - 6);
      }
      ctx.stroke();
    } else if (band.holiday) {
      ctx.fillStyle = palette.accent;
      ctx.fillRect(band.x, metrics.headerHeight - 2, band.width, 2);
    }
  }
  ctx.font = '600 11px sans-serif';
  ctx.textBaseline = 'middle';

  const majors = majorTicks(scale, fromX, toX);
  for (let i = 0; i < majors.length; i += 1) {
    const tick = majors[i];
    if (!tick) continue;
    // Pin the label to the viewport's left edge while its span is still on screen.
    // Drawn at `tick.x` it would scroll away, leaving the ruler with no year or month
    // context at all once the user scrolls past the boundary.
    const labelX = Math.max(tick.x + 6, fromX + 6);
    const nextX = majors[i + 1]?.x ?? toX;
    const label = rulerLabel(tick, nextX - labelX - 3, text => ctx.measureText(text).width);
    if (label) {
      ctx.fillStyle = palette.text;
      ctx.fillText(label, labelX, topHeight / 2);
    }
  }

  ctx.font = '11px sans-serif';
  for (const tick of minorTicks(scale, fromX, toX)) {
    ctx.strokeStyle = tick.midnight ? palette.textMuted : palette.gridLine;
    ctx.lineWidth = tick.midnight ? 1.5 : 1;
    ctx.beginPath();
    ctx.moveTo(Math.round(tick.x) + 0.5, tick.midnight ? 0 : topHeight);
    ctx.lineTo(Math.round(tick.x) + 0.5, metrics.headerHeight);
    ctx.stroke();
    ctx.fillStyle = tick.closed ? palette.textMuted : palette.text;
    if (!tick.day) {
      ctx.fillText(tick.label, tick.x + 4, (topHeight + metrics.headerHeight) / 2);
      continue;
    }

    // Pinch zoom can squeeze a column below the width of a weekday.
    if (tick.day.width < 14) continue;
    const centre = tick.x + tick.day.width / 2;
    const lineHeight = (metrics.headerHeight - topHeight) / 2;
    ctx.textAlign = 'center';
    if (tick.day.width >= 26) {
      ctx.font = '11px sans-serif';
      ctx.fillText(tick.day.weekday, centre, topHeight + lineHeight / 2);
    }
    ctx.font = '600 12px sans-serif';
    ctx.fillStyle = tick.closed ? palette.textMuted : palette.text;
    ctx.fillText(tick.label, centre, metrics.headerHeight - lineHeight / 2);
  }

  // Weekly labels can straddle a month boundary. Keep the rule above that label.
  drawDividers(ctx, input, scale.zoom === 'week' ? topHeight : metrics.headerHeight, topHeight);
  ctx.restore();

  ctx.strokeStyle = palette.border;
  ctx.beginPath();
  ctx.moveTo(0, metrics.headerHeight + 0.5);
  ctx.lineTo(width, metrics.headerHeight + 0.5);
  ctx.stroke();
}

function drawDividers(ctx: CanvasRenderingContext2D, input: RenderInput, height: number, top = 0): void {
  const { palette, scrollLeft, width, scale } = input;
  const annual = scale.zoom === 'month' || scale.zoom === 'quarter';
  ctx.save();
  ctx.strokeStyle = palette.textMuted;
  for (const divider of calendarDividers(scale, scrollLeft, scrollLeft + width)) {
    const x = Math.round(divider.x) + 0.5;
    ctx.globalAlpha = divider.opacity;
    ctx.lineWidth = divider.width;
    ctx.beginPath();
    ctx.moveTo(x, annual && !divider.year ? top : 0);
    ctx.lineTo(x, height);
    ctx.stroke();
  }
  ctx.restore();
}

function drawGrid(
  ctx: CanvasRenderingContext2D, input: RenderInput, contentHeight: number, start: number, end: number
): void {
  const { palette, scale, scrollLeft, width, metrics: { rowHeight } } = input;
  const fromX = scrollLeft;
  const toX = scrollLeft + width;

  ctx.save();
  ctx.translate(-scrollLeft, 0);

  for (const run of input.closures.runs(input.rows, start, end)) {
    for (const band of run.bands) {
      ctx.fillStyle = band.holiday ? palette.accent : palette.text;
      ctx.globalAlpha = !band.width || band.holiday ? 0.14 : 0.075;
      ctx.fillRect(band.width ? band.x : band.x - 2, run.start * rowHeight, band.width || 4,
        (run.end - run.start) * rowHeight);
    }
  }
  ctx.globalAlpha = 1;

  for (const tick of minorTicks(scale, fromX, toX)) {
    ctx.strokeStyle = tick.midnight ? palette.textMuted : palette.gridLine;
    ctx.lineWidth = tick.midnight ? 1.5 : 1;
    ctx.beginPath();
    ctx.moveTo(Math.round(tick.x) + 0.5, 0);
    ctx.lineTo(Math.round(tick.x) + 0.5, contentHeight);
    ctx.stroke();
  }
  drawDividers(ctx, input, contentHeight);

  ctx.restore();
}

function drawToday(
  ctx: CanvasRenderingContext2D,
  input: RenderInput,
  contentHeight: number
): void {
  const { palette, scale, scrollLeft, todayMs } = input;
  const x = xOf(scale, todayMs) - scrollLeft;
  if (x < 0 || x > input.width) return;
  ctx.save();
  ctx.strokeStyle = palette.today;
  if (scale.axis?.closedAt(todayMs)) ctx.setLineDash([4, 3]);
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(Math.round(x) + 0.5, 0);
  ctx.lineTo(Math.round(x) + 0.5, contentHeight);
  ctx.stroke();
  ctx.restore();
}

function fillFor(bar: Bar, row: Row, input: RenderInput): string {
  const { palette, statuses } = input;
  if (bar.kind === 'invalid') return palette.error;
  if (row.kind === 'group') return palette.textMuted;
  const status = row.task?.status ?? '';
  return statusColor(status, statuses, palette.accent);
}

/**
 * The baselined extent, as a thin bar tucked under the live one.
 *
 * Drawn first and muted, so the comparison is available at a glance without competing
 * with the plan as it stands now.
 */
function drawBaseline(
  ctx: CanvasRenderingContext2D,
  baseline: { startMs: number; endMs: number },
  y: number,
  input: RenderInput
): void {
  const { palette, metrics, scale } = input;
  const x = xOf(scale, baseline.startMs);
  const width = Math.max(xOf(scale, baseline.endMs) - x, 2);
  const barY = y + (metrics.rowHeight + metrics.barHeight) / 2 - 1;
  ctx.save();
  ctx.fillStyle = withAlpha(palette.textMuted, 0.55);
  ctx.fillRect(x, barY, width, 3);
  ctx.restore();
}

function drawBar(
  ctx: CanvasRenderingContext2D,
  row: Row,
  bar: Bar,
  index: number,
  input: RenderInput
): void {
  const { palette, metrics, scale } = input;
  const rect = barRect(bar, index, scale, metrics);
  const inferred =
    bar.kind === 'inferred-start' || bar.kind === 'inferred-end' || bar.kind === 'unplanned';
  const color = fillFor(bar, row, input);
  const selected = input.selectedIds.has(row.id);
  const hovered = input.hoveredId === row.id;

  ctx.save();

  if (row.kind === 'group') {
    // A summary bar reads as a bracket spanning its children, not as work itself.
    const barY = rect.y + rect.height / 2 - 3;
    ctx.fillStyle = withAlpha(color, 0.55);
    ctx.fillRect(rect.x, barY, rect.width, 6);
    ctx.beginPath();
    ctx.moveTo(rect.x, barY);
    ctx.lineTo(rect.x + 6, barY + 10);
    ctx.lineTo(rect.x, barY + 10);
    ctx.closePath();
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(rect.x + rect.width, barY);
    ctx.lineTo(rect.x + rect.width - 6, barY + 10);
    ctx.lineTo(rect.x + rect.width, barY + 10);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
    return;
  }

  if (bar.kind === 'milestone') {
    const cy = rect.y + rect.height / 2;
    diamond(ctx, rect.x, cy, metrics.barHeight / 2);
    ctx.fillStyle = color;
    ctx.fill();
    if (selected || hovered) {
      ctx.strokeStyle = palette.accent;
      ctx.lineWidth = 2;
      ctx.stroke();
    }
    ctx.restore();
    return;
  }

  // An inferred bar is a guess, and must never read as a commitment: it is drawn
  // hollow with a dashed outline rather than filled like a planned bar.
  if (inferred) {
    ctx.fillStyle = withAlpha(color, 0.14);
    roundedRect(ctx, rect.x, rect.y, rect.width, rect.height, 3);
    ctx.fill();
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = withAlpha(color, 0.85);
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.setLineDash([]);
  } else {
    ctx.fillStyle = color;
    roundedRect(ctx, rect.x, rect.y, rect.width, rect.height, 3);
    ctx.fill();
  }

  if (scale.zoom === 'hour') {
    ctx.fillStyle = palette.background;
    ctx.globalAlpha = 0.45;
    const breaks = insideBreak(bar, scale) ? [{ x: rect.x + 2, width: 4 }]
      : barBreaks(input.closures.of(row.calendars), rect.x, rect.width);
    for (const gap of breaks) {
      ctx.fillRect(gap.x, rect.y + 2, gap.width, rect.height - 4);
    }
    ctx.globalAlpha = 1;
  }
  const progress = row.task?.progress ?? null;
  if (progress !== null && progress > 0 && !inferred) {
    ctx.save();
    roundedRect(ctx, rect.x, rect.y, rect.width, rect.height, 3);
    ctx.clip();
    ctx.fillStyle = withAlpha(palette.barText, 0.35);
    ctx.fillRect(rect.x, rect.y + rect.height - 4, rect.width * Math.min(progress, 1), 4);
    ctx.restore();
  }

  // Critical bars keep their status colour — the status is still the useful fact —
  // and gain an outline, so criticality reads as an extra property rather than
  // replacing information the user already relies on.
  if (input.critical.has(row.id)) {
    roundedRect(ctx, rect.x - 1, rect.y - 1, rect.width + 2, rect.height + 2, 4);
    ctx.strokeStyle = palette.critical;
    ctx.lineWidth = 2;
    ctx.stroke();
  }

  if (selected || hovered) {
    roundedRect(ctx, rect.x, rect.y, rect.width, rect.height, 3);
    ctx.strokeStyle = palette.accent;
    ctx.lineWidth = selected ? 2 : 1.5;
    ctx.stroke();
  }

  if (input.violations.has(row.id)) {
    drawViolationBadge(ctx, rect.x, rect.y + rect.height / 2, palette);
  }

  if (rect.handles && input.resize?.index === index) {
    // Two-tone grips stay legible on both filled and hollow bars. Keep the
    // vertical shape distinct from the round dependency connectors.
    for (const side of ['start', 'end'] as const) {
      const active = input.resize.zone === side;
      const width = active ? 5 : 3;
      const pad = active ? 1 : 3;
      roundedRect(ctx, rect.handles[side] - width / 2, rect.y + pad, width, rect.height - pad * 2, 2);
      ctx.fillStyle = active ? palette.barText : palette.background;
      ctx.strokeStyle = active ? palette.accent : palette.text;
      ctx.lineWidth = 1;
      ctx.fill();
      ctx.stroke();
    }
  }

  ctx.restore();
}

/** A small warning marker on a task whose plan contradicts a dependency. */
function drawViolationBadge(
  ctx: CanvasRenderingContext2D,
  x: number,
  cy: number,
  palette: Palette
): void {
  const r = 5;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(x - r - 3, cy - r);
  ctx.lineTo(x - 3, cy);
  ctx.lineTo(x - r - 3, cy + r);
  ctx.closePath();
  ctx.fillStyle = palette.error;
  ctx.fill();
  ctx.restore();
}

/** One end of a dependency arrow: where it attaches, and which way it points. */
export interface Anchor {
  x: number;
  y: number;
  /** +1 when the line runs rightward away from (or into) the bar, -1 when leftward. */
  dir: 1 | -1;
}

/**
 * Where an arrow meets a bar.
 *
 * A milestone is a diamond centred on its instant rather than a rectangle, so its
 * anchors sit on the diamond's points, not on a 2px box.
 */
export function anchorOn(
  bar: Bar,
  rect: { x: number; width: number; y: number; height: number },
  side: 'start' | 'finish',
  metrics: ChartMetrics
): { x: number; y: number } {
  const y = rect.y + rect.height / 2;
  if (bar.kind === 'milestone') {
    const r = metrics.barHeight / 2 + 1;
    return { x: side === 'start' ? rect.x - r : rect.x + r, y };
  }
  return { x: side === 'start' ? rect.x : rect.x + rect.width, y };
}

/** Start and finish sit outside the resize hit area, even on a one-pixel task. */
export function connectors(bar: Bar, rect: ReturnType<typeof barRect>, metrics: ChartMetrics) {
  const padding = rect.handles ? rect.x - rect.handles.start + rect.handles.radius : 2;
  const offset = padding + 8;
  return (['start', 'finish'] as const).map(end => {
    const { x, y } = anchorOn(bar, rect, end, metrics);
    return { end, x: x + (end === 'start' ? -offset : offset), y };
  });
}

export function connectorAt(
  bar: Bar, rect: ReturnType<typeof barRect>, metrics: ChartMetrics, x: number, y: number
): 'start' | 'finish' | null {
  // Keep the dots visible as the pointer crosses the gap from the diamond.
  const milestone = bar.kind === 'milestone';
  if (milestone && Math.abs(x - rect.x) <= MILESTONE_HIT_RADIUS) return null;
  const reach = milestone ? metrics.barHeight / 2 + 3 : 8;
  return connectors(bar, rect, metrics)
    .find(dot => Math.abs(x - dot.x) < reach && Math.abs(y - dot.y) <= metrics.barHeight / 2 + 1)?.end ?? null;
}

/**
 * The two ends of an edge, derived from its relation type.
 *
 * The line always leaves a FINISH end rightward and a START end leftward, and enters a
 * START end from the left and a FINISH end from the right. That is what makes the
 * relation type readable from the picture alone.
 */
export function anchorsFor(
  edge: Edge,
  fromBar: Bar,
  toBar: Bar,
  fromRect: { x: number; width: number; y: number; height: number },
  toRect: { x: number; width: number; y: number; height: number },
  metrics: ChartMetrics
): { from: Anchor; to: Anchor } {
  const fromSide = edge.reltype === 'STARTTOSTART' || edge.reltype === 'STARTTOFINISH'
    ? 'start'
    : 'finish';
  const toSide = edge.reltype === 'FINISHTOFINISH' || edge.reltype === 'STARTTOFINISH'
    ? 'finish'
    : 'start';

  const a = anchorOn(fromBar, fromRect, fromSide, metrics);
  const b = anchorOn(toBar, toRect, toSide, metrics);

  return {
    from: { ...a, dir: fromSide === 'finish' ? 1 : -1 },
    to: { ...b, dir: toSide === 'start' ? 1 : -1 }
  };
}

/**
 * An orthogonal route between two anchors.
 *
 * Right angles only. The previous version cut one long diagonal from the source across
 * to the target's row, which at these distances made it impossible to tell which bar a
 * line belonged to — five arrows leaving one task fanned out as five near-parallel
 * diagonals with no distinguishable start or end.
 */
export function routeEdge(from: Anchor, to: Anchor): { x: number; y: number }[] {
  const stub = 11;
  // Enough to read as a corner, small enough to fit between two adjacent bars.
  const minStub = 3;

  // The vertical run sits just BEFORE the target, not just after the source. That puts
  // the long horizontal on the source's row — empty to the right of its own bar —
  // instead of along the target's row, where it would run over the target bar and any
  // baseline beneath it before finally reaching the arrowhead.
  const preferred = to.x - to.dir * stub;
  const clearsSource =
    from.dir > 0 ? preferred >= from.x + minStub : preferred <= from.x - minStub;

  if (clearsSource) {
    return [
      { x: from.x, y: from.y },
      { x: preferred, y: from.y },
      { x: preferred, y: to.y },
      { x: to.x, y: to.y }
    ];
  }

  // Not enough room for a full stub. Back-to-back bars are the common case here — a
  // task starting the day after its predecessor ends — and they still deserve a clean
  // step rather than a loop that doubles back over the target.
  const mid = (from.x + to.x) / 2;
  const midClearsSource = from.dir > 0 ? mid > from.x : mid < from.x;
  const midClearsTarget = to.dir > 0 ? mid < to.x : mid > to.x;
  if (midClearsSource && midClearsTarget) {
    return [
      { x: from.x, y: from.y },
      { x: mid, y: from.y },
      { x: mid, y: to.y },
      { x: to.x, y: to.y }
    ];
  }

  // The target genuinely sits behind the source, so the line has to double back.
  // The detour runs along the boundary between the two rows, which is the gutter
  // between bars rather than across either of them.
  const exit = from.x + from.dir * stub;
  const approach = to.x - to.dir * stub;
  const midY = (from.y + to.y) / 2;
  return [
    { x: from.x, y: from.y },
    { x: exit, y: from.y },
    { x: exit, y: midY },
    { x: approach, y: midY },
    { x: approach, y: to.y },
    { x: to.x, y: to.y }
  ];
}

/** Cross intervening rows in empty space. Turn only in the gutters between rows. */
export function routeBetweenRows(
  from: Anchor, to: Anchor, source: number, target: number, rows: readonly Row[],
  scale: Timescale, metrics: ChartMetrics
): Point[] {
  const direct = routeEdge(from, to);
  if (Math.abs(source - target) < 2) return direct;
  const exit = direct[1];
  const approach = direct[direct.length - 2];
  if (!exit || !approach) return direct;
  const step = Math.sign(target - source);
  const path = [{ x: from.x, y: from.y }, exit];
  let x = exit.x;
  for (let i = source + step; i !== target; i += step) {
    const bar = rows[i]?.bar;
    if (!bar) continue;
    const rect = barRect(bar, i, scale, metrics);
    const radius = bar.kind === 'milestone' ? metrics.barHeight / 2 : 0;
    const left = rect.x - radius - 8;
    const right = rect.x + (radius || rect.width) + 8;
    if (x <= left || x >= right) continue;
    const y = (i + (step < 0 ? 1 : 0)) * metrics.rowHeight;
    const next = x - left < right - x ? left : right;
    path.push({ x, y }, { x: next, y });
    x = next;
  }
  if (x !== approach.x) {
    const y = to.y - step * metrics.rowHeight / 2;
    path.push({ x, y }, { x: approach.x, y });
  }
  path.push(approach, { x: to.x, y: to.y });
  return path;
}

interface Point { x: number; y: number }

export interface RoutedEdge {
  edge: Edge;
  points: Point[];
}

/** Hit-test the paths actually drawn, including every link sharing a segment. */
export function edgesAtPoint(routes: readonly RoutedEdge[], x: number, y: number): Edge[] {
  const hits: Edge[] = [];
  for (const { edge, points } of routes) {
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1];
      const b = points[i];
      if (!a || !b) continue;
      const dx = Math.max(0, Math.min(a.x, b.x) - x, x - Math.max(a.x, b.x));
      const dy = Math.max(0, Math.min(a.y, b.y) - y, y - Math.max(a.y, b.y));
      if (dx * dx + dy * dy <= 16) {
        hits.push(edge);
        break;
      }
    }
  }
  return hits;
}

/** Stroke a polyline with rounded corners, clamped so short segments stay square. */
function strokeRoutedPath(
  ctx: CanvasRenderingContext2D,
  points: readonly { x: number; y: number }[],
  radius = 4
): void {
  if (points.length < 2) return;
  const first = points[0];
  const last = points[points.length - 1];
  if (!first || !last) return;

  ctx.beginPath();
  ctx.moveTo(first.x, first.y);
  for (let i = 1; i < points.length - 1; i += 1) {
    const prev = points[i - 1];
    const corner = points[i];
    const next = points[i + 1];
    if (!prev || !corner || !next) continue;
    const inLen = Math.hypot(corner.x - prev.x, corner.y - prev.y);
    const outLen = Math.hypot(next.x - corner.x, next.y - corner.y);
    ctx.arcTo(
      corner.x,
      corner.y,
      next.x,
      next.y,
      Math.max(0, Math.min(radius, inLen / 2, outLen / 2))
    );
  }
  ctx.lineTo(last.x, last.y);
  ctx.stroke();
}

/** A filled arrowhead at the target, pointing the way the line arrives. */
function drawArrowhead(ctx: CanvasRenderingContext2D, to: Anchor, size = 5): void {
  ctx.beginPath();
  ctx.moveTo(to.x, to.y);
  ctx.lineTo(to.x - to.dir * size, to.y - size * 0.65);
  ctx.lineTo(to.x - to.dir * size, to.y + size * 0.65);
  ctx.closePath();
  ctx.fill();
}

function drawEdges(
  ctx: CanvasRenderingContext2D,
  input: RenderInput,
  rowIndexById: Map<string, number>,
  firstRow: number,
  lastRow: number
): RoutedEdge[] {
  const { palette, metrics, scale, rows } = input;
  const routes: RoutedEdge[] = [];
  ctx.save();
  ctx.lineJoin = 'round';

  // Pointing at a connector takes precedence over the row behind it.
  const inspecting = Boolean(input.inspectedEdges?.size);
  const focus = input.hoveredId ?? (input.selectedIds.size === 1
    ? [...input.selectedIds][0] ?? null
    : null);

  const visible = input.edges.filter((edge) => {
    const fromIndex = rowIndexById.get(edge.from);
    const toIndex = rowIndexById.get(edge.to);
    if (fromIndex === undefined || toIndex === undefined) return false;
    const lo = Math.min(fromIndex, toIndex);
    const hi = Math.max(fromIndex, toIndex);
    // One end on screen is enough; both off screen means the line cannot be seen.
    return hi >= firstRow && lo <= lastRow;
  });

  // Draw in order of prominence so an emphasised arrow is never buried under a faint
  // one: background first, then critical, then whatever is focused.
  const rank = (edge: Edge): number => {
    if (inspecting) return input.inspectedEdges?.has(edge) ? 2 : 0;
    if (focus !== null && (edge.from === focus || edge.to === focus)) return 2;
    return input.criticalEdges.has(edge) ? 1 : 0;
  };
  const ordered = [...visible].sort((a, b) => rank(a) - rank(b));

  for (const edge of ordered) {
    const fromIndex = rowIndexById.get(edge.from);
    const toIndex = rowIndexById.get(edge.to);
    if (fromIndex === undefined || toIndex === undefined) continue;
    const fromBar = rows[fromIndex]?.bar;
    const toBar = rows[toIndex]?.bar;
    if (!fromBar || !toBar) continue;

    const fromRect = barRectFor(fromBar, scale, fromIndex * metrics.rowHeight, metrics);
    const toRect = barRectFor(toBar, scale, toIndex * metrics.rowHeight, metrics);
    const { from, to } = anchorsFor(edge, fromBar, toBar, fromRect, toRect, metrics);

    const emphasised = rank(edge) === 2;
    const isCritical = input.criticalEdges.has(edge);

    const base = emphasised
      ? palette.accent
      : isCritical
        ? palette.critical
        : palette.textMuted;
    const alpha = emphasised ? 1 : inspecting ? 0.18 : isCritical ? 0.85 : 0.45;

    ctx.globalAlpha = alpha;
    ctx.strokeStyle = base;
    ctx.fillStyle = ctx.strokeStyle;
    ctx.lineWidth = emphasised ? 2 : isCritical ? 1.75 : 1;

    const points = routeBetweenRows(from, to, fromIndex, toIndex, rows, scale, metrics);
    routes.push({ edge, points });
    strokeRoutedPath(ctx, points);
    if (inspecting && emphasised) {
      ctx.beginPath();
      ctx.arc(from.x + from.dir * 3, from.y, 3, 0, 2 * Math.PI);
      ctx.fill();
    }
    if (input.showArrowheads) drawArrowhead(ctx, to, inspecting && emphasised ? 8 : 5);
  }

  ctx.restore();
  return routes;
}

function drawLinkLine(
  ctx: CanvasRenderingContext2D,
  input: RenderInput,
  line: { fromX: number; fromY: number; toX: number; toY: number; valid: boolean }
): void {
  const { palette } = input;
  ctx.save();
  // Red while the drop target is invalid, so a link that would form a cycle or point
  // at itself is rejected visibly before the pointer is released.
  ctx.strokeStyle = line.valid ? palette.accent : palette.error;
  ctx.lineWidth = 2;
  ctx.setLineDash([4, 3]);
  ctx.beginPath();
  ctx.moveTo(line.fromX, line.fromY);
  ctx.lineTo(line.toX, line.toY);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.beginPath();
  ctx.arc(line.toX, line.toY, 3.5, 0, Math.PI * 2);
  ctx.fillStyle = line.valid ? palette.accent : palette.error;
  ctx.fill();
  ctx.restore();
}

/**
 * A daily load histogram.
 *
 * Scaled to the greater of the lane's peak and its capacity, so the capacity line is
 * always visible and a lane running comfortably under capacity does not look full.
 */
function drawCapacityRow(
  ctx: CanvasRenderingContext2D,
  data: DailyLoad,
  y: number,
  input: RenderInput
): void {
  const { palette, metrics, scale } = input;
  const top = y + 3;
  const height = metrics.rowHeight - 6;
  if (height <= 0) return;

  const bounded = Number.isFinite(data.capacity);
  const ceiling = Math.max(data.peakMinutes, bounded ? data.capacity : 0, 1);

  ctx.save();
  for (const [dayMs, minutes] of data.days) {
    if (minutes <= 0) continue;
    const x = xOf(scale, dayMs);
    const dayWidth = Math.max(xOf(scale, startOfNextDay(dayMs)) - x, 1);
    const h = Math.max(1, (minutes / ceiling) * height);
    const over = isOver(minutes, data.capacity);
    ctx.fillStyle = over ? withAlpha(palette.error, 0.75) : withAlpha(palette.accent, 0.5);
    // Inset by a fraction of a day so adjacent bars read as separate columns.
    ctx.fillRect(x + dayWidth * 0.1, top + height - h, Math.max(dayWidth * 0.8, 1), h);
  }

  if (bounded) {
    const lineY = top + height - (data.capacity / ceiling) * height;
    ctx.strokeStyle = withAlpha(palette.textMuted, 0.8);
    ctx.setLineDash([3, 3]);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(input.scrollLeft, Math.round(lineY) + 0.5);
    ctx.lineTo(input.scrollLeft + input.width, Math.round(lineY) + 0.5);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  ctx.restore();
}

/**
 * Markers for bars that lie outside the horizontal viewport.
 *
 * Pinned to the timeline edge on the row the task occupies, coloured by its status and
 * pointing the way you would scroll to reach it. Clicking one scrolls it into view.
 */
function drawOffscreenMarkers(
  ctx: CanvasRenderingContext2D,
  input: RenderInput,
  fromRow: number,
  toRow: number
): void {
  const { rows, metrics, scale, palette, scrollLeft, markers } = input;

  ctx.save();
  for (let i = fromRow; i < toRow; i += 1) {
    const row = rows[i];
    if (!row?.bar || row.kind === 'capacity') continue;
    const side = offscreenSide(row.bar, scale, scrollLeft, markers.width);
    if (side === null) continue;

    const cy = i * metrics.rowHeight + metrics.rowHeight / 2;
    const color = fillFor(row.bar, row, input);
    const size = 5;
    const x = markers[side];
    const dir = side === 'left' ? -1 : 1;

    // A backing pill keeps the marker legible over the grid lines and weekend bands.
    ctx.fillStyle = withAlpha(palette.background, 0.85);
    roundedRect(ctx, x - 7, cy - 7, 14, 14, 4);
    ctx.fill();

    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(x + dir * size, cy);
    ctx.lineTo(x - dir * size * 0.7, cy - size);
    ctx.lineTo(x - dir * size * 0.7, cy + size);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}

/** Paint one frame. */
export function renderChart(ctx: CanvasRenderingContext2D, input: RenderInput): RoutedEdge[] {
  const { palette, metrics, rows, viewport, width, height, scrollLeft } = input;

  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = palette.background;
  ctx.fillRect(0, 0, width, height);

  const bodyHeight = Math.max(0, height - metrics.headerHeight);
  const slice = visibleRows(rows.length, { ...viewport, height: bodyHeight });

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, metrics.headerHeight, width, bodyHeight);
  ctx.clip();
  ctx.translate(0, metrics.headerHeight - viewport.scrollTop);

  drawGrid(ctx, input, slice.totalHeight, slice.start, slice.end);
  drawToday(ctx, input, slice.totalHeight);

  ctx.save();
  ctx.translate(-scrollLeft, 0);

  const rowIndexById = new Map<string, number>();
  for (let i = slice.start; i < slice.end; i += 1) {
    const row = rows[i];
    if (row) rowIndexById.set(row.id, i);
  }
  // Edges need positions for rows just outside the viewport too, or an arrow into the
  // first visible row would vanish.
  const edgePad = 200;
  const edgeFrom = Math.max(0, slice.start - edgePad);
  const edgeTo = Math.min(rows.length, slice.end + edgePad);
  for (let i = edgeFrom; i < edgeTo; i += 1) {
    const row = rows[i];
    if (row) rowIndexById.set(row.id, i);
  }

  for (let i = slice.start; i < slice.end; i += 1) {
    const row = rows[i];
    if (!row) continue;
    const y = i * metrics.rowHeight;

    const selected = input.selectedIds.has(row.id);
    if (row.kind !== 'task' || input.hoveredId === row.id || selected) {
      // Themes can supply computed accent colors that cannot be split into RGB channels.
      ctx.save();
      ctx.fillStyle = row.kind === 'task' ? palette.accent : palette.textMuted;
      ctx.globalAlpha = row.kind === 'capacity' ? 0.03 : selected ? 0.12 : 0.06;
      ctx.fillRect(scrollLeft, y, width, metrics.rowHeight);
      ctx.restore();
    }

    ctx.strokeStyle = withAlpha(palette.gridLine, 0.6);
    ctx.beginPath();
    ctx.moveTo(scrollLeft, Math.round(y + metrics.rowHeight) + 0.5);
    ctx.lineTo(scrollLeft + width, Math.round(y + metrics.rowHeight) + 0.5);
    ctx.stroke();
  }

  const routes = input.showDependencies ? drawEdges(ctx, input, rowIndexById, edgeFrom, edgeTo) : [];

  for (let i = slice.start; i < slice.end; i += 1) {
    const row = rows[i];
    if (!row) continue;
    if (row.kind === 'capacity') {
      const data = input.loads.get(row.id);
      if (data) drawCapacityRow(ctx, data, i * metrics.rowHeight, input);
      continue;
    }
    if (!row.bar) continue;
    const baseline = input.baselines.get(row.id);
    if (baseline) drawBaseline(ctx, baseline, i * metrics.rowHeight, input);
    drawBar(ctx, row, row.bar, i, input);
    if (row.kind === 'task' && i === input.connectorRow) {
      ctx.save();
      ctx.fillStyle = input.palette.background;
      ctx.strokeStyle = input.palette.accent;
      ctx.lineWidth = 2;
      for (const dot of connectors(row.bar, barRect(row.bar, i, input.scale, metrics), metrics)) {
        ctx.beginPath();
        ctx.arc(dot.x, dot.y, 4.5, 0, 2 * Math.PI);
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    }
  }

  if (input.linkLine) drawLinkLine(ctx, input, input.linkLine);

  ctx.restore();

  // Drawn outside the horizontal translation: these are pinned to the viewport edge,
  // not to a position on the timeline.
  drawOffscreenMarkers(ctx, input, slice.start, slice.end);

  ctx.restore();

  drawRuler(ctx, input);
  return routes;
}
