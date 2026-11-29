/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {Dialect} from '../dialect/dialect';
import type {PipeSegment} from './malloy_types';
import {isProjectSegment, isQuerySegment} from './malloy_types';

/**
 * Why the compiler can't emit a segment for a dialect. The translator maps each
 * reason to a located, user-facing message (these values are also parse-log
 * codes); the compiler throws a `MalloyCompileError` with the reason.
 */
export type NestUnsupported =
  | 'nesting-unsupported'
  | 'nested-multi-stage-unsupported'
  | 'nested-projection-limit-unsupported';

/**
 * How the compiler should emit one stage of a nest's pipeline — or, if the
 * dialect can't, why not. This is THE single decision shared by the two callers
 * that hold a dialect: the compiler (`generateTurtleSQL`) dispatches on `kind`
 * and reads `limit`; the translator (`nest.ts`) turns `unsupported` into a
 * located error. "How do I emit this" and "can I emit this" are one answer, so
 * neither side can drift from the other.
 *
 * It is a *segment* question, not a pipeline one. The compiler compiles the
 * first stage of a pipeline and recurses on the rest, so every stage is asked
 * in turn as "the first stage" — pipeline length is irrelevant. `hasSuccessor`
 * (is a stage materialized after this one?) is the only positional input, and
 * it is what the multi-stage gate keys on.
 *
 * The dialect-free half of this — "is this stage an inline projection?" — is a
 * plain `segment.type === 'project'`, used directly by the structural callers
 * (group_set assignment, where-clause placement) that legitimately have no
 * dialect; group_set numbering is not dialect-dependent.
 */
export type NestStrategy =
  | {kind: 'reduce'}
  | {kind: 'project'; limit: number | undefined}
  | {kind: 'unsupported'; reason: NestUnsupported};

export function nestStrategy(
  segment: PipeSegment,
  dialect: Dialect,
  hasSuccessor: boolean,
  // The nest's later stages run on its first stage's rows, as stages of the
  // query it is in (`isStreamableNest`), not in place.
  streamed = false
): NestStrategy {
  if (!dialect.supportsNesting) {
    return {kind: 'unsupported', reason: 'nesting-unsupported'};
  }
  // A stage with another stage after it must be materialized as a nested
  // pipeline stage, which not every dialect can do inside a view.
  if (hasSuccessor && !dialect.supportsPipelinesInViews && !streamed) {
    return {kind: 'unsupported', reason: 'nested-multi-stage-unsupported'};
  }
  if (isProjectSegment(segment)) {
    // A projection applies `limit:` by slicing its aggregated array; some
    // dialects can't slice an aggregate (see sqlAggregateTurtle).
    if (segment.limit !== undefined && !dialect.supportsNestedProjectionLimit) {
      return {
        kind: 'unsupported',
        reason: 'nested-projection-limit-unsupported',
      };
    }
    return {kind: 'project', limit: segment.limit};
  }
  return {kind: 'reduce'};
}

/**
 * Whether a nest of more than one stage can run its later stages on its
 * first stage's rows (`TurtleDef.streamedNest`), which needs only grouping,
 * window functions and `UNION ALL`, so runs on every dialect with nesting.
 * Its first stage must be grouped (a `select:` first stage has no rows of
 * its own: it rides its parent's), with no nest of its own, and no stage
 * between the first and the last may have a `limit:`.
 */
export function isStreamableNest(pipeline: PipeSegment[]): boolean {
  const [first, ...later] = pipeline;
  if (
    first === undefined ||
    later.length === 0 ||
    first.type !== 'reduce' ||
    first.queryFields.some(f => f.type === 'turtle')
  ) {
    return false;
  }
  return later.every(
    (stage, i) =>
      isQuerySegment(stage) &&
      (i === later.length - 1 || stage.limit === undefined)
  );
}
