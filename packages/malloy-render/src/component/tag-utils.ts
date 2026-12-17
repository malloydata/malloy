/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {Tag} from '@malloydata/malloy-tag';

// Legacy chart tags that need to be converted
const LEGACY_CHART_TAGS = ['bar_chart', 'line_chart', 'combo_chart'];

// Valid viz values that map to charts
export const VIZ_CHART_TYPES = ['bar', 'line', 'combo'];

// Valid viz values drawn by a built-in plugin, mapped to that plugin's name
export const VIZ_PLUGIN_TYPES: Record<string, string> = {
  'big_value': 'big_value',
  'scatter': 'scatter_chart',
  'shape_map': 'shape_map',
  'segment_map': 'segment_map',
};

// Every tag that picks a chart for a whole field, mapped to the `viz` value
// that picks the same chart.
export const CHART_TAG_VIZ_TYPES: Record<string, string> = {
  'bar_chart': 'bar',
  'line_chart': 'line',
  'combo_chart': 'combo',
  'big_value': 'big_value',
  'scatter_chart': 'scatter',
  'shape_map': 'shape_map',
  'segment_map': 'segment_map',
};

/**
 * Convert legacy chart tag names to viz format
 */
function legacyTagToVizType(legacyTag: string): string {
  const legacyMap: Record<string, string> = {
    'bar_chart': 'bar',
    'line_chart': 'line',
    'combo_chart': 'combo',
    'table': 'table',
    'dashboard': 'dashboard',
  };
  // Only convert known legacy tags; unknown ones are returned verbatim
  return legacyMap[legacyTag] ?? legacyTag;
}

/**
 * Convert legacy chart tags to viz format internally.
 */
export function convertLegacyToVizTag(tag: Tag): Tag {
  // If viz already exists, return as-is (viz takes precedence)
  if (tag.has('viz')) {
    return tag;
  }

  // Look for legacy chart tags using existing precedence logic
  const properties = tag.properties ?? {};
  const tagNamesInOrder = Object.keys(properties).reverse();

  const legacyChartTag = tagNamesInOrder.find(
    name => LEGACY_CHART_TAGS.includes(name) && !properties[name].deleted
  );

  // Copy legacy tags into viz property
  if (legacyChartTag) {
    const legacyTagObject = tag.tag(legacyChartTag);
    // First set the legacy tag (clones it with correct parent), then set the value
    if (legacyTagObject) {
      return tag
        .set(['viz'], legacyTagObject)
        .set(['viz'], legacyTagToVizType(legacyChartTag));
    }
    return tag.set(['viz'], legacyTagToVizType(legacyChartTag));
  }

  return tag;
}

/**
 * Get the effective chart type from a normalized tag
 */
export function getChartTypeFromNormalizedTag(
  normalizedTag: Tag
): string | undefined {
  const vizType = normalizedTag.text('viz');
  if (vizType && VIZ_CHART_TYPES.includes(vizType)) {
    return vizType;
  }
  return undefined;
}
