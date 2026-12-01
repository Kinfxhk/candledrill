// SPDX-License-Identifier: AGPL-3.0-or-later
// Right-click zones and the on-chart quick-trade bar.
import { expect, test, type Page } from '@playwright/test';
import { generateDemo, sessionState, stepUntil } from './helpers.js';

async function openPractice(page: Page, name: string) {
  await page.goto('/');
  await generateDemo(page);
  const form = page.locator('#new-session-form');
  await form.locator('input[name=name]').fill(name);
  await form.locator('button[type=submit]').click();
  await expect(page.locator('#practice-root')).toBeVisible();
  await page.getByTestId('btn-step').click();
}

test('plot menu places a resting limit and price-axis menu toggles bid/ask', async ({ page }) => {
  await openPractice(page, 'Ctx plot');
  const body = page.locator('.chart-body').first();
  const box = (await body.boundingBox())!;
  await body.click({
    button: 'right',
    position: { x: Math.min(box.width * 0.45, box.width - 120), y: box.height * 0.62 },
  });
  const menu = page.getByTestId('context-menu');
  await expect(menu).toBeVisible();
  await expect(page.getByTestId('bar-menu')).toBeVisible();
  const buy = page.getByTestId('ctx-buy-limit');
  const sell = page.getByTestId('ctx-sell-limit');
  const before = (await sessionState(page)).state.trading.orders.length as number;
  if (await buy.isEnabled()) await buy.click();
  else await sell.click();
  await expect
    .poll(async () => (await sessionState(page)).state.trading.orders.length)
    .toBe(before + 1);

  await body.click({
    button: 'right',
    position: { x: box.width - 8, y: box.height * 0.4 },
  });
  await expect(page.getByTestId('ctx-auto-scale')).toBeVisible();
  await expect(page.getByTestId('ctx-bid-ask')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('context-menu')).toHaveCount(0);
});

test('drawing menu styles and deletes, quick-trade reverses a fill', async ({ page }) => {
  await openPractice(page, 'Ctx draw');
  await page.getByTestId('drawing-palette-toggle').first().click();
  await page.getByTestId('palette-long').first().click();
  const body = page.locator('.chart-body').first();
  const box = (await body.boundingBox())!;
  await page.mouse.click(box.x + box.width * 0.55, box.y + box.height * 0.45);
  const risk = page.locator('[data-kind=risk]').first();
  await expect(risk).toBeVisible();
  await risk.click({ button: 'right' });
  await expect(page.getByTestId('ctx-style')).toBeVisible();
  await expect(page.getByTestId('ctx-delete')).toBeVisible();
  await page.getByTestId('ctx-color-f23645').click();
  await page.getByTestId('ctx-delete').click();
  await expect(page.locator('[data-kind=risk]')).toHaveCount(0);

  await page.getByTestId('sl-ticks').fill('80');
  await page.getByTestId('qty').fill('1');
  await page.getByTestId('qt-buy').click();
  await stepUntil(page, async () => {
    const pos = (await sessionState(page)).state.trading.position;
    return !!pos && pos.qty > 0;
  });
  await expect(page.getByTestId('qt-pos')).toBeVisible();
  await expect(page.getByTestId('qt-be')).toBeVisible();
  await page.getByTestId('qt-rev').click();
  await stepUntil(page, async () => {
    const pos = (await sessionState(page)).state.trading.position;
    return !!pos && pos.qty < 0;
  });
});
