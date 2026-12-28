// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import {
  bracketConnectorPath,
  bracketMarkerLabel,
  bracketMarkerSize,
  layoutBracketMarkers,
  orderDragLineY,
} from '../src/chart.js';

describe('bracket markers', () => {
  it('labels the tick distance from the last close', () => {
    expect(bracketMarkerLabel('stop-loss', 102, 100, 0.25)).toBe('SL +8t');
    expect(bracketMarkerLabel('take-profit', 99, 100, 0.25)).toBe('TP -4t');
    expect(bracketMarkerLabel('stop-loss', 100, 100, 0.25)).toBe('SL 0t');
    expect(bracketMarkerLabel('take-profit', 100.5, 100, 0)).toBe('TP 0t');
  });

  it('uses a 44px hit target for coarse pointers', () => {
    expect(bracketMarkerSize(true)).toEqual({ w: 88, h: 44 });
    expect(bracketMarkerSize(false)).toEqual({ w: 72, h: 28 });
  });

  it('keeps well-separated SL/TP markers centered on their price lines', () => {
    const placed = layoutBracketMarkers(
      [
        { orderId: 1, role: 'take-profit', lineY: 180, width: 72, height: 28 },
        { orderId: 2, role: 'stop-loss', lineY: 320, width: 72, height: 28 },
      ],
      800,
      600,
      false,
    );
    expect(placed).toHaveLength(2);
    expect(placed[0]!.centerY).toBe(180);
    expect(placed[1]!.centerY).toBe(320);
    expect(placed[0]!.staggered).toBe(false);
    expect(placed[1]!.staggered).toBe(false);
  });

  it('separates colliding SL and TP markers symmetrically without overlap', () => {
    const placed = layoutBracketMarkers(
      [
        { orderId: 1, role: 'stop-loss', lineY: 314, width: 72, height: 28 },
        { orderId: 2, role: 'take-profit', lineY: 300, width: 72, height: 28 },
      ],
      800,
      600,
      false,
    );
    expect(placed.map((p) => p.orderId)).toEqual([2, 1]);
    // TP stays above SL with at least 4px clearance.
    expect(placed[0]!.top + placed[0]!.height + 4).toBeLessThanOrEqual(placed[1]!.top);
    // Cluster midpoint stays centered around (300 + 314) / 2 = 307.
    expect((placed[0]!.centerY + placed[1]!.centerY) / 2).toBeCloseTo(307, 5);
  });

  it('separates markers at the exact same Y and clamps inside the plot bounds', () => {
    const placed = layoutBracketMarkers(
      [
        { orderId: 1, role: 'stop-loss', lineY: 590, width: 72, height: 28 },
        { orderId: 2, role: 'take-profit', lineY: 590, width: 72, height: 28 },
      ],
      800,
      600,
      false,
    );
    expect(placed[0]!.top).toBeGreaterThanOrEqual(6);
    expect(placed[1]!.top + placed[1]!.height).toBeLessThanOrEqual(600 - 6);
    expect(placed[0]!.top + placed[0]!.height + 4).toBeLessThanOrEqual(placed[1]!.top);
  });

  it('falls back to horizontal column staggering on ultra-short plots', () => {
    const placed = layoutBracketMarkers(
      [
        { orderId: 1, role: 'take-profit', lineY: 30, width: 72, height: 28 },
        { orderId: 2, role: 'stop-loss', lineY: 32, width: 72, height: 28 },
      ],
      800,
      60,
      false,
    );
    expect(placed[0]!.x).not.toBe(placed[1]!.x);
    expect(placed[1]!.staggered).toBe(true);
    // Bounding boxes do not intersect horizontally.
    expect(placed[1]!.x + placed[1]!.width).toBeLessThanOrEqual(placed[0]!.x);
  });

  it('switches from vertical stacking to horizontal staggering at the coarse height boundary', () => {
    // Two 44px coarse targets + 6px vertical gap + 12px top/bottom padding = 106px minimum vertical fit.
    const items = [
      { orderId: 1, role: 'take-profit' as const, lineY: 50, width: 88, height: 44 },
      { orderId: 2, role: 'stop-loss' as const, lineY: 52, width: 88, height: 44 },
    ];
    const stacked = layoutBracketMarkers(items, 254, 106, true);
    expect(stacked[0]!.staggered).toBe(false);
    expect(stacked[1]!.staggered).toBe(false);
    expect(stacked[0]!.x).toBe(stacked[1]!.x);
    expect(stacked[0]!.top + stacked[0]!.height + 6).toBeLessThanOrEqual(stacked[1]!.top);

    // One pixel shorter (105px) enters horizontal column staggering while keeping full 44px touch targets.
    const staggered = layoutBracketMarkers(items, 254, 105, true);
    expect(staggered[0]!.staggered).toBe(false);
    expect(staggered[1]!.staggered).toBe(true);
    expect(staggered[0]!.height).toBe(44);
    expect(staggered[1]!.height).toBe(44);
    expect(staggered[1]!.x + staggered[1]!.width + 6).toBeLessThanOrEqual(staggered[0]!.x);
  });

  it('keeps coarse 44px targets non-overlapping across reachable narrow phone and tablet plots', () => {
    // Measured minimum supported plot sizes:
    // - 320x568 phone single w/ rules strip: ~258x102 (right price scale ~62-66px)
    // - 320x568 phone split: ~254x40 (plotH clamped at 40px)
    // - 1024x768 tablet split: ~272x365
    // Mathematical coarse non-overlap thresholds for two 88x44 pills:
    // - plotW >= 198 (4 + 88 + 6 + 88 + 12): full 6px column gap
    // - plotW >= 192 (4 + 88 + 88 + 12): edge-to-edge non-overlap
    for (const [plotW, plotH, pillW, minGap] of [
      [258, 102, 88, 6],
      [254, 40, 88, 6],
      [254, 60, 90, 6], // wide tick label e.g. "SL -1200t"
      [198, 60, 88, 6],
      [192, 60, 88, 0],
    ] as const) {
      const placed = layoutBracketMarkers(
        [
          { orderId: 1, role: 'take-profit', lineY: 24, width: pillW, height: 44 },
          { orderId: 2, role: 'stop-loss', lineY: 26, width: pillW, height: 44 },
        ],
        plotW,
        plotH,
        true,
      );
      expect(placed[0]!.width).toBe(pillW);
      expect(placed[1]!.width).toBe(pillW);
      expect(placed[0]!.height).toBe(44);
      expect(placed[1]!.height).toBe(44);
      expect(placed[1]!.staggered).toBe(true);
      expect(placed[1]!.x).toBeGreaterThanOrEqual(4);
      expect(placed[0]!.x + placed[0]!.width).toBeLessThanOrEqual(plotW - 12);
      expect(placed[1]!.x + placed[1]!.width + minGap).toBeLessThanOrEqual(placed[0]!.x);
      expect(bracketConnectorPath(placed[1]!, plotW)).not.toBeNull();
    }
  });

  it('documents exact geometry invariants on synthetic sub-192px (160x60) plots without shrinking targets', () => {
    // Fine-pointer (72x28) on 160x60 hits the exact touching threshold (4 + 72 + 72 + 12 = 160):
    // zero horizontal overlap while keeping full 72x28 pills inside [4, plotW - 12].
    const fine = layoutBracketMarkers(
      [
        { orderId: 1, role: 'take-profit', lineY: 30, width: 72, height: 28 },
        { orderId: 2, role: 'stop-loss', lineY: 32, width: 72, height: 28 },
      ],
      160,
      60,
      false,
    );
    expect(fine[0]!.x).toBe(76);
    expect(fine[1]!.x).toBe(4);
    expect(fine[1]!.x + fine[1]!.width).toBeLessThanOrEqual(fine[0]!.x);
    expect(fine[1]!.staggered).toBe(true);

    // Coarse-pointer (88x44) on synthetic 160x60 (unreachable on real viewports where min plotW >= 254px):
    // two unshrunk 88px pills + margins need 192px > 160px, so layout preserves the 44px touch target,
    // clamps column 1 to x=4 (32px horizontal overlap), keeps both inside plot bounds, and emits connectors.
    const coarse = layoutBracketMarkers(
      [
        { orderId: 1, role: 'take-profit', lineY: 30, width: 88, height: 44 },
        { orderId: 2, role: 'stop-loss', lineY: 32, width: 88, height: 44 },
      ],
      160,
      60,
      true,
    );
    expect(coarse[0]).toMatchObject({
      orderId: 1,
      x: 60,
      top: 8,
      width: 88,
      height: 44,
      staggered: false,
    });
    expect(coarse[1]).toMatchObject({
      orderId: 2,
      x: 4,
      top: 10,
      width: 88,
      height: 44,
      staggered: true,
    });
    for (const p of coarse) {
      expect(p.x).toBeGreaterThanOrEqual(4);
      expect(p.x + p.width).toBeLessThanOrEqual(160 - 12);
      expect(p.top).toBeGreaterThanOrEqual(6);
      expect(p.top + p.height).toBeLessThanOrEqual(60 - 6);
    }
    const conn = bracketConnectorPath(coarse[1]!, 160);
    expect(conn).not.toBeNull();
    expect(conn!.cy).toBe(32);
    expect(conn!.cx).toBe(157);
  });

  it('preserves grab offset when dragging a collision-shifted or clamped bracket pill', () => {
    // Tight bracket: TP line is at Y=305, but collision avoidance shifted TP pill up to Y=291,
    // and user grabbed near the top of the TP pill at Y=283.
    // Zero movement keeps the order line at Y=305 (no initial price jump).
    expect(orderDragLineY(283, 283, 305)).toBe(305);
    // Dragging DOWN by 4px moves the target price line DOWN by 4px (305 -> 309), not up to 287.
    expect(orderDragLineY(287, 283, 305)).toBe(309);
    // Dragging UP by 12px moves the target price line UP by 12px (305 -> 293).
    expect(orderDragLineY(271, 283, 305)).toBe(293);
    // Fallback when startLineY is unavailable.
    expect(orderDragLineY(250, 240, null)).toBe(250);
  });

  it('emits connector geometry only when a marker is shifted or staggered off its price line', () => {
    const [centered, shifted] = layoutBracketMarkers(
      [
        { orderId: 1, role: 'take-profit', lineY: 120, width: 72, height: 28 },
        { orderId: 2, role: 'stop-loss', lineY: 595, width: 72, height: 28 },
      ],
      800,
      600,
      false,
    );
    expect(bracketConnectorPath(centered!, 800)).toBeNull();
    // Bottom-clamped SL at Y=595 has centerY=580 (shifted 15px off its line).
    const conn = bracketConnectorPath(shifted!, 800);
    expect(conn).not.toBeNull();
    expect(conn!.cy).toBe(595);
    expect(conn!.cx).toBe(797);
  });
});
