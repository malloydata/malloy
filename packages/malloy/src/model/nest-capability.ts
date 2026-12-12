/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {Dialect} from '../dialect/dialect';
import type {PipeSegment, TurtleDef} from './malloy_types';
import {
  expressionIsAnalytic,
  hasExpression,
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
  | 'nested-first-stage-unsupported'
  | 'nested-projection-limit-unsupported'
  | 'nested-projection-calculate-unsupported'
  | 'nested-index-stage-unsupported';

/**
 * How the compiler should emit one stage of a nest's pipeline — or, if the
 * dialect can't, why not. This is THE single decision shared by the two callers
 * that hold a dialect: the compiler (`generateTurtleSQL`) dispatches on `kind`
 * and reads `limit`; the translator (`nest.ts`) turns `unsupported` into a
 * located error. "How do I emit this" and "can I emit this" are one answer, so
 * neither side can drift from the other.
 *
 * It answers for one stage, given where that stage is: whether a stage comes
 * after it (`hasSuccessor`), and whether it is the nest's first stage
 * (`isFirstStage`), which matters only on a dialect that runs a nest's later
 * stages as a tail query. `unsupportedStage` asks it of every stage of a
 * pipeline.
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
  position: {hasSuccessor: boolean; isFirstStage: boolean}
): NestStrategy {
  const {hasSuccessor, isFirstStage} = position;
  if (!dialect.supportsNesting) {
    return {kind: 'unsupported', reason: 'nesting-unsupported'};
  }
  // Without `supportsPipelinesInViews`, a nest's later stages run as a query
  // of its first stage's rows (`runsAsTailQuery`), where the dialect
  // `supportsTailQueries`. A `select:` or `index:` first stage has no rows of
  // its own in the stream to run them over.
  const inPlace = dialect.supportsPipelinesInViews;
  if (!inPlace && !dialect.supportsTailQueries && hasSuccessor) {
    return {kind: 'unsupported', reason: 'nested-multi-stage-unsupported'};
  }
  const tailQueries = !inPlace && dialect.supportsTailQueries;
  if (
    tailQueries &&
    isFirstStage &&
    hasSuccessor &&
    segment.type !== 'reduce'
  ) {
    return {kind: 'unsupported', reason: 'nested-first-stage-unsupported'};
  }
  // A tail query runs its later stages as grouped or select: stages.
  if (tailQueries && !isFirstStage && segment.type === 'index') {
    return {kind: 'unsupported', reason: 'nested-index-stage-unsupported'};
  }
  if (isProjectSegment(segment)) {
    // A projection applies `limit:` by slicing its aggregated array; some
    // dialects can't slice an aggregate (see sqlAggregateTurtle). A later
    // `select:` stage of a tail query with a stage after it applies it with
    // ROW_NUMBER (`QueryQuery.selectOverRows`) instead.
    const limitBySlice = !(tailQueries && !isFirstStage && hasSuccessor);
    if (
      segment.limit !== undefined &&
      !dialect.supportsNestedProjectionLimit &&
      limitBySlice
    ) {
      return {
        kind: 'unsupported',
        reason: 'nested-projection-limit-unsupported',
      };
    }
    // A `select:` stage after a nest's first runs in a tail query, as a
    // nested projection or over all of the rows before it rather than per
    // parent row: either way it can't hold a window function. A one-stage
    // nest is not in a tail query.
    if (tailQueries && !isFirstStage && hasCalculate(segment)) {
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
 * The first stage of a nest's pipeline that the dialect can't emit, with the
 * reason, or undefined. The translator reports it; the compiler refuses IR
 * that didn't pass through the translator.
 */
export function unsupportedStage(
  pipeline: PipeSegment[],
  dialect: Dialect
): {segment: PipeSegment; reason: NestUnsupported} | undefined {
  for (const [i, segment] of pipeline.entries()) {
    const strategy = nestStrategy(segment, dialect, {
      hasSuccessor: i < pipeline.length - 1,
      isFirstStage: i === 0,
    });
    if (strategy.kind === 'unsupported') {
      return {segment, reason: strategy.reason};
    }
  }
  return undefined;
}

/** Does the stage have a field with an analytic (window) expression? */
function hasCalculate(segment: PipeSegment): boolean {
  return (
    isQuerySegment(segment) &&
    segment.queryFields.some(
      f =>
        f.type !== 'fieldref' &&
        hasExpression(f) &&
        expressionIsAnalytic(f.expressionType)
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
    !dialect.supportsPipelinesInViews &&
    dialect.supportsTailQueries
  );
}
