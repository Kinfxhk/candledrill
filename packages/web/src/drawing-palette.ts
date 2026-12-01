// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Collapsible floating drawing-tool palette inside each chart pane (UX Option A).

import * as overlays from './overlays.js';
import { t, type MessageKey } from './i18n.js';
import { el } from './format.js';

/** Phone / short-screen layout (the tools become a bottom sheet there, see phone.css). */
export const PaletteLayout = {
  compact: (): boolean =>
    typeof window !== 'undefined' &&
    !!window.matchMedia?.('(max-width: 899px), (max-height: 520px)').matches,
};

export type PaletteTool =
  | 'hline'
  | 'tline'
  | 'ray'
  | 'vline'
  | 'channel'
  | 'fib'
  | 'measure'
  | 'rect'
  | 'text'
  | 'arrow'
  | 'freehand'
  | 'long'
  | 'short'
  | null;

export interface DrawingPaletteHooks {
  select: (tool: PaletteTool) => void;
  clear: () => void;
}

export const PALETTE_EXPANDED_KEY = 'candledrill.paletteExpanded';

export function readPaletteExpanded(storage: Pick<Storage, 'getItem'> = localStorage): boolean {
  return storage.getItem(PALETTE_EXPANDED_KEY) === '1';
}

export function writePaletteExpanded(
  on: boolean,
  storage: Pick<Storage, 'setItem'> = localStorage,
): void {
  storage.setItem(PALETTE_EXPANDED_KEY, on ? '1' : '0');
}

const ICONS: Record<string, string> = {
  hline: 'M3 8h10',
  tline: 'M3 13 L13 3',
  ray: 'M3 12 L12 4',
  vline: 'M8 2v12',
  channel: 'M3 5h10M3 11h10',
  fib: 'M3 3h10M3 7h10M3 11h10',
  measure: 'M3 12 L12 3 M3 12h4 M12 3v4',
  rect: 'M3 3h10v10H3z',
  text: 'M4 4h8M8 4v9',
  arrow: 'M3 12 L12 4 M8 4h4v4',
  freehand: 'M3 11c2-4 3 2 5 0s3 3 5-1',
  long: 'M8 13V4M5 7l3-3 3 3',
  short: 'M8 3v9M5 9l3 3 3-3',
  clear: 'M4 5h8M6 5V4h4v1M5 6l1 8h4l1-8',
  toggle: 'M4 12l3-8 2 5 2-3 2 6',
};

function icon(name: string): HTMLElement {
  const wrap = document.createElement('span');
  wrap.className = 'pal-ico';
  wrap.setAttribute('aria-hidden', 'true');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', ICONS[name] ?? ICONS.toggle!);
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.6');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  wrap.append(svg);
  return wrap;
}

const TOOLS: { key: Exclude<PaletteTool, null>; i18n: MessageKey }[] = [
  { key: 'hline', i18n: 'pr.hline' },
  { key: 'tline', i18n: 'pr.tline' },
  { key: 'ray', i18n: 'v1.toolRay' },
  { key: 'vline', i18n: 'v1.toolVline' },
  { key: 'channel', i18n: 'v1.toolChannel' },
  { key: 'fib', i18n: 'v1.toolFib' },
  { key: 'measure', i18n: 'v1.toolMeasure' },
  { key: 'rect', i18n: 'pr.rect' },
  { key: 'text', i18n: 'pr.textTool' },
  { key: 'arrow', i18n: 'pr.arrowTool' },
  { key: 'freehand', i18n: 'pr.freehandTool' },
  { key: 'long', i18n: 'pr.longTool' },
  { key: 'short', i18n: 'pr.shortTool' },
];

export class DrawingPalette {
  private root: HTMLElement;
  private toggleBtn: HTMLButtonElement;
  private toolsEl: HTMLElement;
  private buttons = new Map<PaletteTool, HTMLButtonElement>();
  private active: PaletteTool = null;
  private expanded: boolean;

  constructor(
    container: HTMLElement,
    private readonly hooks: DrawingPaletteHooks,
  ) {
    // Always start folded: an open palette covers the chart and must be opened on purpose.
    this.expanded = false;
    void readPaletteExpanded;
    this.root = el('div', {
      class: 'drawing-palette',
      'data-testid': 'drawing-palette',
    });
    this.toggleBtn = el(
      'button',
      {
        type: 'button',
        class: 'small drawing-palette-toggle',
        'data-testid': 'drawing-palette-toggle',
        'data-i18n-title': 'pr.drawTools',
        'data-i18n-aria': 'pr.drawTools',
        title: t('pr.drawTools'),
        'aria-label': t('pr.drawTools'),
        'aria-expanded': String(this.expanded),
        'aria-controls': '',
      },
      icon('toggle'),
      el('span', { class: 'pal-label', 'data-i18n': 'pr.drawTools' }, t('pr.drawTools')),
    );
    this.toolsEl = el('div', {
      class: 'drawing-palette-tools',
      role: 'toolbar',
      'aria-label': t('pr.drawTools'),
      'data-i18n-aria': 'pr.drawTools',
    });
    const toolsId = `drawing-palette-tools-${Math.random().toString(36).slice(2, 9)}`;
    this.toolsEl.id = toolsId;
    this.toggleBtn.setAttribute('aria-controls', toolsId);

    for (const { key, i18n } of TOOLS) {
      const label = t(i18n);
      const b = el(
        'button',
        {
          type: 'button',
          class: 'small',
          title: label,
          'aria-label': label,
          'data-tool': key,
          'data-testid': `palette-${key}`,
          'data-i18n-title': i18n,
          'data-i18n-aria': i18n,
        },
        icon(key),
        el('span', { class: 'pal-label', 'data-i18n': i18n }, label),
      );
      b.addEventListener('click', () => this.toggleTool(key));
      this.buttons.set(key, b);
      this.toolsEl.append(b);
    }

    const clear = el(
      'button',
      {
        type: 'button',
        class: 'small ghost drawing-palette-clear',
        title: t('pr.clearDrawings'),
        'aria-label': t('pr.clearDrawings'),
        'data-tool': 'clear',
        'data-testid': 'drawing-palette-clear',
        'data-i18n-title': 'pr.clearDrawings',
        'data-i18n-aria': 'pr.clearDrawings',
      },
      icon('clear'),
      el('span', { class: 'pal-label', 'data-i18n': 'pr.clearDrawings' }, t('pr.clearDrawings')),
    );
    clear.addEventListener('click', () => {
      if (!confirm(t('pr.clearDrawingsConfirm'))) return;
      this.hooks.clear();
    });
    this.toolsEl.append(clear);

    this.toggleBtn.addEventListener('click', () => this.setExpanded(!this.expanded));
    this.root.append(this.toggleBtn, this.toolsEl);
    this.applyExpanded();
    container.append(this.root);
  }

  private toggleTool(tool: Exclude<PaletteTool, null>): void {
    const next = this.active === tool ? null : tool;
    this.setActive(next);
    this.hooks.select(next);
    // Phones: picking a tool folds the tools sheet so the chart is free to draw on (the Draw
    // button names the active tool). Desktop keeps the palette open for repeated drawing.
    if (next !== null && PaletteLayout.compact()) this.setExpanded(false);
  }

  setActive(tool: PaletteTool): void {
    this.active = tool;
    for (const [key, b] of this.buttons) b.setAttribute('aria-pressed', String(key === tool));
    // The folded Draw button names the tool in use, so a folded palette is never ambiguous.
    const label = tool
      ? (this.buttons.get(tool)?.querySelector('.pal-label')?.textContent ?? '')
      : '';
    const span = this.toggleBtn.querySelector('.pal-label');
    if (span) span.textContent = tool ? `${t('pr.drawTools')} · ${label}` : t('pr.drawTools');
    this.toggleBtn.classList.toggle('active-tool', tool !== null);
  }

  isExpanded(): boolean {
    return this.expanded;
  }

  private readonly overlayId = `pal-${Math.random().toString(36).slice(2, 8)}`;

  setExpanded(on: boolean): void {
    this.expanded = on;
    writePaletteExpanded(on);
    this.applyExpanded();
    // Phones only: the tools sheet closes on an outside tap. On desktop the palette is a
    // toolbar you keep open while drawing, so a chart click must reach the chart.
    if (on && PaletteLayout.compact())
      overlays.opened({
        id: this.overlayId,
        // Only the Draw button and the tools count as inside (the palette root sits in the
        // chart body, so root.contains() would treat every chart tap as inside).
        contains: (n) => this.toggleBtn.contains(n) || this.toolsEl.contains(n),
        close: () => this.setExpanded(false),
      });
    else overlays.closed(this.overlayId);
  }

  expand(): void {
    this.setExpanded(true);
  }

  collapse(): void {
    this.setExpanded(false);
  }

  private applyExpanded(): void {
    this.root.classList.toggle('collapsed', !this.expanded);
    this.toggleBtn.setAttribute('aria-expanded', String(this.expanded));
    this.toolsEl.hidden = !this.expanded;
  }

  destroy(): void {
    this.root.remove();
  }
}
