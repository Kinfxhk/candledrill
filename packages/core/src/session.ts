// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Practice session engine. A session is a pure state machine over a bar series:
// (bars, settings, state, action) -> new state. The engine only ever reads
// bars[0..cursor] plus the single bar being revealed by a step, so its result can never
// depend on data the user has not seen yet.

import type { Bar } from './types.js';
import { BarAggregator, bucketStart } from './aggregate.js';
import { initialCursor, stepsUntil } from './replay.js';
import {
  cancelAllWorking,
  cancelOrder,
  emptyTrading,
  flattenAll,
  modifyOrder,
  money,
  OrderError,
  placeOrder,
  processBar,
  forceClose,
  type CostModel,
  type OrderChange,
  type OrderRequest,
  type TradingState,
  unrealizedPnl,
} from './orders.js';
import { computeStats, type SessionStats } from './stats.js';

export type TrailingDrawdownMode = 'close' | 'eod' | 'intraday' | 'static';
export type DailyLossBasis = 'close' | 'intraday';

export const TRAILING_DRAWDOWN_MODES: readonly TrailingDrawdownMode[] = [
  'close',
  'eod',
  'intraday',
  'static',
] as const;

export interface SessionSettings {
  readonly symbol: string;
  readonly tickSize: number;
  /** Currency value of a 1.0 price move for one contract. */
  readonly pointValue: number;
  /** Commission per contract per side. */
  readonly commissionPerContract: number;
  /** Adverse slippage in ticks applied to market and stop fills. */
  readonly slippageTicks: number;
  readonly startingBalance: number;
  /** Practice rules (null = off). Currency amounts. */
  readonly dailyLossLimit: number | null;
  /** How daily loss limit is evaluated: 'close' (default) or 'intraday' (adverse H/L). */
  readonly dailyLossBasis?: DailyLossBasis;
  readonly trailingDrawdown: number | null;
  /**
   * How trailing drawdown (or a static max loss) is measured.
   * - close: peak updates on each bar close (legacy).
   * - eod: peak updates only at the trading-day boundary.
   * - intraday: peak uses favourable H/L; breach uses adverse H/L.
   * - static: floor = startingBalance − trailingDrawdown (no trailing).
   */
  readonly trailingDrawdownMode: TrailingDrawdownMode;
  readonly profitTarget: number | null;
  /** Exchange-local clock used for daily bars and the trading-day boundary. */
  readonly utcOffsetMinutes: number;
  /** Trading-day boundary for the daily loss reset (exchange-local minute 0–1439). */
  readonly dayStartMinutes: number;
  /**
   * Opening-range / VWAP / ORB anchor (exchange-local minute 0–1439).
   * Independent of dayStartMinutes. Defaults to dayStartMinutes on import of old sessions.
   */
  readonly anchorMinutes: number;
  /**
   * Timeframe (seconds) used for fills and practice rules.
   * When omitted, each revealed source bar is a practice bar (legacy 1:1).
   * When set larger than the source spacing (e.g. 60 with 20s, 300 with 100s,
   * 900 with 300s — source = practice ÷ 3), stepping still reveals source bars
   * for the chart, but `processBar` / rules run only when a practice bar closes
   * (dual-cursor forming).
   */
  readonly practiceTimeframeSeconds?: number;
}

export type SessionStatus = 'active' | 'breached' | 'passed' | 'finished';

export interface SessionState {
  readonly version: 2;
  readonly cursor: number;
  readonly status: SessionStatus;
  readonly statusReason: string | null;
  readonly trading: TradingState;
  /** Highest closing equity seen (starts at the starting balance). */
  readonly equityPeak: number;
  /** Peak used by eod trailing mode (updates only at the day boundary). */
  readonly eodPeak: number;
  /** Peak used by intraday trailing mode (favourable H/L equity). */
  readonly intradayPeak: number;
  /** Largest peak-to-trough fall of closing equity, in currency and as a fraction of the peak. */
  readonly maxDrawdown: number;
  readonly maxDrawdownPct: number;
  /** Trading day (exchange-local, from dayStartMinutes) of the cursor bar. */
  readonly dayKey: number;
  /** Closing equity at the end of the previous trading day (basis of the daily loss rule). */
  readonly dayStartEquity: number;
  /**
   * Lowest equity marked today. For `dailyLossBasis: 'intraday'` this includes the
   * adverse high/low, so the rules meter matches enforcement after the bar recovers.
   */
  readonly dayWorstEquity: number;
}

export function dayKeyOf(time: number, settings: SessionSettings): number {
  return Math.floor(
    (time + settings.utcOffsetMinutes * 60 - settings.dayStartMinutes * 60) / 86_400,
  );
}

/** Fill missing V1 fields on settings loaded from older sessions / backups. */
export function normalizeSettings(
  s: SessionSettings & {
    readonly anchorMinutes?: number;
    readonly trailingDrawdownMode?: TrailingDrawdownMode;
    readonly practiceTimeframeSeconds?: number;
  },
): SessionSettings {
  const mode = s.trailingDrawdownMode;
  const ptf = s.practiceTimeframeSeconds;
  return {
    ...s,
    anchorMinutes:
      Number.isInteger(s.anchorMinutes) &&
      (s.anchorMinutes as number) >= 0 &&
      (s.anchorMinutes as number) < 1440
        ? (s.anchorMinutes as number)
        : s.dayStartMinutes,
    trailingDrawdownMode:
      mode === 'close' || mode === 'eod' || mode === 'intraday' || mode === 'static'
        ? mode
        : 'close',
    ...(ptf !== undefined ? { practiceTimeframeSeconds: ptf } : {}),
  };
}

/** Equity if the open position were marked at `price` (flat → realized only). */
export function equityAtPrice(
  settings: SessionSettings,
  state: SessionState,
  price: number,
): number {
  const pos = state.trading.position;
  if (!pos || pos.qty === 0) {
    return settings.startingBalance + state.trading.realizedPnl;
  }
  const unrealized = (price - pos.avgPrice) * pos.qty * settings.pointValue;
  return settings.startingBalance + state.trading.realizedPnl + money(unrealized);
}

/** Peak used by the trailing (or static) rule for the current mode. */
export function trailingPeak(settings: SessionSettings, state: SessionState): number {
  const mode = settings.trailingDrawdownMode;
  if (mode === 'static') return settings.startingBalance;
  if (mode === 'eod') return state.eodPeak;
  if (mode === 'intraday') return state.intradayPeak;
  return state.equityPeak;
}

/** Floor under which the trailing / static rule breaches. */
export function trailingFloor(settings: SessionSettings, state: SessionState): number | null {
  if (settings.trailingDrawdown === null) return null;
  return trailingPeak(settings, state) - settings.trailingDrawdown;
}

export interface RuleStatus {
  readonly dailyLossUsed: number | null;
  readonly trailingUsed: number | null;
  readonly targetProgress: number | null;
}

/** Fractions (0..1+) of each practice rule currently used; null when the rule is off. */
export function ruleStatus(settings: SessionSettings, state: SessionState): RuleStatus {
  const eq = sessionEquity(settings, state);
  const peak = trailingPeak(settings, state);
  const dailyMark =
    (settings.dailyLossBasis ?? 'close') === 'intraday'
      ? Math.min(eq, state.dayWorstEquity ?? eq)
      : eq;
  return {
    dailyLossUsed: settings.dailyLossLimit
      ? Math.max(0, money(state.dayStartEquity - dailyMark)) / settings.dailyLossLimit
      : null,
    trailingUsed: settings.trailingDrawdown
      ? Math.max(0, money(peak - eq)) / settings.trailingDrawdown
      : null,
    targetProgress: settings.profitTarget
      ? Math.max(0, liquidationEquity(settings, state) - settings.startingBalance) /
        settings.profitTarget
      : null,
  };
}

/** Fill in fields added after a state was first stored (pre-1.0 forward compatibility). */
export function upgradeState(
  bars: readonly Bar[],
  settings: SessionSettings,
  raw:
    | SessionState
    | (Omit<SessionState, 'version' | 'eodPeak' | 'intradayPeak' | 'dayWorstEquity'> & {
        readonly version: 1 | 2;
        readonly eodPeak?: number;
        readonly intradayPeak?: number;
        readonly dayWorstEquity?: number;
      }),
): SessionState {
  const time = bars[Math.min(raw.cursor, bars.length - 1)]!.time;
  const equityPeak = raw.equityPeak ?? settings.startingBalance;
  const dayStartEquity = raw.dayStartEquity ?? settings.startingBalance;
  const up: SessionState = {
    ...raw,
    version: 2,
    trading: { ...raw.trading, modifications: raw.trading.modifications ?? [] },
    equityPeak,
    eodPeak: raw.eodPeak ?? equityPeak,
    intradayPeak: raw.intradayPeak ?? equityPeak,
    maxDrawdown: raw.maxDrawdown ?? 0,
    maxDrawdownPct: raw.maxDrawdownPct ?? 0,
    dayKey: raw.dayKey ?? dayKeyOf(time, settings),
    dayStartEquity,
    dayWorstEquity: raw.dayWorstEquity ?? dayStartEquity,
  };
  // Sessions finished by v0.1.0 could keep orders (e.g. a flatten) that can never fill.
  return atEnd(bars, up) ? endOfData(up) : up;
}

const atEnd = (bars: readonly Bar[], s: SessionState) => s.cursor >= bars.length - 1;

/**
 * End-of-data policy "keep-open": no later bar exists, so working orders can never fill and
 * are cancelled; an open position stays open, marked to the last close, and is reported as
 * open (not as a closed trade). Flatten is unavailable because it would need a next bar.
 */
function endOfData(s: SessionState): SessionState {
  const hasWorking = s.trading.orders.some((o) => o.status === 'working');
  return {
    ...s,
    status: s.status === 'active' ? 'finished' : s.status,
    statusReason: s.status === 'active' ? 'end of data' : s.statusReason,
    trading: hasWorking ? cancelAllWorking(s.trading, 'end of data') : s.trading,
  };
}

/**
 * Estimated cost of closing the open position now: exit commission plus adverse slippage,
 * using the same cost model as a real (forced) exit.
 */
export function estimatedExitCost(settings: SessionSettings, state: SessionState): number {
  const qty = Math.abs(state.trading.position?.qty ?? 0);
  if (qty === 0) return 0;
  const slip = settings.slippageTicks * settings.tickSize * settings.pointValue;
  return Math.round(qty * (settings.commissionPerContract + slip) * 1e8) / 1e8;
}

/** Equity if the position were closed at the last close after estimated exit costs. */
export function liquidationEquity(settings: SessionSettings, state: SessionState): number {
  return sessionEquity(settings, state) - estimatedExitCost(settings, state);
}

function adverseMarkPrice(state: SessionState, bar: Bar): number {
  const pos = state.trading.position;
  if (!pos || pos.qty === 0) return bar.close;
  return pos.qty > 0 ? bar.low : bar.high;
}

function intradayPeakAtBar(settings: SessionSettings, state: SessionState, bar: Bar): number {
  const pos = state.trading.position;
  const price = !pos ? bar.close : pos.qty > 0 ? bar.high : bar.low;
  return Math.max(state.intradayPeak, equityAtPrice(settings, state, price));
}

function applyRules(settings: SessionSettings, s: SessionState, bar: Bar): SessionState {
  if (s.status !== 'active') return s;
  const eq = sessionEquity(settings, s);
  let status: SessionStatus | null = null;
  let reason: string | null = null;
  let closePrice = bar.close;
  if (settings.dailyLossLimit !== null) {
    const dailyBasis = settings.dailyLossBasis ?? 'close';
    if (dailyBasis === 'intraday') {
      const trigger = adverseMarkPrice(s, bar);
      const worst = equityAtPrice(settings, s, trigger);
      if (money(s.dayStartEquity - worst) >= settings.dailyLossLimit) {
        status = 'breached';
        reason = `daily loss limit ${settings.dailyLossLimit}`;
        closePrice = trigger;
      }
    } else if (money(s.dayStartEquity - eq) >= settings.dailyLossLimit) {
      status = 'breached';
      reason = `daily loss limit ${settings.dailyLossLimit}`;
    }
  }
  if (!status && settings.trailingDrawdown !== null) {
    const amount = settings.trailingDrawdown;
    const mode = settings.trailingDrawdownMode;
    if (mode === 'intraday') {
      const trigger = adverseMarkPrice(s, bar);
      const worst = equityAtPrice(settings, s, trigger);
      if (money(s.intradayPeak - worst) >= amount) {
        status = 'breached';
        reason = `trailing drawdown ${amount}`;
        closePrice = trigger;
      }
    } else if (money(trailingPeak(settings, s) - eq) >= amount) {
      status = 'breached';
      reason = `trailing drawdown ${amount}`;
    }
  }
  if (
    !status &&
    // Profit target basis: net after estimated exit costs, so the final realized result
    // after the forced exit is never below the target.
    settings.profitTarget !== null &&
    liquidationEquity(settings, s) - settings.startingBalance >= settings.profitTarget - 1e-9
  ) {
    status = 'passed';
    reason = `profit target ${settings.profitTarget}`;
  }
  if (!status) return s;
  const trading = forceClose(s.trading, costModel(settings), closePrice, bar.time);
  return markEquity(settings, { ...s, trading, status, statusReason: reason });
}
export const FILL_MODEL_NOTE =
  'Orders only fill on bars revealed after they were placed. Market orders fill at the next open; ' +
  'limit orders at their price (or the open if it gaps through); stop orders at their price or the ' +
  'open if gapped, plus slippage. Bracket children follow the same rules from the moment their ' +
  'entry fills: if the stop-loss or take-profit is already crossed, they fill at the bar open (or ' +
  'the entry price), never outside the bar. A stop or market fill that slips through its own ' +
  'take-profit closes at that fill instead of leaving an inverted working target. When one bar touches both the stop-loss and the ' +
  'take-profit, the stop-loss is assumed to fill first. An intraday daily-loss or trailing breach ' +
  "on the bar's adverse extreme is checked before a same-bar take-profit, so the wick is not hidden " +
  'by the target; a target already through at the open still fills first. Drawdown and practice rules default to closing ' +
  'prices (trailing mode may use end-of-day, intraday high/low, or a static floor); the profit target counts only after estimated exit commission and ' +
  'slippage. At the end of the data an open position stays open, valued at the last close. ' +
  'R is N/A unless every entry of a trade had a stop-loss.';

export function sessionEquity(settings: SessionSettings, state: SessionState): number {
  return (
    settings.startingBalance +
    state.trading.realizedPnl +
    unrealizedPnl(state.trading, settings.pointValue)
  );
}

export function sessionStats(settings: SessionSettings, state: SessionState): SessionStats {
  return computeStats({
    trades: state.trading.trades,
    startingBalance: settings.startingBalance,
    commissionPaid: state.trading.commissionPaid,
    equity: sessionEquity(settings, state),
    maxDrawdown: state.maxDrawdown,
    maxDrawdownPct: state.maxDrawdownPct,
    openQty: state.trading.position?.qty ?? 0,
    unrealizedPnl: unrealizedPnl(state.trading, settings.pointValue),
  });
}

function markEquity(settings: SessionSettings, s: SessionState): SessionState {
  const equity = sessionEquity(settings, s);
  const peak = Math.max(s.equityPeak, equity);
  const dd = peak - equity;
  if (peak === s.equityPeak && dd <= s.maxDrawdown) return s;
  return {
    ...s,
    equityPeak: peak,
    maxDrawdown: Math.max(s.maxDrawdown, dd),
    maxDrawdownPct: Math.max(s.maxDrawdownPct, peak > 0 ? dd / peak : 0),
  };
}

export const MAX_STEPS_PER_ACTION = 500_000;

export function validateSettings(s: SessionSettings): string[] {
  const errors: string[] = [];
  const pos = (n: number) => Number.isFinite(n) && n > 0;
  const nonNeg = (n: number) => Number.isFinite(n) && n >= 0;
  if (!pos(s.tickSize)) errors.push('tickSize must be > 0');
  if (!pos(s.pointValue)) errors.push('pointValue must be > 0');
  if (!nonNeg(s.commissionPerContract)) errors.push('commissionPerContract must be >= 0');
  if (!Number.isInteger(s.slippageTicks) || s.slippageTicks < 0 || s.slippageTicks > 1000)
    errors.push('slippageTicks must be an integer 0-1000');
  if (!pos(s.startingBalance)) errors.push('startingBalance must be > 0');
  for (const k of ['dailyLossLimit', 'trailingDrawdown', 'profitTarget'] as const) {
    const v = s[k];
    if (v !== null && !pos(v)) errors.push(`${k} must be > 0 or null`);
  }
  if (!Number.isInteger(s.utcOffsetMinutes) || Math.abs(s.utcOffsetMinutes) > 840)
    errors.push('utcOffsetMinutes must be an integer within ±840');
  if (!Number.isInteger(s.dayStartMinutes) || s.dayStartMinutes < 0 || s.dayStartMinutes >= 1440)
    errors.push('dayStartMinutes must be an integer 0-1439');
  if (!Number.isInteger(s.anchorMinutes) || s.anchorMinutes < 0 || s.anchorMinutes >= 1440)
    errors.push('anchorMinutes must be an integer 0-1439');
  if (
    s.trailingDrawdownMode !== 'close' &&
    s.trailingDrawdownMode !== 'eod' &&
    s.trailingDrawdownMode !== 'intraday' &&
    s.trailingDrawdownMode !== 'static'
  )
    errors.push("trailingDrawdownMode must be 'close' | 'eod' | 'intraday' | 'static'");
  if (
    s.dailyLossBasis !== undefined &&
    s.dailyLossBasis !== 'close' &&
    s.dailyLossBasis !== 'intraday'
  ) {
    errors.push("dailyLossBasis must be 'close' | 'intraday' when set");
  }
  if (s.practiceTimeframeSeconds !== undefined) {
    const p = s.practiceTimeframeSeconds;
    if (!Number.isInteger(p) || p < 60 || p > 86400)
      errors.push('practiceTimeframeSeconds must be an integer 60-86400 when set');
  }
  return errors;
}

export function createSession(
  bars: readonly Bar[],
  settings: SessionSettings,
  startTime: number,
): SessionState {
  const errors = validateSettings(settings);
  if (errors.length) throw new RangeError(errors.join('; '));
  const cursor = initialCursor(bars, startTime);
  return {
    version: 2,
    cursor,
    status: 'active',
    statusReason: null,
    trading: emptyTrading(bars[cursor]!.close),
    equityPeak: settings.startingBalance,
    eodPeak: settings.startingBalance,
    intradayPeak: settings.startingBalance,
    maxDrawdown: 0,
    maxDrawdownPct: 0,
    dayKey: dayKeyOf(bars[cursor]!.time, settings),
    dayStartEquity: settings.startingBalance,
    dayWorstEquity: settings.startingBalance,
  };
}

export function costModel(s: SessionSettings): CostModel {
  return {
    tickSize: s.tickSize,
    pointValue: s.pointValue,
    commissionPerContract: s.commissionPerContract,
    slippageTicks: s.slippageTicks,
  };
}

function assertCanTrade(bars: readonly Bar[], state: SessionState): void {
  if (state.status !== 'active') {
    throw new OrderError(`trading is locked: session is ${state.status}`);
  }
  if (atEnd(bars, state)) throw new OrderError(END_OF_DATA_MESSAGE);
}

export const END_OF_DATA_MESSAGE =
  'end of data: there is no later bar to fill an order; an open position stays open, ' +
  'valued at the last close';

export function sessionPlaceOrder(
  bars: readonly Bar[],
  settings: SessionSettings,
  state: SessionState,
  req: OrderRequest,
): SessionState {
  assertCanTrade(bars, state);
  const { trading } = placeOrder(
    state.trading,
    costModel(settings),
    req,
    state.cursor,
    bars[state.cursor]!.time,
  );
  return { ...state, trading };
}

export function sessionCancelOrder(state: SessionState, orderId: number): SessionState {
  return { ...state, trading: cancelOrder(state.trading, orderId) };
}

export function sessionModifyOrder(
  settings: SessionSettings,
  state: SessionState,
  orderId: number,
  change: number | OrderChange,
  time = 0,
): SessionState {
  if (state.status !== 'active') {
    throw new OrderError(`trading is locked: session is ${state.status}`);
  }
  return {
    ...state,
    trading: modifyOrder(state.trading, costModel(settings), orderId, change, time),
  };
}

export function sessionFlatten(bars: readonly Bar[], state: SessionState): SessionState {
  if (atEnd(bars, state)) throw new OrderError(END_OF_DATA_MESSAGE);
  return { ...state, trading: flattenAll(state.trading, state.cursor, bars[state.cursor]!.time) };
}

export interface StepResult {
  readonly state: SessionState;
  /** Bars revealed by this action, in order. */
  readonly revealed: Bar[];
}

function rollTradingDay(
  settings: SessionSettings,
  s: SessionState,
  time: number,
  previousClose = s.trading.lastClose,
): SessionState {
  const key = dayKeyOf(time, settings);
  if (key === s.dayKey) return s;
  const prevCloseEq = equityAtPrice(settings, s, previousClose);
  return {
    ...s,
    dayKey: key,
    dayStartEquity: prevCloseEq,
    dayWorstEquity: prevCloseEq,
    eodPeak: Math.max(s.eodPeak, prevCloseEq),
  };
}

/** True when the open position's adverse extreme on `bar` already breaches an intraday rule. */
function intradayWickBreaches(settings: SessionSettings, s: SessionState, bar: Bar): boolean {
  if (s.status !== 'active') return false;
  const pos = s.trading.position;
  if (!pos || pos.qty === 0) return false;
  const worst = equityAtPrice(settings, s, adverseMarkPrice(s, bar));
  if (
    settings.dailyLossLimit !== null &&
    (settings.dailyLossBasis ?? 'close') === 'intraday' &&
    money(s.dayStartEquity - worst) >= settings.dailyLossLimit
  ) {
    return true;
  }
  return (
    settings.trailingDrawdown !== null &&
    settings.trailingDrawdownMode === 'intraday' &&
    money(intradayPeakAtBar(settings, s, bar) - worst) >= settings.trailingDrawdown
  );
}

/** Remember today's worst equity so the rules meter matches intraday enforcement. */
function noteDayWorst(settings: SessionSettings, s: SessionState, bar: Bar): SessionState {
  if ((settings.dailyLossBasis ?? 'close') !== 'intraday') return s;
  const price = s.trading.position ? adverseMarkPrice(s, bar) : bar.close;
  const worst = Math.min(
    s.dayWorstEquity,
    equityAtPrice(settings, s, price),
    sessionEquity(settings, s),
  );
  return worst === s.dayWorstEquity ? s : { ...s, dayWorstEquity: worst };
}

function fillOptions(settings: SessionSettings, s: SessionState, bar: Bar) {
  return {
    skipIntrabarTakeProfit: (trading: SessionState['trading']) =>
      intradayWickBreaches(settings, { ...s, trading }, bar),
  };
}

function afterFills(settings: SessionSettings, s: SessionState, bar: Bar): SessionState {
  s = noteDayWorst(settings, s, bar);
  if (settings.trailingDrawdownMode === 'intraday') {
    const peak = intradayPeakAtBar(settings, s, bar);
    if (peak > s.intradayPeak) s = { ...s, intradayPeak: peak };
  }
  return applyRules(settings, s, bar);
}

/**
 * When a practice bar spanning source indices [lo..hi] closes, return it.
 * `processBar` must receive `index = lo` so orders placed mid-bucket
 * (`placedIndex >= lo`) wait for the *next* practice bar (next-bar-or-later).
 */
function closedPracticeBar(
  bars: readonly Bar[],
  index: number,
  practiceTf: number,
  opts: { utcOffsetMinutes: number; dayStartMinutes: number; anchorMinutes: number },
): { bar: Bar; startIndex: number } | null {
  const bar = bars[index]!;
  const bucket = bucketStart(bar.time, practiceTf, opts);
  const next = bars[index + 1];
  if (next && bucketStart(next.time, practiceTf, opts) === bucket) return null;
  let startIndex = index;
  while (startIndex > 0 && bucketStart(bars[startIndex - 1]!.time, practiceTf, opts) === bucket) {
    startIndex--;
  }
  const agg = new BarAggregator(practiceTf, opts);
  let out: Bar | undefined;
  for (let i = startIndex; i <= index; i++) out = agg.push(bars[i]!).bar;
  return { bar: out!, startIndex };
}

function applyPracticeClose(
  settings: SessionSettings,
  s: SessionState,
  costs: ReturnType<typeof costModel>,
  practiceBar: Bar,
  startIndex: number,
): SessionState {
  s = markEquity(settings, {
    ...s,
    trading: processBar(
      s.trading,
      costs,
      practiceBar,
      startIndex,
      fillOptions(settings, s, practiceBar),
    ),
  });
  return afterFills(settings, s, practiceBar);
}

/** Reveal up to `count` more source bars (chart). Fills run on practice-TF closes. */
export function stepSession(
  bars: readonly Bar[],
  settings: SessionSettings,
  state: SessionState,
  count = 1,
): StepResult {
  if (!Number.isInteger(count) || count < 1 || count > MAX_STEPS_PER_ACTION) {
    throw new RangeError(`count must be an integer 1-${MAX_STEPS_PER_ACTION}`);
  }
  let s = state;
  const costs = costModel(settings);
  const revealed: Bar[] = [];
  const practiceTf = settings.practiceTimeframeSeconds;
  const aggOpts = practiceTf
    ? {
        utcOffsetMinutes: settings.utcOffsetMinutes,
        dayStartMinutes: settings.dayStartMinutes,
        anchorMinutes: settings.anchorMinutes,
      }
    : null;

  for (let i = 0; i < count; i++) {
    if (atEnd(bars, s)) break;
    const cursor = s.cursor + 1;
    const bar = bars[cursor]!;
    revealed.push(bar);

    if (!practiceTf || !aggOpts) {
      // Legacy 1:1 — each source bar is a practice bar.
      s = rollTradingDay(settings, s, bar.time);
      s = markEquity(settings, {
        ...s,
        cursor,
        trading: processBar(s.trading, costs, bar, cursor, fillOptions(settings, s, bar)),
      });
      s = afterFills(settings, s, bar);
      continue;
    }

    // Dual-cursor: advance display cursor; fill only when the practice bar closes.
    s = { ...s, cursor, trading: { ...s.trading, lastClose: bar.close } };
    const closed = closedPracticeBar(bars, cursor, practiceTf, aggOpts);
    if (closed) {
      // lastClose already follows forming prints. Roll from the previous completed bucket.
      s = rollTradingDay(settings, s, closed.bar.time, bars[closed.startIndex - 1]?.close);
      s = applyPracticeClose(settings, s, costs, closed.bar, closed.startIndex);
    }
  }
  if (atEnd(bars, s)) s = endOfData(s);
  return { state: s, revealed };
}

/** Fast-forward to the first bar at or after `time`. Jumps never go backwards. */
export function jumpSession(
  bars: readonly Bar[],
  settings: SessionSettings,
  state: SessionState,
  time: number,
): StepResult {
  const n = stepsUntil(bars, state.cursor, time);
  if (n === 0) return { state, revealed: [] };
  return stepSession(bars, settings, state, Math.min(n, MAX_STEPS_PER_ACTION));
}
