import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTimescale, msOf, type ZoomLevel } from '../src/render/timescale';
import { TimelineZoom } from '../src/ui/zoom';

function chart(initial: ZoomLevel = 'week') {
  const scroll = {
    scrollLeft: 5600, clientWidth: 640, getBoundingClientRect: () => ({ left: 200 }),
    win: globalThis
  } as unknown as HTMLElement;
  let scale = createTimescale(Date.now(), initial);
  const save = vi.fn();
  const show = vi.fn();
  const zoom = new TimelineZoom(scroll, () => scale, (z, width) => {
    scale = createTimescale(scale.originMs, z, width);
  }, save);
  zoom.bind(show);
  return { zoom, save, show, at: (x: number) => msOf(scale, scroll.scrollLeft + x) };
}

afterEach(() => { vi.useRealTimers(); });

describe('Timeline zoom', () => {
  it('syncs immediately in both directions and saves the last level of a wheel burst', () => {
    vi.useFakeTimers();
    const { zoom, save, show, at } = chart();
    const anchor = at(120);
    for (const [delta, level] of [[-1, 'day'], [-1, 'hour'], [-1, 'hour'], [1, 'day'], [1, 'week'], [1, 'month'], [1, 'quarter'], [-1, 'month']] as const) {
      zoom.wheel(delta, 320);
      expect(show).toHaveBeenLastCalledWith(level);
      expect(at(120)).toBeCloseTo(anchor, 2);
    }
    expect(save).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(save).toHaveBeenCalledExactlyOnceWith('month');
    expect(zoom.pending).toBe(false);
  });

  it('keeps settings refresh and a second chart independent of a wheel gesture', () => {
    vi.useFakeTimers();
    const first = chart();
    const second = chart('day');
    first.zoom.wheel(1);
    first.zoom.select('quarter', false);
    vi.runAllTimers();
    expect(first.show).toHaveBeenLastCalledWith('quarter');
    expect(first.save).not.toHaveBeenCalled();
    expect(second.show).toHaveBeenCalledExactlyOnceWith('day');
    expect(second.save).not.toHaveBeenCalled();
  });

  it('keeps the midpoint fixed across pinch levels without oscillating at a threshold', () => {
    const { zoom, save, show, at } = chart('month');
    const anchor = at(240);
    zoom.beginPinch(100, 440);
    zoom.movePinch(300, 440);
    expect(show).toHaveBeenLastCalledWith('week');
    zoom.movePinch(920, 450);
    expect(show).toHaveBeenLastCalledWith('day');
    expect(at(250)).toBeCloseTo(anchor, 2);
    zoom.movePinch(570, 450);
    zoom.movePinch(580, 450);
    expect(show).toHaveBeenCalledTimes(3);
    zoom.finish();
    expect(save).toHaveBeenCalledExactlyOnceWith('day');
  });

  it('keeps the same instant under a pinch through Day and Hour', () => {
    const { zoom, show, save, at } = chart('day');
    const anchor = at(240);
    zoom.beginPinch(30, 440);
    zoom.movePinch(900, 470);
    expect(show).toHaveBeenLastCalledWith('hour');
    expect(at(270)).toBeCloseTo(anchor, 2);
    zoom.finish();
    expect(save).toHaveBeenCalledExactlyOnceWith('hour');
  });

  it('centres buttons and grid gestures, clamps and ignores horizontal events', () => {
    vi.useFakeTimers();
    const { zoom, show, save, at } = chart('quarter');
    const anchor = at(320);
    zoom.step('out');
    zoom.wheel(0);
    expect(show).toHaveBeenCalledTimes(1);
    zoom.step('in');
    expect(show).toHaveBeenLastCalledWith('month');
    zoom.wheel(-20);
    expect(show).toHaveBeenLastCalledWith('week');
    expect(at(320)).toBeCloseTo(anchor, 2);
    zoom.dispose();
    vi.runAllTimers();
    expect(save.mock.calls).toEqual([['month'], ['week']]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
