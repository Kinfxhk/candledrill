// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Practice view. The browser only holds bars the server has revealed (up to the cursor);
// higher timeframes are aggregated locally from those bars, so a forming bar never
// contains future data.

import * as overlays from './overlays.js';
import {
  BarAggregator,
  aggregateBars,
  bucketStart,
  DEFAULT_TICKS_PER_BAR,
  forgetTapeAfter,
  noteTape,
  practiceFrames,
  previousPracticeCursor,
  replayCursorForBarTime,
  tapeAtOrBefore,
  practiceChartTimeframes,
  roundToTick,
  sessionEquity,
  tickDecimals,
  trailingFloor,
  unrealizedPnl,
  workingOrders,
  type Bar,
  type OrderChange,
  type OrderRequest,
  type OrderType,
  type SessionSettings as EngineSettings,
  type Side,
  type Trade,
} from '@candledrill/core';
import {
  sessionsApi,
  ApiError,
  api,
  type SessionMeta,
  type SessionStateDto,
  type SessionViewDto,
} from './api.js';
import {
  PriceChart,
  readTheme,
  toPersistableDrawing,
  withAlpha,
  type Drawing,
  type ChartContextHit,
  type MarkerSpec,
  type PriceLineSpec,
} from './chart.js';
import { IndicatorPanel } from './indicator-panel.js';
import { loadIndicatorConfig, type PaneIndicatorConfig } from './indicator-prefs.js';
import { DrawingPalette } from './drawing-palette.js';
import type { PaletteTool } from './drawing-palette.js';
import { SidePanel } from './side.js';
import { CompletionSummary } from './summary.js';
import {
  BottomPanel,
  exportTab,
  fillsTab,
  journalTab,
  positionsTab,
  statsTab,
  tradesTab,
  type BottomTab,
} from './bottom.js';
import { practiceClockText } from './clock.js';
import { mountCountdown, takeCountdownPending } from './countdown.js';
import type { SessionCountdown } from './countdown.js';
import { closeContextMenu, openContextMenu, type ContextMenuItem } from './context-menu.js';
import { getLang, t, type MessageKey } from './i18n.js';
import { statusReasonText } from './labels.js';
import { el, fmtMoney, fmtTime, fromLocalInput, tfLabel, toLocalInput, toast } from './format.js';
import { RulesView } from './rules-view.js';
import { RulesStrip } from './rules-strip.js';
import { reviewTab } from './review-tab.js';
import {
  getSettings,
  hotkeyAction,
  onSettings,
  readDrawingFlags,
  saveSettings,
  sessionProfile,
  writeDrawingFlags,
  type DrawingFlags,
  type DrawingStyle,
} from './settings.js';
import { managedStop, protectiveStop } from './stops.js';
import {
  LiveSim,
  alignFetchedSimBars,
  liveSimSeed,
  simBarQueryFrom,
  SIM_BAR_PREFETCH,
} from './live-sim.js';

/** Steps kept for "Back" (rewind). Each entry is an engine state before one action. */
const MAX_UNDO = 200;
/** Compact trade-bar Flatten stays armed this long, then the first tap is forgotten. */
const FLATTEN_ARM_MS = 3000;
const CHECKPOINTS_KEY = 'candledrill.checkpoints.v1';
interface Checkpoint {
  n: number;
  cursorTime: number;
  state: SessionStateDto;
}
function loadCheckpoints(id: number): Checkpoint[] {
  try {
    const all = JSON.parse(localStorage.getItem(CHECKPOINTS_KEY) ?? '{}') as Record<
      string,
      Checkpoint[]
    >;
    return Array.isArray(all[id]) ? all[id]!.slice(0, 50) : [];
  } catch {
    return [];
  }
}
function saveCheckpoints(id: number, list: Checkpoint[]): void {
  let all: Record<string, Checkpoint[]>;
  try {
    all = JSON.parse(localStorage.getItem(CHECKPOINTS_KEY) ?? '{}') as Record<string, Checkpoint[]>;
  } catch {
    all = {};
  }
  if (list.length) all[id] = list;
  else delete all[id];
  try {
    localStorage.setItem(CHECKPOINTS_KEY, JSON.stringify(all));
  } catch {
    toast('Storage is full: delete some save points.', 'error');
  }
}

const SPEEDS = [0.5, 1, 2, 5, 10, 30, 60, 120];
const TICK_MS = 100;
/** Last playback speed on this device. Missing or unknown values fall back to 1 bar/s. */
const SPEED_KEY = 'candledrill.playbackSpeed';

function readPlaybackSpeed(): number {
  try {
    const n = Number(localStorage.getItem(SPEED_KEY));
    if (SPEEDS.includes(n)) return n;
  } catch {
    /* private mode, or a test DOM with no storage */
  }
  return 1;
}

function rememberPlaybackSpeed(speed: number): void {
  try {
    localStorage.setItem(SPEED_KEY, String(speed));
  } catch {
    /* quota or private mode */
  }
}

type DrawMode = PaletteTool;

interface ChartPane {
  tf: number;
  muteUntil: number;
  chart: PriceChart;
  agg: BarAggregator;
  select: HTMLSelectElement;
  cell: HTMLElement;
}

export class PracticeView {
  private meta: SessionMeta | undefined;
  private state: SessionStateDto | undefined;
  private summary: CompletionSummary | undefined;
  private bars: Bar[] = [];
  private cursorTime = 0;
  private panes: ChartPane[] = [];
  private playing = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight = false;
  /** Paints forming source bars one at a time so a practice candle does not pop in whole. */
  private presentTimer: ReturnType<typeof setTimeout> | undefined;
  private presentToken = 0;
  private finishPresent: (() => void) | undefined;
  /** Compact-bar Flatten: first tap arms, second tap within this window confirms. */
  private flattenBtn: HTMLButtonElement | undefined;
  private flattenArmTimer: ReturnType<typeof setTimeout> | undefined;
  private flattenWatchInstalled = false;
  /** Invalidates pending requests whenever this view is opened or closed. */
  private generation = 0;
  /**
   * Id of the latest session write (step snapshot, order, cancel, edit).
   * A response applies only while its id is still the latest, so a slow write cannot
   * replace a newer one. The forming-candle timer is not a write.
   */
  private viewSeq = 0;
  private drawingsSeq = 0;
  private speed = readPlaybackSpeed();
  /** Toolbar dropdown and the compact trade-bar dropdown, kept on the same value. */
  private speedSelects: HTMLSelectElement[] = [];
  private carry = 0;
  private root = document.getElementById('practice-root')!;
  private els: Record<string, HTMLElement> = {};
  private side: SidePanel | undefined;
  private bottom: BottomPanel | undefined;
  private reviewingTradeId: number | undefined;
  private drawings: Drawing[] = [];
  private blindAxisLang: string | undefined;
  private drawMode: DrawMode | null = null;
  private linkCharts = localStorage.getItem('candledrill.link') !== '0';
  private pendingPoint: { time: number; price: number } | null = null;
  private indicatorConfig: PaneIndicatorConfig = loadIndicatorConfig();
  private indicatorPanels: IndicatorPanel[] = [];
  private palettes: DrawingPalette[] = [];
  /** Extra bottom tabs registered by later features (statistics, export). */
  static extraTabs: BottomTab[] = [];
  /** Engine states before each action, newest last (rewind). */
  private undo: SessionStateDto[] = [];
  /**
   * Engine state at each practice-bar cursor visited while this page is open.
   * Step-back and "replay from here" restore one of these. They are not fills:
   * each entry was produced by stepSession or by the server.
   */
  private tape = new Map<number, SessionStateDto>();
  private barMenu: HTMLElement | undefined;
  private barMenuCloser: ((ev: Event) => void) | undefined;
  private quickTrade: HTMLElement | undefined;
  private leftRail: HTMLElement | undefined;
  private kpiStrip: HTMLElement | undefined;
  private tfSwitcher: HTMLElement | undefined;
  private concealDrawings = false;
  private checkpoints: Checkpoint[] = [];
  private rulesView: RulesView | undefined;
  private rulesStrip: RulesStrip | undefined;
  private unsubscribeSettings: (() => void) | undefined;
  /** 3-2-1 on the first open of a new session. Absent on every later open. */
  private intro: SessionCountdown | undefined;
  /** Synthetic tick playback. Off by default; replay is unchanged. */
  private liveSim = false;
  private sim: LiveSim | null = null;
  private simFrom = 0;
  /** Prefetched future source bars so live sim is not one HTTP call per bar. */
  private simBuffer: Bar[] = [];
  private replaySnapshot: SessionStateDto | undefined;
  private replayCursor = 0;
  /** Last committed practice-bar OHLC per pane bucket, so a forming print does not erase it. */
  private priorLive = new Map<string, Bar | null>();

  constructor(private readonly onChanged: () => void = () => {}) {
    document.addEventListener('keydown', (e) => this.onKey(e));
  }

  get sessionId(): number | undefined {
    return this.meta?.id;
  }

  get baseTf(): number {
    if (this.bars.length < 2) return 60;
    let best = Infinity;
    for (let i = 1; i < Math.min(this.bars.length, 500); i++) {
      best = Math.min(best, this.bars[i]!.time - this.bars[i - 1]!.time);
    }
    return Number.isFinite(best) && best > 0 ? best : 60;
  }

  /** Practice-TF panes the source can build. No sub-timeframe entries. */
  private chartTimeframes(): number[] {
    return [...practiceChartTimeframes(this.baseTf, this.meta?.settings.practiceTimeframeSeconds)];
  }

  /** True while a blind session's real period and prices are still hidden. */
  get blindHidden(): boolean {
    return this.meta?.settings.blind?.revealed === false;
  }

  private aggOpts() {
    const s = this.meta!.settings;
    return {
      utcOffsetMinutes: s.utcOffsetMinutes,
      dayStartMinutes: s.dayStartMinutes,
      anchorMinutes: s.anchorMinutes,
    };
  }

  async open(id: number): Promise<void> {
    this.close();
    const generation = this.generation;
    let view;
    try {
      view = await sessionsApi.open(id);
    } catch (err) {
      if (generation !== this.generation) return;
      throw err;
    }
    if (generation !== this.generation) return;
    this.claimView();
    this.meta = view.session;
    this.bars = view.bars;
    this.drawings = (view.session.drawings as Drawing[]) ?? [];
    this.build();
    this.applyView(view);
    this.resetCharts();
    document.getElementById('practice-empty')!.hidden = true;
    this.root.hidden = false;
    document.body?.classList?.add('in-practice');
    // The open session, readable by tests and tools without guessing from the session list.
    this.root.setAttribute?.('data-session-id', String(id));
    localStorage.setItem('candledrill.lastSession', String(id));
    // Armed only by session creation. Consuming it here means a reopen does not count down.
    if (takeCountdownPending(id)) this.startCountdown();
  }

  close(): void {
    this.dismissCountdown();
    this.cancelPresent();
    this.disarmFlatten();
    this.summary?.destroy();
    this.summary = undefined;
    this.generation++;
    this.pause();
    this.liveSim = false;
    this.sim = null;
    this.replaySnapshot = undefined;
    this.priorLive.clear();
    this.inFlight = false;
    for (const p of this.panes) p.chart.destroy();
    this.indicatorPanels.forEach((p) => p.close());
    this.indicatorPanels = [];
    this.palettes.forEach((p) => p.destroy());
    this.palettes = [];
    this.panes = [];
    this.meta = undefined;
    this.state = undefined;
    this.bars = [];
    this.drawings = [];
    this.pendingPoint = null;
    this.drawMode = null;
    this.els = {};
    this.speedSelects = [];
    this.side = undefined;
    this.bottom = undefined;
    this.leftRail = undefined;
    this.kpiStrip = undefined;
    this.tfSwitcher = undefined;
    this.reviewingTradeId = undefined;
    this.undo = [];
    this.tape.clear();
    this.closeBarMenu();
    this.checkpoints = [];
    this.rulesView = undefined;
    this.rulesStrip?.destroy();
    this.rulesStrip = undefined;
    this.unsubscribeSettings?.();
    this.unsubscribeSettings = undefined;
    overlays.closeAll();
    this.sheetOpen = false;
    document.body?.classList?.remove('in-practice', 'sheet-open');
    this.root.replaceChildren();
    // Attribute API: the unit tests use a minimal DOM without `dataset`.
    this.root.removeAttribute?.('data-session-id');
    this.root.hidden = true;
    document.getElementById('practice-empty')!.hidden = false;
  }

  // ---------------------------------------------------------------- layout
  private build(): void {
    for (const p of this.panes) p.chart.destroy();
    this.panes = [];
    this.speedSelects = [];
    const m = this.meta!;
    const btn = (key: MessageKey, cls = '', testid = '') => {
      const b = el(
        'button',
        {
          type: 'button',
          class: cls,
          'data-i18n': key,
          ...(testid ? { 'data-testid': testid } : {}),
        },
        t(key),
      );
      return b;
    };
    const banner = el('div', {
      class: 'status-banner',
      role: 'status',
      'data-testid': 'status-banner',
    });
    const play = btn('pr.play', 'primary', 'btn-play');
    const step = btn('pr.step', '', 'btn-step');
    const step10 = btn('pr.step10', '', 'btn-step10');
    const back = btn('v1.rewind', '', 'btn-back');
    back.title = t('v1.rewindTitle');
    back.addEventListener('click', () => void this.rewind());
    const barBack = btn('pr.barBack', '', 'btn-bar-back');
    barBack.dataset.i18nTitle = 'pr.barBackTitle';
    barBack.title = t('pr.barBackTitle');
    barBack.addEventListener('click', () => void this.stepBackBar());
    const saveCp = btn('v1.checkpoint', 'ghost', 'btn-checkpoint');
    saveCp.addEventListener('click', () => this.addCheckpoint());
    this.pnlChip = el('span', { class: 'pnl-chip num', 'data-testid': 'pnl-chip' });
    this.checkpointList = el('ul', { class: 'checkpoint-list', 'data-testid': 'checkpoints' });
    this.objectsList = el('ul', { class: 'object-list', 'data-testid': 'objects' });
    this.flags = readDrawingFlags(m.id);
    this.checkpointCard = el(
      'section',
      { class: 'card' },
      el('h3', { 'data-i18n': 'v1.checkpoints' }, t('v1.checkpoints')),
      this.checkpointList,
    );
    const sheetBtn = btn('v1.panel', 'ghost sheet-toggle', 'btn-sheet');
    sheetBtn.setAttribute('aria-expanded', 'false');
    sheetBtn.addEventListener('click', () => this.setSheet(!this.sheetOpen));
    const speed = this.bindSpeedSelect('speed');
    const jumpInput = el('input', {
      type: 'datetime-local',
      'aria-label': t('pr.jump'),
      'data-testid': 'jump-input',
    });
    const returnLive = btn('pr.returnLive', '', 'btn-return-live');
    returnLive.hidden = true;
    const reviewStatus = el('span', {
      class: 'muted',
      role: 'status',
      'data-testid': 'review-status',
    });
    const jumpBtn = btn('pr.go', '', 'btn-jump');
    const clock = el('span', { class: 'clock', 'data-testid': 'clock' });
    const replayState = el('span', {
      class: 'replay-state',
      role: 'status',
      'data-testid': 'replay-state',
      'aria-live': 'polite',
    });
    const split = btn('pr.split', '', 'btn-split');
    split.setAttribute('aria-pressed', 'false');
    const link = el('label', { class: 'row muted tb-link' });
    link.hidden = true;
    const linkBox = el('input', { type: 'checkbox', 'data-testid': 'link-charts' });
    linkBox.checked = this.linkCharts;
    link.append(linkBox, el('span', { 'data-i18n': 'pr.syncTime' }, t('pr.syncTime')));
    linkBox.addEventListener('change', () => {
      this.linkCharts = linkBox.checked;
      localStorage.setItem('candledrill.link', this.linkCharts ? '1' : '0');
    });
    const reveal = btn('pr.reveal', 'ghost', 'btn-reveal');
    reveal.hidden = !this.blindHidden;
    reveal.addEventListener('click', () => void this.reveal());
    const revealBanner = el('div', { class: 'reveal-banner', 'data-testid': 'reveal-banner' });
    revealBanner.hidden = true;
    const jumpLabel = el(
      'label',
      { class: 'row muted' },
      el('span', { 'data-i18n': 'pr.jump' }, t('pr.jump')),
      jumpInput,
    );
    this.kpiStrip = el('div', { class: 'kpi-strip num', 'data-testid': 'kpi-strip' });
    this.tfSwitcher = el('div', {
      class: 'tf-switcher',
      role: 'group',
      'aria-label': t('pr.tf'),
      'data-testid': 'tf-switcher',
    });
    const tfs = this.chartTimeframes();
    const initialTf = tfs[0] ?? 60;
    for (const tfVal of tfs.slice(0, 5)) {
      const tfBtn = el(
        'button',
        {
          type: 'button',
          class: 'small ghost',
          'data-tf': String(tfVal),
          'aria-pressed': String(tfVal === initialTf),
        },
        tfLabel(tfVal),
      );
      tfBtn.addEventListener('click', () => {
        const p = this.panes[0];
        if (!p) return;
        p.tf = tfVal;
        p.select.value = String(tfVal);
        this.resetPane(p);
        this.syncTfSwitcher(tfVal);
      });
      this.tfSwitcher.append(tfBtn);
    }
    const identity = el(
      'div',
      { class: 'tb-identity' },
      el('strong', {}, m.name),
      m.settings.blind
        ? el(
            'span',
            {
              class: 'badge blind',
              'data-testid': 'blind-badge',
              'data-i18n': 'pr.blindBadge',
            },
            t('pr.blindBadge'),
          )
        : el('span', { class: 'muted tb-symbol' }, m.settings.symbol),
    );
    const jumpGroup = el('span', { class: 'tb-wide tb-jump row' }, jumpLabel, jumpBtn);
    const jumpSep = el('span', { class: 'sep tb-wide tb-jump-sep' });
    const toolbar = el(
      'div',
      { class: 'toolbar' },
      identity,
      this.tfSwitcher,
      reveal,
      el(
        'div',
        { class: 'replay', role: 'group', 'aria-label': t('pr.play') },
        back,
        barBack,
        play,
        step,
        step10,
        el(
          'label',
          { class: 'row muted speed' },
          el('span', { 'data-i18n': 'pr.speed' }, t('pr.speed')),
          speed,
        ),
      ),
      el(
        'div',
        { class: 'tb-tools' },
        this.simToggle(),
        saveCp,
        el('span', { class: 'row tb-split' }, split),
        link,
      ),
      jumpSep,
      jumpGroup,
      returnLive,
      reviewStatus,
      el('span', { class: 'spacer' }),
      replayState,
      this.kpiStrip,
      clock,
      this.pnlChip!,
      sheetBtn,
    );
    const charts = el('div', { class: 'charts', 'data-testid': 'charts' });
    const chartCol = el('div', { class: 'chart-col' });
    this.rulesStrip = new RulesStrip(chartCol);
    chartCol.append(charts);
    this.quickTrade = this.buildQuickTrade();
    this.leftRail = el('aside', {
      class: 'left-rail',
      'data-testid': 'left-rail',
      'aria-label': t('pr.drawTools'),
    });
    const sideToggle = el(
      'button',
      {
        type: 'button',
        class: 'side-toggle',
        'data-testid': 'btn-toggle-side',
        'aria-expanded': 'true',
        'aria-controls': 'practice-side',
        title: t('v1.sideCollapse'),
        'aria-label': t('v1.sideCollapse'),
      },
      '⟩',
    );
    const side = el('aside', { class: 'side', id: 'practice-side', 'data-testid': 'side' });
    sideToggle.addEventListener('click', () => {
      const collapsed = workspace.classList.toggle('side-collapsed');
      sideToggle.setAttribute('aria-expanded', String(!collapsed));
      sideToggle.textContent = collapsed ? '⟨' : '⟩';
      const key = collapsed ? 'v1.sideExpand' : 'v1.sideCollapse';
      sideToggle.title = t(key);
      sideToggle.setAttribute('aria-label', t(key));
    });
    const bottom = el('div', { class: 'bottom', 'data-testid': 'bottom' });
    const summary = el('section', {
      class: 'completion-summary',
      'data-testid': 'completion-summary',
      'aria-label': t('summary.title'),
    });
    summary.hidden = true;
    // Blind: no calendar jump (it would show dates); stepping and playing are enough.
    jumpLabel.hidden = this.blindHidden;
    jumpBtn.hidden = this.blindHidden;
    jumpGroup.hidden = this.blindHidden;
    jumpSep.hidden = this.blindHidden;
    const tradeBar = this.buildTradeBar();
    const workspace = el(
      'div',
      { class: 'workspace' },
      this.leftRail!,
      chartCol,
      tradeBar,
      bottom,
      sideToggle,
      side,
    );
    this.root.replaceChildren(banner, revealBanner, toolbar, summary, workspace);
    this.els = {
      summary,
      banner,
      play,
      step,
      step10,
      clock,
      charts,
      side,
      bottom,
      jumpInput,
      jumpBtn,
      returnLive,
      reviewStatus,
      split,
      reveal,
      revealBanner,
      jumpLabel,
      jumpGroup,
      jumpSep,
      link,
      back,
      barBack,
      replayState,
      saveCp,
      sheetBtn,
      // Set while building the trade bar and the live-sim toggle; this literal replaces this.els.
      ...(this.els.tbPlay ? { tbPlay: this.els.tbPlay } : {}),
      ...(this.els.tbBarBack ? { tbBarBack: this.els.tbBarBack } : {}),
      ...(this.els.simToggle ? { simToggle: this.els.simToggle } : {}),
      ...(this.els.simBadge ? { simBadge: this.els.simBadge } : {}),
      ...(this.els.simNote ? { simNote: this.els.simNote } : {}),
    };
    split.addEventListener('click', () => this.toggleSplit());
    this.rulesView = new RulesView();
    this.rulesView.setProfile(sessionProfile(m.id));
    this.checkpoints = loadCheckpoints(m.id);
    this.side = new SidePanel(side, {
      place: (req) => this.placeOrder(req),
      cancel: (oid) => this.cancelWorking(oid),
      modify: (oid, change) => this.modifyWorking(oid, change),
      flatten: () => this.flattenAll(),
      reverse: () => this.reversePosition(),
      ticketChanged: () => this.decorate(),
      closeSheet: () => this.setSheet(false),
    });
    this.side.extra.append(
      this.checkpointCard!,
      el(
        'section',
        { class: 'card' },
        el('h3', { 'data-i18n': 'v1.objects' }, t('v1.objects')),
        this.objectsList!,
      ),
    );
    this.renderCheckpoints();
    this.unsubscribeSettings = onSettings(() => {
      for (const p of this.panes) p.chart.applyTheme();
      this.side?.applyDefaults();
    });
    this.side.applyDefaults();
    const ordersTab: BottomTab = {
      key: 'pr.orders',
      id: 'orders',
      persistent: true,
      render: (panel) => {
        panel.replaceChildren(this.side!.ordersSection);
      },
    };
    // Full profile check used to be a side card. It stays available as a tab;
    // profiles are still edited on the library card.
    const rulesTab: BottomTab = {
      key: 'v1.rulesPanel',
      id: 'rulecheck',
      persistent: true,
      render: (panel) => {
        panel.replaceChildren(this.rulesView!.el);
      },
    };
    const generation = this.generation;
    this.bottom = new BottomPanel(
      bottom,
      [
        tradesTab,
        positionsTab,
        ordersTab,
        rulesTab,
        journalTab,
        statsTab,
        reviewTab,
        fillsTab,
        exportTab,
        ...PracticeView.extraTabs,
      ],
      {
        unavailable: (trade) => this.tradeViewReason(trade),
        view: (id) => {
          if (generation === this.generation) this.focusTrade(id);
        },
      },
    );
    // Only an actually open panel is an overlay (onSelect also runs on every render).
    this.bottom.onExpandedChange = (on) => {
      try {
        localStorage.setItem('candledrill.bottomExpanded', on ? '1' : '0');
      } catch {
        /* private mode */
      }
      if (on) this.bottomOpened();
      else overlays.closed('bottom');
    };
    const desktopDock =
      typeof window !== 'undefined' &&
      window.innerWidth >= 1366 &&
      window.innerHeight >= 800 &&
      localStorage.getItem('candledrill.bottomExpanded') !== '0';
    if (desktopDock) this.bottom.setExpanded(true);
    returnLive.addEventListener('click', () => this.returnToCurrent());

    this.summary = new CompletionSummary(summary, () => {
      this.bottom?.select('journal');
      (
        this.els.bottom?.querySelector('[data-testid=tab-journal]') as HTMLButtonElement | null
      )?.focus();
    });

    play.addEventListener('click', () => (this.playing ? this.pause() : this.play()));
    step.addEventListener('click', () => void this.stepBars(1));
    step10.addEventListener('click', () => void this.stepBars(10));
    jumpBtn.addEventListener('click', () => void this.jump());

    // Pane menu stays on practice timeframes (≥ the bound practice TF). Never offer a
    // sub-minute forming source (20s/100s, or a v1.0.4 10s/50s/150s file) as its own chart.
    const defaultTf = this.chartTimeframes()[0] ?? 60;
    this.addPane(defaultTf);
    if (localStorage.getItem('candledrill.split') === '1') this.toggleSplit();
  }

  private toggleSplit(): void {
    const charts = this.els.charts!;
    if (this.panes.length === 1) {
      const choices = this.chartTimeframes();
      const higher = choices.find((x) => x > this.panes[0]!.tf * 4) ?? choices.at(-1)!;
      this.addPane(higher);
      this.resetPane(this.panes[1]!);
    } else {
      const p = this.panes.pop()!;
      this.indicatorPanels.pop()?.close();
      const palette = this.palettes.pop();
      palette?.destroy();
      p.chart.destroy();
      p.cell.remove();
    }
    const on = this.panes.length > 1;
    this.els.link!.hidden = !on;
    charts.classList.toggle('split', on);
    this.els.split!.closest('.toolbar')?.classList.toggle('is-split', on);
    this.els.split!.setAttribute('aria-pressed', String(on));
    localStorage.setItem('candledrill.split', on ? '1' : '0');
  }

  private setDrawMode(mode: DrawMode | null): void {
    const prev = this.drawMode;
    this.drawMode = mode;
    this.pendingPoint = null;
    for (const p of this.panes) p.chart.setPendingAnchor(null);
    this.els.charts?.classList.toggle('drawing', mode !== null);
    for (const p of this.palettes) p.setActive(mode);
    if (prev === 'freehand') for (const p of this.panes) p.chart.stopFreehand();
    if (mode === 'freehand') {
      for (const p of this.panes) {
        const pts: { t: number; p: number }[] = [];
        p.chart.startFreehand(
          (pt) => pts.push(pt),
          () => {
            const stroke = [...pts];
            pts.length = 0;
            if (stroke.length < 2) {
              this.setDrawMode(null);
              return;
            }
            const strokeId = `d${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
            this.setDrawMode(null);
            void this.saveDrawings([
              ...this.drawings,
              { kind: 'freehand', id: strokeId, points: stroke },
            ]);
          },
        );
      }
    }
    if (mode)
      toast(
        t(
          mode === 'rect'
            ? 'pr.rectHint'
            : mode === 'long' || mode === 'short'
              ? 'pr.rToolHint'
              : 'pr.drawHint',
        ),
      );
  }

  private async reveal(): Promise<void> {
    if (!this.meta || !confirm(t('pr.revealConfirm'))) return;
    const generation = this.generation;
    try {
      const view = await sessionsApi.reveal(this.meta.id);
      if (generation !== this.generation) return;
      this.claimView();
      this.meta = view.session;
      this.els.reveal!.hidden = true;
      this.applyView(view);
    } catch (err) {
      if (generation !== this.generation) return;
      toast((err as Error).message, 'error');
    }
  }

  /** Label of a long/short R tool: risk and reward in ticks and money, and the R multiple. */
  private positionLabel(d: Extract<Drawing, { kind: 'position' }>): string {
    const s = this.meta!.settings;
    const risk = Math.round(Math.abs(d.entry - d.stop) / s.tickSize);
    const reward = Math.round(Math.abs(d.target - d.entry) / s.tickSize);
    return t('pr.rLabel', {
      side: t(d.side === 'long' ? 'pr.long' : 'pr.short'),
      risk,
      money: fmtMoney(Math.abs(d.entry - d.stop) * s.pointValue),
      reward,
      r: risk > 0 ? (reward / risk).toFixed(2) : '–',
    });
  }

  private deleteDrawing(id: string): void {
    void this.saveDrawings(this.drawings.filter((d) => d.id !== id));
  }

  private flags: DrawingFlags = { hidden: [], locked: [] };
  private objectsList: HTMLElement | undefined;

  private drawingHiddenSet(): Set<string> {
    const hidden = new Set(this.flags.hidden);
    if (this.concealDrawings) for (const d of this.drawings) hidden.add(d.id);
    return hidden;
  }

  private styledDrawings(): Drawing[] {
    return this.drawings.map((d) => {
      const s = this.flags.style?.[d.id];
      return s ? { ...d, ...s } : d;
    });
  }

  private renderDrawings(): void {
    const hidden = this.drawingHiddenSet();
    const locked = new Set(this.flags.locked);
    const styled = this.styledDrawings();
    for (const p of this.panes) {
      p.chart.setDrawingFlags(hidden, locked);
      p.chart.setDrawings(styled, (time) => this.snap(p, time));
    }
    this.renderObjects();
  }

  /** Object list: show / hide, lock / unlock, delete each drawing. */
  private renderObjects(): void {
    const list = this.objectsList;
    if (!list || !this.meta) return;
    if (!this.drawings.length) {
      list.replaceChildren(el('li', { class: 'muted small' }, t('v1.objectsNone')));
      return;
    }
    const toggle = (key: 'hidden' | 'locked', id: string) => {
      const set = new Set(this.flags[key]);
      if (set.has(id)) set.delete(id);
      else set.add(id);
      this.flags = { ...this.flags, [key]: [...set] };
      writeDrawingFlags(this.meta!.id, this.flags);
      this.renderDrawings();
    };
    list.replaceChildren(
      ...this.drawings.map((d) => {
        const isHidden = this.flags.hidden.includes(d.id);
        const isLocked = this.flags.locked.includes(d.id);
        const eye = el(
          'button',
          {
            type: 'button',
            class: 'small ghost',
            'aria-pressed': String(!isHidden),
            title: t('v1.objectShow'),
          },
          isHidden ? '◌' : '●',
        );
        eye.addEventListener('click', () => toggle('hidden', d.id));
        const lock = el(
          'button',
          {
            type: 'button',
            class: 'small ghost',
            'aria-pressed': String(isLocked),
            title: t('v1.objectLock'),
          },
          isLocked ? '🔒' : '🔓',
        );
        lock.addEventListener('click', () => toggle('locked', d.id));
        const del = el(
          'button',
          { type: 'button', class: 'small ghost', title: t('pr.deleteDrawing') },
          '✕',
        );
        del.addEventListener('click', () => this.deleteDrawing(d.id));
        return el(
          'li',
          { 'data-object': d.id },
          el('span', {}, this.drawingName(d)),
          eye,
          lock,
          del,
        );
      }),
    );
  }

  private drawingName(d: Drawing): string {
    const names: Partial<Record<Drawing['kind'], MessageKey>> = {
      hline: 'pr.hline',
      tline: 'pr.tline',
      ray: 'v1.toolRay',
      vline: 'v1.toolVline',
      channel: 'v1.toolChannel',
      fib: 'v1.toolFib',
      measure: 'v1.toolMeasure',
      rect: 'pr.rect',
      text: 'pr.textTool',
      arrow: 'pr.arrowTool',
      freehand: 'pr.freehandTool',
    };
    if (d.kind === 'position') return t(d.side === 'long' ? 'pr.longTool' : 'pr.shortTool');
    const key = names[d.kind];
    return key ? t(key) : d.kind;
  }

  private async saveDrawings(next: Drawing[]): Promise<void> {
    if (!this.meta) return;
    const generation = this.generation;
    const seq = ++this.drawingsSeq;
    const payload = next.map(toPersistableDrawing);
    try {
      const r = await sessionsApi.saveDrawings(this.meta.id, payload);
      if (generation !== this.generation || seq !== this.drawingsSeq) return;
      this.drawings = r.drawings as Drawing[];
      this.renderDrawings();
    } catch (err) {
      if (generation !== this.generation || seq !== this.drawingsSeq) return;
      toast((err as Error).message, 'error');
      this.renderDrawings();
    }
  }

  private addPane(tf: number): void {
    const select = el('select', {
      'aria-label': t('pr.tf'),
      'data-testid': `tf-${this.panes.length}`,
    });
    for (const x of this.chartTimeframes())
      select.append(el('option', { value: String(x) }, tfLabel(x)));
    select.value = String(tf);
    const indBtn = el(
      'button',
      { type: 'button', class: 'small ghost', 'data-i18n': 'pr.indicators' },
      t('pr.indicators'),
    );
    const isPrimary = this.panes.length === 0;
    const head = el(
      'div',
      { class: 'chart-head' },
      select,
      ...(isPrimary && this.quickTrade ? [this.quickTrade] : []),
      el('span', { class: 'spacer' }),
      indBtn,
    );
    const body = el('div', { class: 'chart-body' });
    const cell = el('div', { class: 'chart-cell' }, head, body);
    this.els.charts!.append(cell);
    const chart = new PriceChart(body, this.meta!.settings.utcOffsetMinutes * 60);
    chart.setTickSize(this.meta!.settings.tickSize);
    chart.setBarSeconds(tf);
    chart.setBlindAxis(this.blindHidden);
    chart.setIndicators(this.indicatorConfig, this.aggOpts());
    const paletteHost = isPrimary && this.leftRail ? this.leftRail : body;
    const palette = new DrawingPalette(paletteHost, {
      select: (tool) => this.setDrawMode(tool),
      clear: () => void this.saveDrawings([]),
    });
    this.palettes.push(palette);
    const pane: ChartPane = {
      tf,
      muteUntil: 0,
      chart,
      agg: new BarAggregator(tf, this.aggOpts()),
      select,
      cell,
    };
    const panel = new IndicatorPanel(head, (cfg) => {
      this.indicatorConfig = cfg;
      for (const p of this.panes) p.chart.setIndicators(cfg, this.aggOpts());
    });
    this.indicatorPanels.push(panel);
    panel.onClose = () => indBtn.setAttribute('aria-expanded', 'false');
    indBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      panel.toggle();
      indBtn.setAttribute('aria-expanded', String(panel.isOpen()));
    });
    indBtn.setAttribute('aria-expanded', 'false');
    indBtn.setAttribute('data-testid', 'indicators-toggle');
    chart.onClick((c) => this.onChartClick(pane, c.time, c.price));
    chart.setPositionLabeler((d) => this.positionLabel(d));
    chart.onDrawingEdit(
      (d) => void this.saveDrawings(this.drawings.map((x) => (x.id === d.id ? d : x))),
    );
    chart.onDrawingDelete((id) => this.deleteDrawing(id));
    chart.onOrderLineDrag((orderId, price) => this.modifyOrderPrice(orderId, price));
    chart.onBarContext((c) => this.openChartMenu(pane, c));
    // Crosshair always follows across charts; the time axis follows when "Link charts" is on.
    chart.onCrosshair((time) => {
      for (const o of this.panes)
        if (o !== pane) o.chart.showCrosshair(time === null ? null : this.snap(o, time));
    });
    chart.onRangeChange((edge) => {
      if (!this.linkCharts || Date.now() < pane.muteUntil) return;
      for (const o of this.panes)
        if (o !== pane) {
          o.muteUntil = Date.now() + 200;
          o.chart.alignRightEdge(edge);
        }
    });
    select.addEventListener('change', () => {
      pane.tf = Number(select.value);
      this.resetPane(pane);
      if (pane === this.panes[0]) this.syncTfSwitcher(pane.tf);
    });
    this.panes.push(pane);
  }

  private syncTfSwitcher(tf: number): void {
    if (!this.tfSwitcher) return;
    for (const b of this.tfSwitcher.querySelectorAll('button')) {
      b.setAttribute('aria-pressed', String(Number(b.getAttribute('data-tf')) === tf));
    }
  }

  private resetPane(p: ChartPane): void {
    // The rebuilt aggregator includes every committed bar, even those awaiting a paint.
    this.flushPresent();
    p.chart.setBarSeconds(p.tf);
    p.chart.setIndicators(this.indicatorConfig, this.aggOpts());
    p.agg = new BarAggregator(p.tf, this.aggOpts());
    for (const b of this.bars) p.agg.push(b);
    p.chart.setBars(aggregateBars(this.bars, p.tf, this.aggOpts()));
    if (this.liveSim && this.sim) {
      const prefix = `${p.tf}:`;
      const liveBars: [number, Bar][] = [];
      for (const [k, bar] of this.priorLive) {
        if (k.startsWith(prefix) && bar) {
          liveBars.push([Number(k.slice(prefix.length)), bar]);
        }
      }
      if (liveBars.length > 0) {
        liveBars.sort((a, b) => a[0] - b[0]);
        for (const [, bar] of liveBars) p.chart.updateBar(bar);
      } else if (this.sim.bars.length > 0) {
        for (const b of this.sim.bars) this.paintLiveBarOnPane(p, b, true);
      }
      if (!this.sim.idle) {
        const forming = this.sim.forming();
        if (forming) this.paintLiveBarOnPane(p, forming, false);
      }
    }
    requestAnimationFrame(() => {
      if (!this.panes.includes(p)) return;
      const trade = this.state?.trading.trades.find((t) => t.id === this.reviewingTradeId);
      if (trade && !this.tradeViewReason(trade)) {
        for (const pane of this.panes) pane.muteUntil = Date.now() + 200;
        this.focusPane(p, trade);
      } else p.chart.showRecent(150);
    });
    p.chart.setDrawingFlags?.(this.drawingHiddenSet(), new Set(this.flags.locked));
    p.chart.setDrawings(this.styledDrawings(), (time) => this.snap(p, time));
    this.decorate();
  }

  private resetCharts(): void {
    for (const p of this.panes) this.resetPane(p);
  }

  private tradeViewReason(trade: Pick<Trade, 'openTime' | 'closeTime'>): MessageKey | null {
    if (this.blindHidden) return 'pr.reviewBlind';
    const last = this.liveSim ? this.cursorTime : this.bars.at(-1)?.time;
    if (
      !this.bars.length ||
      last === undefined ||
      trade.openTime < this.bars[0]!.time ||
      trade.closeTime > last
    )
      return 'pr.reviewMissing';
    return null;
  }

  private focusPane(pane: ChartPane, trade: Trade): boolean {
    return pane.chart.focusInterval(
      this.snap(pane, trade.openTime),
      this.snap(pane, trade.closeTime),
    );
  }

  private focusTrade(id: number): void {
    const trade = this.state?.trading.trades.find((t) => t.id === id);
    if (!trade) return;
    const reason = this.tradeViewReason(trade);
    if (reason || this.inFlight) {
      toast(t(reason ?? 'pr.reviewBusy'));
      return;
    }
    this.pause();
    // Prevent linked-pane scroll events from overriding each pane's focused interval.
    for (const pane of this.panes) pane.muteUntil = Date.now() + 200;
    if (!this.panes.length || !this.panes.every((pane) => this.focusPane(pane, trade))) {
      toast(t('pr.reviewMissing'));
      return;
    }
    this.reviewingTradeId = id;
    this.renderReviewControls();
  }

  private returnToCurrent(): void {
    this.reviewingTradeId = undefined;
    for (const pane of this.panes) pane.muteUntil = Date.now() + 200;
    for (const pane of this.panes) pane.chart.showRecent(150);
    this.renderReviewControls();
  }

  private renderReviewControls(): void {
    if (this.els.returnLive) this.els.returnLive.hidden = this.reviewingTradeId === undefined;
    if (this.els.reviewStatus)
      this.els.reviewStatus.textContent =
        this.reviewingTradeId === undefined
          ? ''
          : t('pr.reviewingTrade', { id: this.reviewingTradeId });
  }

  /** Snap a real time to the bar start of a pane's timeframe. */
  protected snap(p: ChartPane, time: number): number {
    return bucketStart(time, p.tf, this.aggOpts());
  }

  protected onChartClick(_p: ChartPane, time: number | null, price: number | null): void {
    if (time !== null) time = this.snap(_p, time);
    if (price === null) return;
    const tick = this.meta!.settings.tickSize;
    const px = roundToTick(price, tick);
    const id = `d${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
    if (this.drawMode === 'hline') {
      this.setDrawMode(null);
      void this.saveDrawings([...this.drawings, { kind: 'hline', id, price: px }]);
      return;
    }
    if (this.drawMode === 'long' || this.drawMode === 'short') {
      if (time === null) return;
      const dir = this.drawMode === 'long' ? 1 : -1;
      const side = this.drawMode;
      this.setDrawMode(null);
      void this.saveDrawings([
        ...this.drawings,
        {
          kind: 'position',
          id,
          side,
          t1: time,
          t2: time + 30 * _p.tf,
          entry: px,
          stop: roundToTick(px - dir * 20 * tick, tick),
          target: roundToTick(px + dir * 40 * tick, tick),
        },
      ]);
      return;
    }
    if (this.drawMode === 'text') {
      if (time === null) return;
      const text = prompt(t('pr.textPrompt') ?? 'Text');
      this.setDrawMode(null);
      if (!text) return;
      void this.saveDrawings([...this.drawings, { kind: 'text', id, t: time, price: px, text }]);
      return;
    }
    if (this.drawMode === 'freehand') {
      // Handled by pointer capture in PriceChart; the click itself does nothing.
      return;
    }
    if (this.drawMode === 'vline') {
      if (time === null) return;
      this.setDrawMode(null);
      void this.saveDrawings([
        ...this.drawings,
        { kind: 'vline', id, t1: time, p1: px, t2: time, p2: px },
      ]);
      return;
    }
    if (
      this.drawMode === 'tline' ||
      this.drawMode === 'rect' ||
      this.drawMode === 'arrow' ||
      this.drawMode === 'ray' ||
      this.drawMode === 'fib' ||
      this.drawMode === 'measure' ||
      this.drawMode === 'channel'
    ) {
      if (time === null) return;
      if (!this.pendingPoint) {
        this.pendingPoint = { time, price: px };
        for (const p of this.panes) p.chart.setPendingAnchor({ t: time, p: px });
        return;
      }
      const a = this.pendingPoint;
      const kind = this.drawMode;
      this.setDrawMode(null);
      for (const p of this.panes) p.chart.setPendingAnchor(null);
      if (a.time === time && (kind === 'tline' || kind === 'ray' || kind === 'channel')) return;
      const t1 = a.time;
      const t2 = time;
      const next: Drawing =
        kind === 'channel'
          ? // Default width: 1% of price, user drags the middle handle to adjust.
            { kind, id, t1, p1: a.price, t2, p2: px, w: roundToTick(a.price * 0.01, tick) || tick }
          : { kind, id, t1, p1: a.price, t2, p2: px };
      void this.saveDrawings([...this.drawings, next]);
      return;
    }
    this.side?.setPrice(price);
  }

  /** Take the next session-write id. Older responses must not apply after this. */
  private claimView(): number {
    this.viewSeq += 1;
    return this.viewSeq;
  }

  private viewCurrent(seq: number, generation: number): boolean {
    return generation === this.generation && seq === this.viewSeq;
  }

  private async mutate(
    fn: () => Promise<SessionViewDto>,
    opts: { rethrow?: boolean; undo?: boolean } = {},
  ): Promise<void> {
    const generation = this.generation;
    const seq = this.claimView();
    const before = this.state;
    try {
      const view = await fn();
      if (!this.viewCurrent(seq, generation)) return;
      if (opts.undo !== false && before && !this.blindHidden) {
        // During Play, automatic changes (stop management) fold into the one undo
        // point taken when Play started, so Back undoes the whole run.
        if (!this.playing) {
          this.undo.push(before);
          if (this.undo.length > MAX_UNDO) this.undo.shift();
        } else this.pushUndoState(before);
      }
      this.applyView(view);
    } catch (err) {
      if (generation !== this.generation) return;
      toast((err as Error).message, 'error');
      if (opts.rethrow) throw err;
    }
  }

  private engineSettings(): EngineSettings {
    const s = this.meta!.settings;
    return {
      symbol: s.symbol,
      tickSize: s.tickSize,
      pointValue: s.pointValue,
      commissionPerContract: s.commissionPerContract,
      slippageTicks: s.slippageTicks,
      startingBalance: s.startingBalance,
      dailyLossLimit: s.dailyLossLimit,
      ...(s.dailyLossBasis !== undefined ? { dailyLossBasis: s.dailyLossBasis } : {}),
      trailingDrawdown: s.trailingDrawdown,
      profitTarget: s.profitTarget,
      utcOffsetMinutes: s.utcOffsetMinutes,
      dayStartMinutes: s.dayStartMinutes,
      trailingDrawdownMode: s.trailingDrawdownMode,
      anchorMinutes: s.anchorMinutes,
    };
  }

  async placeOrder(req: OrderRequest): Promise<void> {
    this.flushPresent();
    if (!this.meta) return;
    if (this.liveSim && this.sim) {
      try {
        this.sim.place(this.engineSettings(), req);
        this.syncLive(false);
      } catch (err) {
        toast((err as Error).message, 'error');
      }
      return;
    }
    if (this.inFlight) {
      toast(t('pr.busy'));
      return;
    }
    const generation = this.generation;
    this.inFlight = true;
    try {
      await this.mutate(() => sessionsApi.placeOrder(this.meta!.id, req));
    } finally {
      if (generation === this.generation) this.inFlight = false;
    }
  }

  private async modifyOrderPrice(orderId: number, price: number): Promise<void> {
    this.flushPresent();
    if (!this.meta || !this.state) throw new Error('no session');
    if (this.liveSim && this.sim) {
      try {
        this.sim.modify(this.engineSettings(), orderId, { price }, this.cursorTime);
        this.syncLive(false);
      } catch (err) {
        toast((err as Error).message, 'error');
        throw err;
      }
      return;
    }
    if (this.inFlight) {
      toast(t('pr.busy'));
      throw new Error(t('pr.busy'));
    }
    const o = workingOrders(this.state.trading).find((x) => x.id === orderId);
    if (!o) throw new Error('order not found');
    const change: OrderChange = o.role === 'entry' ? { price } : { price };
    await this.mutate(() => sessionsApi.modifyOrder(this.meta!.id, orderId, change), {
      rethrow: true,
    });
  }

  /** Auto break-even / trailing stop: tighten the protective stop after a bar close. */
  private async manageStop(recordUndo = true): Promise<void> {
    const st = getSettings();
    if ((st.breakEvenTicks === null && st.trailTicks === null) || !this.meta || !this.state) return;
    const tr = this.state.trading;
    const stop = protectiveStop(tr);
    if (!stop || !tr.position || !tr.openTrade) return;
    const side = tr.position.qty > 0 ? 'long' : 'short';
    // Best close since the position opened, from revealed bars (plus committed sim bars when live).
    let best = tr.position.avgPrice;
    if (this.liveSim && this.sim) {
      for (let i = this.sim.bars.length - 1; i >= 0; i--) {
        const b = this.sim.bars[i]!;
        if (b.time + this.baseTf <= tr.openTrade.openTime) break;
        const c = b.close;
        best = side === 'long' ? Math.max(best, c) : Math.min(best, c);
      }
    }
    for (let i = this.bars.length - 1; i >= 0 && this.bars[i]!.time >= tr.openTrade.openTime; i--) {
      const c = this.bars[i]!.close;
      best = side === 'long' ? Math.max(best, c) : Math.min(best, c);
    }
    const want = managedStop(
      {
        breakEvenTicks: st.breakEvenTicks,
        breakEvenOffset: st.breakEvenOffset,
        trailTicks: st.trailTicks,
      },
      side,
      tr.position.avgPrice,
      stop.price!,
      best,
      this.meta.settings.tickSize,
    );
    if (want === null) return;
    // A stop on the wrong side of the last close would fill at once: leave it.
    if (side === 'long' ? want >= tr.lastClose : want <= tr.lastClose) return;
    if (this.liveSim && this.sim) {
      this.sim.modify(this.engineSettings(), stop.id, { price: want }, this.cursorTime);
      this.syncLive(false);
      return;
    }
    await this.mutate(() => sessionsApi.modifyOrder(this.meta!.id, stop.id, { price: want }), {
      undo: recordUndo,
    });
  }

  // ---------------------------------------------------------------- rewind / save points
  private async restore(state: SessionStateDto): Promise<boolean> {
    if (!this.meta || this.inFlight) return false;
    this.exitLiveSim();
    const generation = this.generation;
    this.flushPresent();
    this.pause();
    this.inFlight = true;
    try {
      const r = await sessionsApi.restoreState(this.meta.id, state);
      if (generation !== this.generation) return false;
      this.claimView();
      this.bars = r.bars;
      this.applyView(r);
      if (this.state) forgetTapeAfter(this.tape, this.state.cursor);
      this.resetCharts();
      return true;
    } catch (err) {
      if (generation === this.generation) toast((err as Error).message, 'error');
      return false;
    } finally {
      if (generation === this.generation) this.inFlight = false;
    }
  }

  async rewind(): Promise<void> {
    if (this.blindHidden) return toast(t('v1.rewindBlind'));
    const undo = this.undo;
    const prev = undo.pop();
    if (!prev) return toast(t('v1.rewindNone'));
    if (!(await this.restore(prev))) undo.push(prev);
  }

  /** Hide the latest practice bar and put the book back to the state that left it. */
  async stepBackBar(): Promise<void> {
    if (!this.meta || !this.state) return;
    if (this.blindHidden) return toast(t('v1.rewindBlind'));
    if (this.inFlight) return toast(t('pr.busy'));
    if (!this.barsAligned()) return toast(t('pr.barBackNone'));
    const prev = previousPracticeCursor(this.bars, this.state.cursor, this.meta.settings);
    if (prev === null) return toast(t('pr.barBackNone'));
    const snap = this.tape.get(prev);
    if (!snap || snap.cursor >= this.state.cursor) return toast(t('pr.barBackNone'));
    await this.restore(snap);
  }

  /**
   * Move the cursor to the chart candle that contains `barTime` and hide everything after it.
   * The book is a snapshot from this visit, not a new fill pass.
   */
  private async replayFromBar(barTime: number, barSeconds: number): Promise<void> {
    if (!this.meta || !this.state) return;
    if (this.blindHidden) return toast(t('v1.rewindBlind'));
    if (this.inFlight) return toast(t('pr.busy'));
    if (!this.barsAligned()) return toast(t('pr.replayMissing'));
    const idx = replayCursorForBarTime(
      this.bars,
      this.state.cursor,
      barTime,
      barSeconds,
      this.aggOpts(),
    );
    if (idx === null) return toast(t('pr.replayMissing'));
    const opts = this.aggOpts();
    const bucket = bucketStart(this.bars[idx]!.time, barSeconds, opts);
    let snap = this.tape.get(idx) ?? null;
    if (!snap) {
      const near = tapeAtOrBefore(this.tape, idx);
      if (
        near &&
        near.cursor < this.bars.length &&
        bucketStart(this.bars[near.cursor]!.time, barSeconds, opts) === bucket
      )
        snap = near;
    }
    if (!snap) return toast(t('pr.replayMissing'));
    if (snap.cursor === this.state.cursor) return toast(t('pr.replayHereNow'));
    await this.restore(snap);
  }

  private barsAligned(): boolean {
    return !!this.state && this.bars.length > 0 && this.bars.length - 1 === this.state.cursor;
  }

  /** Slice a multi-bar step into practice-bar states when the local replay matches the server. */
  private recordAdvance(before: SessionStateDto, after: SessionStateDto): void {
    if (!this.meta) return;
    noteTape(this.tape, before);
    const aligned =
      this.bars.length - 1 === after.cursor &&
      before.cursor >= 0 &&
      before.cursor < this.bars.length &&
      before.cursor < after.cursor;
    if (aligned) {
      const frames = practiceFrames(this.bars, this.meta.settings, before, after.cursor);
      // Local replay reaches the end of the visible prefix even when the dataset
      // continues. Keep only intermediate frames and use the server's last state.
      const last = frames.pop();
      if (
        last &&
        last.cursor === after.cursor &&
        (last.status === after.status ||
          (last.status === 'finished' && after.status === 'active')) &&
        last.trading.nextId === after.trading.nextId &&
        last.trading.fills.length === after.trading.fills.length
      ) {
        for (const frame of frames) noteTape(this.tape, frame);
      }
    }
    noteTape(this.tape, after);
  }

  private canStepBackBar(): boolean {
    if (!this.state || !this.meta || this.blindHidden || !this.barsAligned()) return false;
    const prev = previousPracticeCursor(this.bars, this.state.cursor, this.meta.settings);
    return prev !== null && this.tape.has(prev);
  }

  private closeBarMenu(): void {
    if (this.barMenuCloser) document.removeEventListener('pointerdown', this.barMenuCloser, true);
    this.barMenuCloser = undefined;
    this.barMenu?.remove();
    this.barMenu = undefined;
    closeContextMenu();
  }

  private pxText(price: number): string {
    const tick = this.meta?.settings.tickSize ?? 0.01;
    return price.toFixed(tickDecimals(tick));
  }

  private quoteAround(last: number): { bid: number; ask: number } {
    const tick = this.meta?.settings.tickSize ?? 0.01;
    const spread = Math.max(1, getSettings().spreadTicks);
    const down = Math.floor(spread / 2);
    const up = spread - down;
    let bid = roundToTick(last - down * tick, tick);
    let ask = roundToTick(last + up * tick, tick);
    if (bid <= 0) bid = tick;
    if (ask <= bid) ask = roundToTick(bid + tick, tick);
    return { bid, ask };
  }

  private openChartMenu(pane: ChartPane, hit: ChartContextHit): void {
    this.closeBarMenu();
    if (this.intro || this.drawMode !== null) return;
    const items = this.menuFor(pane, hit);
    if (!items.length) return;
    openContextMenu(hit.clientX, hit.clientY, items);
  }

  private menuFor(pane: ChartPane, hit: ChartContextHit): ContextMenuItem[] {
    if (hit.zone === 'drawing' && hit.drawingId) return this.drawingMenu(hit.drawingId);
    if (hit.zone === 'order' && hit.orderId !== undefined) return this.orderMenu(hit.orderId);
    if (hit.zone === 'position') return this.positionMenu();
    if (hit.zone === 'price') return this.priceAxisMenu(pane);
    if (hit.zone === 'time') return this.timeAxisMenu();
    return this.plotMenu(pane, hit);
  }

  private plotMenu(pane: ChartPane, hit: ChartContextHit): ContextMenuItem[] {
    const last = this.state?.trading.lastClose;
    const tick = this.meta?.settings.tickSize ?? 0.01;
    const price = hit.price === null ? null : roundToTick(hit.price, tick);
    const below = price !== null && last !== undefined && price < last;
    const above = price !== null && last !== undefined && price > last;
    const px = price === null ? '' : this.pxText(price);
    const place = (side: Side, type: OrderType) => {
      if (!this.side || price === null) return;
      void this.placeOrder(this.side.orderAt(side, type, price));
    };
    const item = (
      id: string,
      label: string,
      onSelect: () => void,
      extra: Partial<ContextMenuItem> = {},
    ): ContextMenuItem => ({ id, label, onSelect, ...extra });
    return [
      item('buy-limit', t('v1.ctxBuyLimit', { price: px }), () => place('buy', 'limit'), {
        disabled: !below,
      }),
      item('sell-stop', t('v1.ctxSellStop', { price: px }), () => place('sell', 'stop'), {
        disabled: !below,
      }),
      item('sell-limit', t('v1.ctxSellLimit', { price: px }), () => place('sell', 'limit'), {
        disabled: !above,
      }),
      item('buy-stop', t('v1.ctxBuyStop', { price: px }), () => place('buy', 'stop'), {
        disabled: !above,
      }),
      item('hline', t('v1.ctxHline', { price: px }), () => this.addHline(price), {
        disabled: price === null,
      }),
      item(
        'replay',
        t('pr.replayHere'),
        () => {
          if (hit.time !== null) void this.replayFromBar(hit.time, pane.tf);
        },
        { testid: 'replay-from-here', disabled: this.blindHidden || hit.time === null },
      ),
      item('jump', t('v1.ctxJump'), () => this.focusJump(), { disabled: this.blindHidden }),
      { id: 'sep1', separator: true },
      item('indicators', t('v1.ctxIndicators'), () => {
        pane.cell.querySelector<HTMLButtonElement>('[data-testid=indicators-toggle]')?.click();
      }),
      item('split', t('v1.ctxSplit'), () => this.toggleSplit()),
      item('magnet', t('v1.ctxMagnet'), () => {
        const s = getSettings();
        saveSettings({ ...s, magnet: !s.magnet });
      }),
      item(
        'drawings',
        t(this.concealDrawings ? 'v1.ctxShowDrawings' : 'v1.ctxHideDrawings'),
        () => {
          this.concealDrawings = !this.concealDrawings;
          this.renderDrawings();
        },
      ),
      item('reset-view', t('v1.ctxResetView'), () => {
        for (const p of this.panes) {
          p.chart.resetPriceScale();
          p.chart.showRecent(150);
        }
      }),
    ];
  }

  private positionMenu(): ContextMenuItem[] {
    const open = !!this.state?.trading.position;
    return [
      {
        id: 'breakeven',
        label: t('v1.ctxBreakeven'),
        disabled: !open,
        onSelect: () => void this.moveStopToBreakeven(),
      },
      {
        id: 'partial',
        label: t('v1.ctxPartial'),
        disabled: !open,
        onSelect: () => void this.partialClose(0.5),
      },
      {
        id: 'reverse',
        label: t('v1.ctxReverse'),
        disabled: !open,
        onSelect: () => void this.reversePosition(),
      },
      {
        id: 'flatten',
        label: t('pr.flatten'),
        shortcut: 'F',
        disabled:
          !this.state?.trading.position &&
          !(this.state && workingOrders(this.state.trading).length),
        onSelect: () => void this.flattenAll(),
      },
    ];
  }

  private orderMenu(orderId: number): ContextMenuItem[] {
    return [
      {
        id: 'edit-order',
        label: t('v1.ctxEditOrder'),
        onSelect: () => this.side?.openModify(orderId),
      },
      {
        id: 'cancel-order',
        label: t('v1.ctxCancelOrder'),
        danger: true,
        onSelect: () => void this.cancelWorking(orderId),
      },
      { id: 'sep-pos', separator: true },
      ...this.positionMenu(),
    ];
  }

  private drawingMenu(id: string): ContextMenuItem[] {
    const d = this.drawings.find((x) => x.id === id);
    if (!d) return [];
    const style = this.flags.style?.[id] ?? {};
    const colors = ['#2962ff', '#089981', '#f23645', '#ff9800', '#9c27b0', '#787b86'];
    const apply = (patch: DrawingStyle) => this.setDrawingStyle(id, patch);
    const locked = this.flags.locked.includes(id);
    const hidden = this.flags.hidden.includes(id);
    return [
      {
        id: 'style',
        label: t('pr.textStyle'),
        swatches: {
          colors,
          color: style.color ?? d.color ?? '#2962ff',
          width: style.width ?? 2,
          dashed: !!style.dashed,
          onColor: (color) => apply({ color }),
          onWidth: (width) => apply({ width }),
          onDashed: (dashed) => apply({ dashed }),
        },
      },
      { id: 'sep-style', separator: true },
      {
        id: 'lock',
        label: t(locked ? 'v1.ctxUnlock' : 'v1.ctxLock'),
        onSelect: () => this.toggleFlag('locked', id),
      },
      {
        id: 'hide',
        label: t(hidden ? 'v1.ctxShow' : 'v1.ctxHide'),
        onSelect: () => this.toggleFlag('hidden', id),
      },
      { id: 'clone', label: t('v1.ctxClone'), onSelect: () => void this.cloneDrawing(id) },
      {
        id: 'delete',
        label: t('lib.delete'),
        danger: true,
        onSelect: () => this.deleteDrawing(id),
      },
    ];
  }

  private priceAxisMenu(pane: ChartPane): ContextMenuItem[] {
    return [
      {
        id: 'auto-scale',
        label: t('v1.ctxAutoScale'),
        onSelect: () => pane.chart.toggleAutoScale(),
      },
      {
        id: 'reset-price',
        label: t('v1.ctxResetPrice'),
        onSelect: () => pane.chart.resetPriceScale(),
      },
      {
        id: 'bid-ask',
        label: t('v1.ctxBidAsk'),
        onSelect: () => {
          const s = getSettings();
          saveSettings({ ...s, showBidAsk: !s.showBidAsk });
          this.decorate();
        },
      },
      {
        id: 'countdown',
        label: t('v1.ctxCountdown'),
        onSelect: () => {
          const s = getSettings();
          saveSettings({ ...s, showBarCountdown: !s.showBarCountdown });
          this.paintCountdown();
        },
      },
    ];
  }

  private timeAxisMenu(): ContextMenuItem[] {
    return [
      {
        id: 'latest',
        label: t('v1.ctxLatest'),
        onSelect: () => {
          for (const p of this.panes) p.chart.scrollToEnd();
        },
      },
      {
        id: 'jump-time',
        label: t('v1.ctxJump'),
        onSelect: () => this.focusJump(),
        disabled: this.blindHidden,
      },
      {
        id: 'reset-time',
        label: t('v1.ctxResetTime'),
        onSelect: () => {
          for (const p of this.panes) p.chart.resetTimeScale();
        },
      },
      { id: 'checkpoint', label: t('v1.checkpoint'), onSelect: () => this.addCheckpoint() },
      { id: 'live-sim', label: t('v1.ctxLiveSim'), onSelect: () => this.setLiveSim(!this.liveSim) },
    ];
  }

  private focusJump(): void {
    const input = this.els.jumpInput as HTMLInputElement | undefined;
    if (!input || input.hidden) return;
    input.focus();
    input.scrollIntoView({ block: 'nearest' });
  }

  private addHline(price: number | null): void {
    if (price === null) return;
    const id = `d${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
    void this.saveDrawings([...this.drawings, { kind: 'hline', id, price }]);
  }

  private toggleFlag(key: 'hidden' | 'locked', id: string): void {
    if (!this.meta) return;
    const set = new Set(this.flags[key]);
    if (set.has(id)) set.delete(id);
    else set.add(id);
    this.flags = { ...this.flags, [key]: [...set] };
    writeDrawingFlags(this.meta.id, this.flags);
    this.renderDrawings();
  }

  private setDrawingStyle(id: string, patch: DrawingStyle): void {
    if (!this.meta) return;
    const prev = this.flags.style?.[id] ?? {};
    this.flags = {
      ...this.flags,
      style: { ...this.flags.style, [id]: { ...prev, ...patch } },
    };
    writeDrawingFlags(this.meta.id, this.flags);
    this.renderDrawings();
  }

  private async cloneDrawing(id: string): Promise<void> {
    const src = this.drawings.find((d) => d.id === id);
    if (!src) return;
    const nid = `d${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
    const { width: _w, dashed: _d, ...clean } = src;
    void _w;
    void _d;
    if (this.flags.style?.[id] && this.meta) {
      this.flags = {
        ...this.flags,
        style: { ...this.flags.style, [nid]: { ...this.flags.style[id] } },
      };
      writeDrawingFlags(this.meta.id, this.flags);
    }
    await this.saveDrawings([...this.drawings, { ...clean, id: nid }]);
  }

  async partialClose(fraction: number): Promise<void> {
    const pos = this.state?.trading.position;
    if (!pos) return toast(t('v1.ctxNoPos'));
    const abs = Math.abs(pos.qty);
    const qty = Math.floor(abs * fraction);
    if (qty < 1) return toast(t('v1.ctxPartialSmall'));
    const side: Side = pos.qty > 0 ? 'sell' : 'buy';
    await this.placeOrder({ side, type: 'market', qty });
  }

  async reversePosition(): Promise<void> {
    const pos = this.state?.trading.position;
    if (!pos || !this.side) return toast(t('v1.ctxNoPos'));
    const side: Side = pos.qty > 0 ? 'sell' : 'buy';
    const req = this.side.orderAt(side, 'market', null);
    await this.placeOrder({ ...req, qty: Math.abs(pos.qty) * 2 });
  }

  async moveStopToBreakeven(): Promise<void> {
    if (!this.meta || !this.state) return;
    const tr = this.state.trading;
    const stop = protectiveStop(tr);
    const pos = tr.position;
    if (!stop || !pos || stop.price === null) return toast(t('v1.ctxNoStop'));
    const tick = this.meta.settings.tickSize;
    const dir = pos.qty > 0 ? 1 : -1;
    const be = roundToTick(pos.avgPrice + dir * getSettings().breakEvenOffset * tick, tick);
    if (dir > 0 ? be >= tr.lastClose : be <= tr.lastClose) return toast(t('v1.ctxBeNow'));
    try {
      await this.modifyOrderPrice(stop.id, be);
    } catch {
      /* toast already shown */
    }
  }

  private checkpointList: HTMLElement | undefined;
  private checkpointCard: HTMLElement | undefined;

  private addCheckpoint(): void {
    if (!this.meta || !this.state) return;
    if (this.blindHidden) return toast(t('v1.rewindBlind'));
    if (this.liveSim) return toast(t('v1.checkpointLive'));
    const n = (this.checkpoints.at(-1)?.n ?? 0) + 1;
    this.checkpoints = [
      ...this.checkpoints,
      { n, cursorTime: this.cursorTime, state: this.state },
    ].slice(-50);
    saveCheckpoints(this.meta.id, this.checkpoints);
    this.renderCheckpoints();
    toast(
      t('v1.checkpointSaved', {
        n,
        time: fmtTime(this.cursorTime, this.meta.settings.utcOffsetMinutes),
      }),
    );
  }

  private renderCheckpoints(): void {
    if (!this.checkpointList) return;
    const off = this.meta?.settings.utcOffsetMinutes ?? 0;
    if (!this.checkpoints.length) {
      this.checkpointList.replaceChildren(
        el(
          'li',
          { class: 'muted small', 'data-i18n': 'v1.checkpointNone' },
          t('v1.checkpointNone'),
        ),
      );
      return;
    }
    this.checkpointList.replaceChildren(
      ...[...this.checkpoints].reverse().map((cp) => {
        const go = el(
          'button',
          {
            type: 'button',
            class: 'small',
            'data-i18n': 'v1.checkpointRestore',
            'data-testid': `cp-go-${cp.n}`,
          },
          t('v1.checkpointRestore'),
        );
        go.addEventListener('click', async () => {
          const undo = this.undo;
          if (this.state) undo.push(this.state);
          if (!(await this.restore(cp.state))) undo.pop();
        });
        const del = el(
          'button',
          { type: 'button', class: 'small ghost', 'data-i18n': 'v1.checkpointDelete' },
          t('v1.checkpointDelete'),
        );
        del.addEventListener('click', () => {
          this.checkpoints = this.checkpoints.filter((x) => x.n !== cp.n);
          if (this.meta) saveCheckpoints(this.meta.id, this.checkpoints);
          this.renderCheckpoints();
        });
        const pnl = cp.state.trading.realizedPnl;
        return el(
          'li',
          {},
          el('span', { class: 'num' }, `#${cp.n} · ${fmtTime(cp.cursorTime, off)}`),
          el('span', { class: `num ${pnl > 0 ? 'up' : pnl < 0 ? 'down' : ''}` }, fmtMoney(pnl)),
          go,
          del,
        );
      }),
    );
  }

  private async flattenAll(): Promise<void> {
    this.flushPresent();
    if (!this.meta) return;
    if (this.liveSim && this.sim) {
      if (getSettings().confirmFlatten && !confirm(`${t('pr.flatten')}?`)) return;
      try {
        this.sim.flatten(this.engineSettings());
        this.syncLive(false);
      } catch (err) {
        toast((err as Error).message, 'error');
      }
      return;
    }
    if (this.inFlight) {
      toast(t('pr.busy'));
      return;
    }
    if (getSettings().confirmFlatten && !confirm(`${t('pr.flatten')}?`)) return;
    const generation = this.generation;
    this.inFlight = true;
    try {
      await this.mutate(() => sessionsApi.flatten(this.meta!.id));
    } finally {
      if (generation === this.generation) this.inFlight = false;
    }
  }

  /** First tap on the compact Flatten control only arms it; a second tap confirms. */
  private onFlattenTap(): void {
    const btn = this.flattenBtn;
    if (!btn) return;
    this.flushPresent();
    if (this.inFlight && !(this.liveSim && this.sim)) {
      toast(t('pr.busy'));
      return;
    }
    if (btn.classList.contains('armed')) {
      this.disarmFlatten();
      void this.flattenAll();
      return;
    }
    btn.classList.add('armed');
    btn.textContent = t('v1.flattenConfirm');
    btn.setAttribute('aria-pressed', 'true');
    btn.setAttribute('aria-label', t('v1.flattenHint'));
    toast(t('v1.flattenHint'));
    clearTimeout(this.flattenArmTimer);
    this.flattenArmTimer = setTimeout(() => this.disarmFlatten(), FLATTEN_ARM_MS);
  }

  private disarmFlatten(): void {
    clearTimeout(this.flattenArmTimer);
    this.flattenArmTimer = undefined;
    const btn = this.flattenBtn;
    if (!btn) return;
    btn.classList.remove('armed');
    btn.textContent = t('v1.flatten');
    btn.setAttribute('aria-pressed', 'false');
    btn.removeAttribute('aria-label');
  }

  /** A tap anywhere except Flatten itself cancels an armed close. */
  private watchFlattenArm(): void {
    if (this.flattenWatchInstalled || typeof window === 'undefined') return;
    this.flattenWatchInstalled = true;
    window.addEventListener(
      'pointerdown',
      (e) => {
        const btn = this.flattenBtn;
        if (!btn?.classList.contains('armed')) return;
        const target = e.target;
        if (target instanceof Node && btn.contains(target)) return;
        this.disarmFlatten();
      },
      true,
    );
  }

  // ---------------------------------------------------------------- phone panels
  private sheetOpen = false;
  /** Rail drawer (phone / tablet portrait). Closes on a tap outside, Escape or its ✕. */
  private setSheet(on: boolean): void {
    this.sheetOpen = on;
    document.body.classList.toggle('sheet-open', on);
    this.els.sheetBtn?.setAttribute('aria-expanded', String(on));
    if (on)
      overlays.opened({
        id: 'sheet',
        contains: (n) => !!this.side?.root.contains(n) || !!this.els.sheetBtn?.contains(n),
        close: () => this.setSheet(false),
      });
    else overlays.closed('sheet');
  }

  /** Bottom panel opened from a tab: on phones it is an overlay that folds on an outside tap. */
  private bottomOpened(): void {
    if (!window.matchMedia?.('(max-width: 899px), (max-height: 520px)').matches) return;
    overlays.opened({
      id: 'bottom',
      contains: (n) => !!this.els.bottom?.contains(n),
      close: () => this.bottom?.setExpanded(false),
    });
  }

  // ---------------------------------------------------------------- compact trade bar (phone / tablet)
  private pnlChip: HTMLElement | undefined;
  private tradeQty: HTMLInputElement | undefined;
  private buildTradeBar(): HTMLElement {
    const qty = el('input', {
      type: 'number',
      min: '1',
      max: '10000',
      step: '1',
      value: String(getSettings().qtyPresets[0] ?? 1),
      inputmode: 'numeric',
      'aria-label': t('pr.qty'),
      'data-testid': 'tb-qty',
    });
    this.tradeQty = qty;
    const order = (side: 'buy' | 'sell') => {
      const q = Math.max(1, Math.floor(Number(qty.value) || 1));
      void this.side?.submitWith(side, q);
    };
    const buy = el(
      'button',
      { type: 'button', class: 'buy', 'data-testid': 'tb-buy' },
      t('pr.buy'),
    );
    buy.addEventListener('click', () => order('buy'));
    const sell = el(
      'button',
      { type: 'button', class: 'sell', 'data-testid': 'tb-sell' },
      t('pr.sell'),
    );
    sell.addEventListener('click', () => order('sell'));
    const flat = el(
      'button',
      { type: 'button', class: 'flat', 'data-testid': 'tb-flatten', 'aria-pressed': 'false' },
      t('v1.flatten'),
    );
    this.flattenBtn = flat;
    this.watchFlattenArm();
    flat.addEventListener('click', () => this.onFlattenTap());
    const back = el(
      'button',
      { type: 'button', 'aria-label': t('v1.rewind'), 'data-testid': 'tb-back' },
      '|◀',
    );
    back.addEventListener('click', () => void this.rewind());
    const barBack = el(
      'button',
      {
        type: 'button',
        'aria-label': t('pr.barBackTitle'),
        'data-i18n-aria': 'pr.barBackTitle',
        'data-testid': 'tb-bar-back',
        title: t('pr.barBackTitle'),
      },
      '◀|',
    );
    barBack.addEventListener('click', () => void this.stepBackBar());
    this.els.tbBarBack = barBack;
    const next = el(
      'button',
      { type: 'button', 'aria-label': t('pr.step'), 'data-testid': 'tb-step' },
      '▶|',
    );
    next.addEventListener('click', () => void this.stepBars(1));
    const ten = el('button', { type: 'button', 'data-testid': 'tb-step10' }, '+10');
    ten.addEventListener('click', () => void this.stepBars(10));
    const playBtn = el(
      'button',
      {
        type: 'button',
        class: 'primary',
        'data-testid': 'tb-play',
        'aria-label': t('pr.play'),
        'aria-pressed': 'false',
      },
      '▶',
    );
    playBtn.addEventListener('click', () => (this.playing ? this.pause() : this.play()));
    this.els.tbPlay = playBtn;
    // Same row as Play: a second row steals the chart height the landscape fit depends on.
    const speed = this.bindSpeedSelect('tb-speed');
    return el(
      'div',
      { class: 'trade-bar', 'data-testid': 'trade-bar' },
      el('div', { class: 'tb-replay' }, back, barBack, playBtn, next, ten, speed),
      el(
        'div',
        { class: 'tb-order' },
        sell,
        qty,
        buy,
        el('span', { class: 'tb-sep', 'aria-hidden': 'true' }),
        flat,
      ),
    );
  }

  private renderPnl(): void {
    if (!this.state || !this.meta || !this.pnlChip) return;
    const tr = this.state.trading;
    const s = this.meta.settings;
    const open = unrealizedPnl(tr, s.pointValue);
    const equity = sessionEquity(s, this.state);
    const total = tr.realizedPnl + open;
    const pos = tr.position ? `${tr.position.qty > 0 ? '+' : ''}${tr.position.qty}` : t('v1.flat');
    this.pnlChip.textContent = `${pos} · ${t('v1.pnl')} ${fmtMoney(total)}`;
    this.pnlChip.className = `pnl-chip num ${total > 0 ? 'up' : total < 0 ? 'down' : ''}`;
    if (this.kpiStrip) {
      const item = (label: string, val: string, cls = '', testid = '') =>
        el(
          'div',
          { class: 'kpi-item', ...(testid ? { 'data-testid': testid } : {}) },
          el('span', { class: 'kpi-k' }, label),
          el('span', { class: `kpi-v ${cls}` }, val),
        );
      const dd = trailingFloor(s, this.state);
      const mllRoom = dd !== null ? equity - dd : null;
      this.kpiStrip.replaceChildren(
        item(t('pr.equity'), fmtMoney(equity), '', 'kpi-equity'),
        item('uPnL', fmtMoney(open), open > 0 ? 'up' : open < 0 ? 'down' : '', 'kpi-upnl'),
        item(
          'rPnL',
          fmtMoney(tr.realizedPnl),
          tr.realizedPnl > 0 ? 'up' : tr.realizedPnl < 0 ? 'down' : '',
          'kpi-rpnl',
        ),
        ...(mllRoom !== null
          ? [item('MLL', fmtMoney(mllRoom), mllRoom <= 0 ? 'down' : '', 'kpi-dd')]
          : []),
      );
    }
  }

  // ---------------------------------------------------------------- state
  private applyView(view: SessionViewDto): void {
    if (view.session) this.meta = view.session;
    if (view.state.status !== 'active' && this.state?.status !== view.state.status) this.pause();
    this.state = view.state;
    this.cursorTime = view.cursorTime;
    noteTape(this.tape, view.state);
    this.render();
  }

  private pushBars(revealed: Bar[]): void {
    for (const b of revealed) this.bars.push(b);
  }

  /** Chart only. Session bars are already committed, so a replayed paint must not push them again. */
  private paintBars(revealed: Bar[]): void {
    for (const b of revealed) {
      for (const p of this.panes) p.chart.updateBar(p.agg.push(b).bar);
    }
  }

  private appendBars(revealed: Bar[]): void {
    this.pushBars(revealed);
    this.paintBars(revealed);
  }

  /**
   * Source bars to advance `n` practice bars. With a TF÷3 source (20s under 1m, 100s under
   * 5m, 300s under 15m), "Next bar" finishes the forming practice bar and then reveals `n`
   * whole ones. A market order placed now fills at the open of the next practice bar, so
   * one press is enough to see the fill. The chart still paints each source bar.
   * shortcut: assumes no missing source bars inside a practice bar (gaps make it land a few
   * bars early or late; the next press realigns), upgrade if real tick data has gaps.
   */
  private practiceSteps(n: number): number {
    const ptf = this.meta?.settings.practiceTimeframeSeconds;
    const last = this.bars.at(-1);
    if (!ptf || !last || ptf <= this.baseTf) return n;
    const perBar = Math.max(1, Math.round(ptf / this.baseTf));
    const inBar = Math.round(
      (last.time - bucketStart(last.time, ptf, this.aggOpts())) / this.baseTf,
    );
    const toClose = Math.max(0, perBar - 1 - inBar);
    return toClose + n * perBar;
  }

  /** Step `n` practice bars (the buttons, keys and play all count in practice bars). */
  async stepBars(n: number): Promise<void> {
    if (this.liveSim) {
      await this.advanceLive(this.practiceSteps(n) * DEFAULT_TICKS_PER_BAR);
      return;
    }
    await this.step(this.practiceSteps(n));
  }

  async step(count: number): Promise<void> {
    if (!this.meta || this.inFlight) return;
    this.flushPresent();
    const generation = this.generation;
    this.inFlight = true;
    const before = this.state;
    try {
      const r = await sessionsApi.step(this.meta.id, count);
      if (generation !== this.generation) return;
      // This snapshot wins over edits still in flight. Stop management runs
      // before inFlight clears, and the forming timer never writes session state again.
      this.claimView();
      if (before && !this.blindHidden) this.pushUndoState(before);
      this.pushBars(r.revealed);
      if (before) this.recordAdvance(before, r.state);
      this.applyView(r);
      if (generation !== this.generation) return;
      this.presentChart(r.revealed);
      if (r.revealed.length > 0) {
        await this.manageStop(false);
      }
      if (generation !== this.generation) return;
      if (r.state.status === 'finished' || r.revealed.length === 0) this.pause();
    } catch (err) {
      if (generation !== this.generation) return;
      this.pause();
      toast((err as Error).message, 'error');
    } finally {
      if (generation === this.generation) this.inFlight = false;
    }
  }

  /**
   * Paint a practice step's source bars so the candle forms. The step view is already
   * committed; more than one practice bar (+10, a fast play burst) paints at once.
   * The timer must not apply that view again — a cancel, edit, flatten, or play can
   * land while the candle is still drawing.
   */
  private presentChart(revealed: Bar[]): void {
    const generation = this.generation;
    if (revealed.length <= 1 || revealed.length > 12) {
      this.paintBars(revealed);
      return;
    }
    const token = this.presentToken;
    let i = 0;
    const gap = this.formingGapMs(revealed.length);
    const paintRest = () => {
      if (generation !== this.generation) return;
      if (i < revealed.length) this.paintBars(revealed.slice(i));
      i = revealed.length;
      this.presentTimer = undefined;
      this.finishPresent = undefined;
    };
    this.finishPresent = paintRest;
    const pump = () => {
      if (token !== this.presentToken || generation !== this.generation) return;
      this.paintBars([revealed[i]!]);
      i += 1;
      if (i >= revealed.length) {
        this.presentTimer = undefined;
        this.finishPresent = undefined;
        return;
      }
      this.presentTimer = setTimeout(pump, gap);
    };
    pump();
  }

  /**
   * Gap between forming paints. The first source bar paints immediately; the other
   * `count - 1` gaps use the whole budget (`budget / (count - 1)`), so the candle
   * keeps building until the next bar instead of finishing early and sitting idle.
   * There is no 16ms floor and no 140ms cap.
   * Playing budget is `clamp(1000/speed, 48, 1600)` ms. One Next uses a 420ms beat.
   * Play stays blocked on `presentTimer` until the last paint — it does not fetch
   * the next bar while this candle is still drawing.
   */
  private formingGapMs(count: number): number {
    const budget = this.playing ? Math.max(48, Math.min(1600, 1000 / this.speed)) : 420;
    return budget / Math.max(1, count - 1);
  }

  /** Catch the chart up to bars already committed. Does not write session state. */
  private flushPresent(): void {
    const finish = this.finishPresent;
    if (this.presentTimer !== undefined) clearTimeout(this.presentTimer);
    this.presentTimer = undefined;
    this.presentToken += 1;
    this.finishPresent = undefined;
    finish?.();
  }

  /** Drop a forming paint when closing the session. */
  private cancelPresent(): void {
    if (this.presentTimer !== undefined) clearTimeout(this.presentTimer);
    this.presentTimer = undefined;
    this.presentToken += 1;
    this.finishPresent = undefined;
  }

  private async jump(): Promise<void> {
    this.exitLiveSim();
    if (!this.meta || this.inFlight) return;
    const generation = this.generation;
    const id = this.meta.id;
    const time = fromLocalInput(
      (this.els.jumpInput as HTMLInputElement).value,
      this.meta.settings.utcOffsetMinutes,
    );
    if (!Number.isFinite(time)) return;
    this.flushPresent();
    // A time at or before the cursor replays from that bar (future hidden).
    if (this.state && time <= this.cursorTime) {
      const tf = this.meta.settings.practiceTimeframeSeconds ?? this.baseTf;
      await this.replayFromBar(time, tf);
      return;
    }
    const before = this.state;
    this.pause();
    this.inFlight = true;
    try {
      const r = await sessionsApi.jump(id, time);
      if (generation !== this.generation) return;
      if (r.truncated) {
        await this.open(id);
        return;
      }
      this.claimView();
      this.appendBars(r.revealed);
      if (before) this.recordAdvance(before, r.state);
      this.applyView(r);
      for (const p of this.panes) p.chart.scrollToEnd();
    } catch (err) {
      if (generation !== this.generation) return;
      toast((err as Error).message, 'error');
    } finally {
      if (generation === this.generation) this.inFlight = false;
    }
  }

  /**
   * First open of a new session only. An inactive session consumes the arm and stays stopped.
   * Skip and the end of "1" both call play(); closing the session, or leaving Practice,
   * cancels without playing.
   */
  private startCountdown(): void {
    if (this.state?.status !== 'active') return;
    const generation = this.generation;
    this.dismissCountdown();
    this.intro = mountCountdown(this.root, {
      onComplete: () => {
        this.intro = undefined;
        if (generation !== this.generation) return;
        // The overlay lives inside the Practice view, so hiding that tab would
        // otherwise let the timer start Play while the user is in Library.
        if (document.getElementById('view-practice')?.classList.contains('active') !== true) return;
        this.play();
      },
    });
  }

  private dismissCountdown(): void {
    const current = this.intro;
    this.intro = undefined;
    current?.cancel();
  }

  /** The Practice tab was hidden. Drop the intro and do not start Play. */
  cancelIntro(): void {
    this.dismissCountdown();
  }

  /** While playing, one undo point per play run (the state when Play was pressed). */
  private playUndoTaken = false;
  private pushUndoState(st: SessionStateDto): void {
    if (this.playing) {
      if (this.playUndoTaken) return;
      this.playUndoTaken = true;
    }
    this.undo.push(st);
    if (this.undo.length > MAX_UNDO) this.undo.shift();
  }

  play(): void {
    // A click on Play, or the end of the intro, must not leave a second timer running.
    this.dismissCountdown();
    if (!this.meta || this.state?.status === 'finished') return;
    if (this.liveSim) {
      this.startLiveTimer();
      return;
    }
    this.playUndoTaken = false;
    this.playing = true;
    this.carry = 0;
    this.timer = setInterval(() => {
      this.carry += (this.speed * TICK_MS) / 1000;
      const n = Math.floor(this.carry);
      // While a practice bar is still painting, keep the clock but don't fetch the next
      // one. The paints already fill this bar's budget; fetching early would cut the build.
      if (n < 1 || this.inFlight || this.presentTimer) return;
      // Speed is practice bars per second (one 1m bar on 10s data), like Next and +10.
      const bars = n;
      this.carry -= bars;
      // The step route accepts at most 5000 source bars per call.
      void this.step(Math.min(this.practiceSteps(bars), 5000));
    }, TICK_MS);
    this.renderPlay();
  }

  pause(): void {
    this.playing = false;
    clearInterval(this.timer);
    this.renderPlay();
  }

  private renderPlay(): void {
    const label = t(this.playing ? 'pr.pause' : 'pr.play');
    const b = this.els.play;
    if (b) {
      b.dataset.i18n = this.playing ? 'pr.pause' : 'pr.play';
      b.textContent = label;
      b.setAttribute('aria-pressed', String(this.playing));
    }
    const tb = this.els.tbPlay;
    if (tb) {
      // Pause bars while playing, play triangle when stopped; the label says the same.
      tb.textContent = this.playing ? '❚❚' : '▶';
      tb.setAttribute('aria-label', label);
      tb.setAttribute('aria-pressed', String(this.playing));
      tb.classList.toggle('playing', this.playing);
    }
    this.renderReplayState();
  }

  private renderReplayState(): void {
    const node = this.els.replayState;
    if (!node) return;
    if (this.liveSim) {
      node.dataset.state = this.playing ? 'playing' : 'paused';
      node.textContent = this.playing
        ? `${t('sim.live')} · ${t('sim.badge')} · ${this.speed}×`
        : `${t('sim.live')} · ${t('sim.badge')}`;
      return;
    }
    const ended = this.state?.status === 'finished';
    const mode = this.playing ? 'playing' : ended ? 'ended' : 'paused';
    node.dataset.state = mode;
    node.textContent = this.playing
      ? `${t('pr.replayStatePlaying')} · ${this.speed}×`
      : t(mode === 'ended' ? 'pr.replayStateEnded' : 'pr.replayStatePaused');
  }

  private simToggle(): HTMLElement {
    const btn = el(
      'button',
      {
        type: 'button',
        class: 'ghost',
        'data-testid': 'sim-toggle',
        'aria-pressed': 'false',
        'data-i18n': 'sim.live',
        'data-i18n-title': 'sim.note',
        title: t('sim.note'),
      },
      t('sim.live'),
    );
    btn.addEventListener('click', () => this.setLiveSim(!this.liveSim));
    const badge = el(
      'span',
      { class: 'badge synth', 'data-testid': 'sim-badge', 'data-i18n': 'sim.badge' },
      t('sim.badge'),
    );
    badge.hidden = true;
    const note = el(
      'span',
      {
        class: 'muted sim-note',
        'data-testid': 'sim-note',
        'data-i18n': 'sim.note',
        title: t('sim.note'),
      },
      t('sim.note'),
    );
    note.hidden = true;
    this.els.simToggle = btn;
    this.els.simBadge = badge;
    this.els.simNote = note;
    return el(
      'span',
      { class: 'sim-toggle', role: 'group', 'aria-label': t('sim.toggle') },
      btn,
      badge,
      note,
    );
  }

  private renderSimChrome(): void {
    const btn = this.els.simToggle as HTMLButtonElement | undefined;
    if (btn) {
      btn.setAttribute('aria-pressed', String(this.liveSim));
      const key = this.liveSim ? 'sim.replay' : 'sim.live';
      btn.dataset.i18n = key;
      btn.textContent = t(key);
      btn.title = t('sim.note');
    }
    const badge = this.els.simBadge;
    if (badge) badge.hidden = !this.liveSim;
    const note = this.els.simNote;
    if (note) note.hidden = !this.liveSim;
  }

  private setLiveSim(on: boolean): void {
    if (on === this.liveSim) return;
    this.pause();
    if (!on) {
      this.exitLiveSim();
      this.render();
      return;
    }
    if (this.inFlight) return toast(t('pr.busy'));
    if (this.blindHidden || !this.state || !this.meta) {
      toast(t('sim.unavailable'));
      return;
    }
    this.flushPresent();
    this.replaySnapshot = structuredClone(this.state);
    this.replayCursor = this.cursorTime;
    this.sim = new LiveSim(
      this.state,
      liveSimSeed(this.meta.datasetId, this.meta.id),
      this.cursorTime,
    );
    this.simFrom = this.cursorTime + 1;
    this.simBuffer = [];
    this.priorLive.clear();
    this.liveSim = true;
    this.renderSimChrome();
    this.render();
  }

  private exitLiveSim(): void {
    if (!this.liveSim) return;
    this.pause();
    this.liveSim = false;
    this.sim?.bars.splice(0);
    this.sim = null;
    this.inFlight = false;
    this.simBuffer = [];
    this.priorLive.clear();
    if (this.replaySnapshot) {
      this.state = this.replaySnapshot;
      this.cursorTime = this.replayCursor;
    }
    this.replaySnapshot = undefined;
    this.resetCharts();
    this.renderSimChrome();
  }

  private startLiveTimer(): void {
    if (!this.sim) return;
    this.playing = true;
    this.carry = 0;
    this.timer = setInterval(() => {
      if (this.inFlight) return;
      const perSec = this.speed * DEFAULT_TICKS_PER_BAR;
      this.carry += (perSec * TICK_MS) / 1000;
      const n = Math.floor(this.carry);
      if (n < 1) return;
      this.carry -= n;
      void this.advanceLive(n);
    }, TICK_MS);
    this.renderPlay();
  }

  private async fetchSimBar(sim: LiveSim): Promise<Bar | null> {
    if (!this.meta) return null;
    const revealedUntil = this.bars.at(-1)?.time ?? this.cursorTime;
    const blind = this.meta.settings.blind;
    for (;;) {
      while (this.simBuffer.length) {
        const next = this.simBuffer.shift()!;
        if (next.time > revealedUntil) return next;
      }
      const r = await api.barsFrom(
        this.meta.datasetId,
        simBarQueryFrom(this.simFrom, blind),
        SIM_BAR_PREFETCH,
      );
      if (this.sim !== sim || !r.bars.length) return null;
      const bars = alignFetchedSimBars(r.bars, blind, this.meta.settings.tickSize);
      this.simFrom = bars[bars.length - 1]!.time + 1;
      const fresh = bars.filter((b) => b.time > revealedUntil);
      if (!fresh.length) continue;
      this.simBuffer.push(...fresh);
    }
  }

  private paintLiveBarOnPane(p: ChartPane, source: Bar, commit: boolean): void {
    if (!this.meta) return;
    const opts = this.aggOpts();
    const bucket = bucketStart(source.time, p.tf, opts);
    const key = `${p.tf}:${bucket}`;
    let prior = this.priorLive.get(key);
    if (prior === undefined) {
      prior =
        aggregateBars(
          this.bars.filter((b) => bucketStart(b.time, p.tf, opts) === bucket),
          p.tf,
          opts,
        ).at(-1) ?? null;
      this.priorLive.set(key, prior);
    }
    const merged: Bar = !prior
      ? { ...source, time: bucket }
      : {
          time: bucket,
          open: prior.open,
          high: Math.max(prior.high, source.high),
          low: Math.min(prior.low, source.low),
          close: source.close,
          volume: prior.volume + source.volume,
        };
    p.chart.updateBar(merged);
    if (commit) this.priorLive.set(key, merged);
  }

  private paintLiveBar(source: Bar, commit: boolean): void {
    if (!this.meta) return;
    // Panes with the same timeframe share priorLive. Advance it only on the last paint.
    for (const p of this.panes) {
      const last = this.panes.findLast((other) => other.tf === p.tf);
      this.paintLiveBarOnPane(p, source, commit && p === last);
    }
  }

  private syncLive(paint: boolean): void {
    if (!this.sim) return;
    this.state = this.sim.state;
    const time = this.sim.lastTime;
    if (time !== undefined) this.cursorTime = time;
    if (paint && !this.sim.idle) {
      const forming = this.sim.forming();
      if (forming) this.paintLiveBar(forming, false);
    }
    this.render();
  }

  private async advanceLive(n: number): Promise<void> {
    if (!this.sim || !this.meta || this.inFlight || n < 1) return;
    const sim = this.sim;
    this.inFlight = true;
    try {
      let left = n;
      while (left > 0 && this.sim === sim) {
        if (sim.idle) {
          const bar = await this.fetchSimBar(sim);
          if (this.sim !== sim) return;
          if (!bar) {
            this.pause();
            toast(t('sim.ended'));
            return;
          }
          sim.loadBar(bar, this.baseTf, this.meta.settings.tickSize);
        }
        const completed = sim.step(this.engineSettings());
        left--;
        if (completed) this.paintLiveBar(completed, true);
        this.state = sim.state;
        if (sim.lastTime !== undefined) this.cursorTime = sim.lastTime;
        if (sim.state.status !== 'active') {
          this.pause();
          this.syncLive(true);
          return;
        }
        if (completed) await this.manageStop();
      }
      if (this.sim === sim) this.syncLive(true);
    } catch (err) {
      if (this.sim !== sim) return;
      this.pause();
      if (err instanceof ApiError && err.status === 423) toast(t('sim.unavailable'));
      else toast((err as Error).message, 'error');
    } finally {
      if (this.sim === sim) this.inFlight = false;
    }
  }

  private async cancelWorking(orderId: number): Promise<void> {
    if (this.liveSim && this.sim) {
      try {
        this.sim.cancel(orderId);
        this.syncLive(false);
      } catch (err) {
        toast((err as Error).message, 'error');
      }
      return;
    }
    if (!this.meta) return;
    await this.mutate(() => sessionsApi.cancelOrder(this.meta!.id, orderId));
  }

  private async modifyWorking(orderId: number, change: OrderChange): Promise<void> {
    if (this.liveSim && this.sim) {
      try {
        this.sim.modify(this.engineSettings(), orderId, change, this.cursorTime);
        this.syncLive(false);
      } catch (err) {
        toast((err as Error).message, 'error');
        throw err;
      }
      return;
    }
    if (!this.meta) return;
    await this.mutate(() => sessionsApi.modifyOrder(this.meta!.id, orderId, change), {
      rethrow: true,
    });
  }

  // ---------------------------------------------------------------- render
  private buildQuickTrade(): HTMLElement {
    const sell = el(
      'button',
      { type: 'button', class: 'qt-sell', 'data-testid': 'qt-sell' },
      t('v1.qtSell'),
    );
    const buy = el(
      'button',
      { type: 'button', class: 'qt-buy', 'data-testid': 'qt-buy' },
      t('v1.qtBuy'),
    );
    const dec = el(
      'button',
      { type: 'button', class: 'qt-step', 'data-testid': 'qt-qty-dec' },
      '−',
    );
    const inc = el(
      'button',
      { type: 'button', class: 'qt-step', 'data-testid': 'qt-qty-inc' },
      '+',
    );
    const qty = el('input', {
      type: 'number',
      min: '1',
      max: '10000',
      step: '1',
      value: '1',
      class: 'qt-qty num',
      'data-testid': 'qt-qty',
      'aria-label': t('pr.qty'),
    });
    const spread = el('span', { class: 'qt-spread num', 'data-testid': 'qt-spread' }, '1t');
    const pos = el('div', { class: 'qt-pos', 'data-testid': 'qt-pos', hidden: '' });
    const act = (id: string, label: string, fn: () => void) => {
      const b = el('button', { type: 'button', 'data-testid': id }, label);
      b.addEventListener('click', fn);
      return b;
    };
    pos.append(
      act('qt-be', 'BE', () => void this.moveStopToBreakeven()),
      act('qt-half', '50%', () => void this.partialClose(0.5)),
      act('qt-rev', 'REV', () => void this.reversePosition()),
      act('qt-flat', 'Flat', () => void this.flattenAll()),
    );
    sell.addEventListener('click', () => {
      if (!this.side) return;
      this.side.setQty(Number(qty.value) || 1);
      void this.side.submit('sell');
    });
    buy.addEventListener('click', () => {
      if (!this.side) return;
      this.side.setQty(Number(qty.value) || 1);
      void this.side.submit('buy');
    });
    const syncQty = (n: number) => {
      qty.value = String(Math.max(1, n));
      this.side?.setQty(Number(qty.value));
    };
    dec.addEventListener('click', () => syncQty((Number(qty.value) || 1) - 1));
    inc.addEventListener('click', () => syncQty((Number(qty.value) || 1) + 1));
    qty.addEventListener('change', () => syncQty(Number(qty.value) || 1));
    return el(
      'div',
      { class: 'quick-trade', 'data-testid': 'quick-trade' },
      sell,
      spread,
      dec,
      qty,
      inc,
      buy,
      pos,
    );
  }

  private paintQuickTrade(last: number): void {
    const root = this.quickTrade;
    if (!root || !this.meta) return;
    const { bid, ask } = this.quoteAround(last);
    const sell = root.querySelector<HTMLButtonElement>('[data-testid=qt-sell]');
    const buy = root.querySelector<HTMLButtonElement>('[data-testid=qt-buy]');
    const spread = root.querySelector('[data-testid=qt-spread]');
    if (sell) sell.textContent = `${t('v1.qtSell')} ${this.pxText(bid)}`;
    if (buy) buy.textContent = `${t('v1.qtBuy')} ${this.pxText(ask)}`;
    if (spread) spread.textContent = `${getSettings().spreadTicks}t`;
    const pos = this.state?.trading.position;
    const box = root.querySelector<HTMLElement>('[data-testid=qt-pos]');
    if (box) box.hidden = !pos;
    const qty = root.querySelector<HTMLInputElement>('[data-testid=qt-qty]');
    if (qty && document.activeElement !== qty && this.side)
      qty.value = String(this.side.qtyValue());
  }

  private paintCountdown(): void {
    if (!getSettings().showBarCountdown || !this.meta || !this.panes[0]) {
      for (const p of this.panes) p.chart.setCountdown(null);
      return;
    }
    const tf = this.panes[0].tf;
    const start = bucketStart(this.cursorTime, tf, this.aggOpts());
    let left = start + tf - this.cursorTime;
    if (left <= 0) left = tf;
    const m = Math.floor(left / 60);
    const s = left % 60;
    const text = `${m}:${String(s).padStart(2, '0')}`;
    for (const p of this.panes) p.chart.setCountdown(text);
  }

  protected decorate(): void {
    if (!this.state || !this.meta) return;
    const theme = readTheme();
    const tr = this.state.trading;
    const lines: PriceLineSpec[] = workingOrders(tr)
      .filter((o) => o.price !== null)
      .map((o) => ({
        price: o.price!,
        color:
          o.role === 'stop-loss' ? theme.down : o.role === 'take-profit' ? theme.up : theme.accent,
        title: `${o.role === 'entry' ? o.type : o.role === 'stop-loss' ? 'SL' : 'TP'} ${o.side === 'buy' ? '+' : '-'}${o.qty}`,
        dashed: true,
        orderId: o.id,
        role: o.role,
        reference: tr.lastClose,
      }));
    if (tr.position) {
      lines.push({
        price: tr.position.avgPrice,
        color: theme.text,
        title: `${tr.position.qty > 0 ? '+' : ''}${tr.position.qty}`,
        role: 'position',
        axisLabel: false,
      });
    }
    const prefs = getSettings();
    if (prefs.showBidAsk) {
      const { bid, ask } = this.quoteAround(tr.lastClose);
      lines.push(
        {
          price: bid,
          color: withAlpha('#2962ff', 0.85),
          title: 'Bid',
          role: 'bid',
          axisLabel: false,
          lineWidth: 1,
        },
        {
          price: ask,
          color: withAlpha('#f23645', 0.85),
          title: 'Ask',
          role: 'ask',
          axisLabel: false,
          lineWidth: 1,
        },
      );
    }
    // Ghost brackets for both directions (flat only).
    const ghost = prefs.previewBracket && !tr.position ? this.side?.previewBracket() : null;
    if (ghost) {
      const pushGhost = (price: number | null, color: string, title: string) => {
        if (price === null) return;
        lines.push({
          price,
          color: withAlpha(color, 0.45),
          title,
          dashed: true,
          role: 'ghost',
          axisLabel: false,
        });
      };
      pushGhost(ghost.buy.stopLoss, theme.down, 'B SL?');
      pushGhost(ghost.buy.takeProfit, theme.up, 'B TP?');
      pushGhost(ghost.sell.stopLoss, theme.down, 'S SL?');
      pushGhost(ghost.sell.takeProfit, theme.up, 'S TP?');
    }
    this.paintQuickTrade(tr.lastClose);
    this.paintCountdown();
    for (const p of this.panes) {
      const markers: MarkerSpec[] = tr.fills.map((f) => ({
        time: this.snap(p, f.time),
        side: f.side,
        // Short label keeps candles readable; the fill price is on the Fills tab.
        text: `${f.side === 'buy' ? 'B' : 'S'}${f.qty}`,
      }));
      p.chart.setMarkers(markers);
      p.chart.setPriceLines(lines);
    }
  }

  render(): void {
    if (!this.meta || !this.state) return;
    this.intro?.syncLabel();
    const off = this.meta.settings.utcOffsetMinutes;
    const blind = this.meta.settings.blind;
    this.els.clock!.textContent = practiceClockText({
      cursorTime: this.cursorTime,
      startTime: this.meta.startTime,
      utcOffsetMinutes: off,
      blind,
    });
    if (this.blindHidden && this.blindAxisLang !== getLang()) {
      this.blindAxisLang = getLang();
      for (const pane of this.panes) pane.chart.setBlindAxis(true);
    }
    const rb = this.els.revealBanner!;
    if (blind?.revealed && blind.timeShift !== undefined && blind.priceOffset !== undefined) {
      rb.hidden = false;
      rb.textContent = t('pr.revealed', {
        symbol: blind.symbol ?? '',
        start: fmtTime(this.meta.startTime - blind.timeShift, off),
        now: fmtTime(this.cursorTime - blind.timeShift, off),
        sign: blind.priceOffset >= 0 ? '+' : '−',
        offset: String(Math.abs(blind.priceOffset)),
      });
      if (this.els.reveal) this.els.reveal.hidden = true;
    } else {
      rb.hidden = true;
      if (this.els.reveal) this.els.reveal.hidden = !this.blindHidden;
    }
    if (this.els.jumpLabel) this.els.jumpLabel.hidden = this.blindHidden;
    if (this.els.jumpBtn) this.els.jumpBtn.hidden = this.blindHidden;
    if (this.els.jumpGroup) this.els.jumpGroup.hidden = this.blindHidden;
    if (this.els.jumpSep) this.els.jumpSep.hidden = this.blindHidden;
    const ji = this.els.jumpInput as HTMLInputElement | undefined;
    // Leave a focused field alone so a past time can be submitted as "replay from here".
    if (
      ji &&
      document.activeElement !== ji &&
      (!ji.value || fromLocalInput(ji.value, off) <= this.cursorTime)
    )
      ji.value = toLocalInput(this.cursorTime + 3600, off);
    this.els.summary?.setAttribute('aria-label', t('summary.title'));
    this.summary?.update(this.meta.settings, this.state, this.meta.id, this.liveSim);
    const st = this.state.status;
    const banner = this.els.banner!;
    banner.className = `status-banner ${st === 'active' ? '' : `show ${st}`}`;
    banner.textContent =
      st === 'breached'
        ? t('st.breached', { reason: statusReasonText(this.state.statusReason) })
        : st === 'passed'
          ? t('st.passed')
          : st === 'finished'
            ? t('st.finished')
            : '';
    const ended = st === 'finished';
    if (this.els.step) (this.els.step as HTMLButtonElement).disabled = ended;
    if (this.els.step10) (this.els.step10 as HTMLButtonElement).disabled = ended;
    if (this.els.play) (this.els.play as HTMLButtonElement).disabled = ended;
    this.renderReviewControls();
    this.renderDrawings();
    // Ticket first: the chart's bracket preview reads the ticket's current last close.
    this.side?.render(this.meta.settings, this.state);
    this.decorate();
    this.rulesStrip?.render(this.engineSettings(), this.state);
    this.rulesView?.render(this.engineSettings(), this.state, this.cursorTime);
    this.renderPnl();
    const back = this.els.back as HTMLButtonElement | undefined;
    if (back) back.disabled = this.blindHidden || this.undo.length === 0;
    const allowBar = this.canStepBackBar();
    const barBack = this.els.barBack as HTMLButtonElement | undefined;
    if (barBack) barBack.disabled = !allowBar;
    const tbBar = this.els.tbBarBack as HTMLButtonElement | undefined;
    if (tbBar) {
      tbBar.disabled = !allowBar;
      tbBar.setAttribute('aria-label', t('pr.barBackTitle'));
    }
    this.renderReplayState();
    this.renderSimChrome();
    const cp = this.els.saveCp as HTMLButtonElement | undefined;
    if (cp) cp.hidden = this.blindHidden;
    this.bottom?.render(this.meta.settings, this.state, this.meta.id, this.liveSim);
    for (const p of this.panes) p.chart.refreshLegend();
    this.onChanged();
  }

  applyTheme(): void {
    for (const p of this.panes) {
      p.chart.applyTheme();
    }
    this.resetCharts();
  }

  private bindSpeedSelect(testid: 'speed' | 'tb-speed'): HTMLSelectElement {
    const speed = el('select', { 'aria-label': t('pr.speed'), 'data-testid': testid });
    if (testid === 'tb-speed') speed.className = 'tb-speed';
    for (const s of SPEEDS) speed.append(el('option', { value: String(s) }, `${s}×/s`));
    speed.value = String(this.speed);
    speed.addEventListener('change', () => this.setSpeed(Number(speed.value)));
    this.speedSelects.push(speed);
    return speed;
  }

  private setSpeed(next: number): void {
    if (!SPEEDS.includes(next)) return;
    this.speed = next;
    const value = String(next);
    for (const sel of this.speedSelects) sel.value = value;
    rememberPlaybackSpeed(next);
    this.renderReplayState();
  }

  private setSpeedIndex(delta: number): void {
    const i = SPEEDS.indexOf(this.speed);
    const base = i < 0 ? SPEEDS.indexOf(1) : i;
    this.setSpeed(SPEEDS[Math.min(Math.max(base + delta, 0), SPEEDS.length - 1)]!);
  }

  private onKey(e: KeyboardEvent): void {
    if (
      !this.meta ||
      document.getElementById('view-practice')?.classList.contains('active') !== true
    )
      return;
    const target = e.target as HTMLElement;
    if (
      ['INPUT', 'SELECT', 'TEXTAREA'].includes(target.tagName) ||
      document.querySelector('dialog[open]')
    )
      return;
    if ((e.key === ' ' || e.key === 'Enter') && (target.closest('button') || target.closest('a')))
      return;
    if (this.intro) {
      if (e.key === 'Escape') {
        e.preventDefault();
        this.intro.skip();
      }
      return;
    }
    if (e.key === 'Escape') {
      if (this.barMenu) {
        e.preventDefault();
        this.closeBarMenu();
        return;
      }
      if (this.drawMode !== null) this.setDrawMode(null);
      else for (const p of this.palettes) p.collapse();
      return;
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      const sel = this.panes.map((p) => p.chart.selectedDrawing).find((x) => x !== null);
      if (sel) this.deleteDrawing(sel);
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const action = hotkeyAction(e.key, getSettings().keys);
    if (!action) return;
    if (e.repeat && action === 'play') {
      e.preventDefault();
      return;
    }
    e.preventDefault();
    switch (action) {
      case 'play':
        if (this.playing) this.pause();
        else this.play();
        break;
      case 'step':
        void this.stepBars(e.shiftKey ? 10 : 1);
        break;
      case 'back':
        void this.rewind();
        break;
      case 'barBack':
        void this.stepBackBar();
        break;
      case 'checkpoint':
        this.addCheckpoint();
        break;
      case 'buy':
        void this.side?.submit('buy');
        break;
      case 'sell':
        void this.side?.submit('sell');
        break;
      case 'flatten':
        if (this.meta && this.state?.status !== 'finished') void this.flattenAll();
        break;
      case 'slower':
        this.setSpeedIndex(-1);
        break;
      case 'faster':
        this.setSpeedIndex(1);
        break;
      default: {
        const unexpected: never = action;
        return unexpected;
      }
    }
  }
}
