// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface FakePriceLine {
  id: number;
  price: number;
  removed: boolean;
  updates: number[];
  applyOptions: (opts: { price?: number }) => void;
}

const priceLineState = {
  nextId: 1,
  all: [] as FakePriceLine[],
  live: new Set<FakePriceLine>(),
};

// Configurable linear coordinate mapping so tests can simulate auto-scale shifts & zooms:
// y = offsetY + (4000 - price) / pricePerPx  <=>  price = 4000 - (y - offsetY) * pricePerPx
const scaleState = {
  offsetY: 200,
  pricePerPx: 0.25,
};
function priceToY(price: number): number {
  return scaleState.offsetY + (4000 - price) / scaleState.pricePerPx;
}
function yToPrice(y: number): number {
  return 4000 - (y - scaleState.offsetY) * scaleState.pricePerPx;
}

vi.mock('lightweight-charts', () => {
  const createChart = () => {
    const candles = {
      applyOptions: vi.fn(),
      setData: vi.fn(),
      update: vi.fn(),
      data: () => [],
      dataByIndex: () => null,
      priceToCoordinate: (price: number) => priceToY(price),
      coordinateToPrice: (y: number) => yToPrice(y),
      createPriceLine: (opts: { price: number }) => {
        const line: FakePriceLine = {
          id: priceLineState.nextId++,
          price: opts.price,
          removed: false,
          updates: [],
          applyOptions(patch) {
            if (patch.price !== undefined) {
              line.price = patch.price;
              line.updates.push(patch.price);
            }
          },
        };
        priceLineState.all.push(line);
        priceLineState.live.add(line);
        return line;
      },
      removePriceLine: (line: FakePriceLine) => {
        line.removed = true;
        priceLineState.live.delete(line);
      },
    };
    const volume = {
      applyOptions: vi.fn(),
      setData: vi.fn(),
      update: vi.fn(),
    };
    let seriesCount = 0;
    return {
      addSeries: () => (seriesCount++ === 0 ? candles : volume),
      removeSeries: vi.fn(),
      applyOptions: vi.fn(),
      priceScale: () => ({
        applyOptions: vi.fn(),
        width: () => 60,
        options: () => ({ autoScale: true }),
        setAutoScale: vi.fn(),
      }),
      timeScale: () => ({
        applyOptions: vi.fn(),
        height: () => 26,
        timeToIndex: () => null,
        logicalToCoordinate: () => null,
        coordinateToLogical: () => null,
        subscribeVisibleLogicalRangeChange: vi.fn(),
        getVisibleLogicalRange: () => null,
        setVisibleLogicalRange: vi.fn(),
        scrollToRealTime: vi.fn(),
        fitContent: vi.fn(),
      }),
      subscribeCrosshairMove: vi.fn(),
      clearCrosshairPosition: vi.fn(),
      setCrosshairPosition: vi.fn(),
      remove: vi.fn(),
    };
  };
  return {
    CandlestickSeries: 'CandlestickSeries',
    HistogramSeries: 'HistogramSeries',
    LineSeries: 'LineSeries',
    ColorType: { Solid: 'solid' },
    CrosshairMode: { Normal: 0 },
    LineStyle: { Solid: 0, Dashed: 2 },
    createChart,
    createSeriesMarkers: () => ({ setMarkers: vi.fn() }),
  };
});

class FakeElement {
  tagName: string;
  attrs = new Map<string, string>();
  children: FakeElement[] = [];
  parent: FakeElement | null = null;
  textContent = '';
  hidden = false;
  dataset: Record<string, string> = {};
  clientWidth = 800;
  clientHeight = 500;
  isConnected = true;
  capturedPointers = new Set<number>();
  listeners = new Map<string, Array<(ev: FakePointerEvent) => void>>();

  constructor(tagName: string) {
    this.tagName = tagName;
  }

  get className(): string {
    return this.attrs.get('class') ?? '';
  }

  set className(val: string) {
    this.attrs.set('class', val);
  }

  classList = {
    contains: (name: string) => this.className.split(/\s+/).filter(Boolean).includes(name),
    add: (...names: string[]) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean));
      for (const n of names) set.add(n);
      this.className = [...set].join(' ');
    },
    remove: (...names: string[]) => {
      const drop = new Set(names);
      this.className = this.className
        .split(/\s+/)
        .filter((n) => n && !drop.has(n))
        .join(' ');
    },
  };

  setAttribute(k: string, v: string): void {
    this.attrs.set(k, String(v));
  }

  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }

  removeAttribute(k: string): void {
    this.attrs.delete(k);
  }

  append(...nodes: (FakeElement | string)[]): void {
    for (const n of nodes) {
      if (typeof n === 'string') {
        this.textContent += n;
      } else {
        n.parent = this;
        n.isConnected = this.isConnected;
        this.children.push(n);
      }
    }
  }

  replaceChildren(...nodes: FakeElement[]): void {
    for (const old of this.children) {
      old.parent = null;
      old.isConnected = false;
    }
    this.children = [];
    this.append(...nodes);
  }

  remove(): void {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
    this.isConnected = false;
  }

  addEventListener(type: string, fn: (ev: FakePointerEvent) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: (ev: FakePointerEvent) => void): void {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((f) => f !== fn),
    );
  }

  dispatch(type: string, ev: Partial<FakePointerEvent> = {}): void {
    const full: FakePointerEvent = {
      clientX: 0,
      clientY: 0,
      pointerId: 1,
      currentTarget: this,
      target: this,
      stopPropagation: vi.fn(),
      preventDefault: vi.fn(),
      ...ev,
    };
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(full);
  }

  setPointerCapture(id: number): void {
    this.capturedPointers.add(id);
  }

  hasPointerCapture(id: number): boolean {
    return this.capturedPointers.has(id);
  }

  releasePointerCapture(id: number): void {
    this.capturedPointers.delete(id);
  }

  getBoundingClientRect() {
    return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight };
  }

  private matchesSimple(sel: string): boolean {
    const s = sel.trim();
    const attrMatches = [...s.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)];
    const base = s.replace(/\[[^\]]+\]/g, '');
    const parts = base.split('.').filter(Boolean);
    const hasTag = base.length > 0 && !base.startsWith('.');
    const tag = hasTag ? parts[0] : null;
    const classes = hasTag ? parts.slice(1) : parts;
    if (tag && this.tagName !== tag) return false;
    for (const cls of classes) {
      if (!this.classList.contains(cls)) return false;
    }
    for (const m of attrMatches) {
      const k = m[1]!;
      const expected = m[2];
      const actual = this.getAttribute(k);
      if (actual === null) return false;
      if (expected !== undefined && actual !== expected) return false;
    }
    return true;
  }

  private allDescendants(): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (el: FakeElement) => {
      for (const c of el.children) {
        out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const selectors = selector.split(',').map((s) => s.trim());
    const all = this.allDescendants();
    return all.filter((el) => selectors.some((s) => el.matchesSimple(s)));
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

interface FakePointerEvent {
  clientX: number;
  clientY: number;
  pointerId: number;
  currentTarget: FakeElement;
  target: FakeElement;
  stopPropagation: () => void;
  preventDefault: () => void;
}

class FakeWindow {
  listeners = new Map<string, Array<(ev: FakePointerEvent) => void>>();
  addEventListener(type: string, fn: (ev: FakePointerEvent) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (ev: FakePointerEvent) => void): void {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((f) => f !== fn),
    );
  }
  dispatch(type: string, ev: Partial<FakePointerEvent> = {}): void {
    const full: FakePointerEvent = {
      clientX: 0,
      clientY: 0,
      pointerId: 1,
      currentTarget: new FakeElement('div'),
      target: new FakeElement('div'),
      stopPropagation: vi.fn(),
      preventDefault: vi.fn(),
      ...ev,
    };
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(full);
  }
  matchMedia() {
    return { matches: false };
  }
}

describe('PriceChart order drag across price-line refreshes', () => {
  let fakeWin: FakeWindow;
  let container: FakeElement;

  beforeEach(() => {
    scaleState.offsetY = 200;
    scaleState.pricePerPx = 0.25;
    priceLineState.nextId = 1;
    priceLineState.all = [];
    priceLineState.live.clear();
    fakeWin = new FakeWindow();
    container = new FakeElement('div');
    const storage = new Map<string, string>();
    vi.stubGlobal('Element', FakeElement);
    vi.stubGlobal('window', fakeWin);
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    });
    vi.stubGlobal('getComputedStyle', () => ({
      getPropertyValue: () => '#888888',
    }));
    vi.stubGlobal('document', {
      documentElement: new FakeElement('html'),
      createElement: (tag: string) => new FakeElement(tag),
      createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
    });
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function makeChart() {
    const { PriceChart } = await import('../src/chart.js');
    const chart = new PriceChart(container as unknown as HTMLElement);
    chart.setTickSize(0.25);
    return chart;
  }

  it('rebinds the active price line, keeps pointer capture, and preserves grab offset across setPriceLines', async () => {
    const chart = await makeChart();
    const submitted: Array<{ orderId: number; price: number }> = [];
    chart.onOrderLineDrag(async (orderId, price) => {
      submitted.push({ orderId, price });
    });

    // Tight bracket: TP at 4000.50 (lineY=198), SL at 3999.50 (lineY=202) -> collision shifts pills.
    chart.setPriceLines([
      {
        orderId: 10,
        role: 'take-profit',
        price: 4000.5,
        reference: 4000,
        color: '#089981',
        title: 'TP -1',
        dashed: true,
      },
      {
        orderId: 11,
        role: 'stop-loss',
        price: 3999.5,
        reference: 4000,
        color: '#f23645',
        title: 'SL -1',
        dashed: true,
      },
    ]);

    const overlay = container.querySelector('svg.draw-overlay')!;
    const slBefore = overlay.querySelector('g.bracket-marker[data-order-id="11"]')!;
    const slHit = slBefore.querySelector('rect.bracket-marker-hit')!;
    const grabbedY = Number(slHit.getAttribute('y')) + 20; // off-center & collision-shifted grab
    const oldSlLine = priceLineState.all[1]!;
    expect(oldSlLine.price).toBe(3999.5);

    // Grab SL pill and drag down 4px (= -1.00 = -4 ticks -> 3998.50).
    slBefore.dispatch('pointerdown', { clientX: 700, clientY: grabbedY, pointerId: 7 });
    expect(overlay.classList.contains('dragging')).toBe(true);
    expect(slBefore.hasPointerCapture(7)).toBe(true);

    fakeWin.dispatch('pointermove', { clientX: 700, clientY: grabbedY + 4, pointerId: 7 });
    expect(oldSlLine.price).toBe(3998.5);

    // Replay/live-sim tick refreshes price lines with a new lastClose (4001) and server SL (3999.5).
    chart.setPriceLines([
      {
        orderId: 10,
        role: 'take-profit',
        price: 4000.5,
        reference: 4001,
        color: '#089981',
        title: 'TP -1',
        dashed: true,
      },
      {
        orderId: 11,
        role: 'stop-loss',
        price: 3999.5,
        reference: 4001,
        color: '#f23645',
        title: 'SL -1',
        dashed: true,
      },
    ]);

    // Old line was removed, new live line starts at the in-progress dragged price (3998.5),
    // and the captured SVG element was updated in place (not replaced).
    expect(oldSlLine.removed).toBe(true);
    const liveSlLine = [...priceLineState.live][1]!;
    expect(liveSlLine).not.toBe(oldSlLine);
    expect(liveSlLine.price).toBe(3998.5);
    expect(overlay.querySelector('g.bracket-marker[data-order-id="11"]')).toBe(slBefore);
    expect(slBefore.querySelector('text')!.textContent).toBe('SL -10t');

    // Drag another 4px down (= -1.00 -> 3997.50): mutates the NEW live line, never the removed one.
    const oldUpdateCount = oldSlLine.updates.length;
    fakeWin.dispatch('pointermove', { clientX: 700, clientY: grabbedY + 8, pointerId: 7 });
    expect(oldSlLine.updates.length).toBe(oldUpdateCount);
    expect(liveSlLine.price).toBe(3997.5);
    expect(slBefore.querySelector('text')!.textContent).toBe('SL -14t');

    // Release commits 3997.50.
    fakeWin.dispatch('pointerup', { clientX: 700, clientY: grabbedY + 8, pointerId: 7 });
    await Promise.resolve();
    expect(submitted).toEqual([{ orderId: 11, price: 3997.5 }]);
    expect(overlay.classList.contains('dragging')).toBe(false);
    chart.destroy();
  });

  it('snaps back to the latest refreshed server price on pointercancel', async () => {
    const chart = await makeChart();
    const handler = vi.fn(async () => {});
    chart.onOrderLineDrag(handler);

    chart.setPriceLines([
      {
        orderId: 21,
        role: 'stop-loss',
        price: 3995,
        reference: 4000,
        color: '#f23645',
        title: 'SL -1',
        dashed: true,
      },
    ]);

    const overlay = container.querySelector('svg.draw-overlay')!;
    const sl = overlay.querySelector('g.bracket-marker[data-order-id="21"]')!;
    const oldLine = priceLineState.all[0]!;
    const startY = priceToY(3995);

    sl.dispatch('pointerdown', { clientX: 700, clientY: startY, pointerId: 2 });
    fakeWin.dispatch('pointermove', { clientX: 700, clientY: startY + 8, pointerId: 2 });
    expect(oldLine.price).toBe(3993);

    // Trailing stop tightened the server price to 3997 while user is still dragging.
    chart.setPriceLines([
      {
        orderId: 21,
        role: 'stop-loss',
        price: 3997,
        reference: 4002,
        color: '#f23645',
        title: 'SL -1',
        dashed: true,
      },
    ]);
    const refreshedLine = [...priceLineState.live][0]!;
    expect(refreshedLine.price).toBe(3993);

    // Cancelling snaps the live refreshed line back to 3997 without touching the removed line.
    const oldUpdates = oldLine.updates.length;
    fakeWin.dispatch('pointercancel', { clientX: 700, clientY: startY + 8, pointerId: 2 });
    expect(oldLine.updates.length).toBe(oldUpdates);
    expect(refreshedLine.price).toBe(3997);
    expect(handler).not.toHaveBeenCalled();
    chart.destroy();
  });

  it('aborts the drag cleanly when setPriceLines removes the dragged order', async () => {
    const chart = await makeChart();
    const handler = vi.fn(async () => {});
    chart.onOrderLineDrag(handler);

    chart.setPriceLines([
      {
        orderId: 31,
        role: 'stop-loss',
        price: 3995,
        reference: 4000,
        color: '#f23645',
        title: 'SL -1',
        dashed: true,
      },
    ]);

    const overlay = container.querySelector('svg.draw-overlay')!;
    const sl = overlay.querySelector('g.bracket-marker[data-order-id="31"]')!;
    const oldLine = priceLineState.all[0]!;
    const startY = priceToY(3995);

    sl.dispatch('pointerdown', { clientX: 700, clientY: startY, pointerId: 3 });
    fakeWin.dispatch('pointermove', { clientX: 700, clientY: startY + 8, pointerId: 3 });
    expect(overlay.classList.contains('dragging')).toBe(true);

    // Order fills during playback/live-sim -> removed from price lines.
    chart.setPriceLines([]);

    expect(overlay.classList.contains('dragging')).toBe(false);
    expect(sl.hasPointerCapture(3)).toBe(false);
    expect(overlay.querySelector('g.bracket-marker[data-order-id="31"]')).toBeNull();

    // Subsequent pointer events are ignored and do not mutate removed lines or submit edits.
    const oldUpdates = oldLine.updates.length;
    fakeWin.dispatch('pointermove', { clientX: 700, clientY: startY + 20, pointerId: 3 });
    fakeWin.dispatch('pointerup', { clientX: 700, clientY: startY + 20, pointerId: 3 });
    await Promise.resolve();
    expect(oldLine.updates.length).toBe(oldUpdates);
    expect(handler).not.toHaveBeenCalled();
    chart.destroy();
  });

  it('does not touch a detached price line if a rejected submit raced with setPriceLines', async () => {
    const chart = await makeChart();
    let rejectSubmit!: (err: Error) => void;
    chart.onOrderLineDrag(
      () =>
        new Promise<void>((_res, rej) => {
          rejectSubmit = rej;
        }),
    );

    chart.setPriceLines([
      {
        orderId: 41,
        role: 'stop-loss',
        price: 3995,
        reference: 4000,
        color: '#f23645',
        title: 'SL -1',
        dashed: true,
      },
    ]);

    const overlay = container.querySelector('svg.draw-overlay')!;
    const sl = overlay.querySelector('g.bracket-marker[data-order-id="41"]')!;
    const oldLine = priceLineState.all[0]!;
    const startY = priceToY(3995);

    sl.dispatch('pointerdown', { clientX: 700, clientY: startY, pointerId: 4 });
    fakeWin.dispatch('pointermove', { clientX: 700, clientY: startY + 8, pointerId: 4 });
    fakeWin.dispatch('pointerup', { clientX: 700, clientY: startY + 8, pointerId: 4 });

    // While modifyOrder is awaiting server response, a new bar refreshes price lines.
    chart.setPriceLines([
      {
        orderId: 41,
        role: 'stop-loss',
        price: 3996,
        reference: 4001,
        color: '#f23645',
        title: 'SL -1',
        dashed: true,
      },
    ]);
    const freshLine = [...priceLineState.live][0]!;
    const oldUpdates = oldLine.updates.length;

    rejectSubmit(new Error('rejected'));
    await Promise.resolve();
    await Promise.resolve();

    expect(oldLine.updates.length).toBe(oldUpdates);
    expect(freshLine.price).toBe(3996);
    chart.destroy();
  });

  it('keeps entry order handles synced across refresh, prunes removed siblings, and renders new orders after drag', async () => {
    const chart = await makeChart();
    const submitted: Array<{ orderId: number; price: number }> = [];
    chart.onOrderLineDrag(async (orderId, price) => {
      submitted.push({ orderId, price });
    });

    chart.setPriceLines([
      {
        orderId: 51,
        role: 'entry',
        price: 3998,
        color: '#2962ff',
        title: 'limit +1',
        dashed: true,
      },
      {
        orderId: 52,
        role: 'stop-loss',
        price: 3990,
        reference: 4000,
        color: '#f23645',
        title: 'SL -1',
        dashed: true,
      },
    ]);

    const overlay = container.querySelector('svg.draw-overlay')!;
    const handle = overlay.querySelector('rect.order-handle[data-order-id="51"]')!;
    const oldEntryLine = priceLineState.all[0]!;
    const startY = priceToY(3998);

    handle.dispatch('pointerdown', { clientX: 720, clientY: startY, pointerId: 5 });
    fakeWin.dispatch('pointermove', { clientX: 720, clientY: startY + 4, pointerId: 5 });
    expect(oldEntryLine.price).toBe(3997);

    // Refresh drops sibling 52 and introduces new order 53 while 51 is still being dragged.
    chart.setPriceLines([
      {
        orderId: 51,
        role: 'entry',
        price: 3998,
        color: '#2962ff',
        title: 'limit +1',
        dashed: true,
      },
      {
        orderId: 53,
        role: 'take-profit',
        price: 4010,
        reference: 4000,
        color: '#089981',
        title: 'TP -1',
        dashed: true,
      },
    ]);

    const liveEntryLine = [...priceLineState.live][0]!;
    expect(liveEntryLine.price).toBe(3997);
    expect(overlay.querySelector('rect.order-handle[data-order-id="51"]')).toBe(handle);
    expect(overlay.querySelector('g.bracket-marker[data-order-id="52"]')).toBeNull();

    fakeWin.dispatch('pointermove', { clientX: 720, clientY: startY + 8, pointerId: 5 });
    expect(liveEntryLine.price).toBe(3996);

    fakeWin.dispatch('pointerup', { clientX: 720, clientY: startY + 8, pointerId: 5 });
    await Promise.resolve();
    expect(submitted).toEqual([{ orderId: 51, price: 3996 }]);
    // Full overlay reconciliation after drag renders the newly arrived order 53.
    expect(overlay.querySelector('g.bracket-marker[data-order-id="53"]')).not.toBeNull();
    chart.destroy();
  });

  it('re-anchors drag offset when a new bar shifts or zooms the price scale mid-drag', async () => {
    const chart = await makeChart();
    const submitted: Array<{ orderId: number; price: number }> = [];
    chart.onOrderLineDrag(async (orderId, price) => {
      submitted.push({ orderId, price });
    });

    chart.setPriceLines([
      {
        orderId: 61,
        role: 'stop-loss',
        price: 3995,
        reference: 4000,
        color: '#f23645',
        title: 'SL -1',
        dashed: true,
      },
    ]);

    const overlay = container.querySelector('svg.draw-overlay')!;
    const sl = overlay.querySelector('g.bracket-marker[data-order-id="61"]')!;
    const grabY = priceToY(3995) - 6; // off-center grab

    // Drag down 4px (= -1.00 -> 3994.00) at 0.25/px (1 tick = 1px).
    sl.dispatch('pointerdown', { clientX: 700, clientY: grabY, pointerId: 6 });
    fakeWin.dispatch('pointermove', { clientX: 700, clientY: grabY + 4, pointerId: 6 });
    expect(priceLineState.all[0]!.price).toBe(3994);

    // A new bar auto-scales the price axis: shifts by +80px and zooms to 0.125/px (1 tick = 2px).
    scaleState.offsetY = 280;
    scaleState.pricePerPx = 0.125;
    chart.setPriceLines([
      {
        orderId: 61,
        role: 'stop-loss',
        price: 3995,
        reference: 4004,
        color: '#f23645',
        title: 'SL -1',
        dashed: true,
      },
    ]);

    const liveLine = [...priceLineState.live][0]!;
    expect(liveLine.price).toBe(3994);

    // Zero pointer movement must NOT jump the order price under the new scale.
    fakeWin.dispatch('pointermove', { clientX: 700, clientY: grabY + 4, pointerId: 6 });
    expect(liveLine.price).toBe(3994);

    // Moving 2px down on the zoomed scale (0.125/px) moves exactly -1 tick (-0.25 -> 3993.75).
    fakeWin.dispatch('pointermove', { clientX: 700, clientY: grabY + 6, pointerId: 6 });
    expect(liveLine.price).toBe(3993.75);

    // Another auto-scale shift via updateBar without setPriceLines must also keep zero jump.
    scaleState.offsetY = 140;
    chart.updateBar({
      time: 1700000060,
      open: 4000,
      high: 4010,
      low: 3998,
      close: 4008,
      volume: 10,
    });
    fakeWin.dispatch('pointermove', { clientX: 700, clientY: grabY + 8, pointerId: 6 });
    expect(liveLine.price).toBe(3993.5);

    fakeWin.dispatch('pointerup', { clientX: 700, clientY: grabY + 8, pointerId: 6 });
    await Promise.resolve();
    expect(submitted).toEqual([{ orderId: 61, price: 3993.5 }]);
    chart.destroy();
  });

  it('restores the true server price if a first drag rejects after the user regrabs the same order', async () => {
    const chart = await makeChart();
    let rejectFirst!: (err: Error) => void;
    const handler = vi.fn(
      () =>
        new Promise<void>((_res, rej) => {
          rejectFirst = rej;
        }),
    );
    chart.onOrderLineDrag(handler);

    chart.setPriceLines([
      {
        orderId: 71,
        role: 'stop-loss',
        price: 3995,
        reference: 4000,
        color: '#f23645',
        title: 'SL -1',
        dashed: true,
      },
    ]);

    const overlay = container.querySelector('svg.draw-overlay')!;
    const sl1 = overlay.querySelector('g.bracket-marker[data-order-id="71"]')!;
    const line = priceLineState.all[0]!;
    const startY = priceToY(3995);

    // First drag moves 3995 -> 3993 and releases; modify request stays pending.
    sl1.dispatch('pointerdown', { clientX: 700, clientY: startY, pointerId: 7 });
    fakeWin.dispatch('pointermove', { clientX: 700, clientY: startY + 8, pointerId: 7 });
    fakeWin.dispatch('pointerup', { clientX: 700, clientY: startY + 8, pointerId: 7 });
    expect(line.price).toBe(3993);

    // User immediately regrabs the same order before the first request rejects.
    const sl2 = overlay.querySelector('g.bracket-marker[data-order-id="71"]')!;
    sl2.dispatch('pointerdown', { clientX: 700, clientY: priceToY(3993), pointerId: 8 });

    // First request rejects while the second drag is active and unmoved:
    // line, label, and drag anchor must immediately snap back to 3995 (not stay at rejected 3993).
    rejectFirst(new Error('rejected'));
    await Promise.resolve();
    await Promise.resolve();
    expect(line.price).toBe(3995);
    expect(sl2.querySelector('text')!.textContent).toBe('SL -20t');

    // Releasing the second drag without moving must keep 3995 and not re-submit.
    fakeWin.dispatch('pointerup', { clientX: 700, clientY: priceToY(3993), pointerId: 8 });
    await Promise.resolve();
    expect(line.price).toBe(3995);
    expect(handler).toHaveBeenCalledTimes(1);

    // If the user moves the regrabbed order after the first drag rejects, it moves relative to
    // the true server price (3995 -> 3994 for +4px), never relative to the rejected price (3993).
    const slMove = overlay.querySelector('g.bracket-marker[data-order-id="71"]')!;
    slMove.dispatch('pointerdown', { clientX: 700, clientY: priceToY(3995), pointerId: 9 });
    fakeWin.dispatch('pointermove', { clientX: 700, clientY: priceToY(3995) + 8, pointerId: 9 });
    fakeWin.dispatch('pointerup', { clientX: 700, clientY: priceToY(3995) + 8, pointerId: 9 });
    const slRegrabMove = overlay.querySelector('g.bracket-marker[data-order-id="71"]')!;
    const regrabY = priceToY(3993);
    slRegrabMove.dispatch('pointerdown', { clientX: 700, clientY: regrabY, pointerId: 10 });
    rejectFirst(new Error('rejected before move'));
    await Promise.resolve();
    await Promise.resolve();
    expect(line.price).toBe(3995);
    fakeWin.dispatch('pointermove', { clientX: 700, clientY: regrabY + 4, pointerId: 10 });
    expect(line.price).toBe(3994);
    fakeWin.dispatch('pointercancel', { clientX: 700, clientY: regrabY + 4, pointerId: 10 });
    expect(line.price).toBe(3995);

    // Same guarantee when the second drag had already moved before rejection and is then cancelled.
    const sl3 = overlay.querySelector('g.bracket-marker[data-order-id="71"]')!;
    sl3.dispatch('pointerdown', { clientX: 700, clientY: priceToY(3995), pointerId: 11 });
    fakeWin.dispatch('pointermove', { clientX: 700, clientY: priceToY(3995) + 8, pointerId: 11 });
    fakeWin.dispatch('pointerup', { clientX: 700, clientY: priceToY(3995) + 8, pointerId: 11 });
    const sl4 = overlay.querySelector('g.bracket-marker[data-order-id="71"]')!;
    sl4.dispatch('pointerdown', { clientX: 700, clientY: priceToY(3993), pointerId: 12 });
    fakeWin.dispatch('pointermove', { clientX: 700, clientY: priceToY(3993) + 4, pointerId: 12 });
    rejectFirst(new Error('rejected again'));
    await Promise.resolve();
    await Promise.resolve();
    fakeWin.dispatch('pointercancel', { clientX: 700, clientY: priceToY(3993) + 4, pointerId: 12 });
    expect(line.price).toBe(3995);
    chart.destroy();
  });

  it('preserves sub-tick drag movement across steady refreshes and re-anchors sub-pixel scale shifts', async () => {
    const chart = await makeChart();
    const submitted: Array<{ orderId: number; price: number }> = [];
    chart.onOrderLineDrag(async (orderId, price) => {
      submitted.push({ orderId, price });
    });

    // Zoomed-in scale: 1 tick (0.25) = 10px (0.025/px).
    scaleState.offsetY = 200;
    scaleState.pricePerPx = 0.025;
    chart.setPriceLines([
      {
        orderId: 62,
        role: 'stop-loss',
        price: 4000,
        reference: 4005,
        color: '#f23645',
        title: 'SL -1',
        dashed: true,
      },
    ]);

    const overlay = container.querySelector('svg.draw-overlay')!;
    const sl = overlay.querySelector('g.bracket-marker[data-order-id="62"]')!;
    const startY = priceToY(4000);

    sl.dispatch('pointerdown', { clientX: 700, clientY: startY, pointerId: 13 });
    // Move 3px (< 5px half-tick) -> still rounds to 4000.
    fakeWin.dispatch('pointermove', { clientX: 700, clientY: startY + 3, pointerId: 13 });
    expect(priceLineState.all[0]!.price).toBe(4000);

    // Steady refresh (same scale) must NOT wipe out the 3px sub-tick delta.
    chart.setPriceLines([
      {
        orderId: 62,
        role: 'stop-loss',
        price: 4000,
        reference: 4006,
        color: '#f23645',
        title: 'SL -1',
        dashed: true,
      },
    ]);
    // Move another 3px (total 6px > 5px half-tick) -> steps cleanly to 3999.75.
    fakeWin.dispatch('pointermove', { clientX: 700, clientY: startY + 6, pointerId: 13 });
    const liveLine = [...priceLineState.live][0]!;
    expect(liveLine.price).toBe(3999.75);

    // Switch to a zoomed-out scale (0.75/px = 3 ticks per pixel) and apply a sub-pixel 0.4px shift.
    scaleState.offsetY = 200;
    scaleState.pricePerPx = 0.75;
    chart.setPriceLines([
      {
        orderId: 62,
        role: 'stop-loss',
        price: 4000,
        reference: 4006,
        color: '#f23645',
        title: 'SL -1',
        dashed: true,
      },
    ]);
    const zoomedOutLine = [...priceLineState.live][0]!;
    expect(zoomedOutLine.price).toBe(3999.75);

    // Sub-pixel 0.4px shift changes priceAt(oldY) by 0.30 (> 1 tick); re-anchoring prevents jump.
    scaleState.offsetY = 200.4;
    chart.setPriceLines([
      {
        orderId: 62,
        role: 'stop-loss',
        price: 4000,
        reference: 4006,
        color: '#f23645',
        title: 'SL -1',
        dashed: true,
      },
    ]);
    const shiftedLine = [...priceLineState.live][0]!;
    fakeWin.dispatch('pointermove', { clientX: 700, clientY: startY + 6, pointerId: 13 });
    expect(shiftedLine.price).toBe(3999.75);

    fakeWin.dispatch('pointerup', { clientX: 700, clientY: startY + 6, pointerId: 13 });
    await Promise.resolve();
    expect(submitted).toEqual([{ orderId: 62, price: 3999.75 }]);
    chart.destroy();
  });

  it('rolls back a rejected order even while another order is dragged or resolves concurrently', async () => {
    const chart = await makeChart();
    const pending = new Map<number, { resolve: () => void; reject: (err: Error) => void }>();
    chart.onOrderLineDrag(
      (orderId) =>
        new Promise<void>((resolve, reject) => {
          pending.set(orderId, { resolve, reject });
        }),
    );

    chart.setPriceLines([
      {
        orderId: 81,
        role: 'stop-loss',
        price: 3995,
        reference: 4000,
        color: '#f23645',
        title: 'SL -1',
        dashed: true,
      },
      {
        orderId: 82,
        role: 'take-profit',
        price: 4005,
        reference: 4000,
        color: '#089981',
        title: 'TP -1',
        dashed: true,
      },
    ]);

    const overlay = container.querySelector('svg.draw-overlay')!;
    const slLine = priceLineState.all[0]!;
    const tpLine = priceLineState.all[1]!;

    // Drag SL 3995 -> 3993 (pending), then start dragging TP 4005 -> 4007 while SL is pending.
    const sl = overlay.querySelector('g.bracket-marker[data-order-id="81"]')!;
    const tp = overlay.querySelector('g.bracket-marker[data-order-id="82"]')!;
    sl.dispatch('pointerdown', { clientX: 700, clientY: priceToY(3995), pointerId: 14 });
    fakeWin.dispatch('pointermove', { clientX: 700, clientY: priceToY(3995) + 8, pointerId: 14 });
    fakeWin.dispatch('pointerup', { clientX: 700, clientY: priceToY(3995) + 8, pointerId: 14 });
    expect(slLine.price).toBe(3993);

    tp.dispatch('pointerdown', { clientX: 700, clientY: priceToY(4005), pointerId: 15 });
    fakeWin.dispatch('pointermove', { clientX: 700, clientY: priceToY(4005) - 8, pointerId: 15 });
    expect(tpLine.price).toBe(4007);

    // SL rejects while TP drag is active -> SL rolls back to 3995 without disturbing TP drag.
    pending.get(81)!.reject(new Error('sl rejected'));
    await Promise.resolve();
    await Promise.resolve();
    expect(slLine.price).toBe(3995);
    expect(tpLine.price).toBe(4007);

    // Release TP (pending), then drag SL again (pending) -> TP resolves first (without setPriceLines),
    // then SL rejects -> SL must still roll back to 3995 (TP's resolve must not bump priceLinesSeq).
    fakeWin.dispatch('pointerup', { clientX: 700, clientY: priceToY(4005) - 8, pointerId: 15 });
    const slAgain = overlay.querySelector('g.bracket-marker[data-order-id="81"]')!;
    slAgain.dispatch('pointerdown', { clientX: 700, clientY: priceToY(3995), pointerId: 16 });
    fakeWin.dispatch('pointermove', { clientX: 700, clientY: priceToY(3995) + 8, pointerId: 16 });
    fakeWin.dispatch('pointerup', { clientX: 700, clientY: priceToY(3995) + 8, pointerId: 16 });
    expect(slLine.price).toBe(3993);

    pending.get(82)!.resolve();
    await Promise.resolve();
    await Promise.resolve();
    pending.get(81)!.reject(new Error('sl rejected second time'));
    await Promise.resolve();
    await Promise.resolve();

    expect(tpLine.price).toBe(4007);
    expect(slLine.price).toBe(3995);
    chart.destroy();
  });

  it('handles overlapping submissions on the same order without leaving a rejected price behind', async () => {
    const chart = await makeChart();
    const calls: Array<{ price: number; resolve: () => void; reject: (err: Error) => void }> = [];
    chart.onOrderLineDrag(
      (_orderId, price) =>
        new Promise<void>((resolve, reject) => {
          calls.push({ price, resolve, reject });
        }),
    );

    chart.setPriceLines([
      {
        orderId: 91,
        role: 'stop-loss',
        price: 3995,
        reference: 4000,
        color: '#f23645',
        title: 'SL -1',
        dashed: true,
      },
    ]);

    const overlay = container.querySelector('svg.draw-overlay')!;
    const line = priceLineState.all[0]!;

    // Submit drag #1 (3995 -> 3993), then drag #2 (3993 -> 3991) before #1 settles.
    overlay
      .querySelector('g.bracket-marker[data-order-id="91"]')!
      .dispatch('pointerdown', { clientX: 700, clientY: priceToY(3995), pointerId: 17 });
    fakeWin.dispatch('pointermove', { clientX: 700, clientY: priceToY(3995) + 8, pointerId: 17 });
    fakeWin.dispatch('pointerup', { clientX: 700, clientY: priceToY(3995) + 8, pointerId: 17 });

    overlay
      .querySelector('g.bracket-marker[data-order-id="91"]')!
      .dispatch('pointerdown', { clientX: 700, clientY: priceToY(3993), pointerId: 18 });
    fakeWin.dispatch('pointermove', { clientX: 700, clientY: priceToY(3993) + 8, pointerId: 18 });
    fakeWin.dispatch('pointerup', { clientX: 700, clientY: priceToY(3993) + 8, pointerId: 18 });
    expect(line.price).toBe(3991);

    // Drag #1 succeeds (server is now 3993), then drag #2 rejects -> must roll back to 3993.
    calls[0]!.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(line.price).toBe(3991);
    calls[1]!.reject(new Error('second rejected'));
    await Promise.resolve();
    await Promise.resolve();
    expect(line.price).toBe(3993);

    // Now submit drag #3 (3993 -> 3991) and drag #4 (3991 -> 3989); #3 rejects first, then #4 rejects.
    overlay
      .querySelector('g.bracket-marker[data-order-id="91"]')!
      .dispatch('pointerdown', { clientX: 700, clientY: priceToY(3993), pointerId: 19 });
    fakeWin.dispatch('pointermove', { clientX: 700, clientY: priceToY(3993) + 8, pointerId: 19 });
    fakeWin.dispatch('pointerup', { clientX: 700, clientY: priceToY(3993) + 8, pointerId: 19 });

    overlay
      .querySelector('g.bracket-marker[data-order-id="91"]')!
      .dispatch('pointerdown', { clientX: 700, clientY: priceToY(3991), pointerId: 20 });
    fakeWin.dispatch('pointermove', { clientX: 700, clientY: priceToY(3991) + 8, pointerId: 20 });
    fakeWin.dispatch('pointerup', { clientX: 700, clientY: priceToY(3991) + 8, pointerId: 20 });
    expect(line.price).toBe(3989);

    calls[2]!.reject(new Error('third rejected'));
    await Promise.resolve();
    await Promise.resolve();
    expect(line.price).toBe(3989);
    calls[3]!.reject(new Error('fourth rejected'));
    await Promise.resolve();
    await Promise.resolve();
    expect(line.price).toBe(3993);
    chart.destroy();
  });
});
