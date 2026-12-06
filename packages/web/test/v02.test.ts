// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { DAY_MS, loadBackup, shouldRemind } from '../src/reminder.js';
import { clampPosition, toPersistableDrawing, type Drawing } from '../src/chart.js';

describe('backup reminder', () => {
  const now = Date.UTC(2026, 9, 8);
  it('reminds after a few changes and stays quiet after a backup or dismissal', () => {
    expect(shouldRemind({ lastBackup: null, dismissedAt: null, changes: 2 }, now)).toBe(false);
    expect(shouldRemind({ lastBackup: null, dismissedAt: null, changes: 3 }, now)).toBe(true);
    expect(shouldRemind({ lastBackup: now - DAY_MS, dismissedAt: null, changes: 9 }, now)).toBe(
      false,
    );
    expect(shouldRemind({ lastBackup: null, dismissedAt: now - DAY_MS, changes: 9 }, now)).toBe(
      false,
    );
    expect(
      shouldRemind({ lastBackup: now - 15 * DAY_MS, dismissedAt: null, changes: 9 }, now),
    ).toBe(true);
    // A clock set back does not silence it forever.
    expect(
      shouldRemind({ lastBackup: now + 400 * DAY_MS, dismissedAt: null, changes: 9 }, now),
    ).toBe(true);
  });
  it('loading never throws on junk', () => {
    for (const raw of [
      null,
      '',
      'x',
      '[]',
      'null',
      '{"changes":-5,"lastBackup":"y"}',
      '{"changes":1e999}',
    ])
      expect(loadBackup(raw).changes).toBeGreaterThanOrEqual(0);
  });
});

describe('R tool', () => {
  type P = Extract<Drawing, { kind: 'position' }>;
  it('property: stop stays on the losing side and target on the winning side', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('long' as const, 'short' as const),
        fc.integer({ min: 100, max: 10_000 }),
        fc.integer({ min: -500, max: 500 }),
        fc.integer({ min: -500, max: 500 }),
        (side, e, s, tgt) => {
          const tick = 0.25;
          const d: P = {
            kind: 'position',
            id: 'a',
            side,
            t1: 0,
            t2: 60,
            entry: e * tick,
            stop: (e + s) * tick,
            target: (e + tgt) * tick,
          };
          const c = clampPosition(d, tick);
          const dir = side === 'long' ? 1 : -1;
          expect(dir * (c.entry - c.stop)).toBeGreaterThanOrEqual(tick - 1e-9);
          expect(dir * (c.target - c.entry)).toBeGreaterThanOrEqual(tick - 1e-9);
          if (dir * s < 0) expect(c.stop).toBe(d.stop); // already valid: untouched
          if (dir * tgt > 0) expect(c.target).toBe(d.target);
        },
      ),
    );
  });
});

describe('toPersistableDrawing', () => {
  it('always drops width/dashed and keeps color only on server-allowed kinds', () => {
    const colorAllowed: Drawing[] = [
      {
        kind: 'ray',
        id: 'r1',
        t1: 1,
        p1: 10,
        t2: 2,
        p2: 11,
        color: '#2962ff',
        width: 3,
        dashed: true,
      },
      { kind: 'vline', id: 'v1', t1: 1, p1: 10, t2: 1, p2: 10, color: '#089981', width: 2 },
      { kind: 'fib', id: 'f1', t1: 1, p1: 10, t2: 2, p2: 11, color: '#f23645', dashed: true },
      { kind: 'measure', id: 'm1', t1: 1, p1: 10, t2: 2, p2: 11, color: '#ff9800', width: 1 },
      { kind: 'channel', id: 'c1', t1: 1, p1: 10, t2: 2, p2: 11, w: 2, color: '#9c27b0', width: 2 },
      { kind: 'arrow', id: 'a1', t1: 1, p1: 10, t2: 2, p2: 11, color: '#787b86', dashed: false },
      {
        kind: 'text',
        id: 't1',
        t: 1,
        price: 10,
        text: 'hi',
        fontSize: 14,
        color: '#2962ff',
        width: 2,
      },
      {
        kind: 'freehand',
        id: 'fh1',
        points: [
          { t: 1, p: 10 },
          { t: 2, p: 11 },
        ],
        color: '#089981',
        width: 3,
        dashed: true,
      },
    ];
    for (const d of colorAllowed) {
      const out = toPersistableDrawing(d) as Record<string, unknown>;
      expect(out.color).toBe(d.color);
      expect('width' in out).toBe(false);
      expect('dashed' in out).toBe(false);
    }
    expect((toPersistableDrawing(colorAllowed[6]!) as { fontSize?: number }).fontSize).toBe(14);
    expect((toPersistableDrawing(colorAllowed[4]!) as { w: number }).w).toBe(2);

    const colorDisallowed: Drawing[] = [
      { kind: 'hline', id: 'h1', price: 100, color: '#2962ff', width: 3, dashed: true },
      { kind: 'rect', id: 'rc1', t1: 1, p1: 10, t2: 2, p2: 11, color: '#089981', width: 2 },
      { kind: 'tline', id: 'tl1', t1: 1, p1: 10, t2: 2, p2: 11, color: '#f23645', dashed: true },
      {
        kind: 'position',
        id: 'p1',
        side: 'long',
        t1: 1,
        t2: 2,
        entry: 100,
        stop: 95,
        target: 110,
        color: '#ff9800',
        width: 2,
        dashed: true,
      },
    ];
    for (const d of colorDisallowed) {
      const out = toPersistableDrawing(d) as Record<string, unknown>;
      expect('color' in out).toBe(false);
      expect('width' in out).toBe(false);
      expect('dashed' in out).toBe(false);
    }
  });
});
