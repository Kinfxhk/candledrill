// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BarAggregator,
  createSession,
  stepSession,
  type Bar,
  type OpenTrade,
  type Order,
  type OrderChange,
} from '@candledrill/core';
import { api, sessionsApi, type SessionViewDto } from '../src/api.js';
import { PracticeView } from '../src/practice.js';
import type { Drawing } from '../src/chart.js';
import { toast } from '../src/format.js';
import type * as Format from '../src/format.js';
import { getSettings, saveSettings, type DrawingFlags } from '../src/settings.js';
import type { LiveSim } from '../src/live-sim.js';
import { SidePanel } from '../src/side.js';

vi.mock('../src/format.js', async (original) => ({
  ...(await original<typeof Format>()),
  toast: vi.fn(),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const settings = {
  symbol: 'SYNTH-TEST',
  tickSize: 0.25,
  pointValue: 1,
  commissionPerContract: 0,
  slippageTicks: 0,
  startingBalance: 50_000,
  dailyLossLimit: null,
  trailingDrawdown: null,
  profitTarget: null,
  utcOffsetMinutes: 0,
  dayStartMinutes: 0,
  trailingDrawdownMode: 'close' as const,
  anchorMinutes: 0,
};
const bar = (time: number): Bar => ({ time, open: 100, high: 101, low: 99, close: 100, volume: 1 });
function fixture(id: number, time: number): SessionViewDto & { bars: Bar[] } {
  const bars = [bar(time), bar(time + 60)];
  return {
    session: {
      id,
      datasetId: id,
      name: `Session ${id}`,
      startTime: time + 60,
      settings,
      drawings: [],
      createdAt: '',
      updatedAt: '',
    },
    state: createSession(bars, settings, time + 60),
    cursorTime: time,
    bars: bars.slice(0, 1),
  };
}
const a = fixture(1, 1_000);
const b = fixture(2, 10_000);
const stepped = (v: typeof a) => ({
  ...v,
  state: { ...v.state, cursor: 1 },
  cursorTime: v.cursorTime + 60,
  revealed: [bar(v.cursorTime + 60)],
});

// Stub rendering only: requests, lifecycle, state changes and bar insertion stay real.
type ViewInternals = {
  build(): void;
  resetCharts(): void;
  toggleSplit(): void;
  indicatorPanels: { close(): void }[];
  decorate(): void;
  state: SessionViewDto['state'] | undefined;
  meta: SessionViewDto['session'] | undefined;
  bars: Bar[];
  cursorTime: number;
  drawings: Drawing[];
  flags: DrawingFlags;
  playing: boolean;
  speed: number;
  inFlight: boolean;
  presentTimer: ReturnType<typeof setTimeout> | undefined;
  undo: SessionViewDto['state'][];
  liveSim: boolean;
  sim: LiveSim | null;
  priorLive: Map<string, Bar | null>;
  panes: {
    tf?: number;
    muteUntil?: number;
    chart: {
      updateBar(bar: Bar): void;
      destroy(): void;
      setBarSeconds?(tf: number): void;
      setIndicators?(...args: unknown[]): void;
      setBars?(bars: Bar[]): void;
      setDrawingFlags?(hidden: ReadonlySet<string>, locked: ReadonlySet<string>): void;
      setDrawings?(drawings: readonly Drawing[], snap: (t: number) => number): void;
      showRecent?(n: number): void;
      setMarkers?(...args: unknown[]): void;
      setPriceLines?(...args: unknown[]): void;
      refreshLegend?(): void;
      setBlindAxis?(on: boolean): void;
    };
    agg: { push(bar: Bar): { bar: Bar } };
  }[];
  els: Record<string, unknown>;
  jump(): Promise<void>;
  reveal(): Promise<void>;
  applyView(view: SessionViewDto): void;
  resetPane(p: ViewInternals['panes'][number]): void;
  renderDrawings(): void;
  flushPresent(): void;
  manageStop(recordUndo?: boolean): Promise<void>;
  setLiveSim(on: boolean): void;
  exitLiveSim(): void;
  advanceLive(n: number): Promise<void>;
  modifyWorking(orderId: number, change: OrderChange): Promise<void>;
  modifyOrderPrice(orderId: number, price: number): Promise<void>;
  mutate(
    fn: () => Promise<SessionViewDto>,
    opts?: { rethrow?: boolean; undo?: boolean },
  ): Promise<void>;
  saveDrawings(drawings: Drawing[]): Promise<void>;
};
function internals(view: PracticeView): ViewInternals {
  return view as unknown as ViewInternals;
}

beforeEach(() => {
  const node = { hidden: false, replaceChildren: vi.fn() };
  vi.stubGlobal('document', { getElementById: () => node, addEventListener: vi.fn() });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
  vi.stubGlobal('confirm', () => true);
  vi.spyOn(PracticeView.prototype, 'render').mockImplementation(() => {});
  vi.spyOn(internals(PracticeView.prototype), 'build').mockImplementation(() => {});
  vi.spyOn(internals(PracticeView.prototype), 'resetCharts').mockImplementation(() => {});
  vi.spyOn(sessionsApi, 'open').mockImplementation(async (id) => structuredClone(id === 1 ? a : b));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('practice request ownership', () => {
  it('keeps the previous bar available inside a multi-bar step with more data ahead', async () => {
    const bars = Array.from({ length: 12 }, (_, i) => bar(a.cursorTime + i * 60));
    const result = stepSession(bars, settings, a.state, 10);
    vi.spyOn(sessionsApi, 'step').mockResolvedValue({
      ...a,
      ...result,
      cursorTime: bars[10]!.time,
    });
    const restore = vi.spyOn(sessionsApi, 'restoreState').mockImplementation(async (_, state) => ({
      ...a,
      state,
      bars: bars.slice(0, state.cursor + 1),
      cursorTime: bars[state.cursor]!.time,
    }));
    const view = new PracticeView();
    await view.open(1);
    await view.step(10);
    await view.stepBackBar();
    expect(restore).toHaveBeenCalledWith(1, stepSession(bars, settings, a.state, 9).state);
    expect(internals(view).state?.cursor).toBe(9);
    view.close();
  });

  it('does not move an old undo snapshot into a new session when a restore returns', async () => {
    const old = deferred<typeof a>();
    vi.spyOn(sessionsApi, 'restoreState').mockReturnValueOnce(old.promise);
    const view = new PracticeView();
    await view.open(1);
    internals(view).undo.push(a.state);
    const rewind = view.rewind();
    await view.open(2);
    old.resolve(a);
    await rewind;
    expect(internals(view).undo).toEqual([]);
    view.close();
  });

  it('stops the play timer at end of data when review retains the rule outcome', async () => {
    vi.useFakeTimers();
    const view = new PracticeView();
    await view.open(1);
    const state = { ...a.state, status: 'passed' as const };
    internals(view).applyView({ ...a, state });
    const step = vi.spyOn(sessionsApi, 'step').mockResolvedValue({ ...a, state, revealed: [] });
    view.play();
    await vi.advanceTimersByTimeAsync(3500);
    expect(step).toHaveBeenCalledTimes(1);
    expect(internals(view).playing).toBe(false);
    view.close();
  });

  it('ignores an old step and its finally while the new session is stepping', async () => {
    const old = deferred<ReturnType<typeof stepped>>();
    const current = deferred<ReturnType<typeof stepped>>();
    const step = vi.spyOn(sessionsApi, 'step');
    step.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    const view = new PracticeView();
    await view.open(1);
    const pendingA = view.step(1);
    await view.open(2);
    const pendingB = view.step(1);
    expect(step.mock.calls.map(([id]) => id)).toEqual([1, 2]);
    old.resolve(stepped(a));
    await pendingA;
    expect(view.sessionId).toBe(2);
    expect(internals(view).bars).toEqual(b.bars);
    expect(internals(view).cursorTime).toBe(b.cursorTime);
    await view.step(1);
    expect(step).toHaveBeenCalledTimes(2); // A's finally must not unlock B's request.
    current.resolve(stepped(b));
    await pendingB;
    expect(internals(view).bars).toEqual([...b.bars, bar(10_060)]);
    expect(internals(view).cursorTime).toBe(10_060);
    view.close();
  });

  it('ignores out-of-order opens, including reopening the same session', async () => {
    const old = deferred<typeof a>();
    const open = vi.mocked(sessionsApi.open);
    open.mockReturnValueOnce(old.promise).mockResolvedValueOnce(b).mockResolvedValueOnce(a);
    const view = new PracticeView();
    const first = view.open(1);
    await view.open(2);
    await view.open(1);
    old.resolve({ ...a, cursorTime: 999, bars: [bar(999)] });
    await first;
    expect(view.sessionId).toBe(1);
    expect(internals(view).cursorTime).toBe(a.cursorTime);
    expect(internals(view).bars).toEqual(a.bars);
    view.close();
  });

  it('does not resurrect a closed view when an open finishes', async () => {
    const old = deferred<typeof a>();
    vi.mocked(sessionsApi.open).mockReturnValueOnce(old.promise);
    const view = new PracticeView();
    const pending = view.open(1);
    view.close();
    old.resolve(a);
    await pending;
    expect(view.sessionId).toBeUndefined();
  });

  it('ignores an old order response after switching', async () => {
    const old = deferred<SessionViewDto>();
    vi.spyOn(sessionsApi, 'placeOrder').mockReturnValueOnce(old.promise);
    const view = new PracticeView();
    await view.open(1);
    const pending = view.placeOrder({ side: 'buy', type: 'market', qty: 1 });
    await view.open(2);
    old.resolve(stepped(a));
    await pending;
    expect(internals(view).state).toEqual(b.state);
    expect(internals(view).cursorTime).toBe(b.cursorTime);
    view.close();
  });

  it('ignores old drawing and reveal responses', async () => {
    const drawing = deferred<{ drawings: unknown[] }>();
    const reveal = deferred<SessionViewDto>();
    vi.spyOn(sessionsApi, 'saveDrawings').mockReturnValueOnce(drawing.promise);
    vi.spyOn(sessionsApi, 'reveal').mockReturnValueOnce(reveal.promise);
    const view = new PracticeView();
    await view.open(1);
    const pendingDrawing = internals(view).saveDrawings([{ kind: 'hline', id: 'a', price: 100 }]);
    const pendingReveal = internals(view).reveal();
    await view.open(2);
    drawing.resolve({ drawings: [{ kind: 'hline', id: 'a', price: 100 }] });
    reveal.resolve(a);
    await Promise.all([pendingDrawing, pendingReveal]);
    expect(view.sessionId).toBe(2);
    expect(internals(view).drawings).toEqual([]);
    view.close();
  });

  it('does not reload the new session because an old jump was truncated', async () => {
    const old = deferred<ReturnType<typeof stepped> & { truncated: boolean }>();
    vi.spyOn(sessionsApi, 'jump').mockReturnValueOnce(old.promise);
    const view = new PracticeView();
    await view.open(1);
    internals(view).els.jumpInput = { value: '2026-01-05T00:00' };
    const pending = internals(view).jump();
    await view.open(2);
    old.resolve({ ...stepped(a), truncated: true });
    await pending;
    expect(sessionsApi.open).toHaveBeenCalledTimes(2);
    expect(internals(view).bars).toEqual(b.bars);
    view.close();
  });

  it('does not let an old failed step pause playback of the new session', async () => {
    vi.useFakeTimers();
    const old = deferred<ReturnType<typeof stepped>>();
    vi.spyOn(sessionsApi, 'step').mockReturnValueOnce(old.promise);
    const view = new PracticeView();
    await view.open(1);
    const pending = view.step(1);
    await view.open(2);
    view.play();
    old.reject(new Error('old session failed'));
    await pending;
    expect(internals(view).playing).toBe(true);
    view.close();
  });
});

const stopOrder = (time: number): Order => ({
  id: 7,
  side: 'sell',
  type: 'stop',
  qty: 1,
  price: 90,
  role: 'stop-loss',
  status: 'working',
  placedIndex: 0,
  placedTime: time,
  stopLoss: null,
  takeProfit: null,
  parentId: null,
  ocoGroup: null,
  filledTime: null,
  fillPrice: null,
  cancelReason: null,
});

function withPnl<T extends SessionViewDto>(view: T, realizedPnl: number): T {
  return {
    ...view,
    state: { ...view.state, trading: { ...view.state.trading, realizedPnl } },
  };
}

/** A forming step: 2–12 source bars, so the chart paints on a timer instead of all at once. */
function formingStep(marker: number) {
  const count = 6;
  const revealed = Array.from({ length: count }, (_, i) => bar(a.cursorTime + 60 * (i + 1)));
  const base = structuredClone(a);
  return {
    ...base,
    cursorTime: a.cursorTime + 60 * count,
    state: {
      ...base.state,
      cursor: count,
      trading: {
        ...base.state.trading,
        realizedPnl: marker,
        orders: [stopOrder(a.cursorTime)],
      },
    },
    revealed,
  };
}

describe('forming paint does not overwrite newer session state', () => {
  it.each(['missing bar', 'failed restore'])('finishes the candle on a %s', async (reason) => {
    vi.useFakeTimers();
    vi.spyOn(sessionsApi, 'step').mockResolvedValue(formingStep(0));
    const view = new PracticeView();
    await view.open(1);
    const ui = internals(view);
    const updateBar = vi.fn();
    ui.panes.push({ chart: { updateBar, destroy: vi.fn() }, agg: new BarAggregator(60) });
    await view.step(6);
    if (reason === 'missing bar') {
      ui.els.jumpInput = { value: '1970-01-01T00:00' };
      await ui.jump();
    } else {
      vi.spyOn(sessionsApi, 'restoreState').mockRejectedValue(new Error('offline'));
      await view.rewind();
    }
    await vi.runAllTimersAsync();
    expect(updateBar).toHaveBeenCalledTimes(6);
    view.close();
  });

  it('does not count pending paints twice after a timeframe change', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', () => 0);
    vi.spyOn(sessionsApi, 'step').mockResolvedValue(formingStep(0));
    const view = new PracticeView();
    await view.open(1);
    const ui = internals(view);
    vi.spyOn(ui, 'decorate').mockImplementation(() => {});
    const pane = {
      tf: 60,
      chart: {
        updateBar: vi.fn(),
        destroy: vi.fn(),
        setBarSeconds: vi.fn(),
        setIndicators: vi.fn(),
        setBars: vi.fn(),
        setDrawings: vi.fn(),
      },
      agg: new BarAggregator(60),
    };
    ui.panes.push(pane);
    await view.step(6);
    pane.tf = 900;
    ui.resetPane(pane);
    await vi.runAllTimersAsync();
    expect(pane.agg.last?.volume).toBe(7);
    view.close();
  });

  it('releases the second indicator panel when closing a split chart', async () => {
    const view = new PracticeView();
    await view.open(1);
    const ui = internals(view);
    const panel = { close: vi.fn() };
    ui.indicatorPanels.push({ close: vi.fn() }, panel);
    const pane = {
      chart: { destroy: vi.fn(), updateBar: vi.fn() },
      cell: { remove: vi.fn() },
      agg: new BarAggregator(60),
    };
    ui.panes.push(pane, { ...pane });
    ui.els = {
      charts: { classList: { toggle: vi.fn() } },
      link: {},
      split: { closest: vi.fn(), setAttribute: vi.fn() },
    };
    ui.toggleSplit();
    expect(panel.close).toHaveBeenCalledOnce();
    expect(ui.indicatorPanels).toHaveLength(1);
    view.close();
  });

  it('keeps a cancel that lands while the forming candle is still painting', async () => {
    vi.useFakeTimers();
    const stepped = formingStep(0);
    vi.spyOn(sessionsApi, 'step').mockResolvedValue(structuredClone(stepped));
    const view = new PracticeView();
    await view.open(1);
    const painted: Bar[] = [];
    internals(view).panes.push({
      chart: {
        updateBar: (b) => painted.push(b),
        destroy: () => {},
      },
      agg: { push: (b) => ({ bar: b }) },
    });
    await view.step(1);
    expect(internals(view).bars).toHaveLength(a.bars.length + 6);
    expect(internals(view).cursorTime).toBe(stepped.cursorTime);
    expect(painted).toHaveLength(1);

    const cancelled = withPnl(structuredClone(stepped), 77);
    vi.spyOn(sessionsApi, 'cancelOrder').mockResolvedValue(cancelled);
    await internals(view).mutate(() => sessionsApi.cancelOrder(1, 7));
    expect(internals(view).state?.trading.realizedPnl).toBe(77);

    await vi.runAllTimersAsync();
    expect(painted).toHaveLength(6);
    expect(internals(view).state?.trading.realizedPnl).toBe(77);
    expect(internals(view).cursorTime).toBe(stepped.cursorTime);
    view.close();
  });

  it('keeps an order edit that lands while the forming candle is still painting', async () => {
    vi.useFakeTimers();
    const stepped = formingStep(0);
    vi.spyOn(sessionsApi, 'step').mockResolvedValue(structuredClone(stepped));
    const view = new PracticeView();
    await view.open(1);
    await view.step(1);

    const edited = withPnl(structuredClone(stepped), 42);
    vi.spyOn(sessionsApi, 'modifyOrder').mockResolvedValue(edited);
    await internals(view).modifyOrderPrice(7, 95);
    expect(sessionsApi.modifyOrder).toHaveBeenCalledWith(1, 7, { price: 95 });
    expect(internals(view).state?.trading.realizedPnl).toBe(42);

    await vi.runAllTimersAsync();
    expect(internals(view).state?.trading.realizedPnl).toBe(42);

    view.close();
  });

  it('accepts an order while the forming candle is still painting', async () => {
    vi.useFakeTimers();
    const stepped = formingStep(0);
    vi.spyOn(sessionsApi, 'step').mockResolvedValue(structuredClone(stepped));
    const view = new PracticeView();
    await view.open(1);
    await view.step(1);
    const filled = withPnl(structuredClone(stepped), 5);
    const order = vi.spyOn(sessionsApi, 'placeOrder').mockResolvedValue(filled);
    await view.placeOrder({ side: 'buy', type: 'market', qty: 1 });
    expect(order).toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(internals(view).state?.trading.realizedPnl).toBe(5);
    expect(internals(view).cursorTime).toBe(stepped.cursorTime);
    view.close();
  });

  it('drops a stop edit that resolves after a newer step snapshot', async () => {
    const pending = deferred<SessionViewDto>();
    vi.spyOn(sessionsApi, 'modifyOrder').mockReturnValueOnce(pending.promise);
    const view = new PracticeView();
    await view.open(1);
    const openState = internals(view).state!;
    internals(view).state = {
      ...openState,
      trading: { ...openState.trading, orders: [stopOrder(a.cursorTime)] },
    };
    const edit = internals(view).modifyOrderPrice(7, 95);

    const stepped = { ...formingStep(3), revealed: [bar(a.cursorTime + 60)] };
    vi.spyOn(sessionsApi, 'step').mockResolvedValue(stepped);
    await view.step(1);
    expect(internals(view).state?.trading.realizedPnl).toBe(3);

    const stale = withPnl(structuredClone(a), 99);
    pending.resolve({ ...stale, cursorTime: 1 });
    await edit;
    expect(internals(view).state?.trading.realizedPnl).toBe(3);
    expect(internals(view).cursorTime).toBe(stepped.cursorTime);
    view.close();
  });
});

describe('drawing persistence, race ordering, and resetPane styles (P0-1)', () => {
  it('strips non-schema style properties, snaps back on failure, and ignores stale overlapping saves', async () => {
    const first = deferred<{ drawings: unknown[] }>();
    const second = deferred<{ drawings: unknown[] }>();
    const failSave = deferred<{ drawings: unknown[] }>();
    const save = vi
      .spyOn(sessionsApi, 'saveDrawings')
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(failSave.promise);
    const view = new PracticeView();
    await view.open(1);
    const renderDrawings = vi.spyOn(internals(view), 'renderDrawings').mockImplementation(() => {});

    // 1. Overlapping saves: send #1 then #2; #2 resolves with ray, stale #1 resolves later and is ignored.
    const p1 = internals(view).saveDrawings([
      { kind: 'hline', id: 'h1', price: 100, color: '#ff0000', width: 3, dashed: true },
    ]);
    const p2 = internals(view).saveDrawings([
      {
        kind: 'ray',
        id: 'r1',
        t1: 1000,
        p1: 100,
        t2: 1060,
        p2: 102,
        color: '#2962ff',
        width: 2,
        dashed: true,
      },
    ]);
    expect(save).toHaveBeenNthCalledWith(1, 1, [{ kind: 'hline', id: 'h1', price: 100 }]);
    expect(save).toHaveBeenNthCalledWith(2, 1, [
      { kind: 'ray', id: 'r1', t1: 1000, p1: 100, t2: 1060, p2: 102, color: '#2962ff' },
    ]);

    second.resolve({
      drawings: [{ kind: 'ray', id: 'r1', t1: 1000, p1: 100, t2: 1060, p2: 102, color: '#2962ff' }],
    });
    await p2;
    first.resolve({ drawings: [{ kind: 'hline', id: 'h1', price: 100 }] });
    await p1;
    expect(internals(view).drawings.map((d) => d.id)).toEqual(['r1']);

    // 2. Latest save failure toasts and calls renderDrawings() so panes snap back.
    renderDrawings.mockClear();
    const p3 = internals(view).saveDrawings([{ kind: 'hline', id: 'h2', price: 99 }]);
    failSave.reject(new Error('save failed'));
    await p3;
    expect(toast).toHaveBeenCalledWith('save failed', 'error');
    expect(renderDrawings).toHaveBeenCalledTimes(1);
    expect(internals(view).drawings.map((d) => d.id)).toEqual(['r1']);
    view.close();
  });

  it('resetPane preserves drawing styles and flags via styledDrawings()', async () => {
    vi.stubGlobal('requestAnimationFrame', () => 0);
    vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));
    const view = new PracticeView();
    await view.open(1);
    const base: Drawing = { kind: 'hline', id: 'h1', price: 100 };
    internals(view).drawings = [base];
    internals(view).flags = {
      hidden: ['h2'],
      locked: ['h1'],
      style: { h1: { color: '#ff9800', width: 3, dashed: true } },
    };
    const setDrawingFlags = vi.fn();
    const setDrawings = vi.fn();
    const pane = {
      tf: 60,
      muteUntil: 0,
      chart: {
        updateBar: vi.fn(),
        destroy: vi.fn(),
        setBarSeconds: vi.fn(),
        setIndicators: vi.fn(),
        setBars: vi.fn(),
        setDrawingFlags,
        setDrawings,
        showRecent: vi.fn(),
        setMarkers: vi.fn(),
        setPriceLines: vi.fn(),
        setCountdown: vi.fn(),
      },
      agg: new BarAggregator(60),
    };
    internals(view).resetPane(pane);
    expect(setDrawingFlags).toHaveBeenCalledWith(new Set(['h2']), new Set(['h1']));
    expect(setDrawings).toHaveBeenCalledWith(
      [{ kind: 'hline', id: 'h1', price: 100, color: '#ff9800', width: 3, dashed: true }],
      expect.any(Function),
    );
    view.close();
  });
});

const openTradeFixture = (openTime: number): OpenTrade => ({
  side: 'long',
  openTime,
  entryQty: 1,
  entryValue: 100,
  exitQty: 0,
  exitValue: 0,
  maxQty: 1,
  commission: 0,
  grossPnl: 0,
  initialRisk: 10,
  firstEntryRisk: 10,
  plannedRisk: 10,
  unprotectedQty: 0,
});

describe('live sim volume, auto-stop, and resetPane (P1-4)', () => {
  it('does not deliver a late prefetch to a different session', async () => {
    const old = deferred<{ bars: Bar[] }>();
    vi.spyOn(api, 'barsFrom')
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce({ bars: [bar(1060)] });
    const view = new PracticeView();
    await view.open(2);
    internals(view).setLiveSim(true);
    const pending = internals(view).advanceLive(1);
    await view.open(1);
    internals(view).setLiveSim(true);
    old.resolve({ bars: [bar(10_060), bar(10_120)] });
    await pending;
    await internals(view).advanceLive(1);
    expect(internals(view).cursorTime).toBe(1060);
    view.close();
  });

  it('does not start a live snapshot in the middle of a replay step', async () => {
    const replay = deferred<ReturnType<typeof stepped>>();
    vi.spyOn(sessionsApi, 'step').mockReturnValueOnce(replay.promise);
    const view = new PracticeView();
    await view.open(1);
    const pending = view.step(1);
    internals(view).setLiveSim(true);
    replay.resolve(stepped(a));
    await pending;
    internals(view).setLiveSim(false);
    expect(internals(view).state?.cursor).toBe(1);
    expect(internals(view).cursorTime).toBe(a.cursorTime + 60);
    view.close();
  });

  it('ignores a pending prefetch after exiting and restarting live sim', async () => {
    const old = deferred<{ bars: Bar[] }>();
    vi.spyOn(api, 'barsFrom')
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce({ bars: [bar(1060)] });
    const view = new PracticeView();
    await view.open(1);
    internals(view).setLiveSim(true);
    const pending = internals(view).advanceLive(2);
    internals(view).setLiveSim(false);
    internals(view).setLiveSim(true);
    old.resolve({ bars: [bar(1060), bar(1120)] });
    await pending;
    expect(internals(view).sim?.idle).toBe(true);
    expect(internals(view).cursorTime).toBe(a.cursorTime);
    await internals(view).advanceLive(1);
    expect(internals(view).cursorTime).toBe(1060);
    view.close();
  });

  it('commits volume just once when two panes share a timeframe', async () => {
    const view = new PracticeView();
    await view.open(1);
    const volumes: number[] = [];
    for (let i = 0; i < 2; i++) {
      internals(view).panes.push({
        tf: 60,
        agg: new BarAggregator(60),
        chart: { updateBar: (b) => volumes.push(b.volume), destroy: vi.fn() },
      });
    }
    vi.spyOn(api, 'barsFrom').mockResolvedValue({ bars: [bar(1060)] });
    internals(view).setLiveSim(true);
    await internals(view).advanceLive(24);
    expect(volumes).toEqual([1, 1]);
    view.close();
  });

  it('does not double-count volume on a 24-tick bar and manageStop sees sim bar closes', async () => {
    vi.stubGlobal('requestAnimationFrame', () => 0);
    vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));
    saveSettings({
      ...getSettings(),
      breakEvenTicks: 4,
      breakEvenOffset: 0,
      trailTicks: null,
    });
    const view = new PracticeView();
    await view.open(1);
    const openState = internals(view).state!;
    // Open long @ 100 with protective stop @ 90 during replay.
    internals(view).state = {
      ...openState,
      trading: {
        ...openState.trading,
        position: { qty: 1, avgPrice: 100 },
        openTrade: openTradeFixture(a.cursorTime),
        orders: [{ ...stopOrder(a.cursorTime), price: 90 }],
      },
    };
    const painted: Bar[] = [];
    const pane = {
      tf: 60,
      muteUntil: 0,
      chart: {
        updateBar: (b: Bar) => painted.push(b),
        destroy: vi.fn(),
        setBarSeconds: vi.fn(),
        setIndicators: vi.fn(),
        setBars: vi.fn(),
        setDrawingFlags: vi.fn(),
        setDrawings: vi.fn(),
        showRecent: vi.fn(),
        setMarkers: vi.fn(),
        setPriceLines: vi.fn(),
        setCountdown: vi.fn(),
      },
      agg: new BarAggregator(60),
    };
    internals(view).panes.push(pane);

    const simBar: Bar = { time: 1_060, open: 100, high: 105, low: 99, close: 103, volume: 100 };
    vi.spyOn(api, 'barsFrom').mockResolvedValue({
      bars: [simBar],
    });

    internals(view).setLiveSim(true);
    // 1. Mid-bar resetPane replays priorLive and paints forming bar.
    await internals(view).advanceLive(12);
    expect(painted.at(-1)!.volume).toBeCloseTo(50, 5);
    const setBars = pane.chart.setBars;
    painted.length = 0;
    internals(view).resetPane(pane);
    expect(setBars).toHaveBeenCalledTimes(1);
    expect(painted.at(-1)!.volume).toBeCloseTo(50, 5);

    // 2. Completing tick: final committed volume is 100 (not 200), this.bars untouched, manageStop moved SL to BE (100).
    await internals(view).advanceLive(12);
    expect(painted.at(-1)!.volume).toBe(100);
    expect(internals(view).bars).toHaveLength(1);
    expect(internals(view).sim?.bars).toHaveLength(1);
    const stopAfter = internals(view).state?.trading.orders.find((o) => o.id === 7);
    expect(stopAfter?.price).toBe(100);

    // 3. exitLiveSim clears sim bars and restores replay state.
    const simRef = internals(view).sim!;
    internals(view).exitLiveSim();
    expect(internals(view).sim).toBeNull();
    expect(simRef.bars).toHaveLength(0);
    view.close();
  });
});

describe('blind end-of-data chrome (P1-5)', () => {
  it('updates meta, revealBanner, clock, and jump visibility on finished view without replacing drawings', async () => {
    vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));
    const view = new PracticeView();
    await view.open(1);
    vi.mocked(PracticeView.prototype.render).mockRestore();
    const clock = { textContent: '' };
    const revealBanner = { hidden: true, textContent: '' };
    const reveal = { hidden: false };
    const jumpLabel = { hidden: true };
    const jumpBtn = { hidden: true };
    const jumpInput = { value: '' };
    const banner = { className: '', textContent: '' };
    const step = { disabled: false };
    const step10 = { disabled: false };
    const play = { disabled: false, dataset: {}, textContent: '', setAttribute: vi.fn() };
    internals(view).els = {
      clock,
      revealBanner,
      reveal,
      jumpLabel,
      jumpBtn,
      jumpInput,
      banner,
      step,
      step10,
      play,
    };
    const keepDrawing: Drawing = { kind: 'hline', id: 'keep', price: 100 };
    internals(view).drawings = [keepDrawing];

    const timeShift = 1_000_000;
    const realStart = Math.floor(Date.UTC(2026, 0, 5, 9, 30) / 1000);
    const realNow = realStart + 60;
    const finishedView: SessionViewDto = {
      session: {
        ...a.session,
        startTime: realStart + timeShift,
        settings: {
          ...settings,
          symbol: 'BLIND',
          blind: { revealed: true, symbol: 'ES', timeShift, priceOffset: 25 },
        },
      },
      state: { ...a.state, status: 'finished', statusReason: 'end-of-data' },
      cursorTime: realNow + timeShift,
    };
    internals(view).applyView(finishedView);
    expect(revealBanner.hidden).toBe(false);
    expect(revealBanner.textContent).toContain('ES');
    expect(clock.textContent).not.toMatch(/Day \d+/);
    expect(clock.textContent).toContain('2026-01-05');
    expect(jumpLabel.hidden).toBe(false);
    expect(jumpBtn.hidden).toBe(false);
    expect(internals(view).drawings).toEqual([keepDrawing]);
    view.close();
  });
});

describe('modify dialog error handling and order-drag safety (P1-6)', () => {
  it('keeps SidePanel modify dialog open on rejected modify and toasts once', async () => {
    vi.spyOn(sessionsApi, 'modifyOrder').mockRejectedValueOnce(new Error('invalid stop price'));
    const view = new PracticeView();
    await view.open(1);
    await expect(internals(view).modifyWorking(7, { price: 95 })).rejects.toThrow(
      'invalid stop price',
    );
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith('invalid stop price', 'error');

    // Verify SidePanel keeps dialog open when actions.modify rejects.
    const makeEl = () => {
      const listeners = new Map<string, (() => void)[]>();
      const node = {
        attrs: {} as Record<string, string>,
        children: [] as unknown[],
        className: '',
        hidden: false,
        disabled: false,
        value: '',
        step: '',
        textContent: '',
        style: {},
        showModal: vi.fn(),
        close: vi.fn(),
        setAttribute(k: string, v: string) {
          this.attrs[k] = v;
        },
        getAttribute(k: string) {
          return this.attrs[k] ?? null;
        },
        addEventListener(type: string, fn: () => void) {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
        append(...items: unknown[]) {
          this.children.push(...items);
        },
        replaceChildren(...items: unknown[]) {
          this.children = items;
        },
        querySelector: () => null,
        querySelectorAll: () => [],
        click() {
          for (const fn of listeners.get('click') ?? []) fn();
        },
        listeners,
      };
      return node;
    };
    const root = makeEl();
    vi.stubGlobal('document', {
      body: makeEl(),
      activeElement: null,
      createElement: () => makeEl(),
      getElementById: () => makeEl(),
      addEventListener: vi.fn(),
    });
    const side = new SidePanel(root as unknown as HTMLElement, {
      place: async () => {},
      cancel: async () => {},
      modify: (oid, ch) => internals(view).modifyWorking(oid, ch),
      flatten: async () => {},
      ticketChanged: () => {},
    });
    side.render(settings, {
      ...a.state,
      trading: { ...a.state.trading, orders: [stopOrder(a.cursorTime)] },
    });
    vi.spyOn(sessionsApi, 'modifyOrder').mockRejectedValueOnce(new Error('bad price'));
    side.openModify(7);
    const dialog = (side as unknown as { dialog: { close: ReturnType<typeof vi.fn> } }).dialog;
    await (side as unknown as { submitModify(): Promise<void> }).submitModify();
    expect(dialog.close).not.toHaveBeenCalled();
    view.close();
  });

  it('modifyOrderPrice flushes present timer, pushes undo once, and respects inFlight', async () => {
    const view = new PracticeView();
    await view.open(1);
    internals(view).state = {
      ...internals(view).state!,
      trading: { ...internals(view).state!.trading, orders: [stopOrder(a.cursorTime)] },
    };

    // Guarded by inFlight: rejects without calling API.
    const modifySpy = vi.spyOn(sessionsApi, 'modifyOrder').mockResolvedValue(withPnl(a, 11));
    internals(view).inFlight = true;
    await expect(internals(view).modifyOrderPrice(7, 95)).rejects.toThrow();
    expect(modifySpy).not.toHaveBeenCalled();
    internals(view).inFlight = false;

    // Calls flushPresent() and pushes 1 undo snapshot.
    const flushSpy = vi.spyOn(internals(view), 'flushPresent');
    await internals(view).modifyOrderPrice(7, 95);
    expect(flushSpy).toHaveBeenCalledTimes(1);
    expect(internals(view).undo).toHaveLength(1);
    view.close();
  });
});

describe('undo single-push and step during forming animation (P1-7)', () => {
  it('step + manageStop pushes 1 undo snapshot and step(1) flushes presentTimer while play waits', async () => {
    vi.useFakeTimers();
    saveSettings({
      ...getSettings(),
      breakEvenTicks: 2,
      breakEvenOffset: 0,
      trailTicks: null,
    });
    const step1View = formingStep(0);
    // Position open at 98, bar closes at 100 (+2 points = +8 ticks >= breakEvenTicks=2), stop at 90.
    step1View.state.trading.position = { qty: 1, avgPrice: 98 };
    step1View.state.trading.openTrade = openTradeFixture(a.cursorTime);
    step1View.state.trading.lastClose = 100;
    const stepSpy = vi
      .spyOn(sessionsApi, 'step')
      .mockResolvedValueOnce(structuredClone(step1View))
      .mockResolvedValueOnce({ ...formingStep(1), revealed: [bar(a.cursorTime + 60 * 7)] });
    const modifySpy = vi.spyOn(sessionsApi, 'modifyOrder').mockResolvedValue(withPnl(step1View, 1));

    const view = new PracticeView();
    await view.open(1);
    const flushSpy = vi.spyOn(internals(view), 'flushPresent');
    await view.step(1);

    // Step + manageStop pushed only 1 undo snapshot.
    expect(modifySpy).toHaveBeenCalledTimes(1);
    expect(internals(view).undo).toHaveLength(1);
    expect(internals(view).presentTimer).toBeDefined();

    // Play loop waits while presentTimer is active (at 10x speed, carry hits 1 every 100ms, while presentTimer lasts 420ms).
    internals(view).speed = 10;
    view.play();
    await vi.advanceTimersByTimeAsync(200);
    expect(stepSpy).toHaveBeenCalledTimes(1);
    expect(internals(view).presentTimer).toBeDefined();
    view.pause();

    // step(1) while presentTimer is active calls flushPresent and steps immediately.
    flushSpy.mockClear();
    await view.step(1);
    expect(flushSpy).toHaveBeenCalledTimes(1);
    expect(stepSpy).toHaveBeenCalledTimes(2);
    view.close();
  });
});
