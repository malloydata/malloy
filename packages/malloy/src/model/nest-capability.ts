/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {Dialect} from '../dialect/dialect';
import type {PipeSegment, TurtleDef} from './malloy_types';
import {
  expressionIsAnalytic,
  isProjectSegment,
  isQuerySegment,
} from './malloy_types';

/**
 * Why the compiler can't emit a segment for a dialect. The translator maps each
 * reason to a located, user-facing message (these values are also parse-log
 * codes); the compiler throws a `MalloyCompileError` with the reason.
 */
export type NestUnsupported =
  | 'nesting-unsupported'
  | 'nested-multi-stage-unsupported'
  | 'nested-projection-limit-unsupported'
  | 'nested-projection-calculate-unsupported';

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
  // A later stage of a tail query is no nested stage: a `select:` there runs
  // over the rows of the stage before it (`QueryQuery.selectOverRows`).
  isFirstStage = true
): NestStrategy {
  if (!dialect.supportsNesting) {
    return {kind: 'unsupported', reason: 'nesting-unsupported'};
  }
  // A stage with another stage after it is a nested pipeline stage, which
  // not every dialect can run inside a view. A grouped first stage runs the
  // stages after it as a query of its rows instead (`runsAsTailQuery`); a
  // `select:` first stage has no rows of its own in the stream.
  const nested = isFirstStage || dialect.supportsPipelinesInViews;
  if (
    hasSuccessor &&
    !dialect.supportsPipelinesInViews &&
    isFirstStage &&
    segment.type !== 'reduce'
  ) {
    return {kind: 'unsupported', reason: 'nested-multi-stage-unsupported'};
  }
  if (isProjectSegment(segment)) {
    // A projection applies `limit:` by slicing its aggregated array; some
    // dialects can't slice an aggregate (see sqlAggregateTurtle).
    if (
      segment.limit !== undefined &&
      !dialect.supportsNestedProjectionLimit &&
      (nested || !hasSuccessor)
    ) {
      return {
        kind: 'unsupported',
        reason: 'nested-projection-limit-unsupported',
      };
    }
    // Where a nest's later stages run as a tail query, a `select:` stage is a
    // nested projection, or runs over all of the rows before it rather than
    // per parent row: either way it can't hold a window function.
    if (!dialect.supportsPipelinesInViews && hasCalculate(segment)) {
      return {
        kind: 'unsupported',
        reason: 'nested-projection-calculate-unsupported',
      };
    }
    return {kind: 'project', limit: segment.limit};
  }
  return {kind: 'reduce'};
}

/**
 * A stage with `calculate:`: a `select:` stage like that can't run in a tail
 * query (see `nestStrategy`).
 */
export function hasCalculate(segment: PipeSegment): boolean {
  return (
    isQuerySegment(segment) &&
    segment.queryFields.some(
      f => 'expressionType' in f && expressionIsAnalytic(f.expressionType)
    )
  );
}

/**
 * Whether a nest's later stages run as a query of its first stage's rows
 * (`QueryQuery.generateTailQueries`) rather than in place: a grouped first
 * stage with stages after it, where the dialect cannot run them in place.
 */
export function runsAsTailQuery(turtle: TurtleDef, dialect: Dialect): boolean {
  const [first] = turtle.pipeline;
  return (
    turtle.pipeline.length > 1 &&
    first.type === 'reduce' &&
    (turtle.forceTailQuery === true || !dialect.supportsPipelinesInViews)
  );
}
