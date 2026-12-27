// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Chart wrapper around TradingView Lightweight Charts™ (Apache-2.0).
// Attribution: the library's `attributionLogo` stays enabled (link to tradingview.com) and
// the NOTICE text is shown in the page footer and About dialog. Do not disable either.

import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  createChart,
  createSeriesMarkers,
  type IChartApi,
  type IPaneApi,
  type Logical,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import { roundToTick, tickDecimals, type Bar } from '@candledrill/core';
import type { AggregateOptions } from '@candledrill/core';
import { weekdayName } from './labels.js';
import {
  adx,
  aroon,
  atr,
  awesomeOscillator,
  balanceOfPower,
  bollinger,
  cci,
  cmf,
  dema,
  donchian,
  elderRay,
  ema,
  envelope,
  hull,
  ichimoku,
  kdj,
  keltner,
  macd,
  momentum,
  obv,
  orbLevels,
  parabolicSar,
  priceChannel,
  roc,
  rsi,
  sma,
  standardErrorBands,
  stochastic,
  supertrend,
  tema,
  vwap,
  vwapBands,
  vwma,
  williamsR,
  wma,
  zigzag,
} from './indicators.js';
import {
  isOverlayKind,
  type IndicatorSetting,
  type PaneIndicatorConfig,
} from './indicator-prefs.js';
import { t } from './i18n.js';
import { getSettings } from './settings.js';
import { el } from './format.js';

/** A bounded window within loaded, revealed bars; both trade endpoints must exist. */
export function tradeWindow(
  times: readonly number[],
  start: number,
  end: number,
  context = 5,
): { from: number; to: number } | null {
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    end < start ||
    !Number.isInteger(context) ||
    context < 0
  )
    return null;
  const first = times.indexOf(start);
  const last = times.indexOf(end);
  if (first < 0 || last < first) return null;
  const from = Math.max(0, first - context);
  const to = Math.min(times.length - 1, last + context);
  // A single loaded bar still needs non-zero logical width; the extra slot has no data.
  return { from, to: Math.max(from + 1, to) };
}

export interface ChartTheme {
  background: string;
  text: string;
  grid: string;
  border: string;
  up: string;
  down: string;
  accent: string;
}

export function readTheme(): ChartTheme {
  const cs = getComputedStyle(document.documentElement);
  const v = (n: string) => cs.getPropertyValue(n).trim();
  const user = getSettings();
  return {
    background: v('--chart-bg') || v('--bg'),
    text: v('--text') || v('--muted'),
    grid: user.grid ? v('--grid') || v('--panel-2') : 'rgba(0,0,0,0)',
    border: v('--border'),
    up: user.upColor || v('--up'),
    down: user.downColor || v('--down'),
    accent: v('--accent'),
  };
}

/** "#rrggbb" -> "rgba(r,g,b,a)"; other formats are returned unchanged. */
export function withAlpha(hex: string, alpha: number): string {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) return hex;
  return `rgba(${parseInt(m[1]!, 16)}, ${parseInt(m[2]!, 16)}, ${parseInt(m[3]!, 16)}, ${alpha})`;
}

export interface PriceLineSpec {
  price: number;
  color: string;
  title: string;
  dashed?: boolean;
  /** If set, the line gets a draggable handle on the price scale. */
  orderId?: number;
  /** Protective orders get a labeled marker on the plot. Entry keeps the scale handle. */
  role?: 'entry' | 'stop-loss' | 'take-profit' | 'flatten' | 'position' | 'bid' | 'ask' | 'ghost';
  /** Price the marker's tick distance is measured from (last close). */
  reference?: number;
  /** Hide the axis price tag (bid/ask and ghost brackets). */
  axisLabel?: boolean;
  lineWidth?: number;
}

/** Live label on a stop or target marker: side of the book and distance in ticks. */
export function bracketMarkerLabel(
  role: 'stop-loss' | 'take-profit',
  price: number,
  reference: number,
  tick: number,
): string {
  const ticks = tick > 0 ? Math.round((price - reference) / tick) : 0;
  const sign = ticks > 0 ? '+' : '';
  return `${role === 'stop-loss' ? 'SL' : 'TP'} ${sign}${ticks}t`;
}

/** Hit box for a stop/target marker. Coarse pointers (and phones) use a 44px target. */
export function bracketMarkerSize(coarse: boolean): { w: number; h: number } {
  return coarse ? { w: 88, h: 44 } : { w: 72, h: 28 };
}

export interface BracketMarkerInput {
  orderId: number;
  role: 'stop-loss' | 'take-profit';
  lineY: number;
  width: number;
  height: number;
}

export interface BracketMarkerPlacement {
  orderId: number;
  x: number;
  top: number;
  centerY: number;
  lineY: number;
  width: number;
  height: number;
  staggered: boolean;
}

/**
 * Resolve overlapping protective SL/TP marker boxes near the price axis.
 * Uses cluster-centered vertical separation first (minimum displacement, keeps each pill on the
 * natural side of its price line), and falls back to horizontal column staggering only when the
 * plot is too short to stack all markers vertically.
 */
export function layoutBracketMarkers(
  items: readonly BracketMarkerInput[],
  plotW: number,
  plotH: number,
  coarse: boolean,
): BracketMarkerPlacement[] {
  if (items.length === 0) return [];
  const rightPad = 12;
  const gapY = coarse ? 6 : 4;
  const padTop = 6;
  const padBottom = 6;
  const colGap = 6;
  const availH = Math.max(0, plotH - padTop - padBottom);
  const sorted = [...items].sort((a, b) => {
    if (a.lineY !== b.lineY) return a.lineY - b.lineY;
    if (a.role !== b.role) return a.role === 'take-profit' ? -1 : 1;
    return a.orderId - b.orderId;
  });

  const totalNeeded =
    sorted.reduce((sum, item) => sum + item.height, 0) + Math.max(0, sorted.length - 1) * gapY;

  if (totalNeeded <= availH) {
    interface Cluster {
      items: BracketMarkerInput[];
      totalH: number;
      meanY: number;
      top: number;
    }
    const maxTopFor = (h: number) => Math.max(padTop, plotH - padBottom - h);
    const makeCluster = (list: BracketMarkerInput[]): Cluster => {
      const totalH = list.reduce((s, it) => s + it.height, 0) + Math.max(0, list.length - 1) * gapY;
      const meanY = list.reduce((s, it) => s + it.lineY, 0) / list.length;
      const rawTop = meanY - totalH / 2;
      return {
        items: list,
        totalH,
        meanY,
        top: Math.max(padTop, Math.min(maxTopFor(totalH), rawTop)),
      };
    };

    const clusters: Cluster[] = [];
    for (const item of sorted) {
      let current = makeCluster([item]);
      while (clusters.length > 0) {
        const prev = clusters[clusters.length - 1]!;
        if (prev.top + prev.totalH + gapY <= current.top) break;
        clusters.pop();
        current = makeCluster([...prev.items, ...current.items]);
      }
      clusters.push(current);
    }

    const out: BracketMarkerPlacement[] = [];
    for (const c of clusters) {
      let y = c.top;
      for (const item of c.items) {
        out.push({
          orderId: item.orderId,
          x: Math.max(4, plotW - item.width - rightPad),
          top: y,
          centerY: y + item.height / 2,
          lineY: item.lineY,
          width: item.width,
          height: item.height,
          staggered: false,
        });
        y += item.height + gapY;
      }
    }
    return out;
  }

  // Fallback for very short plots: assign rightmost non-overlapping column per marker.
  const columns: { top: number; bottom: number }[][] = [];
  const maxW = Math.max(...sorted.map((it) => it.width));
  return sorted.map((item) => {
    const maxTop = Math.max(padTop, plotH - padBottom - item.height);
    const top = Math.max(padTop, Math.min(maxTop, item.lineY - item.height / 2));
    const bottom = top + item.height;
    let colIdx = 0;
    for (; colIdx < columns.length; colIdx++) {
      const col = columns[colIdx]!;
      const collides = col.some((box) => top < box.bottom + gapY && bottom + gapY > box.top);
      if (!collides) break;
    }
    if (!columns[colIdx]) columns[colIdx] = [];
    columns[colIdx]!.push({ top, bottom });
    return {
      orderId: item.orderId,
      x: Math.max(4, plotW - rightPad - item.width - colIdx * (maxW + colGap)),
      top,
      centerY: top + item.height / 2,
      lineY: item.lineY,
      width: item.width,
      height: item.height,
      staggered: colIdx > 0,
    };
  });
}

/**
 * Target Y on the price scale during an order-line drag: preserves the initial grab offset
 * between the pointer and the true order price line so grabbing a collision-shifted SL/TP pill
 * (or off-center pill edge) never jumps the order price on first movement.
 */
export function orderDragLineY(
  pointerY: number,
  startPointerY: number,
  startLineY: number | null,
): number {
  return startLineY !== null ? startLineY + (pointerY - startPointerY) : pointerY;
}

/**
 * Elbow connector path and right-edge anchor dot linking a collision-shifted or horizontally
 * staggered bracket pill back to its true price line. Returns null when the pill sits directly
 * on its line.
 */
export function bracketConnectorPath(
  place: BracketMarkerPlacement,
  plotW: number,
): { d: string; cx: number; cy: number } | null {
  if (Math.abs(place.centerY - place.lineY) <= 1.5 && !place.staggered) return null;
  const startX = place.x + place.width;
  const endX = Math.max(startX + 4, plotW - 3);
  const midX = startX + Math.min(6, Math.max(2, (endX - startX) / 2));
  const d = `M${startX} ${place.centerY} L${midX} ${place.centerY} L${midX} ${place.lineY} L${endX} ${place.lineY}`;
  return { d, cx: endX, cy: place.lineY };
}

export interface MarkerSpec {
  time: number; // real (unshifted) Unix seconds, already snapped to this chart's bars
  side: 'buy' | 'sell';
  text: string;
}

type DrawingShape =
  | { kind: 'hline'; id: string; price: number; color?: string }
  | { kind: 'tline'; id: string; t1: number; p1: number; t2: number; p2: number; color?: string }
  | { kind: 'ray'; id: string; t1: number; p1: number; t2: number; p2: number; color?: string }
  | { kind: 'vline'; id: string; t1: number; p1: number; t2: number; p2: number; color?: string }
  | { kind: 'fib'; id: string; t1: number; p1: number; t2: number; p2: number; color?: string }
  | { kind: 'measure'; id: string; t1: number; p1: number; t2: number; p2: number; color?: string }
  | {
      kind: 'channel';
      id: string;
      t1: number;
      p1: number;
      t2: number;
      p2: number;
      /** Price offset of the parallel line from the base line. */
      w: number;
      color?: string;
    }
  | { kind: 'rect'; id: string; t1: number; p1: number; t2: number; p2: number; color?: string }
  | {
      kind: 'position';
      id: string;
      side: 'long' | 'short';
      t1: number;
      t2: number;
      entry: number;
      stop: number;
      target: number;
      color?: string;
    }
  | {
      kind: 'text';
      id: string;
      t: number;
      price: number;
      text: string;
      color?: string;
      fontSize?: number;
    }
  | { kind: 'arrow'; id: string; t1: number; p1: number; t2: number; p2: number; color?: string }
  | { kind: 'freehand'; id: string; points: { t: number; p: number }[]; color?: string };

/** Optional stroke style. Stored in browser drawing flags, not the session file. */
export type Drawing = DrawingShape & { width?: 1 | 2 | 3; dashed?: boolean };

const COLOR_PERSISTED_KINDS = new Set<Drawing['kind']>([
  'ray',
  'vline',
  'fib',
  'measure',
  'channel',
  'arrow',
  'text',
  'freehand',
]);

/** Strip client-only style fields so drawings satisfy the server JSON schema. */
export function toPersistableDrawing(d: Drawing): DrawingShape {
  const { width: _w, dashed: _d, color, ...rest } = d;
  void _w;
  void _d;
  if (color !== undefined && COLOR_PERSISTED_KINDS.has(d.kind)) {
    return { ...rest, color } as DrawingShape;
  }
  return rest as DrawingShape;
}

/**
 * Keep a long/short R tool consistent while dragging: the stop stays on the losing side
 * and the target on the winning side of the entry, at least one tick away.
 */
export function clampPosition<D extends Extract<Drawing, { kind: 'position' }>>(
  d: D,
  tick: number,
): D {
  const dir = d.side === 'long' ? 1 : -1;
  const stop = dir * (d.entry - d.stop) < tick ? d.entry - dir * tick : d.stop;
  const target = dir * (d.target - d.entry) < tick ? d.entry + dir * tick : d.target;
  return { ...d, stop, target };
}

const SVG_NS = 'http://www.w3.org/2000/svg';
function svg<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number>,
): SVGElementTagNameMap[K] {
  const e = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  return e;
}

function elStyleBar(): HTMLElement {
  const bar = document.createElement('div');
  bar.className = 'drawing-style-bar';
  bar.dataset.testid = 'drawing-style-bar';
  bar.hidden = true;
  return bar;
}

/** Filled triangular arrow head; size is tip-to-base length in CSS pixels. */
export function arrowHeadPath(x: number, y: number, angle: number, size = 12): string {
  const a1 = angle + Math.PI - 0.45;
  const a2 = angle + Math.PI + 0.45;
  return `M${x} ${y} L${x + size * Math.cos(a1)} ${y + size * Math.sin(a1)} L${x + size * Math.cos(a2)} ${y + size * Math.sin(a2)} Z`;
}

type DragPart = 'p1' | 'p2' | 'body' | 'price' | 'entry' | 'stop' | 'target' | 't2' | 'w';

/** Fibonacci retracement levels drawn between the two anchors. */
export const FIB_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1] as const;

/** Price, tick, bar and percent distance between two anchors (measure tool label). */
export function measureText(
  d: { t1: number; p1: number; t2: number; p2: number },
  tick: number,
  barSeconds: number,
  decimals: number,
): string {
  const dp = d.p2 - d.p1;
  const ticks = Math.round(dp / tick);
  const bars = Math.round((d.t2 - d.t1) / barSeconds);
  const pct = d.p1 > 0 ? (dp / d.p1) * 100 : 0;
  const sign = dp > 0 ? '+' : '';
  return `${sign}${dp.toFixed(decimals)} (${sign}${ticks}t, ${sign}${pct.toFixed(2)}%) · ${bars} bars`;
}

export interface ChartClick {
  time: number | null; // real Unix seconds of the bar under the cursor
  price: number | null;
}

export interface ChartContextHit {
  zone: 'plot' | 'price' | 'time' | 'drawing' | 'order' | 'position';
  time: number | null;
  price: number | null;
  clientX: number;
  clientY: number;
  drawingId?: string;
  orderId?: number;
  orderRole?: string;
}

/** OHLC legend in the active language. Same numbers, new labels, after a locale change. */
export function ohlcLegendText(
  bar: { open: number; high: number; low: number; close: number },
  tick: number,
): string {
  const dp = tickDecimals(tick);
  return t('v1.ohlc', {
    o: bar.open.toFixed(dp),
    h: bar.high.toFixed(dp),
    l: bar.low.toFixed(dp),
    c: bar.close.toFixed(dp),
  });
}

/**
 * One price chart (candles + volume). Times are shifted by `timeShiftSeconds` for display
 * so the axis shows exchange-local time; the public API always uses real Unix seconds.
 */
export class PriceChart {
  private readonly chart: IChartApi;
  private readonly candles: ISeriesApi<'Candlestick'>;
  private readonly volume: ISeriesApi<'Histogram'>;
  private readonly markers: ISeriesMarkersPluginApi<Time>;
  private priceLines: IPriceLine[] = [];
  private drawingLines: IPriceLine[] = [];
  private drawingSeries: ISeriesApi<'Line'>[] = [];
  private theme: ChartTheme;
  private lastBarTime: number | undefined;
  private tick = 0.01;
  private barSeconds = 60;
  private drawings: Drawing[] = [];
  private snapFn: (t: number) => number = (t) => t;
  private readonly overlay: SVGSVGElement;
  private readonly styleBar: HTMLElement;
  private overlaySig = '';
  private raf = 0;
  private selected: string | null = null;
  private drag: { id: string; part: DragPart; start: Drawing; t0: number; p0: number } | null =
    null;
  private editHandler: ((d: Drawing) => void) | undefined;
  private deleteHandler: ((id: string) => void) | undefined;
  private labeler: ((d: Extract<Drawing, { kind: 'position' }>) => string) | undefined;
  private orderLineSpecs: PriceLineSpec[] = [];
  private orderLineById = new Map<number, IPriceLine>();
  private orderServerPrice = new Map<number, number>();
  private orderPendingSubmits = new Map<number, Set<number>>();
  private orderAcceptedSubmit = new Map<number, number>();
  private orderSubmitSeq = 0;
  private priceLinesSeq = 0;
  private orderDragHandler: ((orderId: number, price: number) => Promise<void>) | undefined;
  private orderDrag: {
    orderId: number;
    startPrice: number;
    serverPrice: number;
    currentPrice: number;
    moved: boolean;
    startPointerY: number;
    lastPointerY: number;
    startLineY: number | null;
    lastLineY: number | null;
    lastScaleSpan: number | null;
    spec: PriceLineSpec;
    priceLine: IPriceLine;
    handle: SVGRectElement | null;
    abort: () => void;
  } | null = null;
  private barContextTimer: ReturnType<typeof setTimeout> | undefined;
  private barHoldStart: { x: number; y: number; target: Element | null } | null = null;
  /** A long-press opened the bar menu; the click that follows must not set the ticket. */
  private swallowClick = false;
  // Indicators
  private indicatorConfig?: PaneIndicatorConfig;
  private indicatorAgg?: AggregateOptions;
  private indicatorBars: Bar[] = [];
  private overlaySeries = new Map<string, ISeriesApi<'Line'>>();
  private paneIndicatorSeries = new Map<string, ISeriesApi<'Line' | 'Histogram'>>();
  private indicatorPane: IPaneApi<Time> | undefined = undefined;
  // Freehand capture
  private freehandMode = false;
  private freehandPoints: { t: number; p: number }[] = [];
  private freehandHandler: ((points: { t: number; p: number }[]) => void) | undefined = undefined;
  private freehandDone: (() => void) | undefined = undefined;
  private pendingAnchor: { t: number; p: number } | null = null;
  private crosshair: { t: number; p: number } | null = null;

  constructor(
    private readonly container: HTMLElement,
    private timeShiftSeconds = 0,
  ) {
    this.theme = readTheme();
    this.chart = createChart(container, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: this.theme.background },
        textColor: this.theme.text,
        fontSize: 11,
        attributionLogo: true,
      },
      grid: {
        vertLines: { color: this.theme.grid },
        horzLines: { color: this.theme.grid },
      },
      crosshair: { mode: CrosshairMode.Normal },
      leftPriceScale: {
        visible: false,
        borderVisible: false,
      },
      rightPriceScale: {
        borderColor: this.theme.border,
        scaleMargins: { top: 0.08, bottom: 0.22 },
        // Drop a label that does not fit the scale instead of painting it across the candles.
        entireTextOnly: true,
      },
      timeScale: {
        borderColor: this.theme.border,
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 8,
        shiftVisibleRangeOnNewBar: true,
      },
      kineticScroll: { touch: true, mouse: false },
      handleScroll: {
        mouseWheel: true,
        pressedMouseMove: true,
        horzTouchDrag: true,
        vertTouchDrag: false,
      },
      handleScale: {
        mouseWheel: true,
        pinch: true,
        axisPressedMouseMove: true,
        axisDoubleClickReset: true,
      },
    });
    this.candles = this.chart.addSeries(CandlestickSeries, {
      upColor: this.theme.up,
      downColor: this.theme.down,
      wickUpColor: this.theme.up,
      wickDownColor: this.theme.down,
      borderVisible: false,
    });
    this.volume = this.chart.addSeries(HistogramSeries, {
      priceScaleId: 'vol',
      priceFormat: { type: 'volume' },
      lastValueVisible: false,
      priceLineVisible: false,
    });
    this.chart.priceScale('vol').applyOptions({ scaleMargins: { top: 0.84, bottom: 0 } });
    this.volume.applyOptions({ visible: getSettings().volume });
    this.markers = createSeriesMarkers(this.candles, []);
    // OHLC legend (top-left): last bar, or the bar under the crosshair.
    this.legend = el('div', { class: 'ohlc-legend num', 'data-testid': 'ohlc-legend' });
    this.chart.subscribeCrosshairMove((param) => {
      const d = param.time === undefined ? undefined : param.seriesData.get(this.candles);
      this.renderLegend(
        d && 'open' in d
          ? (d as unknown as { open: number; high: number; low: number; close: number })
          : null,
      );
    });
    this.overlay = svg('svg', { class: 'draw-overlay', 'data-testid': 'draw-overlay' });
    this.styleBar = elStyleBar();
    container.append(this.overlay, this.styleBar, this.legend, this.countdownEl);
  }

  private readonly legend: HTMLElement;
  private readonly countdownEl: HTMLElement = (() => {
    const n = document.createElement('div');
    n.className = 'bar-countdown num';
    n.dataset.testid = 'bar-countdown';
    n.hidden = true;
    return n;
  })();
  private renderLegend(b: { open: number; high: number; low: number; close: number } | null): void {
    const bar = b ?? this.lastOhlc;
    this.shownOhlc = bar;
    if (!bar) {
      this.legend.textContent = '';
      return;
    }
    const chg = bar.close - bar.open;
    this.legend.textContent = ohlcLegendText(bar, this.tick);
    this.legend.dataset.dir = chg > 0 ? 'up' : chg < 0 ? 'down' : '';
  }
  private lastOhlc: { open: number; high: number; low: number; close: number } | null = null;
  /** Bar currently written in the legend (last bar, or the one under the crosshair). */
  private shownOhlc: { open: number; high: number; low: number; close: number } | null = null;

  /** Re-translate the legend from the bar already on screen. Does not wait for a crosshair move. */
  refreshLegend(): void {
    this.renderLegend(this.shownOhlc);
  }

  setTickSize(tickSize: number): void {
    this.tick = tickSize;
    // Decimal places of the tick itself (0.25 → 2). ceil(-log10(tick)) is 1 for
    // 0.25 and makes lightweight-charts print 4145.75 as 4145.5.
    const precision = tickDecimals(tickSize);
    this.candles.applyOptions({ priceFormat: { type: 'price', precision, minMove: tickSize } });
    this.syncOrderDragScale();
  }

  setTimeShift(seconds: number): void {
    this.timeShiftSeconds = seconds;
  }

  /** Bar length of this chart, used to place drawings to the right of the last bar. */
  setBarSeconds(seconds: number): void {
    this.barSeconds = seconds;
  }

  /** Indicator configuration for this pane and the calendar options used by VWAP. */
  setIndicators(config: PaneIndicatorConfig, agg: AggregateOptions): void {
    this.indicatorConfig = config;
    this.indicatorAgg = agg;
    this.renderIndicators();
    this.syncOrderDragScale();
  }

  /** Show a large anchor and rubber-band line while waiting for the second click. */
  setPendingAnchor(point: { t: number; p: number } | null): void {
    this.pendingAnchor = point;
    this.overlaySig = '';
    this.renderOverlay();
  }

  /** Blind mode: the time axis and crosshair show weekday and clock time, never a date. */
  setBlindAxis(on: boolean): void {
    const clock = (time: Time) => {
      const d = new Date(Number(time) * 1000);
      const hm = d.toISOString().slice(11, 16);
      return { day: weekdayName(d.getUTCDay()), hm };
    };
    if (on) {
      this.chart.applyOptions({
        localization: {
          timeFormatter: (t: Time) => {
            const c = clock(t);
            return `${c.day} ${c.hm}`;
          },
        },
        timeScale: {
          tickMarkFormatter: (t: Time) => {
            const c = clock(t);
            return c.hm === '00:00' ? c.day : c.hm;
          },
        },
      });
    }
  }

  // ------------------------------------------------------------------ crosshair / range sync
  /** Called with the real time under the mouse (null when the mouse leaves the chart). */
  onCrosshair(handler: (time: number | null) => void): void {
    this.chart.subscribeCrosshairMove((param) => {
      if (param.point === undefined || param.time === undefined) {
        this.crosshair = null;
        this.overlaySig = '';
        this.renderOverlay();
        return handler(null);
      }
      if (!param.sourceEvent) return; // set by another chart: do not echo it back
      const time = Number(param.time) - this.timeShiftSeconds;
      const price = this.candles.coordinateToPrice(param.point.y);
      this.crosshair = { t: time, p: price === null ? NaN : Number(price) };
      this.overlaySig = '';
      this.renderOverlay();
      handler(time);
    });
  }

  /** Show the crosshair on the bar containing `time` (already snapped), or hide it. */
  showCrosshair(time: number | null): void {
    if (time === null) return this.chart.clearCrosshairPosition();
    const shown = this.ts(time);
    const idx = this.chart.timeScale().timeToIndex(shown, true);
    const bar = idx === null ? null : this.candles.dataByIndex(idx);
    if (!bar || !('close' in bar)) return this.chart.clearCrosshairPosition();
    this.chart.setCrosshairPosition(Number(bar.close), bar.time, this.candles);
  }

  /** Called with the real time at the right edge of the view whenever it scrolls or zooms. */
  onRangeChange(handler: (rightEdge: number) => void): void {
    this.chart.timeScale().subscribeVisibleLogicalRangeChange((r) => {
      const data = this.candles.data();
      if (!r || data.length < 2) return;
      const n = data.length;
      const lastShown = Number(data[n - 1]!.time);
      const t =
        r.to >= n - 1
          ? lastShown + (r.to - (n - 1)) * this.barSeconds
          : Number(data[Math.max(0, Math.round(r.to))]!.time);
      handler(t - this.timeShiftSeconds);
    });
  }

  /** Scroll so the right edge is at `time`, keeping this chart's own zoom (bar count). */
  alignRightEdge(time: number): void {
    const ts = this.chart.timeScale();
    const r = ts.getVisibleLogicalRange();
    const data = this.candles.data();
    if (!r || data.length < 2) return;
    const width = r.to - r.from;
    const shown = this.ts(time);
    const lastShown = Number(data[data.length - 1]!.time);
    const idx =
      shown > lastShown
        ? data.length - 1 + (shown - lastShown) / this.barSeconds
        : ts.timeToIndex(shown, true);
    if (idx === null || Math.abs(Number(idx) - r.to) < 1) return;
    ts.setVisibleLogicalRange({ from: Number(idx) - width, to: Number(idx) });
    this.syncOrderDragScale();
  }

  private ts(time: number): UTCTimestamp {
    return (time + this.timeShiftSeconds) as UTCTimestamp;
  }

  private volColor(b: Bar): string {
    return withAlpha(b.close >= b.open ? this.theme.up : this.theme.down, 0.45);
  }

  setBars(bars: readonly Bar[]): void {
    this.candles.setData(
      bars.map((b) => ({
        time: this.ts(b.time),
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
      })),
    );
    this.volume.setData(
      bars.map((b) => ({ time: this.ts(b.time), value: b.volume, color: this.volColor(b) })),
    );
    this.lastBarTime = bars.at(-1)?.time;
    this.lastOhlc = bars.at(-1) ?? null;
    this.renderLegend(null);
    this.indicatorBars = [...bars];
    this.renderIndicators();
    this.syncOrderDragScale();
  }

  /** Append or update the last bar (bar.time must be >= the last bar time). */
  updateBar(b: Bar): void {
    this.candles.update({
      time: this.ts(b.time),
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close,
    });
    this.volume.update({ time: this.ts(b.time), value: b.volume, color: this.volColor(b) });
    this.lastBarTime = b.time;
    this.lastOhlc = b;
    this.renderLegend(null);
    if (!this.indicatorBars.length || b.time >= this.indicatorBars.at(-1)!.time) {
      if (this.indicatorBars.length && b.time === this.indicatorBars.at(-1)!.time) {
        this.indicatorBars[this.indicatorBars.length - 1] = b;
      } else {
        this.indicatorBars.push(b);
      }
      this.renderIndicators();
    }
    this.syncOrderDragScale();
  }

  get lastTime(): number | undefined {
    return this.lastBarTime;
  }

  setMarkers(markers: readonly MarkerSpec[]): void {
    const sorted = [...markers].sort((a, b) => a.time - b.time);
    const out: SeriesMarker<Time>[] = sorted.map((m) => ({
      time: this.ts(m.time),
      position: m.side === 'buy' ? 'belowBar' : 'aboveBar',
      shape: m.side === 'buy' ? 'arrowUp' : 'arrowDown',
      color: m.side === 'buy' ? this.theme.up : this.theme.down,
      text: m.text,
    }));
    this.markers.setMarkers(out);
  }

  setPriceLines(lines: readonly PriceLineSpec[]): void {
    this.priceLinesSeq += 1;
    const drag = this.orderDrag;
    const nextSpecs = lines.map((l) => ({ ...l }));
    this.orderServerPrice.clear();
    this.orderPendingSubmits.clear();
    this.orderAcceptedSubmit.clear();
    for (const l of nextSpecs) {
      if (l.orderId !== undefined) this.orderServerPrice.set(l.orderId, l.price);
    }
    const activeSpec = drag ? nextSpecs.find((l) => l.orderId === drag.orderId) : undefined;
    if (drag && !activeSpec) {
      // The dragged order was filled, cancelled, or removed by a rewind/refresh: terminate the
      // drag cleanly before rebuilding so no stale line or ghost pill lingers.
      drag.abort();
    } else if (drag && activeSpec) {
      // Track the latest authoritative price for cancel/reject rollback while preserving the
      // user's in-progress dragged price on the refreshed spec and price line.
      drag.serverPrice = activeSpec.price;
      activeSpec.price = drag.currentPrice;
      drag.spec = activeSpec;
    }

    for (const pl of this.priceLines) this.candles.removePriceLine(pl);
    this.orderLineSpecs = nextSpecs;
    this.orderLineById.clear();
    this.priceLines = nextSpecs.map((l) => {
      // Protective SL/TP orders draw an interactive SVG pill on the plot; omit Lightweight
      // Charts' built-in title box so it never peeks out behind or collides with the pill.
      const hasBracketPill =
        l.orderId !== undefined && (l.role === 'stop-loss' || l.role === 'take-profit');
      const pl = this.candles.createPriceLine({
        price: l.price,
        color: l.color,
        lineWidth: (l.lineWidth ?? 1) as 1 | 2 | 3 | 4,
        lineStyle: l.dashed ? LineStyle.Dashed : LineStyle.Solid,
        axisLabelVisible: l.axisLabel !== false,
        title: hasBracketPill ? '' : l.title,
      });
      if (l.orderId !== undefined) this.orderLineById.set(l.orderId, pl);
      return pl;
    });

    if (this.orderDrag && activeSpec) {
      const refreshedLine = this.orderLineById.get(this.orderDrag.orderId);
      if (refreshedLine) this.orderDrag.priceLine = refreshedLine;
      this.reanchorOrderDrag();
      // Keep the captured DOM node alive and update labels/positions in place.
      this.syncOrderOverlayInPlace();
    } else {
      this.overlaySig = '';
      this.renderOverlay();
    }
    if (
      !this.raf &&
      (this.drawings.length || this.orderLineSpecs.some((l) => l.orderId !== undefined))
    )
      this.loop();
  }

  onOrderLineDrag(handler: (orderId: number, price: number) => Promise<void>): void {
    this.orderDragHandler = handler;
  }

  /** Render user drawings. `snap` maps a real time to a bar time of this chart's timeframe. */
  setDrawings(drawings: readonly Drawing[], snap: (t: number) => number): void {
    // Hidden drawings stay saved but are not drawn; locked ones are drawn without handles.
    this.drawings = drawings.filter((d) => !this.hiddenIds.has(d.id));
    this.snapFn = snap;
    if (this.selected && !drawings.some((d) => d.id === this.selected)) this.selected = null;
    this.renderPriceLines();
    this.overlaySig = '';
    this.renderOverlay();
    this.syncStyleBar();
    if (!this.raf) this.loop();
  }

  private hiddenIds = new Set<string>();
  private lockedIds = new Set<string>();
  setDrawingFlags(hidden: ReadonlySet<string>, locked: ReadonlySet<string>): void {
    this.hiddenIds = new Set(hidden);
    this.lockedIds = new Set(locked);
  }

  onDrawingEdit(handler: (d: Drawing) => void): void {
    this.editHandler = handler;
  }
  onDrawingDelete(handler: (id: string) => void): void {
    this.deleteHandler = handler;
  }
  setPositionLabeler(fn: (d: Extract<Drawing, { kind: 'position' }>) => string): void {
    this.labeler = fn;
  }
  get selectedDrawing(): string | null {
    return this.selected;
  }

  private renderPriceLines(): void {
    for (const pl of this.drawingLines) this.candles.removePriceLine(pl);
    for (const s of this.drawingSeries) this.chart.removeSeries(s);
    this.drawingSeries = [];
    this.drawingLines = this.drawings
      .filter((d): d is Extract<Drawing, { kind: 'hline' }> => d.kind === 'hline')
      .map((d) =>
        this.candles.createPriceLine({
          price: d.price,
          color: d.color ?? this.theme.accent,
          lineWidth: (d.width ?? 1) as 1 | 2 | 3 | 4,
          lineStyle: d.dashed ? LineStyle.Dashed : LineStyle.Solid,
          axisLabelVisible: true,
          title: '',
        }),
      );
  }

  /** Re-render the overlay whenever the view moves (cheap: skipped when nothing changed). */
  private loop(): void {
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      if (!this.overlay.isConnected) return;
      this.renderOverlay();
      if (this.drawings.length || this.orderLineSpecs.some((l) => l.orderId !== undefined))
        this.loop();
    });
  }

  /** x pixel of a real time (extrapolated to the right of the last bar). */
  private xOf(time: number): number | null {
    const ts = this.timeScale();
    const data = this.candles.data();
    if (data.length === 0) return null;
    const shown = this.ts(this.snapFn(time));
    const lastShown = Number(data[data.length - 1]!.time);
    let logical: number;
    if (shown > lastShown) logical = data.length - 1 + (shown - lastShown) / this.barSeconds;
    else {
      const idx = ts.timeToIndex(shown as UTCTimestamp, true);
      if (idx === null) return null;
      logical = idx;
    }
    return ts.logicalToCoordinate(logical as Logical);
  }

  private timeAt(x: number): number | null {
    const data = this.candles.data();
    const logical = this.timeScale().coordinateToLogical(x);
    if (logical === null || data.length === 0) return null;
    const i = Math.round(logical);
    const lastShown = Number(data[data.length - 1]!.time);
    if (i >= data.length - 1)
      return lastShown + (i - (data.length - 1)) * this.barSeconds - this.timeShiftSeconds;
    return Number(data[Math.max(0, i)]!.time) - this.timeShiftSeconds;
  }

  private yOf(price: number): number | null {
    return this.candles.priceToCoordinate(price);
  }

  private priceAt(y: number, x?: number): number | null {
    const p = this.candles.coordinateToPrice(y);
    if (p === null) return null;
    if (x !== undefined && getSettings().magnet) {
      const snapped = this.magnetPrice(x, y);
      if (snapped !== null) return snapped;
    }
    return roundToTick(Number(p), this.tick);
  }

  /** Magnet: the open/high/low/close of the bar under x if within 8px of y. */
  private magnetPrice(x: number, y: number): number | null {
    const logical = this.timeScale().coordinateToLogical(x);
    if (logical === null) return null;
    const bar = this.candles.dataByIndex(Math.round(logical));
    if (!bar || !('open' in bar)) return null;
    let best: number | null = null;
    let dist = 8;
    for (const v of [bar.open, bar.high, bar.low, bar.close]) {
      const vy = this.yOf(v);
      if (vy !== null && Math.abs(vy - y) <= dist) {
        dist = Math.abs(vy - y);
        best = v;
      }
    }
    return best;
  }

  private timeScale() {
    return this.chart.timeScale();
  }

  private renderOverlay(): void {
    if (this.orderDrag) {
      this.syncOrderDragScale();
      return;
    }
    const w = this.overlay.clientWidth;
    const plotW = Math.max(0, w - this.chart.priceScale('right').width());
    const pts = this.drawings.map((d) => {
      if (d.kind === 'hline') return [this.yOf(d.price)];
      if (d.kind === 'text') return [this.xOf(d.t), this.yOf(d.price)];
      if (d.kind === 'freehand') return d.points.map((p) => [this.xOf(p.t), this.yOf(p.p)]).flat();
      if (d.kind === 'position')
        return [
          this.xOf(d.t1),
          this.xOf(d.t2),
          this.yOf(d.entry),
          this.yOf(d.stop),
          this.yOf(d.target),
        ];
      return [this.xOf(d.t1), this.yOf(d.p1), this.xOf(d.t2), this.yOf(d.p2)];
    });
    const orderPts = this.orderLineSpecs.map((l) =>
      l.orderId === undefined ? null : this.yOf(l.price),
    );
    const h = this.overlay.clientHeight;
    const sig = `${w}|${h}|${this.selected}|${JSON.stringify(pts)}|${this.drag ? JSON.stringify(this.drawings) : ''}|${JSON.stringify(orderPts)}|${JSON.stringify(this.pendingAnchor)}|${JSON.stringify(this.crosshair)}`;
    if (sig === this.overlaySig) return;
    this.overlaySig = sig;
    const nodes: SVGElement[] = [];
    const accent = this.theme.accent;
    const handle = (
      d: Drawing,
      part: DragPart,
      x: number | null,
      y: number | null,
      body = false,
    ) => {
      if (x === null || y === null || this.lockedIds.has(d.id)) return;
      const size = body ? 10 : 6;
      const h = svg('rect', {
        x: x - size / 2,
        y: y - size / 2,
        width: size,
        height: size,
        rx: body ? 5 : 1.5,
        class: `handle${body ? ' body' : ''}${this.selected === d.id ? ' active' : ''}`,
        'data-drawing': d.id,
        'data-part': part,
      });
      h.addEventListener('pointerdown', (ev) => this.startDrag(ev, d, part));
      nodes.push(h);
    };
    this.drawings.forEach((d, i) => {
      const mark = nodes.length;
      const p = pts[i]!;
      if (d.kind === 'hline') {
        handle(d, 'price', plotW - 24, p[0]!);
      } else if (d.kind === 'text') {
        const [x, y] = p;
        if (x == null || y == null) return;
        const fontSize = d.fontSize && d.fontSize > 0 ? d.fontSize : 13;
        const t = svg('text', {
          x,
          y: y - 6,
          fill: d.color ?? accent,
          'font-size': `${fontSize}px`,
          'font-weight': '600',
          class: 'drawing-text',
          'data-drawing': d.id,
        });
        t.textContent = d.text;
        t.addEventListener('dblclick', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          this.selected = d.id;
          this.editTextContent(d);
        });
        nodes.push(t);
        handle(d, 'body', x, y, true);
      } else if (d.kind === 'arrow') {
        const [x1, y1, x2, y2] = p;
        if (x1 == null || y1 == null || x2 == null || y2 == null) return;
        const color = d.color ?? accent;
        const angle = Math.atan2(y2 - y1, x2 - x1);
        const head = 12;
        const inset = head * 0.85;
        const sx2 = x2 - Math.cos(angle) * inset;
        const sy2 = y2 - Math.sin(angle) * inset;
        nodes.push(
          svg('line', {
            x1,
            y1,
            x2: sx2,
            y2: sy2,
            stroke: color,
            'stroke-width': 3,
            'stroke-linecap': 'round',
          }),
          this.arrowHead(x2, y2, angle, color),
        );
        handle(d, 'p1', x1, y1);
        handle(d, 'p2', x2, y2);
      } else if (d.kind === 'freehand') {
        const coords: number[] = [];
        for (let j = 0; j < p.length; j += 2) {
          const x = p[j]!;
          const y = p[j + 1]!;
          if (x == null || y == null) continue;
          coords.push(x, y);
        }
        if (coords.length < 4) return;
        const dstr =
          `M${coords[0]} ${coords[1]} ` +
          coords
            .slice(2)
            .map((v, idx) => (idx % 2 === 0 ? `L${v}` : v))
            .join(' ');
        nodes.push(
          svg('path', {
            d: dstr,
            fill: 'none',
            stroke: d.color ?? accent,
            'stroke-width': 2,
            'stroke-linejoin': 'round',
            'stroke-linecap': 'round',
            class: 'drawing-freehand-path',
            'data-drawing': d.id,
          }),
        );
        handle(d, 'body', coords[0]!, coords[1]!, true);
      } else if (
        d.kind === 'ray' ||
        d.kind === 'vline' ||
        d.kind === 'fib' ||
        d.kind === 'measure' ||
        d.kind === 'channel'
      ) {
        const [x1, y1, x2, y2] = p;
        if (x1 == null || y1 == null || x2 == null || y2 == null) return;
        const color = d.color ?? accent;
        if (d.kind === 'vline') {
          nodes.push(
            svg('line', {
              x1,
              y1: 0,
              x2: x1,
              y2: this.overlay.clientHeight,
              stroke: color,
              'stroke-width': 1.5,
            }),
          );
          handle(d, 'p1', x1, y1);
        } else if (d.kind === 'ray') {
          // Extend from p1 through p2 to the plot edge.
          const dx = x2 - x1;
          const dy = y2 - y1;
          const k = dx === 0 ? 0 : Math.max(1, (plotW - x1) / dx);
          const ex = dx === 0 ? x2 : dx > 0 ? x1 + dx * k : 0;
          const ey =
            dx === 0
              ? dy > 0
                ? this.overlay.clientHeight
                : 0
              : dx > 0
                ? y1 + dy * k
                : y1 - (dy / dx) * x1;
          nodes.push(svg('line', { x1, y1, x2: ex, y2: ey, stroke: color, 'stroke-width': 2 }));
          handle(d, 'p1', x1, y1);
          handle(d, 'p2', x2, y2);
        } else if (d.kind === 'fib') {
          const left = Math.min(x1, x2);
          const dpv = tickDecimals(this.tick);
          for (const lv of FIB_LEVELS) {
            const price = d.p2 + (d.p1 - d.p2) * lv;
            const y = this.yOf(price);
            if (y === null) continue;
            nodes.push(
              svg('line', {
                x1: left,
                y1: y,
                x2: plotW,
                y2: y,
                stroke: color,
                'stroke-width': lv === 0 || lv === 1 ? 1.5 : 1,
                'stroke-dasharray': lv === 0 || lv === 1 ? '' : '4 3',
              }),
            );
            const label = svg('text', { x: left + 4, y: y - 3, 'data-kind': 'fib-level' });
            label.textContent = `${(lv * 100).toFixed(1)}%  ${price.toFixed(dpv)}`;
            nodes.push(label);
          }
          handle(d, 'p1', x1, y1);
          handle(d, 'p2', x2, y2);
        } else if (d.kind === 'measure') {
          const up = d.p2 >= d.p1;
          const fill = withAlpha(up ? this.theme.up : this.theme.down, 0.16);
          nodes.push(
            svg('rect', {
              x: Math.min(x1, x2),
              y: Math.min(y1, y2),
              width: Math.abs(x2 - x1),
              height: Math.abs(y2 - y1),
              fill,
              stroke: up ? this.theme.up : this.theme.down,
              'stroke-width': 1,
              'data-kind': 'measure',
            }),
          );
          const label = svg('text', {
            x: Math.min(x1, x2) + 4,
            y: Math.min(y1, y2) - 4,
            'data-testid': `measure-${d.id}`,
          });
          label.textContent = measureText(d, this.tick, this.barSeconds, tickDecimals(this.tick));
          nodes.push(label);
          handle(d, 'p1', x1, y1);
          handle(d, 'p2', x2, y2);
        } else {
          // channel: base line p1-p2 and a parallel line offset by w in price.
          const ya = this.yOf(d.p1 + d.w);
          const yb = this.yOf(d.p2 + d.w);
          nodes.push(svg('line', { x1, y1, x2, y2, stroke: color, 'stroke-width': 2 }));
          if (ya !== null && yb !== null) {
            nodes.push(
              svg('line', { x1, y1: ya, x2, y2: yb, stroke: color, 'stroke-width': 2 }),
              svg('path', {
                d: `M${x1} ${y1} L${x2} ${y2} L${x2} ${yb} L${x1} ${ya} Z`,
                fill: withAlpha(color, 0.08),
                stroke: 'none',
              }),
            );
            handle(d, 'w', (x1 + x2) / 2, (ya + yb) / 2);
          }
          handle(d, 'p1', x1, y1);
          handle(d, 'p2', x2, y2);
        }
        if (d.kind !== 'vline') handle(d, 'body', (x1 + x2) / 2, (y1 + y2) / 2, true);
        else handle(d, 'body', x1, 24, true);
      } else if (d.kind === 'tline' || d.kind === 'rect') {
        const [x1, y1, x2, y2] = p;
        if (x1 == null || y1 == null || x2 == null || y2 == null) return;
        if (d.kind === 'tline')
          nodes.push(svg('line', { x1, y1, x2, y2, stroke: accent, 'stroke-width': 2 }));
        else
          nodes.push(
            svg('rect', {
              x: Math.min(x1, x2),
              y: Math.min(y1, y2),
              width: Math.abs(x2 - x1),
              height: Math.abs(y2 - y1),
              fill: withAlpha(accent, 0.12),
              stroke: accent,
              'stroke-width': 1,
              'data-kind': 'rect',
            }),
          );
        handle(d, 'p1', x1, y1);
        handle(d, 'p2', x2, y2);
        handle(d, 'body', (x1 + x2) / 2, (y1 + y2) / 2, true);
      } else {
        const [x1, x2, ye, ys, yt] = p;
        if (x1 == null || x2 == null || ye == null || ys == null || yt == null) return;
        const left = Math.min(x1, x2);
        const width = Math.max(4, Math.abs(x2 - x1));
        const riskRect = svg('rect', {
          x: left,
          y: Math.min(ye, ys),
          width,
          height: Math.max(2, Math.abs(ys - ye)),
          fill: withAlpha(this.theme.down, 0.2),
          'data-kind': 'risk',
          class: 'position-body',
          'data-drawing': d.id,
          'data-part': 'body',
        });
        const rewardRect = svg('rect', {
          x: left,
          y: Math.min(ye, yt),
          width,
          height: Math.max(2, Math.abs(yt - ye)),
          fill: withAlpha(this.theme.up, 0.2),
          'data-kind': 'reward',
          class: 'position-body',
          'data-drawing': d.id,
          'data-part': 'body',
        });
        riskRect.addEventListener('pointerdown', (ev) => this.startDrag(ev, d, 'body'));
        rewardRect.addEventListener('pointerdown', (ev) => this.startDrag(ev, d, 'body'));
        nodes.push(
          riskRect,
          rewardRect,
          svg('line', {
            x1: left,
            x2: left + width,
            y1: ye,
            y2: ye,
            stroke: this.theme.text,
            'stroke-width': 1,
          }),
        );
        if (this.labeler) {
          const text = this.labeler(d);
          const lx = Math.max(4, Math.min(left + 4, plotW - text.length * 6.2 - 8));
          const ly = Math.max(16, Math.min(ys, yt) - 4);
          const pillW = text.length * 6.2 + 10;
          const pill = svg('rect', {
            x: lx - 4,
            y: ly - 12,
            width: pillW,
            height: 16,
            rx: 3,
            class: 'r-label-bg',
            fill: withAlpha(this.theme.background, 0.86),
            stroke: this.theme.border,
            'stroke-width': 1,
          });
          const label = svg('text', {
            x: lx,
            y: ly,
            class: 'r-label',
            fill: this.theme.text,
            'data-testid': `rlabel-${d.id}`,
          });
          label.textContent = text;
          nodes.push(pill, label);
        }
        handle(d, 'body', left + width / 2, ye, true);
        handle(d, 'entry', left, ye);
        handle(d, 'stop', left + width / 2, ys);
        handle(d, 'target', left + width / 2, yt);
        handle(d, 't2', left + width, ye);
      }
      const ink = this.ink(d, accent, 2);
      for (const node of nodes.slice(mark)) {
        if (node.classList.contains('handle') || node.classList.contains('r-label-bg')) continue;
        const stroke = node.getAttribute('stroke');
        if (stroke && stroke !== 'none' && stroke !== '#fff') {
          node.setAttribute('stroke', ink.stroke);
          if (d.width) node.setAttribute('stroke-width', String(ink['stroke-width']));
          if (d.dashed) node.setAttribute('stroke-dasharray', ink['stroke-dasharray'] ?? '5 4');
          node.setAttribute('data-drawing', d.id);
          node.classList.add('drawing-hit');
        }
        if (node.tagName === 'text' && d.color) node.setAttribute('fill', d.color);
      }
      if (this.selected === d.id && this.deleteHandler) {
        const anchor =
          d.kind === 'hline'
            ? [plotW - 44, p[0]]
            : d.kind === 'position'
              ? [p[0], p[3]]
              : d.kind === 'text'
                ? [p[0], p[1]]
                : d.kind === 'freehand'
                  ? [p[0], p[1]]
                  : [p[0], p[1]];
        const [ax, ay] = anchor as [number | null, number | null];
        if (ax != null && ay != null) {
          const g = svg('g', { class: 'del', 'data-testid': 'delete-drawing', role: 'button' });
          g.append(
            svg('circle', { cx: ax - 14, cy: ay - 14, r: 8, fill: this.theme.down }),
            svg('path', {
              d: `M${ax - 17} ${ay - 17} l6 6 m0 -6 l-6 6`,
              stroke: '#fff',
              'stroke-width': 1.5,
            }),
          );
          const title = svg('title', {});
          title.textContent = t('pr.deleteDrawing');
          g.append(title);
          g.addEventListener('pointerdown', (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            this.deleteHandler?.(d.id);
          });
          nodes.push(g);
        }
      }
    });
    // Rubber-band for trendline / arrow while waiting for the second click.
    if (this.pendingAnchor && this.crosshair) {
      const x1 = this.xOf(this.pendingAnchor.t);
      const y1 = this.yOf(this.pendingAnchor.p);
      const x2 = this.xOf(this.crosshair.t);
      const y2 = this.yOf(this.crosshair.p);
      if (x1 != null && y1 != null && x2 != null && y2 != null) {
        nodes.push(
          svg('line', {
            x1,
            y1,
            x2,
            y2,
            stroke: accent,
            'stroke-width': 2,
            'stroke-dasharray': '4 4',
          }),
          svg('circle', { cx: x1, cy: y1, r: 6, fill: accent }),
        );
      }
    }

    // Clip shapes to the plot area so they never cover the price scale.
    const clipId = this.clipId;
    const defs = svg('defs', {});
    const clip = svg('clipPath', { id: clipId });
    clip.append(svg('rect', { x: 0, y: 0, width: plotW, height: this.overlay.clientHeight }));
    defs.append(clip);
    const g = svg('g', { 'clip-path': `url(#${clipId})` });
    g.append(...nodes);
    const orderGroup = svg('g', { class: 'order-handles' });
    const linkGroup = svg('g', { class: 'bracket-links' });
    orderGroup.append(linkGroup);
    const coarse = this.coarsePointer();
    const plotH = Math.max(40, this.overlay.clientHeight - this.chart.timeScale().height());
    for (const spec of this.orderLineSpecs) {
      const orderId = spec.orderId;
      if (orderId === undefined) continue;
      if (spec.role === 'stop-loss' || spec.role === 'take-profit') continue;
      const y = this.yOf(spec.price);
      if (y === null) continue;
      const h = svg('rect', {
        x: Math.max(4, plotW - 16),
        y: y - 5,
        width: 12,
        height: 10,
        rx: 2,
        fill: spec.color,
        stroke: this.theme.text,
        'stroke-width': 1,
        class: 'order-handle',
        'data-order-id': String(orderId),
      });
      h.addEventListener('pointerdown', (ev) => this.startOrderDrag(ev, orderId));
      orderGroup.append(h);
    }
    const { placements, specByOrder } = this.computeBracketPlacements(plotW, plotH, coarse);
    for (const place of placements) {
      const item = specByOrder.get(place.orderId);
      if (!item) continue;
      const conn = bracketConnectorPath(place, plotW);
      linkGroup.append(
        svg('path', {
          d: conn ? conn.d : 'M0 0',
          stroke: item.spec.color,
          class: 'bracket-marker-link',
          'data-link-order-id': String(item.orderId),
          ...(conn ? {} : { style: 'display: none' }),
        }),
        svg('circle', {
          cx: conn ? conn.cx : 0,
          cy: conn ? conn.cy : 0,
          r: 2.2,
          fill: item.spec.color,
          class: 'bracket-marker-dot',
          'data-dot-order-id': String(item.orderId),
          ...(conn ? {} : { style: 'display: none' }),
        }),
      );
      orderGroup.append(this.bracketMarker(item.spec, item.orderId, item.labelText, place, coarse));
    }
    this.overlay.replaceChildren(defs, g, orderGroup);
  }

  private computeBracketPlacements(plotW: number, plotH: number, coarse: boolean) {
    const size = bracketMarkerSize(coarse);
    const charW = coarse ? 8.2 : 7.4;
    const bracketSpecs: {
      spec: PriceLineSpec;
      orderId: number;
      role: 'stop-loss' | 'take-profit';
      labelText: string;
      input: BracketMarkerInput;
    }[] = [];
    for (const spec of this.orderLineSpecs) {
      const orderId = spec.orderId;
      if (orderId === undefined) continue;
      if (spec.role !== 'stop-loss' && spec.role !== 'take-profit') continue;
      const y = this.yOf(spec.price);
      if (y === null) continue;
      const labelText = bracketMarkerLabel(
        spec.role,
        spec.price,
        spec.reference ?? spec.price,
        this.tick,
      );
      const width = Math.max(size.w, Math.ceil(labelText.length * charW + 16));
      bracketSpecs.push({
        spec,
        orderId,
        role: spec.role,
        labelText,
        input: {
          orderId,
          role: spec.role,
          lineY: y,
          width,
          height: size.h,
        },
      });
    }
    const placements = layoutBracketMarkers(
      bracketSpecs.map((b) => b.input),
      plotW,
      plotH,
      coarse,
    );
    const specByOrder = new Map(bracketSpecs.map((b) => [b.orderId, b]));
    return { placements, specByOrder };
  }

  private syncBracketMarkersInPlace(): void {
    const w = this.overlay.clientWidth;
    const plotW = Math.max(0, w - this.chart.priceScale('right').width());
    const plotH = Math.max(40, this.overlay.clientHeight - this.chart.timeScale().height());
    const coarse = this.coarsePointer();
    const { placements, specByOrder } = this.computeBracketPlacements(plotW, plotH, coarse);
    for (const place of placements) {
      const item = specByOrder.get(place.orderId);
      if (!item) continue;
      const g = this.overlay.querySelector(`g.bracket-marker[data-order-id="${place.orderId}"]`);
      if (g) {
        const hit = g.querySelector('rect.bracket-marker-hit');
        if (hit) {
          hit.setAttribute('x', String(place.x));
          hit.setAttribute('y', String(place.top));
          hit.setAttribute('width', String(place.width));
          hit.setAttribute('height', String(place.height));
        }
        const label = g.querySelector('text');
        if (label) {
          label.setAttribute('x', String(place.x + place.width / 2));
          label.setAttribute('y', String(place.centerY));
          label.textContent = item.labelText;
        }
        const tip = g.querySelector('title');
        if (tip) {
          const distPart = item.labelText.split(' ')[1];
          tip.textContent = distPart ? `${item.spec.title} (${distPart})` : item.spec.title;
        }
      }
      const conn = bracketConnectorPath(place, plotW);
      const linkEl = this.overlay.querySelector<SVGPathElement>(
        `path.bracket-marker-link[data-link-order-id="${place.orderId}"]`,
      );
      const dotEl = this.overlay.querySelector<SVGCircleElement>(
        `circle.bracket-marker-dot[data-dot-order-id="${place.orderId}"]`,
      );
      if (conn) {
        if (linkEl) {
          linkEl.setAttribute('d', conn.d);
          linkEl.removeAttribute('style');
        }
        if (dotEl) {
          dotEl.setAttribute('cx', String(conn.cx));
          dotEl.setAttribute('cy', String(conn.cy));
          dotEl.removeAttribute('style');
        }
      } else {
        linkEl?.setAttribute('style', 'display: none');
        dotEl?.setAttribute('style', 'display: none');
      }
    }
  }

  private priceScaleSpan(price: number): number | null {
    const tickStep = this.tick > 0 ? this.tick : 1;
    const y0 = this.yOf(price);
    const y1 = this.yOf(price + tickStep);
    return y0 !== null && y1 !== null ? y1 - y0 : null;
  }

  /**
   * Re-anchor an active order drag onto the current price scale whenever a bar update,
   * refresh, resize, or zoom changes where `currentPrice` sits in pixels, preventing a price
   * jump on the next pointer move without losing sub-tick precision during steady drags.
   */
  private reanchorOrderDrag(): boolean {
    const drag = this.orderDrag;
    if (!drag) return false;
    const nextLineY = this.yOf(drag.currentPrice);
    const nextSpan = this.priceScaleSpan(drag.currentPrice);
    if (nextLineY === null) {
      if (drag.startLineY === null && drag.lastLineY === null && drag.lastScaleSpan === null) {
        return false;
      }
      drag.startLineY = null;
      drag.startPointerY = drag.lastPointerY;
      drag.lastLineY = null;
      drag.lastScaleSpan = null;
      return true;
    }
    const movedLine = drag.lastLineY === null || Math.abs(nextLineY - drag.lastLineY) > 1e-6;
    const zoomedScale =
      (drag.lastScaleSpan === null) !== (nextSpan === null) ||
      (drag.lastScaleSpan !== null &&
        nextSpan !== null &&
        Math.abs(nextSpan - drag.lastScaleSpan) > 1e-6);
    if (!movedLine && !zoomedScale) return false;
    drag.startLineY = nextLineY;
    drag.startPointerY = drag.lastPointerY;
    drag.lastLineY = nextLineY;
    drag.lastScaleSpan = nextSpan;
    return true;
  }

  private syncOrderDragScale(): void {
    if (this.reanchorOrderDrag()) this.syncOrderOverlayInPlace();
  }

  private hasNewerPendingSubmit(orderId: number, submitSeq: number): boolean {
    const pending = this.orderPendingSubmits.get(orderId);
    if (!pending) return false;
    for (const seq of pending) {
      if (seq > submitSeq) return true;
    }
    return false;
  }

  private finishOrderSubmit(orderId: number, submitSeq: number): void {
    const pending = this.orderPendingSubmits.get(orderId);
    if (!pending) return;
    pending.delete(submitSeq);
    if (pending.size === 0) this.orderPendingSubmits.delete(orderId);
  }

  private syncOrderOverlayInPlace(): void {
    for (const node of Array.from(
      this.overlay.querySelectorAll(
        'g.bracket-marker[data-order-id], rect.order-handle[data-order-id], path.bracket-marker-link[data-link-order-id], circle.bracket-marker-dot[data-dot-order-id]',
      ),
    )) {
      const raw =
        node.getAttribute('data-order-id') ??
        node.getAttribute('data-link-order-id') ??
        node.getAttribute('data-dot-order-id');
      const id = raw === null ? NaN : Number(raw);
      if (!this.orderLineById.has(id)) node.remove();
    }
    this.syncBracketMarkersInPlace();
    for (const spec of this.orderLineSpecs) {
      if (spec.orderId === undefined) continue;
      if (spec.role === 'stop-loss' || spec.role === 'take-profit') continue;
      const handle = this.overlay.querySelector<SVGRectElement>(
        `rect.order-handle[data-order-id="${spec.orderId}"]`,
      );
      if (!handle) continue;
      const y = this.yOf(spec.price);
      if (y !== null) {
        const height = Number(handle.getAttribute('height') ?? 10);
        handle.setAttribute('y', String(y - height / 2));
      }
    }
  }

  private arrowHead(x: number, y: number, angle: number, color: string): SVGPathElement {
    return svg('path', {
      d: arrowHeadPath(x, y, angle),
      stroke: color,
      'stroke-width': 1,
      fill: color,
    });
  }

  private readonly clipId = `clip-${Math.random().toString(36).slice(2)}`;

  private startDrag(ev: PointerEvent, d: Drawing, part: DragPart): void {
    ev.stopPropagation();
    this.selected = d.id;
    this.syncStyleBar();
    const rect = this.overlay.getBoundingClientRect();
    const t0 = this.timeAt(ev.clientX - rect.left) ?? 0;
    const p0 = this.priceAt(ev.clientY - rect.top) ?? 0;
    this.drag = { id: d.id, part, start: d, t0, p0 };
    // Cover the chart while dragging so it never sees the moves (no panning, no stuck state).
    this.overlay.classList.add('dragging');
    let moved = false;
    let settled = false;
    const capTarget = ev.currentTarget instanceof Element ? ev.currentTarget : this.overlay;
    const detach = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      capTarget.removeEventListener('lostpointercapture', up);
    };
    const move = (e: PointerEvent) => {
      const t = this.timeAt(e.clientX - rect.left);
      const p = this.priceAt(e.clientY - rect.top, e.clientX - rect.left);
      if (t === null || p === null || !this.drag) return;
      moved = true;
      const next = this.dragged(
        this.drag.start,
        this.drag.part,
        t,
        p,
        t - this.drag.t0,
        p - this.drag.p0,
      );
      this.drawings = this.drawings.map((x) => (x.id === next.id ? next : x));
      this.overlaySig = '';
      this.renderOverlay();
    };
    const up = () => {
      if (settled) return;
      settled = true;
      detach();
      this.overlay.classList.remove('dragging');
      const done = this.drawings.find((x) => x.id === this.drag?.id);
      this.drag = null;
      this.overlaySig = '';
      this.renderOverlay();
      if (moved && done) {
        this.renderPriceLines();
        this.editHandler?.(done);
      }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    capTarget.addEventListener('lostpointercapture', up);
    try {
      capTarget.setPointerCapture(ev.pointerId);
    } catch {
      /* capture is best-effort; pointercancel still clears the drag */
    }
    this.overlaySig = '';
    this.renderOverlay();
  }

  private startOrderDrag(ev: PointerEvent, orderId: number): void {
    ev.stopPropagation();
    ev.preventDefault();
    if (this.orderDrag) {
      const prev = this.orderDrag;
      prev.abort();
      const revertPrice = this.orderServerPrice.get(prev.orderId) ?? prev.serverPrice;
      prev.priceLine.applyOptions({ price: revertPrice });
      prev.spec.price = revertPrice;
      this.syncOrderOverlayInPlace();
    }
    const priceLine = this.orderLineById.get(orderId);
    const handler = this.orderDragHandler;
    if (!priceLine || !handler) return;
    const spec = this.orderLineSpecs.find((l) => l.orderId === orderId);
    if (!spec) return;
    const startPrice = spec.price;
    const serverPrice = this.orderServerPrice.get(orderId) ?? startPrice;
    const startRect = this.overlay.getBoundingClientRect();
    const startPointerY = ev.clientY - startRect.top;
    const startLineY = this.yOf(startPrice);
    const startScaleSpan = this.priceScaleSpan(startPrice);
    const handle = this.overlay.querySelector(
      `rect[data-order-id="${orderId}"]`,
    ) as SVGRectElement | null;
    this.overlay.classList.add('dragging');
    let settled = false;
    const capTarget = ev.currentTarget instanceof Element ? ev.currentTarget : handle;
    const detach = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      capTarget?.removeEventListener('lostpointercapture', cancel);
    };
    const abort = () => {
      if (settled) return;
      settled = true;
      detach();
      try {
        if (capTarget?.hasPointerCapture?.(ev.pointerId))
          capTarget.releasePointerCapture(ev.pointerId);
      } catch {
        /* capture release is best-effort */
      }
      this.overlay.classList.remove('dragging');
      if (this.orderDrag?.abort === abort) this.orderDrag = null;
    };
    this.orderDrag = {
      orderId,
      startPrice,
      serverPrice,
      currentPrice: startPrice,
      moved: false,
      startPointerY,
      lastPointerY: startPointerY,
      startLineY,
      lastLineY: startLineY,
      lastScaleSpan: startScaleSpan,
      spec,
      priceLine,
      handle,
      abort,
    };
    const move = (e: PointerEvent) => {
      const drag = this.orderDrag;
      if (!drag || drag.abort !== abort) return;
      // Re-anchor if the price scale shifted or zoomed since the last move (e.g. live bar auto-scale).
      this.reanchorOrderDrag();
      const rect = this.overlay.getBoundingClientRect();
      const pointerY = e.clientY - rect.top;
      const targetY = orderDragLineY(pointerY, drag.startPointerY, drag.startLineY);
      const p = this.priceAt(targetY);
      if (p === null) return;
      drag.lastPointerY = pointerY;
      if (p !== drag.startPrice) drag.moved = true;
      drag.currentPrice = p;
      drag.lastLineY = this.yOf(p);
      drag.lastScaleSpan = this.priceScaleSpan(p);
      drag.spec.price = p;
      drag.priceLine.applyOptions({ price: p });
      if (drag.spec.role === 'stop-loss' || drag.spec.role === 'take-profit') {
        this.syncBracketMarkersInPlace();
      } else if (drag.handle) {
        const y = this.yOf(p);
        if (y !== null) {
          const height = Number(drag.handle.getAttribute('height') ?? 10);
          drag.handle.setAttribute('y', String(y - height / 2));
        }
      }
    };
    const cancel = () => {
      if (settled) return;
      settled = true;
      detach();
      this.overlay.classList.remove('dragging');
      const drag = this.orderDrag;
      if (drag && drag.abort === abort) {
        this.orderDrag = null;
        const revertPrice = this.orderServerPrice.get(drag.orderId) ?? drag.serverPrice;
        drag.priceLine.applyOptions({ price: revertPrice });
        drag.spec.price = revertPrice;
      }
      this.overlaySig = '';
      this.renderOverlay();
    };
    const up = async () => {
      if (settled) return;
      settled = true;
      detach();
      this.overlay.classList.remove('dragging');
      const drag = this.orderDrag;
      if (!drag || drag.abort !== abort) return;
      this.orderDrag = null;
      const authoritativeServerPrice = this.orderServerPrice.get(drag.orderId) ?? drag.serverPrice;
      if (!drag.moved || drag.currentPrice === authoritativeServerPrice) {
        drag.priceLine.applyOptions({ price: authoritativeServerPrice });
        drag.spec.price = authoritativeServerPrice;
        this.overlaySig = '';
        this.renderOverlay();
        return;
      }
      const seqAtSubmit = this.priceLinesSeq;
      const submitSeq = ++this.orderSubmitSeq;
      let pendingSet = this.orderPendingSubmits.get(drag.orderId);
      if (!pendingSet) {
        pendingSet = new Set<number>();
        this.orderPendingSubmits.set(drag.orderId, pendingSet);
      }
      pendingSet.add(submitSeq);
      const currentDrag = () => this.orderDrag;
      try {
        await handler(drag.orderId, drag.currentPrice);
        this.finishOrderSubmit(drag.orderId, submitSeq);
        if (
          this.priceLinesSeq === seqAtSubmit &&
          submitSeq > (this.orderAcceptedSubmit.get(drag.orderId) ?? 0)
        ) {
          this.orderAcceptedSubmit.set(drag.orderId, submitSeq);
          this.orderServerPrice.set(drag.orderId, drag.currentPrice);
          const active = currentDrag();
          if (active && active.orderId === drag.orderId) {
            active.serverPrice = drag.currentPrice;
          } else if (!this.hasNewerPendingSubmit(drag.orderId, submitSeq)) {
            drag.priceLine.applyOptions({ price: drag.currentPrice });
            drag.spec.price = drag.currentPrice;
          }
        }
      } catch {
        this.finishOrderSubmit(drag.orderId, submitSeq);
        // The caller shows the error. Roll back only if no newer setPriceLines replaced the lines
        // and no newer submission for this order is pending or already accepted.
        if (
          this.priceLinesSeq === seqAtSubmit &&
          !this.hasNewerPendingSubmit(drag.orderId, submitSeq) &&
          (this.orderAcceptedSubmit.get(drag.orderId) ?? 0) < submitSeq
        ) {
          const rollbackPrice = this.orderServerPrice.get(drag.orderId) ?? drag.serverPrice;
          const active = currentDrag();
          if (active && active.orderId === drag.orderId) {
            active.serverPrice = rollbackPrice;
            if (!active.moved) {
              // The user regrabbed this order at the rejected optimistic price without moving it:
              // restore line, spec, and drag anchor immediately to the true server price.
              active.startPrice = rollbackPrice;
              active.currentPrice = rollbackPrice;
              active.spec.price = rollbackPrice;
              active.priceLine.applyOptions({ price: rollbackPrice });
              const nextLineY = this.yOf(rollbackPrice);
              active.startLineY = nextLineY;
              active.startPointerY = active.lastPointerY;
              active.lastLineY = nextLineY;
              active.lastScaleSpan = this.priceScaleSpan(rollbackPrice);
            }
          } else {
            drag.priceLine.applyOptions({ price: rollbackPrice });
            drag.spec.price = rollbackPrice;
          }
        }
      }
      if (this.priceLinesSeq === seqAtSubmit) {
        if (currentDrag()) {
          this.syncOrderOverlayInPlace();
        } else {
          this.overlaySig = '';
          this.renderOverlay();
        }
      }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    capTarget?.addEventListener('lostpointercapture', cancel);
    try {
      capTarget?.setPointerCapture(ev.pointerId);
    } catch {
      /* capture is best-effort; pointercancel still clears the drag */
    }
  }

  private dragged(
    d: Drawing,
    part: DragPart,
    t: number,
    p: number,
    dt: number,
    dp: number,
  ): Drawing {
    const shiftP = (v: number) => Number((v + dp).toFixed(10));
    if (d.kind === 'hline') return { ...d, price: p };
    if (d.kind === 'text') return { ...d, t: d.t + dt, price: shiftP(d.price) };
    if (d.kind === 'freehand') {
      return {
        ...d,
        points: d.points.map((pt) => ({ t: pt.t + dt, p: shiftP(pt.p) })),
      };
    }
    if (d.kind === 'arrow') {
      if (part === 'p1') return { ...d, t1: t, p1: p };
      if (part === 'p2') return { ...d, t2: t, p2: p };
      return {
        ...d,
        t1: d.t1 + dt,
        t2: d.t2 + dt,
        p1: shiftP(d.p1),
        p2: shiftP(d.p2),
      };
    }
    if (d.kind === 'channel' && part === 'w') {
      // Offset follows the pointer: price under the cursor minus the base line at that time.
      const span = d.t2 - d.t1 || 1;
      const base = d.p1 + ((d.p2 - d.p1) * (t - d.t1)) / span;
      return { ...d, w: Number((p - base).toFixed(10)) };
    }
    if (
      d.kind === 'tline' ||
      d.kind === 'rect' ||
      d.kind === 'ray' ||
      d.kind === 'vline' ||
      d.kind === 'fib' ||
      d.kind === 'measure' ||
      d.kind === 'channel'
    ) {
      if (part === 'p1' && d.kind === 'vline') return { ...d, t1: t, t2: t };
      if (part === 'p1') return { ...d, t1: t, p1: p };
      if (part === 'p2') return { ...d, t2: t, p2: p };
      return { ...d, t1: d.t1 + dt, t2: d.t2 + dt, p1: shiftP(d.p1), p2: shiftP(d.p2) };
    }
    let n = d;
    if (part === 'body' || part === 'entry')
      n = {
        ...d,
        t1: d.t1 + dt,
        t2: d.t2 + dt,
        entry: shiftP(d.entry),
        stop: shiftP(d.stop),
        target: shiftP(d.target),
      };
    else if (part === 'stop') n = { ...d, stop: p };
    else if (part === 'target') n = { ...d, target: p };
    else if (part === 't2') n = { ...d, t2: Math.max(t, d.t1 + this.barSeconds) };
    return clampPosition(n, this.tick);
  }

  /** Right-click or a still long-press. Plot, price axis, time axis, drawings and orders. */
  onBarContext(handler: (c: ChartContextHit) => void): void {
    const emit = (clientX: number, clientY: number, target: Element | null) => {
      if (this.freehandMode) return;
      const rect = this.container.getBoundingClientRect();
      const x = clientX - rect.left;
      const y = clientY - rect.top;
      if (x < 0 || y < 0 || x > rect.width || y > rect.height) return;
      const plotW = rect.width - this.chart.priceScale('right').width();
      const timeH = Math.max(18, this.chart.timeScale().height() || 26);
      const time = x <= plotW ? this.timeAt(x) : this.timeAt(Math.max(0, plotW - 4));
      const raw = this.candles.coordinateToPrice(y);
      const price = raw === null ? null : Number(raw);
      const base = { time, price, clientX, clientY };
      const drawingEl = target?.closest?.('[data-drawing]');
      const drawingId = drawingEl?.getAttribute('data-drawing');
      if (drawingId) {
        handler({ ...base, zone: 'drawing', drawingId });
        return;
      }
      const orderEl = target?.closest?.('[data-order-id]');
      if (orderEl && orderEl.closest('.bracket-marker, .order-handle, .order-handles')) {
        const id = Number(orderEl.getAttribute('data-order-id'));
        if (Number.isInteger(id)) {
          const spec = this.orderLineSpecs.find((s) => s.orderId === id);
          handler({
            ...base,
            zone: 'order',
            orderId: id,
            ...(spec?.role ? { orderRole: spec.role } : {}),
            price: spec?.price ?? price,
          });
          return;
        }
      }
      if (y > rect.height - timeH) {
        handler({ ...base, zone: 'time' });
        return;
      }
      if (x > plotW) {
        handler({ ...base, zone: 'price' });
        return;
      }
      const lineHit = this.lineAt(y);
      if (lineHit?.orderId !== undefined) {
        handler({
          ...base,
          zone: 'order',
          orderId: lineHit.orderId,
          ...(lineHit.role ? { orderRole: lineHit.role } : {}),
          price: lineHit.price,
        });
        return;
      }
      if (lineHit?.role === 'position') {
        handler({ ...base, zone: 'position', price: lineHit.price });
        return;
      }
      const drawn = this.drawingAt(x, y);
      if (drawn) {
        handler({ ...base, zone: 'drawing', drawingId: drawn });
        return;
      }
      handler({ ...base, zone: 'plot' });
    };
    this.container.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const target = e.target as Element | null;
      if (
        target?.closest?.(
          '.drawing-palette, .drawing-style-bar, .ctx-menu, .quick-trade, .bar-menu',
        )
      )
        return;
      emit(e.clientX, e.clientY, target);
    });
    this.container.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const target = e.target as Element | null;
      if (
        target?.closest?.(
          '.bracket-marker, .order-handle, .handle, .del, .drawing-palette, .drawing-style-bar, .quick-trade, .ctx-menu',
        )
      )
        return;
      this.barHoldStart = { x: e.clientX, y: e.clientY, target };
      if (this.barContextTimer) clearTimeout(this.barContextTimer);
      this.barContextTimer = setTimeout(() => {
        this.barContextTimer = undefined;
        const held = this.barHoldStart;
        this.barHoldStart = null;
        if (!held) return;
        this.swallowClick = true;
        emit(held.x, held.y, held.target);
      }, 550);
    });
    this.container.addEventListener('pointermove', (e) => {
      const start = this.barHoldStart;
      if (!start || !this.barContextTimer) return;
      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 8) this.clearBarContextHold();
    });
    this.container.addEventListener('pointerup', () => this.clearBarContextHold());
    this.container.addEventListener('pointercancel', () => this.clearBarContextHold());
  }

  private clearBarContextHold(): void {
    if (this.barContextTimer) clearTimeout(this.barContextTimer);
    this.barContextTimer = undefined;
    this.barHoldStart = null;
  }

  private lineAt(y: number): PriceLineSpec | null {
    let best: { spec: PriceLineSpec; dist: number } | null = null;
    for (const spec of this.orderLineSpecs) {
      if (spec.role === 'bid' || spec.role === 'ask' || spec.role === 'ghost') continue;
      const ly = this.yOf(spec.price);
      if (ly === null) continue;
      const dist = Math.abs(ly - y);
      if (dist > 7) continue;
      if (!best || dist < best.dist) best = { spec, dist };
    }
    return best?.spec ?? null;
  }

  private drawingAt(x: number, y: number): string | null {
    const distSeg = (x1: number, y1: number, x2: number, y2: number) => {
      const dx = x2 - x1;
      const dy = y2 - y1;
      const len2 = dx * dx + dy * dy || 1;
      const t = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / len2));
      return Math.hypot(x - (x1 + t * dx), y - (y1 + t * dy));
    };
    for (const d of [...this.drawings].reverse()) {
      if (d.kind === 'hline') {
        const yy = this.yOf(d.price);
        if (yy !== null && Math.abs(y - yy) < 6) return d.id;
      } else if (d.kind === 'text') {
        const xx = this.xOf(d.t);
        const yy = this.yOf(d.price);
        if (xx !== null && yy !== null && Math.hypot(x - xx, y - yy) < 16) return d.id;
      } else if (d.kind === 'freehand') {
        for (let i = 1; i < d.points.length; i++) {
          const a = d.points[i - 1]!;
          const b = d.points[i]!;
          const x1 = this.xOf(a.t);
          const y1 = this.yOf(a.p);
          const x2 = this.xOf(b.t);
          const y2 = this.yOf(b.p);
          if (
            x1 !== null &&
            y1 !== null &&
            x2 !== null &&
            y2 !== null &&
            distSeg(x1, y1, x2, y2) < 8
          )
            return d.id;
        }
      } else if (d.kind === 'position') {
        const x1 = this.xOf(d.t1);
        const x2 = this.xOf(d.t2);
        const ys = [this.yOf(d.entry), this.yOf(d.stop), this.yOf(d.target)].filter(
          (v): v is number => v !== null,
        );
        if (x1 !== null && x2 !== null && ys.length) {
          const left = Math.min(x1, x2);
          const right = Math.max(x1, x2);
          const top = Math.min(...ys);
          const bot = Math.max(...ys);
          if (x >= left - 6 && x <= right + 6 && y >= top - 6 && y <= bot + 6) return d.id;
        }
      } else {
        const x1 = this.xOf(d.t1);
        const y1 = this.yOf(d.p1);
        const x2 = this.xOf(d.t2);
        const y2 = this.yOf(d.p2);
        if (x1 !== null && y1 !== null && x2 !== null && y2 !== null && distSeg(x1, y1, x2, y2) < 8)
          return d.id;
      }
    }
    return null;
  }

  /** Stroke attrs honouring per-drawing colour, width and dash. */
  private ink(
    d: Drawing,
    fallback: string,
    fallbackW: number,
  ): { stroke: string; 'stroke-width': number; 'stroke-dasharray'?: string } {
    const width = d.width === 1 || d.width === 2 || d.width === 3 ? d.width : fallbackW;
    return {
      stroke: d.color ?? fallback,
      'stroke-width': width,
      ...(d.dashed ? { 'stroke-dasharray': '5 4' } : {}),
    };
  }

  setCountdown(text: string | null): void {
    if (!text) {
      this.countdownEl.hidden = true;
      this.countdownEl.textContent = '';
      return;
    }
    this.countdownEl.hidden = false;
    this.countdownEl.textContent = text;
  }

  toggleAutoScale(): boolean {
    const scale = this.chart.priceScale('right');
    const next = !scale.options().autoScale;
    scale.setAutoScale(next);
    this.syncOrderDragScale();
    return next;
  }

  resetPriceScale(): void {
    this.chart.priceScale('right').applyOptions({
      autoScale: true,
      scaleMargins: { top: 0.08, bottom: 0.22 },
    });
    this.syncOrderDragScale();
  }

  resetTimeScale(): void {
    this.chart.timeScale().applyOptions({ rightOffset: 8, barSpacing: 6 });
    this.scrollToEnd();
    this.syncOrderDragScale();
  }

  private coarsePointer(): boolean {
    return window.matchMedia?.('(pointer: coarse), (max-width: 899px)').matches ?? false;
  }

  private bracketMarker(
    spec: PriceLineSpec,
    orderId: number,
    labelText: string,
    place: BracketMarkerPlacement,
    coarse: boolean,
  ): SVGGElement {
    const role = spec.role === 'take-profit' ? 'take-profit' : 'stop-loss';
    const g = svg('g', {
      class: 'bracket-marker',
      'data-testid': role === 'stop-loss' ? 'bracket-stop' : 'bracket-target',
      'data-role': role,
      'data-order-id': String(orderId),
    });
    g.setAttribute('role', 'slider');
    g.setAttribute('aria-orientation', 'vertical');
    g.setAttribute('aria-label', t(role === 'stop-loss' ? 'pr.dragStop' : 'pr.dragTarget'));
    const tip = svg('title', {});
    const distPart = labelText.split(' ')[1];
    tip.textContent = distPart ? `${spec.title} (${distPart})` : spec.title;
    g.append(tip);

    const hit = svg('rect', {
      x: place.x,
      y: place.top,
      width: place.width,
      height: place.height,
      rx: 5,
      fill: spec.color,
      class: 'bracket-marker-hit',
      'data-order-id': String(orderId),
    });
    const label = svg('text', {
      x: place.x + place.width / 2,
      y: place.centerY,
      'text-anchor': 'middle',
      'dominant-baseline': 'central',
      'font-size': coarse ? 13 : 12,
    });
    label.textContent = labelText;
    g.append(hit, label);
    g.addEventListener('pointerdown', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      this.startOrderDrag(ev, orderId);
    });
    return g;
  }

  onClick(handler: (c: ChartClick) => void): void {
    // Native clicks (not the library's click events, which merge quick clicks into a
    // double-click): every click counts, a click that was really a pan (moved > 4 px) does not.
    let down: { x: number; y: number; ignoreClick: boolean } | null = null;
    let freehandMoved = false;
    let stroke: number | null = null;
    // Capture phase: the chart library may stop these events from bubbling.
    this.container.addEventListener(
      'pointerdown',
      (e) => {
        const ignoreClick = Boolean(
          (e.target as Element | null)?.closest?.(
            '.handle, .del, .position-body, .drawing-style-bar, .bracket-marker, .order-handle',
          ),
        );
        down = { x: e.clientX, y: e.clientY, ignoreClick };
        if (!this.freehandMode) return;
        // The Draw palette lives inside the chart container: its buttons are not canvas.
        if ((e.target as Element).closest?.('.drawing-palette, .drawing-style-bar')) return;
        e.preventDefault();
        e.stopPropagation();
        // A stroke is one gesture: start fresh, and only this pointer may extend or end it.
        this.freehandPoints = [];
        stroke = e.pointerId;
        this.pushFreehandPoint(e.clientX, e.clientY);
        freehandMoved = false;
      },
      true,
    );
    this.container.addEventListener(
      'pointermove',
      (e) => {
        if (!this.freehandMode || stroke !== e.pointerId) return;
        e.preventDefault();
        freehandMoved = true;
        this.pushFreehandPoint(e.clientX, e.clientY);
      },
      true,
    );
    this.container.addEventListener(
      'pointerup',
      (e) => {
        // Ends only a stroke this recorder saw start (a gesture stopped earlier, e.g. the tap
        // that closed a panel, never reaches pointerdown here and so never draws).
        if (!this.freehandMode || stroke !== e.pointerId) return;
        stroke = null;
        e.preventDefault();
        e.stopPropagation();
        if (!freehandMoved) this.pushFreehandPoint(e.clientX, e.clientY);
        const pts = PriceChart.simplifyFreehand(this.freehandPoints);
        const cb = this.freehandHandler;
        this.stopFreehand();
        if (pts.length >= 2 && cb) cb(pts);
      },
      true,
    );
    this.container.addEventListener(
      'click',
      (e) => {
        if (this.swallowClick) {
          this.swallowClick = false;
          return;
        }
        if (this.freehandMode) return;
        if (!down || down.ignoreClick || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4)
          return;
        if (
          (e.target as Element).closest?.(
            '.handle, .del, .position-body, .drawing-style-bar, .bracket-marker, .order-handle',
          )
        )
          return;
        const rect = this.container.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;
        const plotW = rect.width - this.chart.priceScale('right').width();
        if (x > plotW) return;
        const price = getSettings().magnet ? this.priceAt(y, x) : this.candles.coordinateToPrice(y);
        const time = this.timeAt(x);
        handler({ time, price: price === null ? null : Number(price) });
      },
      true,
    );
  }

  applyTheme(): void {
    this.theme = readTheme();
    this.chart.applyOptions({
      layout: {
        background: { type: ColorType.Solid, color: this.theme.background },
        textColor: this.theme.text,
      },
      grid: { vertLines: { color: this.theme.grid }, horzLines: { color: this.theme.grid } },
      rightPriceScale: { borderColor: this.theme.border },
      timeScale: { borderColor: this.theme.border },
    });
    this.candles.applyOptions({
      upColor: this.theme.up,
      downColor: this.theme.down,
      wickUpColor: this.theme.up,
      wickDownColor: this.theme.down,
    });
    this.volume.applyOptions({ visible: getSettings().volume });
  }

  // ---------------------------------------------------------------- freehand
  startFreehand(onPoint: (point: { t: number; p: number }) => void, onDone: () => void): void {
    this.freehandMode = true;
    this.freehandPoints = [];
    this.freehandHandler = (pts) => {
      for (const p of pts) onPoint(p);
      onDone();
    };
    this.freehandDone = onDone;
    this.overlay.classList.add('drawing-freehand');
  }

  stopFreehand(): void {
    this.freehandMode = false;
    this.freehandPoints = [];
    this.freehandHandler = undefined;
    this.freehandDone = undefined;
    this.overlay.classList.remove('drawing-freehand');
  }

  private pushFreehandPoint(clientX: number, clientY: number): void {
    const rect = this.overlay.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    const t = this.timeAt(x);
    const p = this.priceAt(y);
    if (t === null || p === null) return;
    this.freehandPoints.push({ t, p });
  }

  private syncStyleBar(): void {
    const d = this.drawings.find((x) => x.id === this.selected);
    if (!d || d.kind !== 'text') {
      this.styleBar.hidden = true;
      this.styleBar.replaceChildren();
      return;
    }
    this.styleBar.hidden = false;
    const color = document.createElement('input');
    color.type = 'color';
    color.value = d.color ?? '#7cc4ff';
    color.title = t('pr.textColor');
    color.dataset.testid = 'text-color';
    color.addEventListener('input', () => {
      const next = { ...d, color: color.value };
      this.drawings = this.drawings.map((x) => (x.id === next.id ? next : x));
      this.overlaySig = '';
      this.renderOverlay();
      this.editHandler?.(next);
    });
    const size = document.createElement('input');
    size.type = 'number';
    size.min = '8';
    size.max = '48';
    size.step = '1';
    size.value = String(d.fontSize && d.fontSize > 0 ? d.fontSize : 13);
    size.title = t('pr.textSize');
    size.dataset.testid = 'text-size';
    size.addEventListener('change', () => {
      const v = Number(size.value);
      if (!Number.isFinite(v) || v < 8 || v > 48) return;
      const next = { ...d, fontSize: Math.round(v) };
      this.drawings = this.drawings.map((x) => (x.id === next.id ? next : x));
      this.overlaySig = '';
      this.renderOverlay();
      this.editHandler?.(next);
    });
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'small';
    edit.textContent = t('pr.textEdit');
    edit.dataset.testid = 'text-edit';
    edit.addEventListener('click', () => this.editTextContent(d));
    const label = document.createElement('span');
    label.className = 'muted small';
    label.textContent = t('pr.textStyle');
    this.styleBar.replaceChildren(label, color, size, edit);
  }

  private editTextContent(d: Extract<Drawing, { kind: 'text' }>): void {
    const nextText = prompt(t('pr.textPrompt'), d.text);
    if (nextText === null) return;
    const trimmed = nextText.trim();
    if (!trimmed) return;
    const next = { ...d, text: trimmed.slice(0, 200) };
    this.drawings = this.drawings.map((x) => (x.id === next.id ? next : x));
    this.overlaySig = '';
    this.renderOverlay();
    this.syncStyleBar();
    this.editHandler?.(next);
  }

  /** Simplify a freehand stroke with a basic distance threshold. */
  static simplifyFreehand(
    points: { t: number; p: number }[],
    threshold = 8,
  ): { t: number; p: number }[] {
    if (points.length < 3) return points;
    const out: { t: number; p: number }[] = [points[0]!];
    for (let i = 1; i < points.length - 1; i++) {
      const a = out[out.length - 1]!;
      const b = points[i]!;
      const dx = b.t - a.t;
      const dy = b.p - a.p;
      if (Math.hypot(dx, dy) >= threshold) out.push(b);
    }
    out.push(points[points.length - 1]!);
    return out;
  }

  // ---------------------------------------------------------------- indicators
  private indicatorLineData(
    values: readonly (number | null)[],
    bars: readonly Bar[],
  ): { time: UTCTimestamp; value: number | null }[] {
    return bars.map((b, i) => ({ time: this.ts(b.time), value: values[i] ?? null }));
  }

  private indicatorSeriesOptions(setting: IndicatorSetting, lineStyle?: LineStyle) {
    return {
      color: setting.color ?? '#888888',
      lineWidth: 2 as const,
      ...(lineStyle !== undefined ? { lineStyle } : {}),
      lastValueVisible: false,
      priceLineVisible: false,
    };
  }

  private overlayKeys(s: IndicatorSetting): string[] {
    if (
      s.kind === 'bollinger' ||
      s.kind === 'donchian' ||
      s.kind === 'keltner' ||
      s.kind === 'envelope' ||
      s.kind === 'stderr' ||
      s.kind === 'priceChannel'
    ) {
      return [`${s.id}:u`, `${s.id}:m`, `${s.id}:l`];
    }
    if (s.kind === 'orb') return [`${s.id}:h`, `${s.id}:l`];
    if (s.kind === 'ichimoku') {
      return [
        `${s.id}:tenkan`,
        `${s.id}:kijun`,
        `${s.id}:spanA`,
        `${s.id}:spanB`,
        `${s.id}:chikou`,
      ];
    }
    if (s.kind === 'vwapBands') {
      return [`${s.id}:vwap`, `${s.id}:u1`, `${s.id}:l1`, `${s.id}:u2`, `${s.id}:l2`];
    }
    return [s.id];
  }

  private paneKeys(s: IndicatorSetting): string[] {
    if (s.kind === 'macd') return [`${s.id}:macd`, `${s.id}:signal`, `${s.id}:hist`];
    if (s.kind === 'stochastic') return [`${s.id}:k`, `${s.id}:d`];
    if (s.kind === 'adx') return [`${s.id}:adx`, `${s.id}:pdi`, `${s.id}:mdi`];
    if (s.kind === 'aroon') return [`${s.id}:up`, `${s.id}:down`];
    if (s.kind === 'kdj') return [`${s.id}:k`, `${s.id}:d`, `${s.id}:j`];
    if (s.kind === 'elder') return [`${s.id}:bull`, `${s.id}:bear`];
    return [s.id];
  }

  private renderIndicators(): void {
    if (!this.indicatorConfig || !this.indicatorAgg) return;
    const bars = this.indicatorBars;
    if (bars.length === 0) return;

    const vol = this.indicatorConfig.overlays.find((s) => s.kind === 'volume');
    this.volume.applyOptions({ visible: vol ? vol.visible : true });

    const overlayWanted = new Set<string>();
    for (const s of this.indicatorConfig.overlays) {
      if (!s.visible || s.kind === 'volume') continue;
      for (const key of this.overlayKeys(s)) overlayWanted.add(key);
    }
    for (const [key, series] of [...this.overlaySeries]) {
      if (!overlayWanted.has(key)) {
        this.chart.removeSeries(series);
        this.overlaySeries.delete(key);
      }
    }

    for (const s of this.indicatorConfig.overlays) {
      if (!s.visible || s.kind === 'volume' || !isOverlayKind(s.kind)) continue;
      const source = s.source ?? 'close';
      switch (s.kind) {
        case 'sma':
          this.ensureOverlayLine(s.id, s).setData(
            this.indicatorLineData(sma(bars, s.period ?? 20, source), bars),
          );
          break;
        case 'ema':
          this.ensureOverlayLine(s.id, s).setData(
            this.indicatorLineData(ema(bars, s.period ?? 21, source), bars),
          );
          break;
        case 'bollinger': {
          const r = bollinger(bars, s.period ?? 20, s.stdDev ?? 2, source);
          this.ensureOverlayLine(`${s.id}:u`, s).setData(this.indicatorLineData(r.upper, bars));
          this.ensureOverlayLine(`${s.id}:m`, s).setData(this.indicatorLineData(r.middle, bars));
          this.ensureOverlayLine(`${s.id}:l`, s).setData(this.indicatorLineData(r.lower, bars));
          break;
        }
        case 'vwap': {
          const r = vwap(bars, this.indicatorAgg);
          this.ensureOverlayLine(s.id, s).setData(
            r.map((p) => ({ time: this.ts(p.time), value: p.value })),
          );
          break;
        }
        case 'orb': {
          const r = orbLevels(bars, s.minutes ?? 30, this.indicatorAgg);
          this.ensureOverlayLine(`${s.id}:h`, s).setData(this.indicatorLineData(r.high, bars));
          this.ensureOverlayLine(`${s.id}:l`, s).setData(this.indicatorLineData(r.low, bars));
          break;
        }
        case 'donchian': {
          const r = donchian(bars, s.period ?? 20);
          this.ensureOverlayLine(`${s.id}:u`, s).setData(this.indicatorLineData(r.upper, bars));
          this.ensureOverlayLine(`${s.id}:m`, s).setData(this.indicatorLineData(r.middle, bars));
          this.ensureOverlayLine(`${s.id}:l`, s).setData(this.indicatorLineData(r.lower, bars));
          break;
        }
        case 'keltner': {
          const r = keltner(bars, s.period ?? 20, s.fast ?? 10, s.multiplier ?? 2, source);
          this.paintBands(s, r, bars);
          break;
        }
        case 'envelope': {
          const r = envelope(bars, s.period ?? 20, s.percent ?? 10, source);
          this.paintBands(s, r, bars);
          break;
        }
        case 'stderr': {
          const r = standardErrorBands(bars, s.period ?? 20, s.multiplier ?? 2, source);
          this.paintBands(s, r, bars);
          break;
        }
        case 'priceChannel': {
          const r = priceChannel(bars, s.period ?? 20);
          this.paintBands(s, r, bars);
          break;
        }
        case 'ichimoku': {
          const kijun = s.slow ?? 26;
          const r = ichimoku(bars, s.fast ?? 9, kijun, s.signal ?? 52, kijun);
          this.ensureOverlayLine(`${s.id}:tenkan`, s).setData(
            this.indicatorLineData(r.tenkan, bars),
          );
          this.ensureOverlayLine(`${s.id}:kijun`, s).setData(this.indicatorLineData(r.kijun, bars));
          this.ensureOverlayLine(`${s.id}:spanA`, s).setData(
            this.indicatorLineData(r.senkouA, bars),
          );
          this.ensureOverlayLine(`${s.id}:spanB`, s).setData(
            this.indicatorLineData(r.senkouB, bars),
          );
          this.ensureOverlayLine(`${s.id}:chikou`, s).setData(
            this.indicatorLineData(r.chikou, bars),
          );
          break;
        }
        case 'supertrend': {
          const r = supertrend(bars, s.period ?? 10, s.multiplier ?? 3);
          this.ensureOverlayLine(s.id, s).setData(this.indicatorLineData(r.line, bars));
          break;
        }
        case 'sar':
          this.ensureOverlayLine(s.id, s, LineStyle.Dotted).setData(
            this.indicatorLineData(parabolicSar(bars, s.step ?? 0.02, s.maxStep ?? 0.2), bars),
          );
          break;
        case 'zigzag':
          this.ensureOverlayLine(s.id, s).setData(
            this.indicatorLineData(zigzag(bars, s.percent ?? 5), bars),
          );
          break;
        case 'dema':
          this.ensureOverlayLine(s.id, s).setData(
            this.indicatorLineData(dema(bars, s.period ?? 20, source), bars),
          );
          break;
        case 'tema':
          this.ensureOverlayLine(s.id, s).setData(
            this.indicatorLineData(tema(bars, s.period ?? 20, source), bars),
          );
          break;
        case 'wma':
          this.ensureOverlayLine(s.id, s).setData(
            this.indicatorLineData(wma(bars, s.period ?? 20, source), bars),
          );
          break;
        case 'hull':
          this.ensureOverlayLine(s.id, s).setData(
            this.indicatorLineData(hull(bars, s.period ?? 16, source), bars),
          );
          break;
        case 'vwma':
          this.ensureOverlayLine(s.id, s).setData(
            this.indicatorLineData(vwma(bars, s.period ?? 20, source), bars),
          );
          break;
        case 'vwapBands': {
          const r = vwapBands(bars, this.indicatorAgg);
          this.ensureOverlayLine(`${s.id}:vwap`, s).setData(this.indicatorLineData(r.vwap, bars));
          this.ensureOverlayLine(`${s.id}:u1`, s).setData(this.indicatorLineData(r.upper1, bars));
          this.ensureOverlayLine(`${s.id}:l1`, s).setData(this.indicatorLineData(r.lower1, bars));
          this.ensureOverlayLine(`${s.id}:u2`, s).setData(this.indicatorLineData(r.upper2, bars));
          this.ensureOverlayLine(`${s.id}:l2`, s).setData(this.indicatorLineData(r.lower2, bars));
          break;
        }
        default: {
          const leftover: never = s.kind;
          void leftover;
          break;
        }
      }
    }

    const paneWanted = new Set<string>();
    for (const s of this.indicatorConfig.panes) {
      if (!s.visible) continue;
      for (const key of this.paneKeys(s)) paneWanted.add(key);
    }
    const hasPane = paneWanted.size > 0;
    if (!hasPane && this.indicatorPane) {
      this.chart.removePane(1);
      this.indicatorPane = undefined;
      this.paneIndicatorSeries.clear();
    } else if (hasPane && !this.indicatorPane) {
      this.indicatorPane = this.chart.addPane();
      this.indicatorPane.setHeight(120);
    }
    for (const [key, series] of [...this.paneIndicatorSeries]) {
      if (!paneWanted.has(key)) {
        this.chart.removeSeries(series);
        this.paneIndicatorSeries.delete(key);
      }
    }

    for (const s of this.indicatorConfig.panes) {
      if (!s.visible || isOverlayKind(s.kind)) continue;
      const source = s.source ?? 'close';
      switch (s.kind) {
        case 'rsi':
          this.ensurePaneLine(s.id, s, 1).setData(
            this.indicatorLineData(rsi(bars, s.period ?? 14, source), bars),
          );
          break;
        case 'atr':
          this.ensurePaneLine(s.id, s, 1).setData(
            this.indicatorLineData(atr(bars, s.period ?? 14), bars),
          );
          break;
        case 'macd': {
          const r = macd(bars, s.fast ?? 12, s.slow ?? 26, s.signal ?? 9, source);
          this.ensurePaneLine(`${s.id}:macd`, s, 1).setData(this.indicatorLineData(r.macd, bars));
          this.ensurePaneLine(`${s.id}:signal`, s, 1).setData(
            this.indicatorLineData(r.signal, bars),
          );
          this.ensurePaneHistogram(`${s.id}:hist`, s, 1).setData(
            this.indicatorLineData(r.histogram, bars),
          );
          break;
        }
        case 'stochastic': {
          const r = stochastic(bars, s.period ?? 14, s.signal ?? 3, s.fast ?? 3);
          this.ensurePaneLine(`${s.id}:k`, s, 1).setData(this.indicatorLineData(r.k, bars));
          this.ensurePaneLine(`${s.id}:d`, s, 1).setData(this.indicatorLineData(r.d, bars));
          break;
        }
        case 'adx': {
          const r = adx(bars, s.period ?? 14);
          this.ensurePaneLine(`${s.id}:adx`, s, 1).setData(this.indicatorLineData(r.adx, bars));
          this.ensurePaneLine(`${s.id}:pdi`, s, 1).setData(this.indicatorLineData(r.plusDi, bars));
          this.ensurePaneLine(`${s.id}:mdi`, s, 1).setData(this.indicatorLineData(r.minusDi, bars));
          break;
        }
        case 'cci':
          this.ensurePaneLine(s.id, s, 1).setData(
            this.indicatorLineData(cci(bars, s.period ?? 20, source), bars),
          );
          break;
        case 'obv':
          this.ensurePaneLine(s.id, s, 1).setData(this.indicatorLineData(obv(bars), bars));
          break;
        case 'cmf':
          this.ensurePaneLine(s.id, s, 1).setData(
            this.indicatorLineData(cmf(bars, s.period ?? 20), bars),
          );
          break;
        case 'williams':
          this.ensurePaneLine(s.id, s, 1).setData(
            this.indicatorLineData(williamsR(bars, s.period ?? 14), bars),
          );
          break;
        case 'ao':
          this.ensurePaneHistogram(`${s.id}`, s, 1).setData(
            this.indicatorLineData(awesomeOscillator(bars, s.fast ?? 5, s.slow ?? 34), bars),
          );
          break;
        case 'momentum':
          this.ensurePaneLine(s.id, s, 1).setData(
            this.indicatorLineData(momentum(bars, s.period ?? 10, source), bars),
          );
          break;
        case 'roc':
          this.ensurePaneLine(s.id, s, 1).setData(
            this.indicatorLineData(roc(bars, s.period ?? 10, source), bars),
          );
          break;
        case 'aroon': {
          const r = aroon(bars, s.period ?? 25);
          this.ensurePaneLine(`${s.id}:up`, s, 1).setData(this.indicatorLineData(r.up, bars));
          this.ensurePaneLine(`${s.id}:down`, s, 1).setData(this.indicatorLineData(r.down, bars));
          break;
        }
        case 'bop':
          this.ensurePaneLine(s.id, s, 1).setData(
            this.indicatorLineData(balanceOfPower(bars, s.period ?? 14), bars),
          );
          break;
        case 'kdj': {
          const r = kdj(bars, s.period ?? 9);
          this.ensurePaneLine(`${s.id}:k`, s, 1).setData(this.indicatorLineData(r.k, bars));
          this.ensurePaneLine(`${s.id}:d`, s, 1).setData(this.indicatorLineData(r.d, bars));
          this.ensurePaneLine(`${s.id}:j`, s, 1).setData(this.indicatorLineData(r.j, bars));
          break;
        }
        case 'elder': {
          const r = elderRay(bars, s.period ?? 13, source);
          this.ensurePaneLine(`${s.id}:bull`, s, 1).setData(this.indicatorLineData(r.bull, bars));
          this.ensurePaneLine(`${s.id}:bear`, s, 1).setData(this.indicatorLineData(r.bear, bars));
          break;
        }
        default: {
          const leftover: never = s.kind;
          void leftover;
          break;
        }
      }
    }
  }

  private ensureOverlayLine(
    key: string,
    setting: IndicatorSetting,
    lineStyle?: LineStyle,
  ): ISeriesApi<'Line'> {
    let s = this.overlaySeries.get(key);
    const opts = this.indicatorSeriesOptions(setting, lineStyle);
    if (!s) {
      s = this.chart.addSeries(LineSeries, opts);
      this.overlaySeries.set(key, s);
    } else {
      s.applyOptions(opts);
    }
    return s;
  }

  private paintBands(
    setting: IndicatorSetting,
    r: {
      upper: readonly (number | null)[];
      middle: readonly (number | null)[];
      lower: readonly (number | null)[];
    },
    bars: readonly Bar[],
  ): void {
    this.ensureOverlayLine(`${setting.id}:u`, setting).setData(
      this.indicatorLineData(r.upper, bars),
    );
    this.ensureOverlayLine(`${setting.id}:m`, setting).setData(
      this.indicatorLineData(r.middle, bars),
    );
    this.ensureOverlayLine(`${setting.id}:l`, setting).setData(
      this.indicatorLineData(r.lower, bars),
    );
  }

  private ensurePaneLine(key: string, setting: IndicatorSetting, pane: number): ISeriesApi<'Line'> {
    let s = this.paneIndicatorSeries.get(key);
    if (!s) {
      s = this.chart.addSeries(LineSeries, this.indicatorSeriesOptions(setting), pane);
      this.paneIndicatorSeries.set(key, s);
    } else {
      s.applyOptions(this.indicatorSeriesOptions(setting));
    }
    return s as ISeriesApi<'Line'>;
  }

  private ensurePaneHistogram(
    key: string,
    setting: IndicatorSetting,
    pane: number,
  ): ISeriesApi<'Histogram'> {
    const opts = {
      color: setting.color ?? '#888888',
      priceScaleId: 'hist',
      priceFormat: { type: 'price' as const, precision: 4, minMove: 0.0001 },
      lastValueVisible: false,
      priceLineVisible: false,
    };
    let s = this.paneIndicatorSeries.get(key);
    if (!s) {
      s = this.chart.addSeries(HistogramSeries, opts, pane);
      this.chart.priceScale('hist', pane).applyOptions({ scaleMargins: { top: 0.1, bottom: 0.1 } });
      this.paneIndicatorSeries.set(key, s);
    } else {
      s.applyOptions({ color: opts.color });
    }
    return s as ISeriesApi<'Histogram'>;
  }

  /** Focus already-loaded history. Times use the same snapped buckets as fill markers. */
  focusInterval(start: number, end: number): boolean {
    const range = tradeWindow(
      this.candles.data().map((bar) => Number(bar.time)),
      Number(this.ts(start)),
      Number(this.ts(end)),
    );
    if (!range) return false;
    this.chart.timeScale().setVisibleLogicalRange(range);
    this.syncOrderDragScale();
    return true;
  }

  scrollToEnd(): void {
    this.chart.timeScale().scrollToRealTime();
    this.syncOrderDragScale();
  }

  fit(): void {
    this.chart.timeScale().fitContent();
    this.syncOrderDragScale();
  }

  showRecent(bars: number): void {
    const n = this.candles.data().length;
    if (n === 0) return;
    this.chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, n - bars), to: n + 5 });
    this.syncOrderDragScale();
  }

  destroy(): void {
    this.priceLinesSeq += 1;
    this.orderPendingSubmits.clear();
    this.orderAcceptedSubmit.clear();
    this.orderDrag?.abort();
    this.clearBarContextHold();
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.overlay.remove();
    this.chart.remove();
  }
}
