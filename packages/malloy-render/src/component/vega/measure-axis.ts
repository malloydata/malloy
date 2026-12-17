/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {Axis, Config, GroupMark, RectMark} from 'vega';
import type {
  ChartLayoutSettings,
  HorizontalBarLayout,
} from '@/component/chart/chart-layout-settings';
import {grayMedium} from './base-vega-config';

// The measure axis is a 'y' axis (left or right of the plot) on most charts,
// and an 'x' axis (along the bottom) on a horizontal bar chart. Either way it
// reads the measure scale, 'yscale', and hovering it brushes the measure.
type YMeasureAxisOptions = {
  type: 'y';
  title: string;
  tickCount: string | number;
  labelLimit: number;
  fieldPath: string;
  fieldRef: string | undefined;
  brushMeasureRangeSourceId: string;
  showBrushes?: boolean;
  axisSettings: ChartLayoutSettings['yAxis'];
  vegaConfig?: Config;
  // Which side of the plot the axis sits on. Defaults to 'left' so the bar and
  // line charts (which never pass it) are unchanged.
  orient?: 'left' | 'right';
  // Name of the Vega scale this axis reads. Defaults to 'yscale'. The combo
  // chart passes 'yscaleRight' for its secondary (right) measure axis.
  scaleName?: string;
};

type XMeasureAxisOptions = {
  type: 'x';
  title: string;
  fieldPath: string;
  axisSettings: HorizontalBarLayout['measureAxis'];
  vegaConfig?: Config;
};

type MeasureAxisOptions = YMeasureAxisOptions | XMeasureAxisOptions;

const measureLabelSignal = (fieldPath: string) =>
  `renderMalloyNumber(malloyExplore, '${fieldPath}', datum.value, datum, item)`;

// A bottom axis with flat number labels and vertical gridlines.
function createXMeasureAxisSpec({
  title,
  fieldPath,
  axisSettings,
}: XMeasureAxisOptions): Axis {
  const label = {signal: measureLabelSignal(fieldPath)};
  return {
    orient: 'bottom',
    scale: 'yscale',
    title,
    tickCount: axisSettings.tickCount,
    grid: true,
    labelOverlap: true,
    labelPadding: axisSettings.labelPadding,
    titlePadding: axisSettings.titlePadding,
    encode: {
      labels: {
        enter: {text: label},
        update: {text: label},
      },
    },
  };
}

export function createMeasureAxis(options: MeasureAxisOptions) {
  const {type} = options;
  const axis =
    options.type === 'y'
      ? createYMeasureAxisSpec(options)
      : createXMeasureAxisSpec(options);

  // The interactive hover marks (reference lines, axis overlay, range brush)
  // are only meaningful for the primary measure axis. A secondary right axis
  // renders its ticks/labels/title without them in v1.
  if (options.type === 'y' && options.orient === 'right') {
    return {
      axis,
      interactiveMarks: [],
      interactiveSignals: [],
      brushMeasureEvents: [],
    };
  }

  const referenceLines = createAxisReferenceLines(options);
  const axisOverlayMark = createAxisOverlay(options);
  // TODO: For now, don't do range brushes as there are some issues to work through
  // const yAxisRangeBrush = createAxisRangeBrush({
  //   type,
  //   axisSettings,
  //   fieldPath,
  //   fieldRef,
  //   brushMeasureRangeSourceId,
  // });
  const interactiveMarks = [
    referenceLines,
    axisOverlayMark,
    // yAxisRangeBrush.mark,
  ];

  const interactiveSignals = [];
  // TODO: For now, disabling range brushes
  // const interactiveSignals = [...yAxisRangeBrush.signals];

  // `${type}(item())` is the pointer's position along the measure axis.
  const brushMeasureEvents = [
    {
      events: `@${type}_axis_overlay:mousemove`,
      update: `yIsBrushing ? null : { fieldRefId: measureFieldRefId, sourceId: brushMeasureSourceId, value: event.shiftKey ? invert('yscale',${type}(item())) : snapValue([domain('yscale')[0],domain('yscale')[1]], 1000,invert('yscale',${type}(item()))), type: 'measure'}`,
    },
    {
      events: `@${type}_axis_overlay:mouseout`,
      update: 'null',
    },
  ];

  return {
    axis,
    interactiveMarks,
    interactiveSignals,
    brushMeasureEvents,
  };
}

function createYMeasureAxisSpec({
  title,
  tickCount,
  labelLimit,
  fieldPath,
  showBrushes = true,
  axisSettings,
  orient = 'left',
  scaleName = 'yscale',
}: YMeasureAxisOptions): Axis {
  const isRight = orient === 'right';
  return {
    orient,
    scale: scaleName,
    title: title,
    tickCount: {'signal': `${tickCount}`},

    labelLimit: labelLimit,
    labelOverlap: true,
    labelSeparation: 8,
    ...axisSettings,
    // Only set defaults if not provided in axisSettings
    ...(axisSettings.minExtent === undefined && {minExtent: labelLimit}),
    ...(axisSettings.maxExtent === undefined && {maxExtent: labelLimit}),
    // Malloy places the y-axis title horizontally at the top of the axis. For a
    // left axis that means nudging it left of the labels; for a right axis it
    // sits to the right of the plot edge, right-aligned.
    titleX: isRight
      ? axisSettings.width - axisSettings.titlePadding
      : -axisSettings.width + axisSettings.titlePadding,
    // Only set titleAlign for the right axis. The left axis has always relied on
    // Vega's default alignment; setting it explicitly here would shift the title
    // on every existing bar/line chart (which only ever use the left axis).
    ...(isRight && {titleAlign: 'right' as const}),
    titleBaseline: 'top',
    encode: {
      labels: {
        enter: {
          text: {
            signal: measureLabelSignal(fieldPath),
          },
        },
        update: {
          text: {
            signal: measureLabelSignal(fieldPath),
          },
          fillOpacity: [
            ...(showBrushes
              ? [
                  {
                    test: 'brushMeasureIn !== null ? (datum.index !== 0 && datum.index !== 1) : false',
                    value: 0,
                  },
                  {
                    test: `brushMeasureRangeIn && datum.value >= (brushMeasureRangeIn[0] - (invert("${scaleName}", 0)-invert("${scaleName}", 20))) && datum.value <= (brushMeasureRangeIn[1] + (invert("${scaleName}", 0)-invert("${scaleName}", 20)))`,
                    value: 0,
                  },
                ]
              : []),
            {
              value: 1,
            },
          ],
        },
      },
    },
  };
}

type AxisOverlayOptions =
  | {type: 'y'; axisSettings: Partial<ChartLayoutSettings['yAxis']>}
  | {type: 'x'; axisSettings: HorizontalBarLayout['measureAxis']};

// A transparent hover target over the measure axis labels: left of the plot
// for 'y', below it for 'x'.
function createAxisOverlay(options: AxisOverlayOptions) {
  const axisOverlay: RectMark = {
    name: `${options.type}_axis_overlay`,
    type: 'rect',
    encode: {
      enter: {},
    },
  };

  axisOverlay.encode!.enter =
    options.type === 'y'
      ? {
          x: {
            value:
              -options.axisSettings.width! + options.axisSettings.yTitleSize!,
          },
          x2: {value: 0},
          y: {value: 0},
          y2: {signal: 'height'},
          fill: {value: 'transparent'},
        }
      : {
          x: {value: 0},
          x2: {signal: 'width'},
          y: {signal: 'height'},
          y2: {
            signal: `height + ${options.axisSettings.labelPadding + options.axisSettings.labelHeight}`,
          },
          fill: {value: 'transparent'},
        };

  return axisOverlay;
}

type AxisReferenceLineOptions =
  | {
      type: 'y';
      fieldPath: string;
      axisSettings: {
        width: number;
        yTitleSize: number;
      };
      vegaConfig?: Config;
    }
  | {
      type: 'x';
      fieldPath: string;
      vegaConfig?: Config;
    };

// What the reference line and its value label look like. The 'x' and 'y'
// versions share all of it and differ only in where things are placed.
function referenceLineStyle(fieldPath: string, vegaConfig?: Config) {
  const backgroundColor = (vegaConfig?.background as string) || 'white';
  return {
    opacity: {
      signal: 'brushMeasureIn === null || yIsBrushing ? 0 : 1',
    },
    valueText: {
      signal: `brushMeasureIn ? renderMalloyNumber(malloyExplore, '${fieldPath}', brushMeasureIn) : ''`,
    },
    backgroundColor,
    rule: {
      stroke: {value: 'black'},
      strokeOpacity: {value: 0.5},
      strokeDash: {value: [4, 2]},
    },
    labelFont: {
      fontSize: {value: 10},
      fontWeight: {value: 'normal' as const},
      font: {signal: 'referenceLineFont'},
    },
    // The value label is drawn twice: a thick stroke in the background color
    // to clear what is behind it, then the text itself.
    labelBackdropPaint: {
      fill: {value: backgroundColor},
      stroke: {value: backgroundColor},
      strokeWidth: {value: 3},
    },
    labelPaint: {fill: {value: grayMedium}},
  };
}

type ReferenceLineStyle = ReturnType<typeof referenceLineStyle>;

// A dashed line across the plot at the brushed measure value, with the value
// as a label: horizontal, labelled over the axis, for 'y'; vertical, labelled
// above the plot, for 'x'.
function createAxisReferenceLines(options: AxisReferenceLineOptions) {
  const style = referenceLineStyle(options.fieldPath, options.vegaConfig);
  if (options.type === 'x') {
    return createXReferenceLines(style);
  }
  const {
    opacity: opacityRefLineSignal,
    valueText,
    backgroundColor,
    rule,
    labelFont,
    labelBackdropPaint,
    labelPaint,
  } = style;

  const startingXPosition =
    -options.axisSettings.width + options.axisSettings.yTitleSize;

  const yPositionSignalWithOffset = (offset = 0) =>
    `brushMeasureIn !== null ? (scale("yscale",brushMeasureIn) + ${offset}) : 0`;

  const referenceLines: GroupMark = {
    name: 'y_reference_line_group',
    type: 'group',
    marks: [
      {
        name: 'y_reference_lines_backdrop',
        type: 'rect',
        encode: {
          enter: {
            x: {
              value: startingXPosition - 2,
            },
            x2: {value: 0},
            fill: {value: backgroundColor},
            height: {value: 40},
          },
          update: {
            y: {
              signal: yPositionSignalWithOffset(-25),
            },
            opacity: opacityRefLineSignal,
          },
        },
      },
      {
        name: 'y_reference_lines',
        type: 'rule',
        encode: {
          enter: {
            x: {
              value: startingXPosition,
            },
            x2: {signal: 'width'},
            ...rule,
          },
          update: {
            y: {
              signal: yPositionSignalWithOffset(),
            },
            y2: {
              signal: yPositionSignalWithOffset(0),
            },
            opacity: opacityRefLineSignal,
          },
        },
      },
      {
        name: 'y_reference_line_label_backdrop',
        type: 'text',
        encode: {
          enter: {
            x: {
              value: startingXPosition,
            },
            dy: {value: -4},
            align: {value: 'left'},
            baseline: {value: 'alphabetic'},
            ...labelBackdropPaint,
            ...labelFont,
            strokeOpacity: {value: 1},
          },
          update: {
            y: {
              signal: yPositionSignalWithOffset(),
            },
            text: valueText,
            opacity: opacityRefLineSignal,
          },
        },
      },
      {
        name: 'y_reference_line_label',
        type: 'text',
        encode: {
          enter: {
            x: {
              value: startingXPosition,
            },
            dy: {value: -4},
            align: {value: 'left'},
            baseline: {value: 'alphabetic'},
            ...labelPaint,
            ...labelFont,
          },
          update: {
            y: {
              signal: yPositionSignalWithOffset(),
            },
            text: valueText,
            opacity: opacityRefLineSignal,
          },
        },
      },
    ],
  };
  return referenceLines;
}

function createXReferenceLines({
  opacity,
  valueText: text,
  rule,
  labelFont,
  labelBackdropPaint,
  labelPaint,
}: ReferenceLineStyle): GroupMark {
  const x = {
    signal: 'brushMeasureIn !== null ? scale("yscale", brushMeasureIn) : 0',
  };
  // The value label sits centered above the top of the line.
  const labelPosition = {
    y: {value: 0},
    align: {value: 'center' as const},
    baseline: {value: 'bottom' as const},
    dy: {value: -2},
  };
  return {
    name: 'x_reference_line_group',
    type: 'group',
    marks: [
      {
        name: 'x_reference_lines',
        type: 'rule',
        encode: {
          enter: {y: {value: 0}, y2: {signal: 'height'}, ...rule},
          update: {x, opacity},
        },
      },
      {
        name: 'x_reference_line_label_backdrop',
        type: 'text',
        encode: {
          enter: {...labelPosition, ...labelBackdropPaint, ...labelFont},
          update: {x, text, opacity},
        },
      },
      {
        name: 'x_reference_line_label',
        type: 'text',
        encode: {
          enter: {...labelPosition, ...labelPaint, ...labelFont},
          update: {x, text, opacity},
        },
      },
    ],
  };
}

// type AxisRangeOptions = {
//   type: 'y';
//   fieldPath: string;
//   axisSettings: {
//     width: number;
//     yTitleSize: number;
//   };
//   fieldRef: string | null;
//   brushMeasureRangeSourceId: string;
// };

// function createAxisRangeBrush(options: AxisRangeOptions) {
//   const getXPositionSignalWithOffset = (offset = 0) =>
//     `-${options.axisSettings.width} + ${options.axisSettings.yTitleSize} + ${offset}`;
//   const getY0PositionSignalWithOffset = (offset = 0) =>
//     `brushMeasureRangeIn ? scale("yscale",brushMeasureRangeIn[0])+${offset} : 0`;
//   const getY1PositionSignalWithOffset = (offset = 0) =>
//     `brushMeasureRangeIn ? scale("yscale",brushMeasureRangeIn[1])+${offset} : 0`;

//   const yAxisRangeBrushRect: VegaSpec = {
//     name: 'y_axis_range_brush',
//     type: 'rect',
//     encode: {
//       enter: {
//         x: {
//           signal: getXPositionSignalWithOffset(-4),
//         },
//         x2: {signal: 'width'},
//         fill: {
//           'value': '#4c72ba',
//         },
//         fillOpacity: {value: 0.1},
//       },
//       update: {
//         y: {
//           signal: getY0PositionSignalWithOffset(),
//         },
//         y2: {
//           signal: getY1PositionSignalWithOffset(),
//         },
//       },
//     },
//   };

//   const yAxisRangeBrush: VegaSpec = {
//     type: 'group',
//     marks: [
//       yAxisRangeBrushRect,
//       // y range lines
//       {
//         type: 'rule',
//         encode: {
//           enter: {
//             x: {
//               signal: getXPositionSignalWithOffset(-4),
//             },
//             x2: {signal: 'width'},
//             stroke: {value: '#b5bcc9'},
//             strokeWidth: {value: 0.5},
//           },
//           update: {
//             y: {
//               signal: getY0PositionSignalWithOffset(0.5),
//             },
//             y2: {
//               signal: getY0PositionSignalWithOffset(0.5),
//             },
//             opacity: [
//               {
//                 test: 'brushMeasureRangeIn',
//                 value: 1,
//               },
//               {value: 0},
//             ],
//           },
//         },
//       },
//       {
//         type: 'rule',
//         encode: {
//           enter: {
//             x: {
//               signal: getXPositionSignalWithOffset(-4),
//             },
//             x2: {signal: 'width'},
//             stroke: {value: '#b5bcc9'},
//             strokeWidth: {value: 0.5},
//           },

//           update: {
//             y: {
//               signal: getY1PositionSignalWithOffset(),
//             },
//             y2: {
//               signal: getY1PositionSignalWithOffset(),
//             },
//             opacity: [
//               {
//                 test: 'brushMeasureRangeIn',
//                 value: 1,
//               },
//               {value: 0},
//             ],
//           },
//         },
//       },
//       // y range labels
//       {
//         name: 'y_range_label_backdrop',
//         type: 'text',
//         encode: {
//           // TODO: reuse across marks, get values from config?
//           enter: {
//             x: {
//               signal: getXPositionSignalWithOffset(),
//             },
//             dy: {value: 11},
//             align: {value: 'left'},
//             baseline: {value: 'alphabetic'},
//             fill: {value: 'white'},
//             stroke: {value: 'white'},
//             strokeWidth: {value: 3},
//             fontSize: {value: 10},
//             fontWeight: {value: 'normal'},
//             font: {signal: "referenceLineFont"},
//             strokeOpacity: {value: 1},
//           },
//           update: {
//             y: {
//               signal: getY0PositionSignalWithOffset(0),
//             },
//             text: {
//               signal: `brushMeasureRangeIn ? renderMalloyNumber(malloyExplore, '${options.fieldPath}', brushMeasureRangeIn[0]) : ''`,
//             },
//             opacity: [
//               {
//                 test: 'brushMeasureRangeIn',
//                 value: 1,
//               },
//               {value: 0},
//             ],
//           },
//         },
//       },
//       {
//         name: 'y_range_line_label',
//         type: 'text',
//         encode: {
//           enter: {
//             x: {
//               signal: getXPositionSignalWithOffset(),
//             },
//             dy: {value: 11},
//             align: {value: 'left'},
//             baseline: {value: 'alphabetic'},
//             fill: {value: grayMedium},
//             fontSize: {value: 10},
//             fontWeight: {value: 'normal'},
//             font: {signal: "referenceLineFont"},
//           },
//           update: {
//             y: {
//               signal: getY0PositionSignalWithOffset(0),
//             },
//             text: {
//               signal: `brushMeasureRangeIn ? renderMalloyNumber(malloyExplore, '${options.fieldPath}', brushMeasureRangeIn[0]) : ''`,
//             },
//             opacity: [
//               {
//                 test: 'brushMeasureRangeIn',
//                 value: 1,
//               },
//               {value: 0},
//             ],
//           },
//         },
//       },
//       {
//         name: 'y_range_label_backdrop_2',
//         type: 'text',
//         encode: {
//           // TODO: reuse across marks, get values from config?
//           enter: {
//             x: {
//               signal: getXPositionSignalWithOffset(0),
//             },
//             dy: {value: -4},
//             align: {value: 'left'},
//             baseline: {value: 'alphabetic'},
//             fill: {value: 'white'},
//             stroke: {value: 'white'},
//             strokeWidth: {value: 3},
//             fontSize: {value: 10},
//             fontWeight: {value: 'normal'},
//             font: {signal: "referenceLineFont"},
//             strokeOpacity: {value: 1},
//           },
//           update: {
//             y: {
//               signal: getY1PositionSignalWithOffset(0),
//             },
//             text: {
//               signal: `brushMeasureRangeIn ? renderMalloyNumber(malloyExplore, '${options.fieldPath}', brushMeasureRangeIn[1]) : ''`,
//             },
//             opacity: [
//               {
//                 test: 'brushMeasureRangeIn',
//                 value: 1,
//               },
//               {value: 0},
//             ],
//           },
//         },
//       },
//       {
//         name: 'y_range_line_label_2',
//         type: 'text',
//         encode: {
//           enter: {
//             x: {
//               signal: getXPositionSignalWithOffset(0),
//             },
//             dy: {value: -4},
//             align: {value: 'left'},
//             baseline: {value: 'alphabetic'},
//             fill: {value: grayMedium},
//             fontSize: {value: 10},
//             fontWeight: {value: 'normal'},
//             font: {signal: "referenceLineFont"},
//           },
//           update: {
//             y: {
//               signal: getY1PositionSignalWithOffset(0),
//             },
//             text: {
//               signal: `brushMeasureRangeIn ? renderMalloyNumber(malloyExplore, '${options.fieldPath}', brushMeasureRangeIn[1]) : ''`,
//             },
//             opacity: [
//               {
//                 test: 'brushMeasureRangeIn',
//                 value: 1,
//               },
//               {value: 0},
//             ],
//           },
//         },
//       },
//     ],
//   };
//   const yAxisRangeSignals = [
//     // y brush
//     {
//       name: 'yRangeBrush',
//       on: [
//         {
//           events: '@y_axis_overlay:mousedown',
//           update:
//             "event.shiftKey ? [invert('yscale',y()), invert('yscale',y())] : [snapValue([domain('yscale')[0],domain('yscale')[1]], 1000,invert('yscale',y())), snapValue([domain('yscale')[0],domain('yscale')[1]], 1000,invert('yscale',y()))]",
//         },
//         {
//           'events':
//             '[@y_axis_overlay:mousedown, window:mouseup] > window:mousemove!',
//           'update':
//             "event.shiftKey ? [yRangeBrush[0], invert('yscale',clamp(y(), 0, height))]: [snapValue([domain('yscale')[0],domain('yscale')[1]], 1000,yRangeBrush[0]), snapValue([domain('yscale')[0],domain('yscale')[1]], 1000,invert('yscale',clamp(y(), 0, height)))]",
//         },
//         // shortcut to clear it? if click clears it, then we can't move it
//         // TODO for now, double click. later can work in moving, edge move handle semantics
//         // TODO: no way to clear range brush from other charts
//         {
//           'events': '@y_axis_range_brush:dblclick',
//           'update': 'null',
//         },
//       ],
//     },
//     {
//       name: 'yRangeBrushSorted',
//       update: 'yRangeBrush ? extent(yRangeBrush) : null',
//     },
//     {
//       name: 'yRangeBrushValues',
//       update: 'yRangeBrushSorted',
//     },
//     {
//       // TODO: label the outs as Out
//       name: 'brushMeasureRange',
//       // instead of options.fieldRef here, can't we use measureFieldRefId signal?
//       update: `yRangeBrushValues && yRangeBrushValues[0] !== yRangeBrushValues[1] ? { fieldRefId: '${options.fieldRef}', sourceId: '${options.brushMeasureRangeSourceId}', value: yRangeBrushValues, type: 'measure-range'} : null`,
//     },
//   ];

//   return {mark: yAxisRangeBrush, signals: yAxisRangeSignals};
// }
