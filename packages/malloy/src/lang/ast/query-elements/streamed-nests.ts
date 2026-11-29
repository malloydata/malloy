/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {getDialect} from '../../../dialect/dialect_map';
import type {PipeSegment} from '../../../model/malloy_types';
import {isQuerySegment} from '../../../model/malloy_types';
import {isStreamableNest} from '../../../model/nest-capability';

/**
 * Whether a nest's pipeline is streamed, for a query on `dialect`: where it
 * can be (`isStreamableNest`), and the dialect cannot run a nest's later
 * stages in place, or `streamAll` (`##! experimental.streamed_nests`).
 */
export function streamedNests(
  dialect: string,
  streamAll: boolean
): (pipeline: PipeSegment[]) => boolean {
  return pipeline => {
    if (!isStreamableNest(pipeline)) return false;
    if (streamAll) return true;
    try {
      return !getDialect(dialect).supportsPipelinesInViews;
    } catch {
      return false;
    }
  };
}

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
