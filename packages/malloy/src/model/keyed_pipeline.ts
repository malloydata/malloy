/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {
  AggregateUngrouping,
  AtomicTypeDef,
  Expr,
  OrderBy,
  PipeSegment,
  QueryFieldDef,
  QuerySegment,
} from './malloy_types';
import {
  exprHasE,
  exprHasKids,
  expressionIsAnalytic,
  hasExpression,
  isQuerySegment,
  mkFieldDef,
} from './malloy_types';

/**
 * One column of the key stages are run per: a column of their input, which
 * each stage carries into its output.
 */
export interface PipelineKey {
  name: string;
  type: AtomicTypeDef;
}

export type KeyedPipeline = {pipeline: PipeSegment[]} | {problem: string};

/**
 * Stages of a nest after its first, run once per value of `keys` as one
 * pipeline (`QueryQuery.generateStreamedNests`): the same rows the stages
 * would compute on each key's rows, side by side, each row carrying its
 * key. The stages' input has the key columns.
 *
 * Each stage is grouped by the key as well as by its own dimensions.
 * Whatever reads across a stage's rows is limited to one key:
 * - `all(x)` and `all(x, d)` keep grouping by the key, `all(x, d, <key>)`;
 *   `exclude()` names fields the key is never one of, so it needs nothing;
 * - a window function is partitioned by the key as well;
 * - an `order_by:` by position counts past the key columns.
 *
 * The compiler cannot expand a stage, so each keeps its expanded summaries,
 * with the key added to them. The last stage's `limit:` is left for the
 * caller to apply per key; a `limit:` on any other stage is a problem.
 */
export function keyedLaterStages(
  stages: PipeSegment[],
  keys: PipelineKey[]
): KeyedPipeline {
  const keyNames = keys.map(k => k.name);
  const ret: PipeSegment[] = [];
  for (let i = 0; i < stages.length; i++) {
    const stage = stages[i];
    if (!isQuerySegment(stage)) {
      return {problem: `a stage which is a ${stage.type} query`};
    }
    const isLast = i === stages.length - 1;
    if (!isLast && stage.limit !== undefined) {
      return {problem: '`limit:` on a stage before the last'};
    }
    const keyed = keyedStage(stage, keys, keyNames);
    if (isLast) {
      delete keyed.limit;
    }
    ret.push(keyed);
  }
  return {pipeline: ret};
}

function keyedStage(
  stage: QuerySegment,
  keys: PipelineKey[],
  keyNames: string[]
): QuerySegment {
  const keyReads = keyNames.map(name => ({path: [name]}));
  const ret: QuerySegment = {
    ...stage,
    // A stage of `select:` stays one; it already has a row per input row.
    queryFields: [
      ...keyNames.map(name => ({type: 'fieldref' as const, path: [name]})),
      ...stage.queryFields.map(f => keyedField(f, keyNames)),
    ],
    outputStruct: {
      ...stage.outputStruct,
      fields: [
        ...keys.map(k => mkFieldDef(k.type, k.name)),
        ...stage.outputStruct.fields,
      ],
    },
    refSummary: {
      fieldUsage: [...(stage.refSummary?.fieldUsage ?? []), ...keyReads],
      givenUsage: stage.refSummary?.givenUsage ?? [],
    },
    expandedFieldUsage: [...(stage.expandedFieldUsage ?? []), ...keyReads],
    expandedUngroupings: stage.expandedUngroupings?.map(u =>
      // An ungrouping of this stage's own grouping, not of a nest's.
      u.path.length === 0 ? keyedUngrouping(u, keyNames) : u
    ),
  };
  if (stage.orderBy) {
    ret.orderBy = stage.orderBy.map(o => shiftOrder(o, keys.length));
  }
  if (stage.filterList) {
    // A `having:` can hold an ungrouped aggregate too.
    ret.filterList = stage.filterList.map(c => ({
      ...c,
      e: keyedExpr(c.e, keyNames),
    }));
  }
  return ret;
}

function shiftOrder(o: OrderBy, by: number): OrderBy {
  return typeof o.field === 'number' ? {...o, field: o.field + by} : o;
}

function keyedField(f: QueryFieldDef, keyNames: string[]): QueryFieldDef {
  if (f.type === 'fieldref' || f.type === 'turtle' || !hasExpression(f)) {
    // A nest of this stage runs inside its group of this stage, which is
    // grouped by the key, so it needs nothing.
    return f;
  }
  const ret = {...f, e: keyedExpr(f.e, keyNames)};
  if (f.ungroupings) {
    ret.ungroupings = f.ungroupings.map(u => keyedUngrouping(u, keyNames));
  }
  return ret as QueryFieldDef;
}

function keyedUngrouping(
  u: AggregateUngrouping,
  keyNames: string[]
): AggregateUngrouping {
  if (u.exclude) return u;
  return {...u, refFields: [...(u.refFields ?? []), ...keyNames]};
}

/**
 * The expression with every `all()` keeping the key, and every window
 * function partitioned by it.
 */
export function keyedExpr(e: Expr, keyNames: string[]): Expr {
  let ret = mapKids(e, kid => keyedExpr(kid, keyNames));
  if (ret.node === 'all') {
    ret = {...ret, fields: [...(ret.fields ?? []), ...keyNames]};
  } else if (
    ret.node === 'function_call' &&
    expressionIsAnalytic(ret.expressionType)
  ) {
    ret = {...ret, partitionBy: [...keyNames, ...(ret.partitionBy ?? [])]};
  }
  return ret;
}

function mapKids(e: Expr, f: (kid: Expr) => Expr): Expr {
  const copy = {...e} as Expr & {kids?: Record<string, unknown>; e?: Expr};
  if (exprHasKids(e)) {
    const kids: Record<string, unknown> = {};
    for (const [name, kid] of Object.entries(e.kids)) {
      if (Array.isArray(kid)) {
        kids[name] = kid.map(k => mapKid(k, f));
      } else if (kid !== null && kid !== undefined) {
        kids[name] = mapKid(kid, f);
      }
    }
    copy.kids = kids;
  }
  if (exprHasE(e)) {
    copy.e = f(e.e);
  }
  return copy;
}

/** A kid is an expression, or a filter condition holding one. */
function mapKid(kid: unknown, f: (kid: Expr) => Expr): unknown {
  if (typeof kid === 'object' && kid !== null && 'node' in kid) {
    return f(kid as Expr);
  }
  if (typeof kid === 'object' && kid !== null && 'e' in kid) {
    const cond = kid as {e: Expr};
    return {...cond, e: f(cond.e)};
  }
  return kid;
}
