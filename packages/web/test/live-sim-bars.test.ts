// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { Bar } from '@candledrill/core';
import { alignFetchedSimBars, simBarQueryFrom } from '../src/live-sim.js';

const raw: Bar = { time: 1_000, open: 100, high: 101, low: 99, close: 100.5, volume: 3 };

describe('live sim bars after a blind reveal', () => {
  it('queries the real time and shifts prices onto the disguised chart', () => {
    const blind = { revealed: true, timeShift: 7 * 86_400, priceOffset: 40 };
    expect(simBarQueryFrom(1_000 + blind.timeShift, blind)).toBe(1_000);
    const [bar] = alignFetchedSimBars([raw], blind, 0.25);
    expect(bar).toEqual({
      time: raw.time + blind.timeShift,
      open: 140,
      high: 141,
      low: 139,
      close: 140.5,
      volume: 3,
    });
  });

  it('leaves raw bars alone when the session is not a revealed blind chart', () => {
    expect(simBarQueryFrom(1_000, { revealed: false, timeShift: 99 })).toBe(1_000);
    expect(alignFetchedSimBars([raw], { revealed: false, priceOffset: 40 }, 0.25)).toEqual([raw]);
    expect(alignFetchedSimBars([raw], undefined, 0.25)).toEqual([raw]);
  });
});
