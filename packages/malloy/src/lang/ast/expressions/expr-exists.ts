/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {
  ArrayDef,
  Expr,
  FieldDef,
  FilterCondition,
  HiddenJoin,
  JoinFieldDef,
  QuerySegment,
  QuerySourceDef,
  SourceDef,
} from '../../../model/malloy_types';
import {
  TD,
  activeName,
  arrayValueNotOneAggregate,
  expressionIsAggregate,
  hasExpression,
  isAtomic,
  isJoined,
  isQuerySegment,
  isSourceDef,
  mkFieldDef,
  mkRefSummary,
} from '../../../model/malloy_types';
import {exprKids, exprWalk, makeDigest} from '../../../model/utils';
import {
  computeQueryGivenUsage,
  hasCompositesAnywhere,
  mergeRefSummaries,
} from '../../composite-source-utils';
import {errorFor} from '../ast-utils';
import {JoinSpaceField} from '../field-space/join-space-field';
import {StructSpaceFieldBase} from '../field-space/struct-space-field-base';
import {Filter} from '../query-properties/filters';
import type {QOpDesc} from '../query-properties/qop-desc';
import {SourceQueryElement} from '../source-query-elements/source-query-element';
import {DefineSource} from '../statements/define-source';
import type {ExprValue} from '../types/expr-value';
import {computedExprValue} from '../types/expr-value';
import {ExpressionDef} from '../types/expression-def';
import type {FieldSpace} from '../types/field-space';
import {SourceDesc} from '../types/source-desc';
import type {SpaceEntry} from '../types/space-entry';
import {
  RowQuerySpace,
  arrayQueryOn,
  elementSource,
  expandedPipeline,
} from './expr-array-query';
import type {ExprIdReference} from './expr-id-reference';

/**
 * `exists orders -> { where: ...; having: ... }`: whether, among the rows a
 * `join_many` matches for the current row or the elements of an array of it,
 * some pass the `where:` and together they pass the `having:`. Where there
 * are none it is false, whatever the `having:` says.
 */
export class ExprExists extends ExpressionDef {
  elementType = 'exists';

  constructor(
    readonly rows: ExprIdReference,
    readonly test: QOpDesc
  ) {
    super({rows, test});
  }

  protected computeExpression(fs: FieldSpace): ExprValue {
    const lookup = this.rows.fieldReference.getField(fs);
    if (lookup.found === undefined) {
      // Reports that the name is not defined, once.
      return this.rows.getExpression(fs);
    }
    const entry = lookup.found;
    const def =
      entry instanceof StructSpaceFieldBase && !lookup.isOutputField
        ? entry.fieldDef()
        : undefined;
    if (def?.type === 'array') {
      return this.inArray(fs, def);
    }
    if (def === undefined || !isSourceDef(def)) {
      return this.loggedErrorExpr(
        'exists-not-rows',
        `'${this.rows.refString}' is not an array or a join_many; exists takes an array or a join_many`
      );
    }
    return this.inJoin(fs, entry);
  }

  /**
   * On a join: `is not null` of a key of a hidden join, a `join_one` to
   *
   *     orders -> { group_by: <the keys>; where: ...; having: ... }
   *
   * on the keys, which the declared join's `on` gives. A key is there when
   * its rows pass, and at most once, so the row is not fanned out.
   */
  private inJoin(fs: FieldSpace, entry: SpaceEntry): ExprValue {
    const {path} = this.rows.fieldReference;
    const name = this.rows.refString;
    const join =
      entry instanceof JoinSpaceField
        ? entry.fieldDefWithOn()
        : entry instanceof StructSpaceFieldBase
          ? entry.fieldDef()
          : undefined;
    if (join === undefined) {
      return this.loggedErrorExpr(
        'exists-key',
        `'${name}' cannot be tested with exists in its own on:`
      );
    }
    if (!isJoined(join) || !isSourceDef(join)) {
      throw this.internalError(`'${name}' is not a joined source`);
    }
    const refused = whyNotQueried(join);
    if (refused !== undefined) {
      return this.loggedErrorExpr(
        'exists-not-rows',
        `'${name}' ${refused}, and cannot be tested with exists`
      );
    }
    // A join_many without an `on`, or with an error in it, has reported it.
    const on = join.onExpression;
    if (on === undefined || [...exprWalk(on)].some(e => e.node === 'error')) {
      return errorFor(`the on: of '${name}'`);
    }
    const keys = joinKeys(on, activeName(join));
    if (keys === undefined) {
      return this.loggedErrorExpr(
        'exists-key',
        `'${name}' cannot be tested with exists: its on: must be equalities joined by \`and\`, each comparing a field of '${name}' with something else`
      );
    }

    const source = sourceOfJoin(join);
    const conditions = this.conditions(
      new RowQuerySpace(source, fs, name, `the fields of '${name}'`),
      source
    );
    const hidden = this.passingKeys(source, keys, [
      ...conditions.where,
      ...conditions.having,
    ]);
    const above = path.slice(0, -1);
    const isNotNull: Expr = {
      node: 'is-not-null',
      e: {node: 'field', path: [...above, hidden.name, keyName(0)]},
    };
    const hiddenJoin: HiddenJoin['join'] = {
      ...hidden,
      join: 'one',
      matrixOperation: 'left',
      onExpression: keys
        .map((key, i): Expr => ({
          node: '=',
          kids: {
            left: {node: 'field', path: [hidden.name, keyName(i)]},
            right: key.row,
          },
        }))
        .reduce((left, right) => ({node: 'and', kids: {left, right}})),
      refSummary: mkRefSummary({
        fieldUsage: (join.refSummary?.fieldUsage ?? []).filter(
          u => u.path[0] !== activeName(join)
        ),
        givenUsage: join.refSummary?.givenUsage,
      }),
    };
    this.warnInSource(name);
    return {
      type: 'boolean',
      expressionType: 'scalar',
      evalSpace: 'input',
      value: isNotNull,
      refSummary: mkRefSummary({
        fieldUsage: [
          {
            path: [...above, hidden.name, keyName(0)],
            at: this.location,
            hiddenJoin: {join: hiddenJoin, queried: path},
          },
        ],
        givenUsage: [
          ...(hidden.query.givenUsage ?? []),
          ...(join.refSummary?.givenUsage ?? []),
        ],
      }),
    };
  }

  /** `source -> { group_by: <keys>; where: having: <filterList> }` */
  private passingKeys(
    source: SourceDef,
    keys: JoinKey[],
    filterList: FilterCondition[]
  ): QuerySourceDef {
    const {connection, dialect} = source;
    const keyFields = keys.map(({joined}, i) => {
      const f = fieldAt(source, joined);
      if (f === undefined || !isAtomic(f)) {
        throw this.internalError(`key '${joined.join('.')}' is not a value`);
      }
      return {
        ...mkFieldDef(TD.atomicDef(f), keyName(i)),
        e: {node: 'field' as const, path: joined},
      };
    });
    const output = {
      connection,
      dialect,
      fields: keyFields.map(({e: _, ...column}): FieldDef => column),
    };
    const segment: QuerySegment = {
      type: 'reduce',
      queryFields: keyFields,
      filterList,
      outputStruct: {type: 'query_result', name: 'exists', ...output},
      isRepeated: true,
      refSummary: mergeRefSummaries(
        mkRefSummary({fieldUsage: keys.map(k => ({path: k.joined}))}),
        ...filterList.map(c => c.refSummary)
      ),
    };
    const pipeline = expandedPipeline(source, [segment], this);
    const query = {
      type: 'query' as const,
      structRef: source,
      pipeline,
      givenUsage: computeQueryGivenUsage(pipeline),
    };
    // The same test, read twice in a query, is one join.
    const id = makeDigest(JSON.stringify([query, keys])).slice(0, 12);
    return {
      type: 'query_source',
      name: `__exists_${id}`,
      location: this.location,
      query,
      ...output,
    };
  }

  /**
   * On an array: a query of one value on its elements. With a `where:` alone
   * that is `count() { where: ... } > 0`, one aggregate, which every dialect
   * that queries an array can compute. With a `having:`, it is
   * `count() > 0 and <having>` of the elements which pass the `where:`.
   */
  private inArray(fs: FieldSpace, arrayDef: ArrayDef): ExprValue {
    const name = this.rows.refString;
    const dialect = fs.dialectObj();
    if (dialect !== undefined && dialect.arrayQueries === undefined) {
      return this.loggedErrorExpr(
        'array-query-not-supported',
        `The ${dialect.name} dialect cannot test an array with exists`
      );
    }
    const elements = elementSource(arrayDef, fs);
    const {where, having} = this.conditions(
      new RowQuerySpace(elements, fs, name, 'the fields of its elements'),
      elements
    );
    const count: Expr = {node: 'aggregate', function: 'count', e: {node: ''}};
    const isPositive = (left: Expr): Expr => ({
      node: '>',
      kids: {left, right: {node: 'numberLiteral', literal: '0'}},
    });
    const hasHaving = having.length > 0;
    const field: FieldDef = hasHaving
      ? {
          type: 'boolean',
          name: 'passes',
          expressionType: 'aggregate',
          // A having: which is null, a max() of nothing, is false.
          e: having.reduce<Expr>(
            (left, {e}) => ({
              node: 'and',
              kids: {
                left,
                right: {
                  node: 'coalesce',
                  kids: {left: e, right: {node: 'false'}},
                },
              },
            }),
            isPositive(count)
          ),
        }
      : {
          type: 'number',
          numberType: 'integer',
          name: 'passing',
          expressionType: 'aggregate',
          e: where.length
            ? {node: 'filteredExpr', kids: {e: count, filterList: where}}
            : count,
        };
    const {value, from} = arrayQueryOn(this.rows, fs, elements, [
      {
        type: 'reduce',
        queryFields: [field],
        filterList: hasHaving ? where : [],
        outputStruct: {...elements, fields: [field]},
        isRepeated: false,
        refSummary: mergeRefSummaries(
          // The count() of the elements
          mkRefSummary({fieldUsage: [{path: [], uniqueKeyRequirement: true}]}),
          ...[...where, ...having].map(c => c.refSummary)
        ),
      },
    ]);
    const [stage] = value.pipeline;
    const notOneAggregate =
      dialect !== undefined &&
      !dialect.arrayQueryHasSubquery() &&
      isQuerySegment(stage)
        ? arrayValueNotOneAggregate(stage)
        : undefined;
    if (notOneAggregate !== undefined) {
      return this.loggedErrorExpr(
        'array-query-not-in-place',
        hasHaving
          ? `The ${dialect?.name} dialect cannot test an array with a \`having:\` after \`exists\`; test a value of the array, such as \`${name} -> { aggregate: n is count() } > 2\``
          : `The ${dialect?.name} dialect cannot test this array with exists: ${notOneAggregate}`
      );
    }
    return computedExprValue({
      value: hasHaving ? value : isPositive(value),
      dataType: {type: 'boolean'},
      from,
    });
  }

  /**
   * The conditions of the test, translated in `space`, the fields of `rows`.
   * What is not a `where:` or a `having:` on the rows together is reported
   * and left out.
   */
  private conditions(
    space: FieldSpace,
    rows: SourceDef
  ): {where: FilterCondition[]; having: FilterCondition[]} {
    const where: FilterCondition[] = [];
    const having: FilterCondition[] = [];
    for (const statement of this.test.list) {
      if (!(statement instanceof Filter)) {
        statement.logError(
          'exists-test',
          'The query after `exists` takes only `where:` and `having:`'
        );
        continue;
      }
      for (const condition of statement.getFilterList(space)) {
        if (!statement.havingClause) {
          where.push(condition);
          continue;
        }
        const problem = this.havingProblem(condition, rows);
        if (problem === undefined) {
          having.push(condition);
        } else {
          statement.logError('exists-test', problem);
        }
      }
    }
    return {where, having};
  }

  private havingProblem(
    condition: FilterCondition,
    rows: SourceDef
  ): string | undefined {
    const name = this.rows.refString;
    const outside = fieldOutsideAggregate(condition.e, rows);
    if (outside !== undefined) {
      return `'${outside}' is read outside an aggregate in the \`having:\` after \`exists ${name} ->\`; put it inside an aggregate, or test each row with \`where:\``;
    }
    if (!expressionIsAggregate(condition.expressionType)) {
      return `A \`having:\` after \`exists ${name} ->\` tests an aggregate of the rows`;
    }
    if ((condition.ungroupings ?? []).length > 0) {
      return `all() and exclude() have nothing to ungroup after \`exists ${name} ->\`; use the aggregate itself`;
    }
    return undefined;
  }

  /**
   * Each query which reads a test on a join reads the joined source again.
   * That suits a question asked once. Facts kept in a model are cheaper as a
   * source with one row for each, read once, so a test written in a source's
   * own `extend { ... }` is warned. A source defined by a query is itself
   * such a source, so a test in that query is not.
   */
  private warnInSource(name: string) {
    let inExtend: boolean | undefined;
    for (let el = this.parent; el; el = el.parent) {
      if (el instanceof SourceDesc) inExtend ??= true;
      if (el instanceof SourceQueryElement) inExtend ??= false;
      if (el instanceof DefineSource) {
        if (inExtend) {
          this.logWarning(
            'join-query-cost',
            `\`exists ${name} -> { ... }\` in a source reads all of '${name}' again in every query that uses it; to read it once, join a source of per-row facts with join_one, or add \`#! suppress { join_query_cost }\``
          );
        }
        return;
      }
    }
  }
}

function keyName(i: number): string {
  return `__k${i}`;
}

/** Why the rows of `join` can't be queried on their own, if they can't. */
function whyNotQueried(join: JoinFieldDef & SourceDef): string | undefined {
  if (join.join !== 'many') {
    return `is a join_${join.join}, not a join_many`;
  }
  if (hasCompositesAnywhere(join)) {
    return 'is, or joins, a composite source';
  }
  // Queried on its own, it is not beneath the source whose parameter it reads.
  const readsParameter = Object.values(join.arguments ?? {}).some(
    ({value}) =>
      value !== null && [...exprWalk(value)].some(e => e.node === 'parameter')
  );
  return readsParameter ? 'is given a parameter of this source' : undefined;
}

/** `join` without what makes it a join. */
function sourceOfJoin(join: JoinFieldDef & SourceDef): SourceDef {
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

/**
 * One equality of a join's `on`: `joined`, the path of a field in the joined
 * source, equal to `row`, which reads nothing of it.
 */
interface JoinKey {
  joined: string[];
  row: Expr;
}

/**
 * The keys of the join named `joinName`, if its `on` is nothing but
 * equalities which give them, joined by `and`.
 */
function joinKeys(on: Expr, joinName: string): JoinKey[] | undefined {
  const ofJoin = (e: Expr) => e.node === 'field' && e.path[0] === joinName;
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
  return keysOf(on);
}

/**
 * A field of `rows`, not a measure, which `e` reads outside an aggregate.
 * The rows are grouped only by the join's keys, or not at all, so it has no
 * one value.
 */
function fieldOutsideAggregate(e: Expr, rows: SourceDef): string | undefined {
  if (
    e.node === 'aggregate' ||
    e.node === 'filteredExpr' ||
    (e.node === 'function_call' &&
      expressionIsAggregate(e.overload.returnType.expressionType))
  ) {
    return undefined;
  }
  if (e.node === 'field') {
    const f = fieldAt(rows, e.path);
    const isMeasure =
      f !== undefined &&
      hasExpression(f) &&
      expressionIsAggregate(f.expressionType);
    return isMeasure ? undefined : e.path.join('.');
  }
  for (const kid of exprKids(e)) {
    const found = fieldOutsideAggregate(kid, rows);
    if (found !== undefined) return found;
  }
  return undefined;
}

function fieldAt(source: SourceDef, path: string[]): FieldDef | undefined {
  let fields = source.fields;
  let found: FieldDef | undefined;
  for (const name of path) {
    found = fields.find(f => activeName(f) === name);
    fields = found !== undefined && isJoined(found) ? found.fields : [];
  }
  return found;
}
