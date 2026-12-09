/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

// Test stand-in for chart-layout-settings, whose real implementation needs
// vega's scale() and DOM text measurement; fixed dimensions are fine because
// the chart spec tests assert titles, not layout.
export const getChartLayoutSettings = () => ({
  plotWidth: 300,
  plotHeight: 200,
  totalWidth: 400,
  totalHeight: 300,
  isSpark: false,
  padding: {top: 0, left: 0, right: 0, bottom: 0},
  xAxis: {labelAngle: 0, hidden: false},
  yAxis: {hidden: false, tickCount: 5, width: 40, yTitleSize: 12},
  yScale: {domain: [0, 100]},
  // Secondary axis metrics for dual-axis (combo) charts. Bar/line generators
  // don't read these; providing them lets the combo spec tests render a right
  // axis with the same fixed dimensions.
  y2Axis: {hidden: false, tickCount: 5, width: 40, yTitleSize: 12},
  y2Scale: {domain: [0, 50]},
});

export const getXAxisSettings = () => ({});

export const getHorizontalBarLayout = () => ({
  padding: {top: 8, left: 120, right: 12, bottom: 40},
  categoryAxis: {
    labelLimit: 0,
    labelBand: 100,
    labelMaxBand: 120,
    labelPadding: 6,
    titlePadding: 10,
  },
  measureAxis: {
    height: 40,
    labelHeight: 12,
    tickCount: 4,
    labelPadding: 6,
    titlePadding: 16,
  },
});

export const getHorizontalBarPlotHeight = () => 252;
