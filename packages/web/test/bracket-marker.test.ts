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
