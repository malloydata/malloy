/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {PipeSegment} from '../../../model/malloy_types';
import {isQuerySegment} from '../../../model/malloy_types';

/**
 * A query whose nests of more than one stage, at any depth, run their later
 * stages as a query of their first stage's rows (`TurtleDef.forceTailQuery`)
 * even where the dialect could run them in place, for
 * `##! experimental.nest_tail_queries`.
 */
export function forceTailQueries(segment: PipeSegment): PipeSegment {
  if (!isQuerySegment(segment)) return segment;
  const queryFields = segment.queryFields.map(f => {
    if (f.type !== 'turtle') return f;
    const pipeline = f.pipeline.map(forceTailQueries);
    return pipeline.length > 1 && pipeline[0].type === 'reduce'
      ? {...f, pipeline, forceTailQuery: true}
      : {...f, pipeline};
  });
  return {...segment, queryFields};
}
