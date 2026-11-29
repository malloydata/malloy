/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {PipeSegment} from '../../../model/malloy_types';
import {isQuerySegment} from '../../../model/malloy_types';

/**
 * A query whose nests of more than one stage, at any depth, where
 * `streamed` says so, run their later stages on their first stage's rows
 * before they are aggregated (`TurtleDef.streamedNest`).
 */
export function withStreamedNests(
  segment: PipeSegment,
  streamed: (pipeline: PipeSegment[]) => boolean
): PipeSegment {
  if (!isQuerySegment(segment) || segment.type !== 'reduce') {
    return segment;
  }
  const queryFields = segment.queryFields.map(f => {
    if (f.type !== 'turtle') return f;
    const pipeline = f.pipeline.map(s => withStreamedNests(s, streamed));
    return streamed(pipeline)
      ? {...f, pipeline, streamedNest: true}
      : {...f, pipeline};
  });
  return {...segment, queryFields};
}
