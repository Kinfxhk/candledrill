// SPDX-License-Identifier: AGPL-3.0-or-later
// Right-hand panel: order ticket and position.
// Practice-rule meters live in the chart strip (rules-strip.ts), not this rail.
// Working orders render into `ordersSection`, which the practice view mounts in the bottom panel.

import {
  roundToTick,
  sessionEquity,
  tickDecimals,
  unrealizedPnl,
  workingOrders,
  type Order,
  type OrderChange,
  type OrderRequest,
  type OrderType,
  type Side,
} from '@candledrill/core';
import { previewRisk, ticketOrder, type TicketInputs } from './risk.js';
import type { SessionSettings, SessionStateDto } from './api.js';
import { t, type MessageKey } from './i18n.js';
import { getSettings } from './settings.js';
import { orderRoleText, orderTypeText } from './labels.js';
import { el, fmtMoney, fmtNum, signClass } from './format.js';

/** Practice, backtest, and the phone sheet open on this. Limit and stop stay on the control. */
export const DEFAULT_ORDER_TYPE: OrderType = 'market';

export interface SideActions {
  /** Close the phone drawer (its ✕ button). */
  closeSheet?: () => void;
  /** Called when ticket fields change (chart bracket preview). */
  ticketChanged?: () => void;
  place(req: OrderRequest): Promise<void>;
  cancel(orderId: number): Promise<void>;
  modify(orderId: number, change: OrderChange): Promise<void>;
  flatten(): Promise<void>;
  reverse?: () => Promise<void>;
}

export class SidePanel {
  private type: OrderType = DEFAULT_ORDER_TYPE;
  private readonly typeButtons = new Map<OrderType, HTMLButtonElement>();
  private readonly qty: HTMLInputElement;
  private readonly price: HTMLInputElement;
  private readonly sl: HTMLInputElement;
  private readonly tp: HTMLInputElement;
  private readonly priceRow: HTMLElement;
  private readonly ordersBox: HTMLElement;
  private readonly ordersHeading: HTMLElement;
  /** Working-order card. Mounted in the bottom panel, not the right rail. */
  readonly ordersSection: HTMLElement;
  private readonly riskBox: HTMLElement;
  private readonly riskExpanded = new Map<string, boolean>();
  private riskOpen = localStorage.getItem('candledrill.riskPreviewOpen') === '1';
  private readonly positionBox: HTMLElement;
  readonly extra: HTMLElement;
  private settings: SessionSettings | undefined;
  private state: SessionStateDto | undefined;
  private buyBtn: HTMLButtonElement;
  private sellBtn: HTMLButtonElement;
  private flattenBtn: HTMLButtonElement;
  private reverseBtn: HTMLButtonElement;
  private readonly liveEst: HTMLElement;
  private readonly riskPctPresets: HTMLElement;
  private readonly dialog: HTMLDialogElement;
  private readonly dialogOrderId: HTMLElement;
  private readonly dialogPrice: HTMLInputElement;
  private readonly dialogPriceRow: HTMLElement;
  private readonly dialogSl: HTMLInputElement;
  private readonly dialogSlRow: HTMLElement;
  private readonly dialogTp: HTMLInputElement;
  private readonly dialogTpRow: HTMLElement;
  private dialogCurrentOrderId: number | null = null;
  private readonly presets = el('div', { class: 'qty-presets row' });

  constructor(
    readonly root: HTMLElement,
    private readonly actions: SideActions,
  ) {
    const label = (key: MessageKey, input: HTMLElement) =>
      el('label', { class: 'field' }, el('span', { 'data-i18n': key }, t(key)), input);
    const seg = el('div', { class: 'seg', role: 'group', 'aria-label': t('pr.type') });
    for (const [ty, key] of [
      ['market', 'pr.market'],
      ['limit', 'pr.limit'],
      ['stop', 'pr.stop'],
    ] as const) {
      const b = el(
        'button',
        { type: 'button', 'data-i18n': key, 'data-testid': `type-${ty}` },
        t(key),
      );
      b.addEventListener('click', () => this.setType(ty));
      this.typeButtons.set(ty, b);
      seg.append(b);
    }
    this.qty = el('input', {
      type: 'number',
      min: '1',
      max: '10000',
      step: '1',
      value: '1',
      inputmode: 'numeric',
      'data-testid': 'qty',
    });
    this.price = el('input', {
      type: 'number',
      step: 'any',
      inputmode: 'decimal',
      'data-testid': 'price',
    });
    this.sl = el('input', {
      type: 'number',
      min: '1',
      step: '1',
      placeholder: '–',
      inputmode: 'numeric',
      'data-testid': 'sl-ticks',
    });
    this.tp = el('input', {
      type: 'number',
      min: '1',
      step: '1',
      placeholder: '–',
      inputmode: 'numeric',
      'data-testid': 'tp-ticks',
    });
    this.priceRow = label('pr.price', this.price);
    this.buyBtn = el(
      'button',
      { type: 'button', class: 'buy', 'data-i18n': 'pr.buy', 'data-testid': 'btn-buy' },
      t('pr.buy'),
    );
    this.sellBtn = el(
      'button',
      { type: 'button', class: 'sell', 'data-i18n': 'pr.sell', 'data-testid': 'btn-sell' },
      t('pr.sell'),
    );
    this.flattenBtn = el(
      'button',
      { type: 'button', 'data-i18n': 'pr.flatten', 'data-testid': 'btn-flatten' },
      t('pr.flatten'),
    );
    this.reverseBtn = el('button', { type: 'button', 'data-testid': 'btn-reverse' }, 'Reverse');
    this.buyBtn.addEventListener('click', () => void this.submit('buy'));
    this.sellBtn.addEventListener('click', () => void this.submit('sell'));
    this.flattenBtn.addEventListener('click', () => void this.actions.flatten());
    this.reverseBtn.addEventListener('click', () => void this.actions.reverse?.());

    this.liveEst = el('div', { class: 'ticket-live-est num', 'data-testid': 'ticket-live-est' });
    this.riskPctPresets = el('div', {
      class: 'risk-pct-presets',
      'data-testid': 'risk-pct-presets',
    });
    for (const pct of [0.5, 1, 2]) {
      const b = el(
        'button',
        { type: 'button', class: 'small ghost', 'data-testid': `risk-pct-${pct}` },
        `${pct}%`,
      );
      b.title = `Size by ${pct}% equity risk`;
      b.addEventListener('click', () => this.applyRiskPercent(pct));
      this.riskPctPresets.append(b);
    }

    this.riskBox = el('div', {
      'data-testid': 'risk-preview',
      'aria-live': 'polite',
      'aria-atomic': 'true',
    });
    for (const input of [this.qty, this.price, this.sl, this.tp])
      input.addEventListener('input', () => {
        this.renderRisk();
        this.actions.ticketChanged?.();
      });

    const ticket = el(
      'section',
      { class: 'card ticket-pane', 'aria-labelledby': 'h-ticket', 'data-testid': 'order-ticket' },
      el('h3', { id: 'h-ticket', 'data-i18n': 'pr.ticket' }, t('pr.ticket')),
      seg,
      el(
        'div',
        { class: 'grid2', style: 'margin-top:8px' },
        label('pr.qty', this.qty),
        this.priceRow,
      ),
      this.presets,
      this.riskPctPresets,
      el(
        'div',
        { class: 'grid2', style: 'margin-top:6px' },
        label('pr.sl', this.sl),
        label('pr.tp', this.tp),
      ),
      this.liveEst,
      el(
        'details',
        { class: 'hint-disclosure' },
        el(
          'summary',
          { class: 'hint-ico', 'data-testid': 'ticket-hint', 'aria-label': t('v1.hintInfo') },
          'i',
        ),
        el('p', { class: 'muted small', 'data-i18n': 'pr.bracketHint' }, t('pr.bracketHint')),
      ),
      this.riskBox,
      el(
        'div',
        { class: 'grid2 ticket-actions', style: 'margin-top:8px' },
        this.buyBtn,
        this.sellBtn,
      ),
      el(
        'div',
        { class: 'grid2 ticket-pos-actions', style: 'margin-top:6px' },
        this.flattenBtn,
        this.reverseBtn,
      ),
    );
    this.positionBox = el('dl', { class: 'kv', 'data-testid': 'position' });
    const position = el(
      'section',
      { class: 'card' },
      el('h3', { 'data-i18n': 'pr.position' }, t('pr.position')),
      this.positionBox,
      el(
        'details',
        { class: 'hint-disclosure' },
        el('summary', { class: 'hint-ico', 'aria-label': t('v1.hintInfo') }, 'i'),
        el('p', { class: 'muted small', 'data-i18n': 'pr.realizedHint' }, t('pr.realizedHint')),
      ),
    );
    this.extra = el('div', { style: 'display:flex;flex-direction:column;gap:10px' });
    this.ordersBox = el('div', { 'data-testid': 'orders' });
    this.ordersHeading = el('h3', { 'data-i18n': 'pr.orders' }, t('pr.orders'));
    this.ordersSection = el('section', { class: 'card' }, this.ordersHeading, this.ordersBox);

    this.dialogOrderId = el('span', {});
    this.dialogPrice = el('input', { type: 'number', step: 'any', 'data-testid': 'modify-price' });
    this.dialogPriceRow = label('pr.price', this.dialogPrice);
    this.dialogSl = el('input', { type: 'number', step: 'any', 'data-testid': 'modify-sl' });
    this.dialogSlRow = label('pr.slPrice', this.dialogSl);
    this.dialogTp = el('input', { type: 'number', step: 'any', 'data-testid': 'modify-tp' });
    this.dialogTpRow = label('pr.tpPrice', this.dialogTp);
    const dialogSubmit = el(
      'button',
      {
        type: 'button',
        class: 'primary',
        'data-testid': 'modify-submit',
        'data-i18n': 'pr.modify',
      },
      t('pr.modify'),
    );
    const dialogCancel = el(
      'button',
      { type: 'button', 'data-testid': 'modify-cancel', 'data-i18n': 'pr.cancel' },
      t('pr.cancel'),
    );
    dialogSubmit.addEventListener('click', () => void this.submitModify());
    dialogCancel.addEventListener('click', () => this.dialog.close());
    this.dialog = el(
      'dialog',
      { 'data-testid': 'modify-dialog' },
      el(
        'h2',
        {},
        el('span', { 'data-i18n': 'pr.modifyTitle' }, t('pr.modifyTitle')),
        ' #',
        this.dialogOrderId,
      ),
      el('div', { class: 'grid2', style: 'margin-top:12px' }, this.dialogPriceRow, el('span', {})),
      el('div', { class: 'grid2', style: 'margin-top:8px' }, this.dialogSlRow, this.dialogTpRow),
      el(
        'div',
        { class: 'row', style: 'justify-content:flex-end;margin-top:16px' },
        dialogCancel,
        dialogSubmit,
      ),
    ) as HTMLDialogElement;
    this.dialog.addEventListener('close', () => {
      this.dialogCurrentOrderId = null;
    });

    // Phone drawer close button (hidden on desktop by CSS).
    const closeBtn = el(
      'button',
      {
        type: 'button',
        class: 'ghost sheet-close',
        'data-testid': 'sheet-close',
        'aria-label': t('v1.closePanel'),
      },
      '✕',
    );
    closeBtn.addEventListener('click', () => this.actions.closeSheet?.());
    // Ticket and position first: trading must not need a scroll; rules and tools follow.
    this.root.replaceChildren(closeBtn, ticket, position, this.extra);
    document.body.append(this.dialog);
    this.setType(DEFAULT_ORDER_TYPE);
  }

  setType(ty: OrderType): void {
    this.type = ty;
    for (const [k, b] of this.typeButtons) b.setAttribute('aria-pressed', String(k === ty));
    this.priceRow.hidden = ty === 'market';
    if (ty !== 'market' && this.state) this.price.value = String(this.state.trading.lastClose);
    this.renderRisk();
  }

  /**
   * Set the ticket price (for example from a chart click).
   * Does not change the order type: a market ticket stays market until the user picks Limit or Stop.
   */
  setPrice(p: number): void {
    if (!this.settings) return;
    this.price.value = String(roundToTick(p, this.settings.tickSize));
    this.renderRisk();
  }

  /** Ticket defaults and quantity preset chips from Settings. */
  applyDefaults(): void {
    const st = getSettings();
    if (!this.sl.value && st.defaultSl) this.sl.value = String(st.defaultSl);
    if (!this.tp.value && st.defaultTp) this.tp.value = String(st.defaultTp);
    this.presets.replaceChildren(
      ...st.qtyPresets.map((q) => {
        const b = el(
          'button',
          { type: 'button', class: 'small', 'data-testid': `qty-${q}` },
          String(q),
        );
        b.addEventListener('click', () => {
          this.qty.value = String(q);
          this.renderRisk();
        });
        return b;
      }),
    );
    this.renderRisk();
  }

  /** Stop / target the ticket would place for a buy and a sell (chart preview). */
  previewBracket(): {
    buy: { stopLoss: number | null; takeProfit: number | null };
    sell: { stopLoss: number | null; takeProfit: number | null };
  } | null {
    if (!this.settings || !this.state) return null;
    const last = this.state.trading.lastClose;
    const input = this.ticketInputs();
    const sideOf = (side: Side) => {
      const o = ticketOrder(this.settings!, last, input, side);
      return { stopLoss: o.stopLoss ?? null, takeProfit: o.takeProfit ?? null };
    };
    return { buy: sideOf('buy'), sell: sideOf('sell') };
  }

  qtyValue(): number {
    const n = Math.round(Number(this.qty.value));
    return Number.isInteger(n) && n >= 1 ? n : 1;
  }

  setQty(n: number): void {
    this.qty.value = String(Math.max(1, Math.min(10000, Math.round(n))));
    this.renderRisk();
    this.actions.ticketChanged?.();
  }

  /** Ticket quantity and brackets, at an explicit type and price. */
  orderAt(side: Side, type: OrderType, price: number | null): OrderRequest {
    if (!this.settings || !this.state) {
      return { side, type, qty: this.qtyValue(), price };
    }
    return ticketOrder(
      this.settings,
      this.state.trading.lastClose,
      {
        ...this.ticketInputs(),
        type,
        price: price === null ? this.price.value : String(price),
      },
      side,
    );
  }

  openModify(orderId: number): void {
    const o = this.state && workingOrders(this.state.trading).find((x) => x.id === orderId);
    if (o) this.openModifyDialog(o);
  }

  /** @deprecated use previewBracket() */
  previewBuy(): { stopLoss: number | null; takeProfit: number | null } | null {
    return this.previewBracket()?.buy ?? null;
  }

  /** Market-style submit from the compact trade bar with its own quantity. */
  async submitWith(side: Side, qty: number): Promise<void> {
    this.qty.value = String(qty);
    await this.submit(side);
  }

  async submit(side: Side): Promise<void> {
    if (!this.settings || !this.state) return;
    await this.actions.place(
      ticketOrder(this.settings, this.state.trading.lastClose, this.ticketInputs(), side),
    );
  }

  private ticketInputs(): TicketInputs {
    return {
      type: this.type,
      qty: this.qty.value,
      price: this.price.value,
      stopTicks: this.sl.value,
      targetTicks: this.tp.value,
    };
  }

  private applyRiskPercent(pct: number): void {
    if (!this.settings || !this.state) return;
    const slTicks = Number(this.sl.value);
    if (!Number.isFinite(slTicks) || slTicks <= 0) {
      this.sl.focus();
      return;
    }
    const equity = sessionEquity(this.settings, this.state);
    if (equity <= 0) return;
    const riskPerContract =
      slTicks * this.settings.tickSize * this.settings.pointValue +
      this.settings.commissionPerContract * 2 +
      this.settings.slippageTicks * this.settings.tickSize * this.settings.pointValue;
    if (riskPerContract <= 0) return;
    const contracts = Math.max(
      1,
      Math.min(10000, Math.floor((equity * (pct / 100)) / riskPerContract)),
    );
    this.setQty(contracts);
  }

  private renderRisk(): void {
    if (!this.settings || !this.state) return;
    const settings = this.settings;
    // Live compact Est. PnL & R:R strip (works even when a position is open if SL/TP are filled)
    const slT = Number(this.sl.value);
    const tpT = Number(this.tp.value);
    const q = this.qtyValue();
    const tickVal = settings.tickSize * settings.pointValue;
    const fees = settings.commissionPerContract * 2 * q;
    const estLoss = Number.isFinite(slT) && slT > 0 ? -(slT * tickVal * q + fees) : null;
    const estWin = Number.isFinite(tpT) && tpT > 0 ? Math.max(0, tpT * tickVal * q - fees) : null;
    const rr =
      estLoss !== null && estWin !== null && estLoss < 0
        ? estWin / Math.abs(estLoss)
        : Number.isFinite(slT) && slT > 0 && Number.isFinite(tpT) && tpT > 0
          ? tpT / slT
          : null;
    this.liveEst.replaceChildren(
      el(
        'div',
        { class: 'est-item' },
        el('span', { class: 'est-k' }, 'Est. SL'),
        el(
          'span',
          { class: `est-v ${estLoss !== null ? 'down' : 'muted'}` },
          estLoss !== null ? fmtMoney(estLoss) : '–',
        ),
      ),
      el(
        'div',
        { class: 'est-item' },
        el('span', { class: 'est-k' }, 'Est. TP'),
        el(
          'span',
          { class: `est-v ${estWin !== null ? 'up' : 'muted'}` },
          estWin !== null ? fmtMoney(estWin) : '–',
        ),
      ),
      el(
        'div',
        { class: 'est-item' },
        el('span', { class: 'est-k' }, 'R:R'),
        el('span', { class: 'est-v' }, rr !== null ? `${fmtNum(rr, 2)}R` : '–'),
      ),
    );
    // `toggle` is queued, so a ticket edit can re-render before `riskOpen` updates
    // and collapse a preview the user just expanded. Sample the live element.
    const currentWrap = this.riskBox.querySelector<HTMLDetailsElement>('details.risk-preview-wrap');
    if (currentWrap) {
      this.riskOpen = currentWrap.open;
      localStorage.setItem('candledrill.riskPreviewOpen', currentWrap.open ? '1' : '0');
    }
    this.riskBox
      .querySelectorAll<HTMLDetailsElement>('details[data-risk-detail]')
      .forEach((detail) => {
        this.riskExpanded.set(detail.dataset.riskDetail!, detail.open);
      });
    const focus = document.activeElement?.getAttribute('data-risk-focus');
    const details = (id: string, label: MessageKey, ...children: HTMLElement[]) =>
      el(
        'details',
        {
          'data-risk-detail': id,
          ...(this.riskExpanded.get(id) ? { open: '' } : {}),
        },
        el('summary', { class: 'small', 'data-risk-focus': id }, t(label)),
        ...children,
      );
    const reasons: Record<
      Exclude<ReturnType<typeof previewRisk>['unavailable'], null>,
      MessageKey
    > = {
      locked: 'risk.locked',
      position: 'risk.position',
      pending: 'risk.pending',
      stop: 'risk.stop',
      invalid: 'risk.invalid',
    };
    const sides = (['buy', 'sell'] as const).map((side) => {
      const estimate = previewRisk(settings, this.state!, this.ticketInputs(), side);
      const title = el('h4', {}, t(side === 'buy' ? 'pr.buy' : 'pr.sell'));
      if (estimate.unavailable)
        return el(
          'div',
          { 'data-testid': `risk-${side}` },
          title,
          el('p', { class: 'muted small' }, t(reasons[estimate.unavailable])),
        );
      const rows: [MessageKey, string, string][] = [
        ['risk.entry', fmtPrice(estimate.entry, settings.tickSize), 'entry'],
        ['risk.distance', `${fmtNum(estimate.stopTicks)} ${t('unit.tick')}`, 'distance'],
        ['risk.price', fmtMoney(estimate.priceRisk), 'price'],
        ['risk.commission', fmtMoney(estimate.commission), 'commission'],
        ['risk.slippage', fmtMoney(estimate.slippage), 'slippage'],
        ['risk.loss', fmtMoney(estimate.loss), 'loss'],
        [
          'risk.equity',
          estimate.equityPercent === null
            ? t('risk.percentUnavailable')
            : `${fmtNum(estimate.equityPercent)}%`,
          'equity',
        ],
        ['risk.reward', estimate.netReward === null ? '–' : fmtMoney(estimate.netReward), 'reward'],
        [
          'risk.ratio',
          estimate.rewardRisk === null ? '–' : `${fmtNum(estimate.rewardRisk)}R`,
          'ratio',
        ],
      ];
      const list = (items: typeof rows) =>
        el(
          'dl',
          { class: 'kv small' },
          ...items.flatMap(([key, value, testId]) => [
            el('dt', {}, t(key)),
            el('dd', { 'data-testid': `risk-${side}-${testId}` }, value),
          ]),
        );
      return el(
        'div',
        { 'data-testid': `risk-${side}` },
        title,
        list(rows.slice(5)),
        details(side, 'risk.details', list(rows.slice(0, 5))),
      );
    });
    const wrap = el(
      'details',
      {
        class: 'risk-preview-wrap',
        'data-testid': 'risk-preview-wrap',
        ...(this.riskOpen ? { open: '' } : {}),
      },
      el('summary', { 'data-i18n': 'risk.title' }, t('risk.title')),
      el('div', { class: 'risk-sides' }, ...sides),
      el(
        'details',
        { class: 'hint-disclosure' },
        el('summary', { class: 'hint-ico', 'aria-label': t('v1.hintInfo') }, 'i'),
        el('p', { class: 'muted small', 'data-i18n': 'risk.notice' }, t('risk.notice')),
      ),
      details(
        'assumptions',
        'risk.assumptions',
        el(
          'p',
          { class: 'muted small' },
          t(this.type === 'market' ? 'risk.marketAssumption' : 'risk.priceAssumption'),
        ),
        el('p', { class: 'muted small' }, t('risk.costAssumption')),
      ),
    );
    wrap.addEventListener('toggle', () => {
      if (!wrap.isConnected) return;
      this.riskOpen = wrap.open;
      localStorage.setItem('candledrill.riskPreviewOpen', wrap.open ? '1' : '0');
    });
    this.riskBox.replaceChildren(wrap);
    if (focus) this.riskBox.querySelector<HTMLElement>(`[data-risk-focus="${focus}"]`)?.focus();
  }

  private openModifyDialog(o: Order): void {
    if (!this.settings) return;
    this.dialogCurrentOrderId = o.id;
    this.dialogOrderId.textContent = String(o.id);
    const tick = this.settings.tickSize;
    this.dialogPrice.step = String(tick);
    this.dialogSl.step = String(tick);
    this.dialogTp.step = String(tick);
    if (o.role === 'entry') {
      this.dialogPriceRow.hidden = o.type === 'market';
      this.dialogPrice.value = o.price === null ? '' : String(o.price);
      this.dialogSlRow.hidden = false;
      this.dialogTpRow.hidden = false;
      this.dialogSl.value = o.stopLoss === null ? '' : String(o.stopLoss);
      this.dialogTp.value = o.takeProfit === null ? '' : String(o.takeProfit);
    } else {
      this.dialogPriceRow.hidden = false;
      this.dialogPrice.value = o.price === null ? '' : String(o.price);
      this.dialogSlRow.hidden = true;
      this.dialogTpRow.hidden = true;
      this.dialogSl.value = '';
      this.dialogTp.value = '';
    }
    this.dialog.showModal();
  }

  private async submitModify(): Promise<void> {
    if (this.dialogCurrentOrderId === null || !this.settings) return;
    const tick = this.settings.tickSize;
    const price = this.dialogPriceRow.hidden
      ? undefined
      : roundToTick(Number(this.dialogPrice.value), tick);
    const sl = this.dialogSlRow.hidden
      ? undefined
      : this.dialogSl.value === ''
        ? null
        : roundToTick(Number(this.dialogSl.value), tick);
    const tp = this.dialogTpRow.hidden
      ? undefined
      : this.dialogTp.value === ''
        ? null
        : roundToTick(Number(this.dialogTp.value), tick);
    const change: OrderChange =
      price === undefined
        ? {
            ...(sl === undefined ? {} : { stopLoss: sl }),
            ...(tp === undefined ? {} : { takeProfit: tp }),
          }
        : {
            price,
            ...(sl === undefined ? {} : { stopLoss: sl }),
            ...(tp === undefined ? {} : { takeProfit: tp }),
          };
    if (Object.keys(change).length === 0) return;
    try {
      await this.actions.modify(this.dialogCurrentOrderId, change);
      this.dialog.close();
    } catch {
      // The caller shows the error; keep the dialog open so the user can correct it.
    }
  }

  render(settings: SessionSettings, state: SessionStateDto): void {
    this.settings = settings;
    this.state = state;
    this.price.step = String(settings.tickSize);
    if (this.type !== 'market' && !this.price.value)
      this.price.value = String(state.trading.lastClose);
    this.renderRisk();
    const locked = state.status !== 'active';
    this.buyBtn.disabled = locked;
    this.sellBtn.disabled = locked;
    // At the end of the data no later bar exists to fill a flatten order (keep-open policy).
    this.flattenBtn.disabled = state.status === 'finished';
    this.reverseBtn.disabled = locked || !state.trading.position;
    const tr = state.trading;
    const upnl = unrealizedPnl(tr, settings.pointValue);
    const equity = sessionEquity(settings, state);
    const pos = tr.position;
    const kv = (k: MessageKey, v: string, cls = '') => [
      el('dt', {}, t(k)),
      el('dd', { class: cls }, v),
    ];
    this.positionBox.replaceChildren(
      ...kv(
        'pr.position',
        pos ? `${t(pos.qty > 0 ? 'pr.long' : 'pr.short')} ${Math.abs(pos.qty)}` : t('pr.flat'),
        pos ? (pos.qty > 0 ? 'up' : 'down') : '',
      ),
      ...kv('pr.avg', pos ? fmtPrice(pos.avgPrice, settings.tickSize) : '–'),
      ...kv('pr.unrealized', fmtMoney(upnl), signClass(upnl)),
      ...kv('pr.realized', fmtMoney(tr.realizedPnl), signClass(tr.realizedPnl)),
      ...kv('pr.equity', fmtMoney(equity)),
    );
    this.ordersHeading.textContent = t('pr.orders');
    const working = workingOrders(state.trading);
    if (working.length === 0) {
      this.ordersBox.replaceChildren(el('p', { class: 'muted' }, t('pr.noOrders')));
    } else {
      const table = el('table', { class: 'data' });
      for (const o of working) {
        const edit = el(
          'button',
          {
            type: 'button',
            class: 'small ghost',
            'aria-label': `${t('pr.modify')} #${o.id}`,
            'data-testid': `modify-${o.id}`,
          },
          '✎',
        );
        edit.addEventListener('click', () => this.openModifyDialog(o));
        const cancel = el(
          'button',
          { type: 'button', class: 'small ghost', 'aria-label': `${t('pr.cancel')} #${o.id}` },
          '✕',
        );
        cancel.addEventListener('click', () => void this.actions.cancel(o.id));
        table.append(
          el(
            'tr',
            {},
            el(
              'td',
              { class: o.side === 'buy' ? 'up' : 'down' },
              `${o.side === 'buy' ? t('pr.buy') : t('pr.sell')} ${o.qty}`,
            ),
            el(
              'td',
              {},
              `${orderTypeText(o.type)}${o.role !== 'entry' ? ` · ${orderRoleText(o.role)}` : ''}`,
            ),
            el(
              'td',
              { class: 'num' },
              o.price === null ? 'MKT' : fmtNum(o.price, decimals(settings.tickSize)),
            ),
            el('td', { class: 'num' }, edit, cancel),
          ),
        );
      }
      this.ordersBox.replaceChildren(table);
    }
  }
}

/** Price with the tick's decimals, or two more when the value is off-grid (e.g. averages). */
export function fmtPrice(v: number, tick: number): string {
  const d = decimals(tick);
  const onGrid = Math.abs(v / tick - Math.round(v / tick)) < 1e-6;
  return v.toFixed(onGrid ? d : Math.min(10, d + 2));
}

/** Same count as `tickDecimals` in core (the price axis uses that function). */
export function decimals(tick: number): number {
  return tickDecimals(tick);
}
