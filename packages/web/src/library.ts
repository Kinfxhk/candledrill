// SPDX-License-Identifier: AGPL-3.0-or-later
// Library view: datasets, static preview chart, CSV import, new practice session form.

import { formingSourceSeconds, pairedPracticeTimeframe } from '@candledrill/core';
import { api, ApiError, type DatasetRow } from './api.js';
import { PriceChart } from './chart.js';
import { t } from './i18n.js';
import { bindLongPress, openContextMenu } from './context-menu.js';
import { deleteIconButton, el, fmtTime, tfLabel, toast } from './format.js';

/** Practice TF plus its forming source when the dataset is an exact forming pair. */
function datasetTfLabel(seconds: number): string {
  const practice = pairedPracticeTimeframe(seconds);
  if (practice === undefined) return tfLabel(seconds);
  return `${tfLabel(practice)} · ${tfLabel(seconds)}`;
}
import { setupImporter } from './importer.js';

export interface LibraryHooks {
  /** Called when the user submits the new-session form (wired from M2 on). */
  createSession?: (ds: DatasetRow, form: HTMLFormElement) => Promise<void>;
  /** Re-render the sessions table (wired from M4 on). */
  renderSessions?: () => Promise<void>;
  /** Called whenever the blind checkbox changes. */
  blindChanged?: (checked: boolean) => void;
}

export class LibraryView {
  private datasets: DatasetRow[] = [];
  private selected: DatasetRow | undefined;
  private chart: PriceChart | undefined;
  private readonly list = document.getElementById('dataset-list')!;
  private readonly form = document.getElementById('new-session-form') as HTMLFormElement;
  private readonly openImport: () => void;
  private demoBusy = false;

  constructor(
    private readonly hooks: LibraryHooks = {},
    private readonly getBlindPref: () => boolean = () => true,
  ) {
    this.openImport = setupImporter((ds) => void this.reload(ds.id));
    document.getElementById('btn-import')!.addEventListener('click', () => this.openImport());
    document.getElementById('btn-demo')!.addEventListener('click', () => void this.createDemo());
    const blind = this.form.elements.namedItem('blind') as HTMLInputElement;
    blind.addEventListener('change', () => {
      this.applyBlindToggle();
      this.hooks.blindChanged?.(blind.checked);
      // Seeing the whole dataset right before a blind session would spoil it.
      if (blind.checked) this.chart?.setBars([]);
      else if (this.selected) void this.select(this.selected.id);
    });
    this.form.addEventListener('blind-reset', () => this.applyBlindToggle());
    this.form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      if (this.selected && this.hooks.createSession)
        void this.hooks.createSession(this.selected, this.form);
    });
  }

  async reload(selectId?: number): Promise<void> {
    this.datasets = (await api.datasets()).datasets;
    this.renderList();
    const next =
      this.datasets.find((d) => d.id === selectId) ?? this.selected ?? this.datasets.at(-1);
    if (next && this.datasets.some((d) => d.id === next.id)) await this.select(next.id);
    else this.clearSelection();
    await this.hooks.renderSessions?.();
  }

  private async createDemo(): Promise<void> {
    if (this.demoBusy) {
      toast(t('lib.demoBusy'));
      return;
    }
    const btn = document.getElementById('btn-demo') as HTMLButtonElement | null;
    this.demoBusy = true;
    if (btn) btn.disabled = true;
    try {
      const seed = (Math.floor(Math.random() * 0xffffffff) >>> 0) % 4294967295;
      const start = new Date(Date.UTC(2026, 0, 5)).toISOString().slice(0, 10);
      // Practice TF (1m/5m/15m/…) → source = TF÷3. No separate sub-TF control.
      const picked = Number(
        (document.getElementById('demo-tf') as HTMLSelectElement | null)?.value ?? 60,
      );
      const practice = [60, 300, 900, 3600, 86400].includes(picked) ? picked : 60;
      const { dataset } = await api.createSynthetic(seed, start, 7, {
        timeframeSeconds: formingSourceSeconds(practice),
      });
      const bars = `${dataset.symbol}: ${dataset.barCount} ${t('lib.bars')}`;
      toast(bars);
      await this.reload(dataset.id);
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      this.demoBusy = false;
      if (btn) btn.disabled = false;
    }
  }

  private renderList(): void {
    document.getElementById('dataset-empty')!.hidden = this.datasets.length > 0;
    this.list.replaceChildren(
      ...this.datasets.map((d) => {
        const del = deleteIconButton(`${t('lib.delete')} ${d.name}`, `delete-dataset-${d.id}`);
        del.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          if (!confirm(t('lib.confirmDelete'))) return;
          await api.deleteDataset(d.id);
          if (this.selected?.id === d.id) this.selected = undefined;
          await this.reload();
        });
        const li = el(
          'li',
          {
            role: 'option',
            tabindex: '0',
            'aria-selected': String(this.selected?.id === d.id),
            'data-id': String(d.id),
          },
          el(
            'div',
            { class: 'row dataset-head' },
            el('span', { class: 'title' }, d.name),
            el(
              'span',
              { class: `badge ${d.synthetic ? 'synth' : ''}` },
              d.synthetic ? t('lib.synthetic') : t('lib.imported'),
            ),
            el('span', { class: 'spacer' }),
            del,
          ),
          el(
            'div',
            { class: 'muted' },
            `${d.symbol} · ${datasetTfLabel(d.timeframeSeconds)} · ${t('lib.tick', { n: d.tickSize })} · ` +
              `${d.barCount.toLocaleString()} ${t('lib.bars')} · ` +
              `${fmtTime(d.firstTime, d.utcOffsetMinutes)} → ${fmtTime(d.lastTime, d.utcOffsetMinutes)}`,
          ),
        );
        li.addEventListener('click', () => void this.select(d.id));
        li.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          openContextMenu(e.clientX, e.clientY, [
            {
              id: 'practice',
              label: t('v1.ctxPractice'),
              onSelect: () => {
                void this.select(d.id).then(() => {
                  (this.form.elements.namedItem('name') as HTMLInputElement | null)?.focus();
                });
              },
            },
            {
              id: 'delete',
              label: t('lib.delete'),
              danger: true,
              onSelect: () => del.click(),
            },
          ]);
        });
        bindLongPress(li, (x, y) => {
          openContextMenu(x, y, [
            {
              id: 'practice',
              label: t('v1.ctxPractice'),
              onSelect: () => void this.select(d.id),
            },
            {
              id: 'delete',
              label: t('lib.delete'),
              danger: true,
              onSelect: () => del.click(),
            },
          ]);
        });
        li.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            void this.select(d.id);
          }
        });
        return li;
      }),
    );
  }

  private clearSelection(): void {
    this.selected = undefined;
    this.form.hidden = true;
    this.chart?.setBars([]);
  }

  async select(id: number): Promise<void> {
    const ds = this.datasets.find((d) => d.id === id);
    if (!ds) return;
    this.selected = ds;
    this.list
      .querySelectorAll('li')
      .forEach((li) => li.setAttribute('aria-selected', String(li.dataset.id === String(id))));
    if (!this.chart) this.chart = new PriceChart(document.getElementById('preview-chart')!);
    this.chart.setTimeShift(ds.utcOffsetMinutes * 60);
    this.chart.setTickSize(ds.tickSize);
    this.prefillForm(ds);
    const locked = document.getElementById('preview-locked')!;
    locked.hidden = true;
    const blind = (this.form.elements.namedItem('blind') as HTMLInputElement).checked;
    // The cached list goes stale when a blind session starts or is revealed elsewhere, so
    // read the current lock flag; a locked dataset is not requested (no 423 in the console).
    const fresh = (await api.datasets()).datasets.find((d) => d.id === id);
    if (this.selected !== ds) return; // another dataset was selected meanwhile
    if (fresh?.blindLocked) {
      this.chart.setBars([]);
      locked.hidden = false;
      return;
    }
    try {
      const { bars } = await api.previewBars(id);
      if (blind) {
        // Do not spoil an about-to-be-blind session by showing the full dataset.
        this.chart.setBars([]);
      } else {
        this.chart.setBars(bars);
        this.chart.fit();
      }
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 423)) throw err;
      this.chart.setBars([]);
      locked.hidden = false;
    }
  }

  /** Default session name; a blind session must not be named after the symbol. */
  private defaultName(ds: DatasetRow): string {
    const blind = (this.form.elements.namedItem('blind') as HTMLInputElement).checked;
    return `${blind ? t('pr.blindBadge') : ds.symbol} ${new Date().toISOString().slice(0, 10)}`;
  }

  private applyBlindToggle(): void {
    const name = this.form.elements.namedItem('name') as HTMLInputElement;
    if (this.selected) {
      const ds = this.selected;
      const date = new Date().toISOString().slice(0, 10);
      const defaults = [`${ds.symbol} ${date}`, `${t('pr.blindBadge')} ${date}`];
      if (defaults.includes(name.value)) name.value = this.defaultName(ds);
    }
    const blind = (this.form.elements.namedItem('blind') as HTMLInputElement).checked;
    const start = this.form.elements.namedItem('start') as HTMLInputElement;
    start.disabled = blind;
    start.required = !blind;
  }

  get selectedDataset(): DatasetRow | undefined {
    return this.selected;
  }

  private prefillForm(ds: DatasetRow): void {
    if (!this.hooks.createSession) return;
    this.form.hidden = false;
    const f = (n: string) => this.form.elements.namedItem(n) as HTMLInputElement;
    f('name').value = this.defaultName(ds);
    f('blind').checked = this.getBlindPref();
    this.applyBlindToggle();
    f('tickSize').value = String(ds.tickSize);
    f('utcOffset').value = String(ds.utcOffsetMinutes);
    if (ds.firstTime !== null && ds.lastTime !== null) {
      // Default: start one fifth into the data so there is history on screen.
      const start = ds.firstTime + Math.floor((ds.lastTime - ds.firstTime) / 5);
      const local = new Date((start + ds.utcOffsetMinutes * 60) * 1000).toISOString().slice(0, 16);
      f('start').value = local;
      // Market-open anchor defaults to the first bar's exchange-local clock.
      const firstLocal = new Date((ds.firstTime + ds.utcOffsetMinutes * 60) * 1000);
      const hh = String(firstLocal.getUTCHours()).padStart(2, '0');
      const mm = String(firstLocal.getUTCMinutes()).padStart(2, '0');
      const anchor = this.form.elements.namedItem('anchor') as HTMLInputElement | null;
      if (anchor) anchor.value = `${hh}:${mm}`;
    }
  }

  applyTheme(): void {
    this.chart?.applyTheme();
  }

  rerender(): void {
    this.renderList();
    this.chart?.refreshLegend();
    void this.hooks.renderSessions?.();
  }
}
