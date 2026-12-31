/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {
  ArrayDef,
  ArrayQueryExpr,
  Expr,
  FieldDef,
  FilterCondition,
  JoinFieldDef,
  NestSourceDef,
  QuerySegment,
  SourceDef,
} from '../../../model/malloy_types';
import {
  TD,
  activeName,
  arrayValueNotOneAggregate,
  expressionIsAggregate,
  hasExpression,
  isAtomic,
  isQuerySegment,
  isSourceDef,
  mkFieldDef,
  mkRefSummary,
} from '../../../model/malloy_types';
import {
  computeQueryGivenUsage,
  mergeRefSummaries,
} from '../../composite-source-utils';
import {exprKids, exprWalk, makeDigest} from '../../../model/utils';
import {errorFor} from '../ast-utils';
import {JoinSpaceField} from '../field-space/join-space-field';
import {StructSpaceFieldBase} from '../field-space/struct-space-field-base';
import {ExpressionJoin} from '../source-properties/join';
import {Filter} from '../query-properties/filters';
import type {QOpDesc} from '../query-properties/qop-desc';
import type {ExprValue} from '../types/expr-value';
import {computedExprValue} from '../types/expr-value';
import type {FieldSpace} from '../types/field-space';
import type {SpaceEntry} from '../types/space-entry';
import {ExpressionDef} from '../types/expression-def';
import type {ExprIdReference} from './expr-id-reference';
import type {MalloyElement} from '../types/malloy-element';
import {SourceQueryElement} from '../source-query-elements/source-query-element';
import {DefineSource} from '../statements/define-source';
import {SourceDesc} from '../types/source-desc';
import {
  ArrayElementSpace,
  expandedPipeline,
  readsThroughArray,
} from './expr-array-query';

/**
 * `exists orders -> { where: ...; having: ... }`: whether the rows a
 * `join_many` matches for the current row, or the elements of an array of
 * the row, after the `where:`, are there and pass the `having:`. A row with
 * none is false. On a join, the query compiler writes it as a query of the
 * keys which pass, joined to the row (`JoinQueryExpr.exists`); on an array,
 * it is a query on the elements of one value (`existsInArray`).
 */
export class ExprExists extends ExpressionDef {
  elementType = 'exists';

  constructor(
    readonly join: ExprIdReference,
    readonly test: QOpDesc
  ) {
    super({join, test});
  }

  protected computeExpression(fs: FieldSpace): ExprValue {
    const name = this.join.refString;
    const lookup = this.join.fieldReference.getField(fs);
    if (lookup.found === undefined) {
      // Reports that the name is not defined, once.
      return this.join.getExpression(fs);
    }
    const entry = lookup.found;
    const def =
      entry instanceof StructSpaceFieldBase ? entry.fieldDef() : undefined;
    if (!lookup.isOutputField && def?.type === 'array') {
      return this.existsInArray(fs, def);
    }
    if (lookup.isOutputField || def === undefined || !isSourceDef(def)) {
      return this.loggedErrorExpr(
        'exists-not-many',
        `'${name}' is not an array or a join_many; exists takes an array or a join_many`
      );
    }
    const join = queriedJoin(this.join, entry, 'exists');
    if (isJoinError(join)) {
      return joinErrorValue(this, join);
    }
    const space = new ArrayElementSpace(
      join.source,
      fs,
      name,
      `the fields of '${name}'`
    );
    const {where, having} = this.conditions(space, join.source);
    return warnedInSource(
      this,
      'exists',
      join,
      existsJoin(join, [...where, ...having])
    );
  }

  /**
   * The test's `where:` and `having:` conditions, translated in `space`, the
   * rows' own fields. A `having:` tests aggregates of the rows, and reads a
   * field of `rows` only inside an aggregate.
   */
  private conditions(
    space: FieldSpace,
    rows: SourceDef
  ): {where: FilterCondition[]; having: FilterCondition[]} {
    const name = this.join.refString;
    const where: FilterCondition[] = [];
    const having: FilterCondition[] = [];
    for (const statement of this.test.list) {
      if (!(statement instanceof Filter)) {
        statement.logError(
          'exists-not-filter',
          'The query after `exists` takes only `where:` and `having:`'
        );
        continue;
      }
      for (const condition of statement.getFilterList(space)) {
        if (
          statement.havingClause &&
          !expressionIsAggregate(condition.expressionType)
        ) {
          statement.logError(
            'exists-having-not-aggregate',
            `A \`having:\` after \`exists\` tests the aggregates of the rows of '${name}' for one row; use \`where:\` to test each row`
          );
          continue;
        }
        const outside = statement.havingClause
          ? fieldOutsideAggregate(condition.e, rows)
          : undefined;
        if (outside !== undefined) {
          statement.logError(
            'exists-having-not-aggregate',
            `'${outside}' is read outside an aggregate in the \`having:\` after \`exists ${name} ->\`; put it inside an aggregate, or test each row with \`where:\``
          );
          continue;
        }
        if ((condition.ungroupings ?? []).length > 0) {
          statement.logError(
            'exists-having-not-aggregate',
            `all() and exclude() have nothing to ungroup after \`exists ${name} ->\`; use the aggregate itself`
          );
          continue;
        }
        (statement.havingClause ? having : where).push(condition);
      }
    }
    return {where, having};
  }

  /**
   * `exists array -> { where: ...; having: ... }`: a query on the elements
   * of one value. With only `where:`, it is `count() { where: ... } > 0`,
   * one aggregate, which every dialect that queries an array can compute;
   * with `having:`, the stage keeps the elements that pass the `where:`
   * and its value is `count() > 0 and <having>`.
   */
  private existsInArray(fs: FieldSpace, arrayDef: ArrayDef): ExprValue {
    const name = this.join.refString;
    const dialect = fs.dialectObj();
    if (dialect !== undefined && dialect.arrayQueries === undefined) {
      return this.loggedErrorExpr(
        'array-query-not-supported',
        `The ${dialect.name} dialect cannot test an array with exists`
      );
    }
    const arrayValue = this.join.getExpression(fs);
    const elements: NestSourceDef = {
      type: 'nest_source',
      name: arrayDef.name,
      pipeSQL: '',
      fields: arrayDef.fields,
      connection: fs.connectionName(),
      dialect: fs.dialectName(),
    };
    const space = new ArrayElementSpace(
      elements,
      fs,
      name,
      'the fields of its elements'
    );
    const {where, having} = this.conditions(space, elements);
    const count: Expr = {node: 'aggregate', function: 'count', e: {node: ''}};
    const counted: Expr =
      having.length === 0 && where.length > 0
        ? {node: 'filteredExpr', kids: {e: count, filterList: where}}
        : count;
    const some: Expr = {
      node: '>',
      kids: {left: counted, right: {node: 'numberLiteral', literal: '0'}},
    };
    // A having: which is null (a max() of nothing) leaves the test false,
    // as a group a HAVING drops is.
    const tested = having.reduce<Expr>(
      (left, h) => ({
        node: 'and',
        kids: {
          left,
          right: {node: 'coalesce', kids: {left: h.e, right: {node: 'false'}}},
        },
      }),
      some
    );
    const field: FieldDef =
      having.length === 0
        ? {
            type: 'number',
            numberType: 'integer',
            name: '__count',
            e: counted,
            expressionType: 'aggregate',
          }
        : {
            type: 'boolean',
            name: '__exists',
            e: tested,
            expressionType: 'aggregate',
          };
    const segment: QuerySegment = {
      type: 'reduce',
      queryFields: [field],
      filterList: having.length === 0 ? [] : where,
      outputStruct: {...elements, fields: [field]},
      isRepeated: false,
      // The stage's own count(), which reads each element once.
      refSummary: mergeRefSummaries(
        mkRefSummary({fieldUsage: [{path: [], uniqueKeyRequirement: true}]}),
        ...[...where, ...having].map(c => c.refSummary)
      ),
    };
    const pipeline = expandedPipeline(elements, [segment]);
    const [stage] = pipeline;
    const notOneAggregate =
      dialect !== undefined &&
      !dialect.arrayQueryHasSubquery() &&
      isQuerySegment(stage)
        ? arrayValueNotOneAggregate(stage)
        : undefined;
    if (notOneAggregate !== undefined) {
      return this.loggedErrorExpr(
        'array-query-not-in-place',
        having.length > 0
          ? `The ${dialect?.name} dialect cannot test an array with a \`having:\` after \`exists\`; test the value with a query on the array, such as \`${name} -> { aggregate: n is count() } > 2\``
          : `The ${dialect?.name} dialect cannot test this array with exists: ${notOneAggregate}`
      );
    }
    const query: ArrayQueryExpr = {
      node: 'arrayQuery',
      kids: {array: arrayValue.value},
      pipeline,
    };
    const reads = mergeRefSummaries(
      arrayValue.refSummary,
      mkRefSummary({
        fieldUsage: readsThroughArray(
          this.join.fieldReference.path,
          elements.fields,
          segment
        ),
        givenUsage: computeQueryGivenUsage(pipeline),
      })
    );
    return computedExprValue({
      value:
        having.length === 0
          ? {
              node: '>',
              kids: {left: query, right: {node: 'numberLiteral', literal: '0'}},
            }
          : query,
      dataType: {type: 'boolean'},
      from: [{...arrayValue, refSummary: reads}],
    });
  }
}

/**
 * `value`, a query on a join, with a warning when it is declared in a
 * source's own fields, `where:` or views: each query that reads it reads the
 * whole joined source again. In a query it is a question asked once; in a
 * model, facts about each row are a source joined with `join_one`, read
 * once. `#! suppress { join_query_cost }` silences it.
 */
function warnedInSource(
  el: MalloyElement,
  how: 'exists',
  join: QueriedJoin,
  value: ExprValue
): ExprValue {
  if (value.type === 'error') return value;
  // Only in a source's own definitions, inside its `extend { ... }`: a
  // source defined by a query, `source: facts is users -> { ... }` or the
  // same inside a join, is the source of per-row facts the warning
  // recommends. Which of the two encloses the query first decides.
  let inDefinitions: boolean | undefined;
  for (let p = el.parent; p; p = p.parent) {
    if (inDefinitions === undefined) {
      if (p instanceof SourceDesc) inDefinitions = true;
      else if (p instanceof SourceQueryElement) inDefinitions = false;
    }
    if (p instanceof DefineSource) {
      if (!inDefinitions) break;
      const {name} = join;
      el.logWarning(
        'exists-cost',
        `\`${how} ${name} -> { ... }\` in a source reads all of '${name}' again in every query that uses it; to read it once, join a source of per-row facts with join_one, or add \`#! suppress { join_query_cost }\``
      );
      break;
    }
  }
  return value;
}

/**
 * A field of `source` which `e`, a `having:` after `exists`, reads outside
 * an aggregate or an aggregate function, other than a measure: the keyed
 * query is grouped by the join's keys alone, so it would read a column that
 * is neither grouped nor aggregated.
 */
function fieldOutsideAggregate(e: Expr, source: SourceDef): string | undefined {
  if (
    e.node === 'aggregate' ||
    e.node === 'filteredExpr' ||
    (e.node === 'function_call' &&
      expressionIsAggregate(e.overload.returnType.expressionType))
  ) {
    return undefined;
  }
  if (e.node === 'field') {
    const f = fieldAt(source, e.path);
    const measure =
      f !== undefined &&
      hasExpression(f) &&
      expressionIsAggregate(f.expressionType);
    return measure ? undefined : e.path.join('.');
  }
  for (const kid of exprKids(e)) {
    const found = fieldOutsideAggregate(kid, source);
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * A key of a join: a field of the joined source, `joined`, its path there,
 * equal to `row`, an expression which reads nothing of it.
 */
interface JoinKey {
  joined: string[];
  row: Expr;
}

/** A join_many queried with `->` or tested with `exists`. */
interface QueriedJoin {
  name: string;
  // The joined source, as a source of its own.
  source: SourceDef;
  // The join, from the row the query is written in.
  path: string[];
  keys: JoinKey[];
}

interface JoinError {
  code: 'exists-not-many' | 'exists-unsupported' | 'exists-key';
  message: string;
  // The join's own `on:` already reported it.
  reported?: true;
}

function isJoinError(j: QueriedJoin | JoinError): j is JoinError {
  return 'code' in j;
}

/** The error value of `error`, logged at `at` unless already reported. */
function joinErrorValue(at: ExpressionDef, error: JoinError): ExprValue {
  return error.reported
    ? errorFor(error.message)
    : at.loggedErrorExpr(error.code, error.message);
}

/**
 * The join `ref` names, found as `entry`, if it can be queried: a join_many
 * of a source which is not composite, whose `on:` gives its keys
 * (`joinKeys`).
 */
function queriedJoin(
  ref: ExprIdReference,
  entry: SpaceEntry,
  how: 'exists'
): QueriedJoin | JoinError {
  const name = ref.refString;
  const queried = 'tested with exists';
  if (entry instanceof JoinSpaceField && entry.join.translatingOn) {
    return {
      code: 'exists-unsupported',
      message: `'${name}' cannot be ${queried} in its own on:`,
    };
  }
  // A join of the source being defined has its `on:` only from here.
  const join =
    entry instanceof JoinSpaceField
      ? entry.fieldDefWithOn()
      : entry instanceof StructSpaceFieldBase
        ? entry.fieldDef()
        : undefined;
  // Both callers looked up a source.
  if (join === undefined || !isSourceDef(join)) {
    throw new Error(
      `INTERNAL ERROR IN TRANSLATION: '${name}' is not a source to be ${queried}`
    );
  }
  if (ref.fieldReference.path.length > 1) {
    return {
      code: 'exists-unsupported',
      message: `'${name}' is reached through a join; only a join_many of the source itself can be ${queried}`,
    };
  }
  if (join.join !== 'many') {
    return {
      code: 'exists-not-many',
      message: `'${name}' is a join_${join.join}; only a join_many can be ${queried}`,
    };
  }
  if (join.type === 'composite') {
    return {
      code: 'exists-unsupported',
      message: `'${name}' joins a composite source, which cannot be ${queried}`,
    };
  }
  const on = join.onExpression;
  // An `on:` which was written but has no value, or has an error, was
  // reported where it is written.
  const written =
    entry instanceof JoinSpaceField &&
    entry.join instanceof ExpressionJoin &&
    entry.join.joinOn !== undefined;
  if (
    (on === undefined && written) ||
    (on !== undefined && [...exprWalk(on)].some(e => e.node === 'error'))
  ) {
    return {
      code: 'exists-key',
      message: `the on: of '${name}' has an error`,
      reported: true,
    };
  }
  const found = joinKeys(on, activeName(join));
  if ('noKeys' in found) {
    return {
      code: 'exists-key',
      message: `'${name}' cannot be ${queried}: ${found.noKeys}`,
    };
  }
  const {keys} = found;
  // A key which reads no field of the row would match the same joined rows
  // for a row which is not there, read through a join which matched
  // nothing.
  if (!keys.some(k => [...exprWalk(k.row)].some(e => e.node === 'field'))) {
    return {
      code: 'exists-key',
      message: `'${name}' cannot be ${queried}: its on: must compare a field of '${activeName(join)}' with a field of this source`,
    };
  }
  // The joined source is queried on its own, so an argument which passes it
  // a parameter of this source has no value there.
  const passesParameter = Object.values(join.arguments ?? {}).some(
    a =>
      a.value !== null &&
      [...exprWalk(a.value)].some(e => e.node === 'parameter')
  );
  if (passesParameter) {
    return {
      code: 'exists-unsupported',
      message: `'${name}' is given a parameter of this source, and cannot be ${queried}`,
    };
  }
  return {
    name,
    source: asSource(join),
    path: ref.fieldReference.path,
    keys,
  };
}

/**
 * The keys of a join whose `on:` is equalities joined by `and`, each with a
 * field of the joined source, `joinName`, on one side and an expression
 * which reads nothing of it on the other. Otherwise why there are none,
 * `noKeys`.
 */
function joinKeys(
  on: Expr | undefined,
  joinName: string
): {keys: JoinKey[]} | {noKeys: string} {
  if (on === undefined) {
    return {noKeys: 'it has no on: to take its key from'};
  }
  const unparen = (e: Expr): Expr => (e.node === '()' ? unparen(e.e) : e);
  // As the compiler's `conjuncts` splits a filter, and also inside
  // parentheses.
  const conditions: Expr[] = [];
  const split = (e: Expr) => {
    const c = unparen(e);
    if (c.node === 'and') {
      split(c.kids.left);
      split(c.kids.right);
    } else {
      conditions.push(c);
    }
  };
  split(on);
  const readsJoin = (e: Expr) =>
    [...exprWalk(e)].some(n => n.node === 'field' && n.path[0] === joinName);
  const keys: JoinKey[] = [];
  for (const c of conditions) {
    if (c.node !== '=') {
      return {noKeys: 'its on: must be equalities joined by and'};
    }
    const sides = [unparen(c.kids.left), unparen(c.kids.right)];
    const j = sides.findIndex(
      s => s.node === 'field' && s.path[0] === joinName && s.path.length > 1
    );
    const joined = sides[j];
    const row = sides[1 - j];
    if (j < 0 || joined.node !== 'field' || readsJoin(row)) {
      return {
        noKeys: `each equality in its on: must have a field of '${joinName}' on one side, and nothing of '${joinName}' on the other`,
      };
    }
    keys.push({joined: joined.path.slice(1), row});
  }
  return {keys};
}

function asSource(join: SourceDef): SourceDef {
  const {
    join: _j,
    matrixOperation: _m,
    onExpression: _o,
    accessModifier: _a,
    refSummary: _r,
    ...source
  } = join as JoinFieldDef & SourceDef;
  return source as SourceDef;
}

/**
 * The keys of `join` whose rows pass `filterList`, joined to the row on
 * them: a hidden join_one to `join -> { group_by: keys; where: having: }`.
 * It travels in the field usage (`FieldUsageEntry.join`), and a query which
 * reaches the reference joins it as it does any join.
 */
function existsJoin(
  join: QueriedJoin,
  filterList: FilterCondition[]
): ExprValue {
  const keys = join.keys.map((k, i): FieldDef => {
    let fields = join.source.fields;
    let f: FieldDef | undefined;
    for (const n of k.joined) {
      f = fields.find(x => activeName(x) === n);
      fields = f && 'fields' in f ? f.fields : [];
    }
    if (f === undefined || !isAtomic(f))
      throw new Error(`INTERNAL ERROR: key ${k.joined.join('.')}`);
    return {
      ...mkFieldDef(TD.atomicDef(f), `__k${i}`),
      e: {node: 'field', path: k.joined},
      refSummary: {fieldUsage: [{path: k.joined}]},
    } as FieldDef;
  });
  const outputStruct: SourceDef = {
    type: 'query_result',
    name: 'exists',
    fields: keys.map(k => mkFieldDef(TD.atomicDef(k as never), k.name)),
    connection: join.source.connection,
    dialect: join.source.dialect,
  };
  const segment: QuerySegment = {
    type: 'reduce',
    queryFields: keys as never,
    filterList,
    outputStruct,
    isRepeated: true,
    refSummary: mergeRefSummaries(
      {fieldUsage: join.keys.map(k => ({path: k.joined}))},
      ...filterList.map(c => c.refSummary)
    ),
  };
  const pipeline = expandedPipeline(join.source, [segment]);
  const name =
    '__exists_' +
    makeDigest(
      JSON.stringify([join.path, join.keys, filterList], (_k, v) =>
        v && typeof v === 'object' && 'url' in v && 'range' in v ? undefined : v
      )
    ).slice(0, 8);
  const on = join.keys
    .map((k, i): Expr => ({
      node: '=',
      kids: {left: {node: 'field', path: [name, `__k${i}`]}, right: k.row},
    }))
    .reduce((l, r): Expr => ({node: 'and', kids: {left: l, right: r}}));
  const rowReads = join.keys
    .flatMap(k => [...exprWalk(k.row)])
    .flatMap(n => (n.node === 'field' ? [{path: n.path}] : []));
  const def: JoinFieldDef = {
    ...outputStruct,
    type: 'query_source',
    name,
    join: 'one',
    matrixOperation: 'left',
    query: {
      type: 'query',
      structRef: join.source,
      pipeline,
      givenUsage: computeQueryGivenUsage(pipeline),
    } as never,
    onExpression: on,
    refSummary: {
      fieldUsage: [
        ...rowReads,
        ...join.keys.map((_, i) => ({path: [name, `__k${i}`]})),
      ],
    },
  } as JoinFieldDef;
  return computedExprValue({
    value: {node: 'is-not-null', e: {node: 'field', path: [name, '__k0']}},
    dataType: {type: 'boolean'},
    from: [
      {
        type: 'boolean',
        expressionType: 'scalar',
        evalSpace: 'input',
        value: {node: 'true'},
        refSummary: {fieldUsage: [{path: [name, '__k0'], join: def}]},
      } as ExprValue,
    ],
  });
}
function fieldAt(source: SourceDef, path: string[]): FieldDef | undefined {
  const [head, ...rest] = path;
  const f = source.fields.find(x => activeName(x) === head);
  if (f === undefined || rest.length === 0) return f;
  return isSourceDef(f) ? fieldAt(f, rest) : undefined;
}
