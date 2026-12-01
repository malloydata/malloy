/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {PipeSegment} from '../../../model/malloy_types';
import {isProjectSegment, isQuerySegment} from '../../../model/malloy_types';
import {hasCalculate} from '../../../model/nest-capability';

/**
 * A query whose nests of more than one stage, at any depth, run their later
 * stages as a query of their first stage's rows (`TurtleDef.forceTailQuery`)
 * even where the dialect could run them in place, for
 * `##! experimental.nest_tail_queries`. A nest a tail query can't run (a
 * `select:` stage with `calculate:`) is left in place.
 */
export function forceTailQueries(segment: PipeSegment): PipeSegment {
  if (!isQuerySegment(segment)) return segment;
  const queryFields = segment.queryFields.map(f => {
    if (f.type !== 'turtle') return f;
    const pipeline = f.pipeline.map(forceTailQueries);
    // Only where a tail query can run it: dialects which run tail queries
    // refuse a select: stage with calculate: (nestStrategy).
    const canTail =
      pipeline.length > 1 &&
      pipeline[0].type === 'reduce' &&
      !pipeline.some(p => isProjectSegment(p) && hasCalculate(p));
    return canTail ? {...f, pipeline, forceTailQuery: true} : {...f, pipeline};
  });
  return {...segment, queryFields};
}
