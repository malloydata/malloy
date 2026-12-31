/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {
  ExistsTest,
  Expr,
  FieldDef,
  JoinBase,
  JoinFieldDef,
  Query,
  QuerySegment,
  QuerySourceDef,
  SourceDef,
} from '../model/malloy_types';
import {
  TD,
  activeName,
  fieldUsageFrom,
  givenUsageFrom,
  isAtomic,
  isJoined,
  mkFieldDef,
  mkRefSummary,
} from '../model/malloy_types';
import {exprWalk, makeDigest} from '../model/utils';
import {hasCompositesAnywhere} from './utils';

/*
 * `exists orders -> { where: ...; having: ... }` on a join is `is not null`
 * of a key of a hidden join, a `join_one` to
 *
 *     orders -> { group_by: <the keys>; where: ...; having: ... }
 *
 * on the keys, which the `on` of `orders` gives. A key is there when its rows
 * pass, and at most once, so the join doesn't fan the row out.
 */

type JoinedSource = SourceDef & JoinFieldDef;

/**
 * The name of the hidden join which makes `test`. The same test of the same
 * join has the same name, wherever it is written, so a query makes it once.
 */
export function existsJoinName({tested, filterList}: ExistsTest): string {
  // Where a thing is written, and how, is no part of what it is.
  const meaning = (_key: string, value: unknown) =>
    isObject(value) && 'url' in value && 'range' in value
      ? undefined
      : isObject(value) && value['node'] === 'filterCondition'
        ? {...value, code: undefined, refSummary: undefined}
        : value;
  const text = JSON.stringify([tested.slice(-1), filterList], meaning);
  return `__exists_${makeDigest(text).slice(0, 12)}`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** The key of a hidden join which its `is not null` reads. */
export const EXISTS_KEY = keyName(0);

function keyName(i: number): string {
  return `__k${i}`;
}

/**
 * One equality of a join's `on`: `joined`, the path of a field in the joined
 * source, equal to `row`, which reads nothing of it.
 */
interface JoinKey {
  joined: string[];
  row: Expr;
}

/**
 * The keys of `join`, if its `on` is nothing but equalities which give them,
 * joined by `and`.
 */
function joinKeys(join: JoinedSource): JoinKey[] | undefined {
  const ofJoin = (e: Expr) =>
    e.node === 'field' && e.path[0] === activeName(join);
  const keysOf = (e: Expr): JoinKey[] | undefined => {
    switch (e.node) {
      case '()':
        return keysOf(e.e);
      case 'and': {
        const left = keysOf(e.kids.left);
        const right = keysOf(e.kids.right);
        return left && right && [...left, ...right];
      }
      case '=': {
        for (const [joined, row] of [
          [e.kids.left, e.kids.right],
          [e.kids.right, e.kids.left],
        ]) {
          if (
            joined.node === 'field' &&
            ofJoin(joined) &&
            joined.path.length > 1 &&
            ![...exprWalk(row)].some(ofJoin)
          ) {
            return [{joined: joined.path.slice(1), row}];
          }
        }
        return undefined;
      }
      default:
        return undefined;
    }
  };
  return join.onExpression && keysOf(join.onExpression);
}

/** Why `join` can't be tested with exists, if it can't. */
export function whyNotTested(join: JoinedSource): string | undefined {
  if (join.join !== 'many') {
    return `it is a join_${join.join}, not a join_many`;
  }
  if (hasCompositesAnywhere(join)) {
    return 'it is, or joins, a composite source';
  }
  // Queried on its own, it is not beneath the source whose parameter it reads.
  const readsParameter = Object.values(join.arguments ?? {}).some(
    ({value}) =>
      value !== null && [...exprWalk(value)].some(e => e.node === 'parameter')
  );
  if (readsParameter) {
    return 'it is given a parameter of this source';
  }
  return joinKeys(join)
    ? undefined
    : 'its on: must be equalities joined by `and`, each comparing a field of the join with something else';
}

/** `join` as a source to query, without what makes it a join. */
export function sourceOfJoin(join: JoinedSource): SourceDef {
  const {
    join: _join,
    matrixOperation: _matrixOperation,
    onExpression: _onExpression,
    refSummary: _refSummary,
    accessModifier: _accessModifier,
    queryTimezone: _queryTimezone,
    ...source
  } = join;
  return source;
}

export function fieldAt(
  source: SourceDef,
  path: string[]
): FieldDef | undefined {
  let fields = source.fields;
  let found: FieldDef | undefined;
  for (const name of path) {
    found = fields.find(f => activeName(f) === name);
    fields = found !== undefined && isJoined(found) ? found.fields : [];
  }
  return found;
}

/**
 * The hidden join named `name` which makes `test` on `join`. `asQuery` makes
 * the finished query of a source which is one stage. Undefined when `join` has
 * no such keys.
 */
export function existsJoin(
  name: string,
  test: ExistsTest,
  join: JoinedSource,
  asQuery: (source: SourceDef, stage: QuerySegment) => Query
): (QuerySourceDef & JoinBase) | undefined {
  const source = sourceOfJoin(join);
  const keys = joinKeys(join);
  if (keys === undefined) return undefined;
  const queryFields: QuerySegment['queryFields'] = [];
  const fields: FieldDef[] = [];
  for (const [i, {joined}] of keys.entries()) {
    const f = fieldAt(source, joined);
    if (f === undefined || !isAtomic(f)) return undefined;
    const column = mkFieldDef(TD.atomicDef(f), keyName(i));
    fields.push(column);
    queryFields.push({...column, e: {node: 'field', path: joined}});
  }
  const {connection, dialect} = source;
  const output = {connection, dialect, fields};
  const stage: QuerySegment = {
    type: 'reduce',
    queryFields,
    filterList: test.filterList,
    outputStruct: {type: 'query_result', name, ...output},
    isRepeated: true,
    refSummary: mkRefSummary({
      fieldUsage: [
        ...keys.map(k => ({path: k.joined})),
        ...test.filterList.flatMap(c => fieldUsageFrom(c.refSummary)),
      ],
      givenUsage: test.filterList.flatMap(c => givenUsageFrom(c.refSummary)),
    }),
  };
  return {
    type: 'query_source',
    name,
    location: test.at,
    ...output,
    query: asQuery(source, stage),
    join: 'one',
    matrixOperation: 'left',
    onExpression: keys
      .map((key, i): Expr => ({
        node: '=',
        kids: {left: {node: 'field', path: [name, keyName(i)]}, right: key.row},
      }))
      .reduce((left, right) => ({node: 'and', kids: {left, right}})),
    refSummary: mkRefSummary({
      fieldUsage: fieldUsageFrom(join.refSummary).filter(
        u => u.path[0] !== activeName(join)
      ),
      givenUsage: join.refSummary?.givenUsage,
    }),
  };
}
