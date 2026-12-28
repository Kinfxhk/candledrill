// SPDX-License-Identifier: AGPL-3.0-or-later
// Desktop terminal toolbar regression checks across 1280×800, 1366×768 and 1440×900
// (single & split chart, EN & ZH-Hant): every visible toolbar sub-item stays inside bounds
// without overlap or clipping, Link-charts only appears in split mode (at ≥ 1366px),
// KPI strip and narrow P&L chip stay mutually exclusive, and per-pane timeframe selects
// remain accessible and functional whenever the top TF switcher folds away.
import { expect, test, type Page } from '@playwright/test';
import { generateDemo } from './helpers.js';

interface LeafRect {
  label: string;
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

interface ToolbarSnapshot {
  docOverflow: number;
  toolbarOverflow: number;
  toolbarLeft: number;
  toolbarRight: number;
  toolbarTop: number;
  toolbarBottom: number;
  leaves: LeafRect[];
  overlaps: [string, string][];
  clipped: string[];
  linkShown: boolean;
  linkHiddenAttr: boolean;
  kpiShown: boolean;
  pnlShown: boolean;
  tfSwitcherShown: boolean;
  jumpInputShown: boolean;
  jumpBtnShown: boolean;
}

const DESKTOP_VIEWPORTS = [
  [1280, 800],
  [1366, 768],
  [1440, 900],
] as const;

const LOCALES = ['en', 'zh-Hant'] as const;

async function inspectToolbar(page: Page): Promise<ToolbarSnapshot> {
  return page.evaluate(() => {
    const tb = document.querySelector<HTMLElement>('.toolbar')!;
    const tbRect = tb.getBoundingClientRect();
    const isShown = (e: Element | null): boolean => {
      if (!e) return false;
      let cur: Element | null = e;
      while (cur && cur !== document.body) {
        if (cur.hasAttribute('hidden')) return false;
        const cs = getComputedStyle(cur);
        if (cs.display === 'none' || cs.visibility === 'hidden') return false;
        cur = cur.parentElement;
      }
      const r = e.getBoundingClientRect();
      return r.width > 0.5 && r.height > 0.5;
    };

    const leafSelector = [
      '.tb-identity',
      '.tf-switcher button',
      '.replay button',
      '.replay select',
      '.tb-tools button',
      '.tb-tools .tb-link',
      '.tb-jump input',
      '.tb-jump button',
      '.kpi-strip .kpi-item',
      '.clock',
      '.pnl-chip',
      '[data-testid=btn-reveal]',
      '[data-testid=replay-state]',
    ].join(',');

    const leaves: LeafRect[] = [...tb.querySelectorAll(leafSelector)].filter(isShown).map((el) => {
      const r = el.getBoundingClientRect();
      return {
        label:
          el.getAttribute('data-testid') ||
          el.getAttribute('data-tf') ||
          el.className ||
          el.textContent?.trim() ||
          el.tagName,
        left: r.left,
        right: r.right,
        top: r.top,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
      };
    });

    const overlaps: [string, string][] = [];
    for (let i = 0; i < leaves.length; i++) {
      for (let j = i + 1; j < leaves.length; j++) {
        const a = leaves[i]!;
        const b = leaves[j]!;
        if (
          a.left < b.right - 0.5 &&
          a.right > b.left + 0.5 &&
          a.top < b.bottom - 0.5 &&
          a.bottom > b.top + 0.5
        ) {
          overlaps.push([a.label, b.label]);
        }
      }
    }

    const clipped = leaves
      .filter(
        (x) =>
          x.left < tbRect.left - 0.5 ||
          x.right > tbRect.right + 0.5 ||
          x.top < tbRect.top - 0.5 ||
          x.bottom > tbRect.bottom + 0.5 ||
          x.right > window.innerWidth + 0.5,
      )
      .map(
        (x) =>
          `${x.label} [${x.left.toFixed(1)},${x.right.toFixed(1)}] vs toolbar [${tbRect.left.toFixed(1)},${tbRect.right.toFixed(1)}]`,
      );

    const link = tb.querySelector<HTMLElement>('.tb-link');
    return {
      docOverflow: document.documentElement.scrollWidth - window.innerWidth,
      toolbarOverflow: tb.scrollWidth - tb.clientWidth,
      toolbarLeft: tbRect.left,
      toolbarRight: tbRect.right,
      toolbarTop: tbRect.top,
      toolbarBottom: tbRect.bottom,
      leaves,
      overlaps,
      clipped,
      linkShown: isShown(link),
      linkHiddenAttr: !!link?.hidden,
      kpiShown: isShown(tb.querySelector('[data-testid=kpi-strip]')),
      pnlShown: isShown(tb.querySelector('[data-testid=pnl-chip]')),
      tfSwitcherShown: isShown(tb.querySelector('[data-testid=tf-switcher]')),
      jumpInputShown: isShown(tb.querySelector('[data-testid=jump-input]')),
      jumpBtnShown: isShown(tb.querySelector('[data-testid=btn-jump]')),
    };
  });
}

async function assertPaneTfAccessibleAndFunctional(page: Page, testId: 'tf-0' | 'tf-1') {
  const sel = page.getByTestId(testId);
  await expect(sel).toBeVisible();
  const hitOk = await sel.evaluate((el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0 || r.left < 0 || r.right > window.innerWidth) return false;
    const target = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!target && (target === el || el.contains(target));
  });
  expect(hitOk, `${testId} is clickable and unobstructed`).toBe(true);

  const options = await sel
    .locator('option')
    .evaluateAll((opts) => opts.map((o) => (o as HTMLOptionElement).value));
  expect(options.length).toBeGreaterThanOrEqual(2);
  const current = await sel.inputValue();
  const next = options.find((v) => v !== current)!;
  await sel.selectOption(next);
  await expect(sel).toHaveValue(next);
  await sel.selectOption(current);
  await expect(sel).toHaveValue(current);
}

for (const [width, height] of DESKTOP_VIEWPORTS) {
  for (const lang of LOCALES) {
    test(`desktop toolbar geometry and controls: ${width}×${height} (${lang})`, async ({
      browser,
    }) => {
      const errors: string[] = [];
      const ctx = await browser.newContext({ viewport: { width, height } });
      const page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push(String(e)));

      await page.goto('/');
      await page.locator('#lang-picker').selectOption(lang);
      await generateDemo(page);
      // Long session name and 6-figure balance stress identity truncation and KPI width.
      await page
        .locator('#new-session-form input[name=name]')
        .fill('Long Evaluation Session Name 2026');
      await page.locator('#new-session-form input[name=balance]').fill('150000');
      await page.locator('#new-session-form button[type=submit]').click();
      await expect(page.locator('#practice-root')).toBeVisible();

      // ---- Single-chart mode
      const single = await inspectToolbar(page);
      expect(single.docOverflow, 'no sideways page scroll (single)').toBeLessThanOrEqual(0);
      expect(single.toolbarOverflow, 'no toolbar overflow (single)').toBeLessThanOrEqual(0);
      expect(single.overlaps, 'no overlapping toolbar items (single)').toEqual([]);
      expect(single.clipped, 'no clipped toolbar items (single)').toEqual([]);
      expect(single.leaves.length).toBeGreaterThan(8);

      // Link-charts control is always hidden in single-chart mode.
      expect(single.linkHiddenAttr, 'link hidden attr in single mode').toBe(true);
      expect(single.linkShown, 'link not shown in single mode').toBe(false);

      // KPI strip vs narrow P&L chip mutual exclusion.
      expect(
        single.kpiShown !== single.pnlShown,
        'KPI strip and P&L chip are mutually exclusive',
      ).toBe(true);
      if (width >= 1366) {
        expect(single.kpiShown, 'KPI strip shown at >=1366px').toBe(true);
        expect(single.pnlShown, 'P&L chip hidden at >=1366px').toBe(false);
        expect(single.jumpInputShown, 'jump input visible at >=1366px').toBe(true);
        expect(single.jumpBtnShown, 'jump button visible at >=1366px').toBe(true);
      } else {
        expect(single.kpiShown, 'KPI strip hidden at 1280px').toBe(false);
        expect(single.pnlShown, 'P&L chip shown at 1280px').toBe(true);
        expect(single.jumpInputShown, 'jump input folded at 1280px').toBe(false);
      }

      // At 1366px single mode, top TF switcher folds away; per-pane TF select stays usable.
      if (width === 1366) {
        expect(single.tfSwitcherShown, 'top TF switcher hidden at 1366px').toBe(false);
        await assertPaneTfAccessibleAndFunctional(page, 'tf-0');
      } else {
        expect(single.tfSwitcherShown, `top TF switcher shown at ${width}px single`).toBe(true);
      }

      // ---- Split-chart mode
      await page.getByTestId('btn-split').click();
      await expect(page.getByTestId('tf-1')).toBeVisible();
      const split = await inspectToolbar(page);
      expect(split.docOverflow, 'no sideways page scroll (split)').toBeLessThanOrEqual(0);
      expect(split.toolbarOverflow, 'no toolbar overflow (split)').toBeLessThanOrEqual(0);
      expect(split.overlaps, 'no overlapping toolbar items (split)').toEqual([]);
      expect(split.clipped, 'no clipped toolbar items (split)').toEqual([]);

      // Link-charts un-hides on split: visible & toggleable at >=1366px, CSS-folded at <=1365px.
      expect(split.linkHiddenAttr, 'link hidden attr cleared in split mode').toBe(false);
      if (width >= 1366) {
        expect(split.linkShown, 'link shown in split mode at >=1366px').toBe(true);
        const linkBox = page.getByTestId('link-charts');
        await expect(linkBox).toBeVisible();
        const checkedBefore = await linkBox.isChecked();
        await linkBox.click();
        expect(await linkBox.isChecked()).toBe(!checkedBefore);
        await linkBox.click();
        expect(await linkBox.isChecked()).toBe(checkedBefore);
      } else {
        expect(split.linkShown, 'link CSS-folded at 1280px').toBe(false);
      }

      // Mutual exclusion holds in split mode too.
      expect(split.kpiShown !== split.pnlShown, 'KPI/P&L mutual exclusion in split').toBe(true);
      expect(split.kpiShown).toBe(width >= 1366);
      expect(split.pnlShown).toBe(width < 1366);

      // Top TF switcher hides in split mode across 1280/1366/1440; both per-pane selectors work.
      expect(split.tfSwitcherShown, `top TF switcher hidden at ${width}px split`).toBe(false);
      await assertPaneTfAccessibleAndFunctional(page, 'tf-0');
      await assertPaneTfAccessibleAndFunctional(page, 'tf-1');

      // ---- Return to single-chart mode: link hides cleanly again.
      await page.getByTestId('btn-split').click();
      await expect(page.getByTestId('tf-1')).toHaveCount(0);
      const backSingle = await inspectToolbar(page);
      expect(backSingle.linkHiddenAttr).toBe(true);
      expect(backSingle.linkShown).toBe(false);
      expect(backSingle.overlaps).toEqual([]);
      expect(backSingle.clipped).toEqual([]);

      expect(errors, errors.join('\n')).toEqual([]);
      await ctx.close();
    });
  }
}

test('blind reveal unhides jump controls cleanly without toolbar overlap or clipping', async ({
  browser,
}) => {
  const errors: string[] = [];
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(String(e)));

  await page.goto('/');
  await generateDemo(page);
  await page.getByTestId('ns-blind').check();
  await page.locator('#new-session-form button[type=submit]').click();
  await expect(page.locator('#practice-root')).toBeVisible();

  const whileBlind = await inspectToolbar(page);
  expect(whileBlind.jumpInputShown, 'jump input hidden while blind').toBe(false);
  expect(whileBlind.jumpBtnShown, 'jump button hidden while blind').toBe(false);
  expect(whileBlind.overlaps).toEqual([]);
  expect(whileBlind.clipped).toEqual([]);
  await expect(page.getByTestId('btn-reveal')).toBeVisible();

  page.once('dialog', (d) => d.accept());
  await page.getByTestId('btn-reveal').click();
  await expect(page.getByTestId('btn-reveal')).toBeHidden();
  await expect(page.getByTestId('jump-input')).toBeVisible();

  const revealed = await inspectToolbar(page);
  expect(revealed.jumpInputShown, 'jump input restored after blind reveal').toBe(true);
  expect(revealed.jumpBtnShown, 'jump button restored after blind reveal').toBe(true);
  expect(revealed.docOverflow).toBeLessThanOrEqual(0);
  expect(revealed.toolbarOverflow).toBeLessThanOrEqual(0);
  expect(revealed.overlaps).toEqual([]);
  expect(revealed.clipped).toEqual([]);

  expect(errors, errors.join('\n')).toEqual([]);
  await ctx.close();
});
