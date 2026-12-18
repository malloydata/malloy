/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {
  QuerySegment,
  ArrayDef,
  ArrayQueryExpr,
  Expr,
  ExpressionValueTypeDef,
  FilterCondition,
  GivenUsage,
  FieldDef,
  FieldUsage,
  JoinQueryExpr,
  NestSourceDef,
  PipeSegment,
  QueryFieldDef,
  SourceDef,
} from '../../../model/malloy_types';
import {
  TD,
  isSourceDef,
  sourceOfJoin,
  arrayQueryOnlyAggregates,
  arrayQueryReturnsValue,
  activeName,
  arrayValueNotOneAggregate,
  expressionIsAggregate,
  expressionIsScalar,
  hasExpression,
  mkFieldDef,
  fieldUsageFrom,
  isJoined,
  isQuerySegment,
  mapFieldUsage,
  mkRefSummary,
} from '../../../model/malloy_types';
import {
  computeQueryGivenUsage,
  getExpandedSegment,
  mergeRefSummaries,
} from '../../composite-source-utils';
import {exprKids, exprWalk} from '../../../model/utils';
import {unsupportedStage} from '../../../model/nest-capability';
import {errorFor} from '../ast-utils';
import {ErrorFactory} from '../error-factory';
import {StaticSourceSpace} from '../field-space/static-space';
import {JoinSpaceField} from '../field-space/join-space-field';
import {ExpressionJoin} from '../source-properties/join';
import {Filter} from '../query-properties/filters';
import {GroupBy} from '../query-properties/group-by';
import {ProjectStatement} from '../query-properties/project-statement';
import {QOpDescView} from '../view-elements/qop-desc-view';
import type {QOpDesc} from '../query-properties/qop-desc';
import {StructSpaceFieldBase} from '../field-space/struct-space-field-base';
import type {ExprValue} from '../types/expr-value';
import {computedExprValue} from '../types/expr-value';
import type {FieldName, FieldSpace} from '../types/field-space';
import type {LookupError} from '../types/lookup-result';
import type {SpaceEntry} from '../types/space-entry';
import {ExpressionDef} from '../types/expression-def';
import type {View} from '../view-elements/view';
import type {ExprIdReference} from './expr-id-reference';
import type {MalloyElement} from '../types/malloy-element';
import {DefineSource} from '../statements/define-source';
import {SourceDesc} from '../types/source-desc';
import {SourceQueryElement} from '../source-query-elements/source-query-element';

/**
 * A row query, `rows -> { ... }`: a query run on the rows which belong to
 * the current row, whose one result is a value of that row. The rows are
 * the elements of an array of the row (`items -> { aggregate:
 * price.sum() }`), or the rows a `join_many` matches for it
 * (`orders -> { aggregate: order_count }`, `joinQuery`).
 *
 * On an array, the view runs with the array's elements as its source: a
 * record's fields, or `value` and `each` for an array of scalars. One stage
 * of `aggregate:` alone, with one field, returns that field's value; any
 * other query returns its rows, as an array of records, where the dialect
 * returns arrays (`ArrayQuerySupport.arrays`). One stage of `aggregate:`
 * with several fields, which would be a record, is refused.
 */
export class ExprRowQuery extends ExpressionDef {
  elementType = 'arrayQuery';

  constructor(
    readonly array: ExprIdReference,
    readonly view: View
  ) {
    super({array, view});
  }

  protected computeExpression(fs: FieldSpace): ExprValue {
    const lookup = this.array.fieldReference.getField(fs);
    if (lookup.found === undefined) {
      // Reports that the name is not defined, once.
      return this.array.getExpression(fs);
    }
    if (lookup.isOutputField) {
      return this.loggedErrorExpr(
        'array-query-not-array',
        `'${this.array.refString}' is an output field of this query; only an array or a join_many of the source can be queried with ->`
      );
    }
    const entry = lookup.found;
    const arrayDef =
      entry instanceof StructSpaceFieldBase ? entry.fieldDef() : undefined;
    if (arrayDef !== undefined && isSourceDef(arrayDef)) {
      const join = queriedJoin(this.array, entry, '->');
      return isJoinError(join)
        ? joinErrorValue(this, join)
        : warnedInSource(this, '->', join, this.joinQuery(fs, join));
    }
    const dialect = fs.dialectObj();
    const support = dialect?.arrayQueries;
    if (dialect !== undefined && support === undefined) {
      return this.loggedErrorExpr(
        'array-query-not-supported',
        `The ${dialect.name} dialect cannot query an array with ->`
      );
    }
    if (arrayDef?.type !== 'array') {
      return this.loggedErrorExpr(
        'array-query-not-array',
        `'${this.array.refString}' is not an array or a join_many; only an array or a join_many can be queried with ->`
      );
    }
    const arrayValue = this.array.getExpression(fs);
    const elements: NestSourceDef = {
      type: 'nest_source',
      name: arrayDef.name,
      pipeSQL: '',
      fields: arrayDef.fields,
      connection: fs.connectionName(),
      dialect: fs.dialectName(),
    };
    const {pipeline: written, outputStruct} = this.view.pipelineComp(
      new RowQuerySpace(
        elements,
        fs,
        this.array.refString,
        'the fields of its elements'
      )
    );
    // Each stage's usage is expanded, as a query's are, so that the query
    // on the elements knows which joins of its own (an array inside the
    // elements) it needs.
    const pipeline = expandedPipeline(elements, written);
    const value: ArrayQueryExpr = {
      node: 'arrayQuery',
      kids: {array: arrayValue.value},
      pipeline,
    };
    // What the query reads from the elements is read in place, through the
    // array, without fanning the row out. The query on the elements is
    // finished IR, expanded above, so its givens are those of a query: every
    // stage's and every nest's (`computeQueryGivenUsage`).
    const reads = mergeRefSummaries(
      arrayValue.refSummary,
      mkRefSummary({
        fieldUsage: readsThroughArray(
          this.array.fieldReference.path,
          arrayDef.fields,
          written[0]
        ),
        givenUsage: computeQueryGivenUsage(pipeline),
      })
    );
    const from: ExprValue[] = [{...arrayValue, refSummary: reads}];

    const [result, ...moreResults] = outputStruct.fields;
    const [segment, ...moreSegments] = pipeline;
    if (arrayQueryReturnsValue(pipeline) && result !== undefined) {
      if (!TD.isAtomic(result)) {
        // An aggregate is always a value.
        return this.loggedErrorExpr(
          'array-query-not-scalar',
          `Internal error in the translator: the aggregate \`${result.name}\` of a query on an array is a ${result.type}, not a value`
        );
      }
      // Array functions take one aggregate; a dialect with a correlated
      // subquery runs anything else as that.
      const notOneAggregate =
        dialect !== undefined &&
        !dialect.arrayQueryHasSubquery() &&
        isQuerySegment(segment)
          ? arrayValueNotOneAggregate(segment)
          : undefined;
      if (notOneAggregate !== undefined) {
        return this.loggedErrorExpr(
          'array-query-not-in-place',
          `The ${dialect?.name} dialect cannot query this array: ${notOneAggregate}`
        );
      }
      return computedExprValue({
        value,
        dataType: TD.atomicDef(result),
        from,
      });
    }
    // One stage of `aggregate:` alone with several fields returns one row,
    // which would be a record.
    if (
      result === undefined ||
      (moreResults.length > 0 &&
        moreSegments.length === 0 &&
        isQuerySegment(segment) &&
        arrayQueryOnlyAggregates(segment))
    ) {
      return this.loggedErrorExpr(
        'array-query-not-scalar',
        'A query on an array with only `aggregate:` must have one field'
      );
    }
    // Any other query returns rows, which make an array of records.
    if (dialect !== undefined && support?.arrays === false) {
      return this.loggedErrorExpr(
        'array-query-not-supported',
        `The ${dialect.name} dialect can only query an array for one value: one stage of \`aggregate:\` with one field`
      );
    }
    return computedExprValue({
      value,
      dataType: {
        type: 'array',
        elementTypeDef: {type: 'record_element'},
        fields: outputStruct.fields,
      },
      from,
    });
  }

  /**
   * `orders -> { ... }` on a `join_many`: the view runs with the joined
   * source as its source, and its result is a value of the row, as for an
   * array. The row's query reads only the row's side of the join's keys, so
   * the join is never activated and the row is never fanned out to it; the
   * query compiler runs the view grouped by the join's keys and joins its
   * rows back on them (`JoinQueryExpr`).
   */
  private joinQuery(fs: FieldSpace, join: QueriedJoin): ExprValue {
    const {name, source} = join;
    // A query of one stage of `aggregate:` alone is one value per row, with
    // no groups for a `having:` to filter.
    if (this.view instanceof QOpDescView) {
      const props = this.view.operation.list;
      const having = props.find(p => p instanceof Filter && p.havingClause);
      const grouped = props.some(
        p => p instanceof GroupBy || p instanceof ProjectStatement
      );
      if (having !== undefined && !grouped) {
        return having.loggedErrorExpr(
          'join-query-shape',
          `A query on '${name}' which gives one value has no groups for a \`having:\` to filter; to count only some rows, put a \`where:\` on the aggregate (\`count() { where: ... }\`), and to test the rows, use \`exists ${name} -> { having: ... }\``
        );
      }
    }
    const {pipeline: written, outputStruct} = this.view.pipelineComp(
      new RowQuerySpace(source, fs, name, `the fields of '${name}'`)
    );
    const pipeline = expandedPipeline(
      source,
      // A measure is named in the first stage; a later stage reads the one
      // before it.
      written.map((s, i) =>
        i === 0 ? readingJoinedKeys(namedMeasures(s, source), join) : s
      )
    );
    const outerJoin = outerJoinRead(join, pipeline);
    if (outerJoin !== undefined) {
      return this.loggedErrorExpr('join-query-unsupported', outerJoin);
    }
    const value = joinQueryNode(join, pipeline, false);

    // A field with an error, reported where it is written, is left out of
    // its stage; a stage written with no fields at all is `partial`.
    if (
      pipeline.some(st => isQuerySegment(st) && st.queryFields.length === 0)
    ) {
      return errorFor('a query on a join with an error in it');
    }
    const [result] = outputStruct.fields;
    const [segment] = pipeline;
    if (arrayQueryReturnsValue(pipeline) && result !== undefined) {
      if (!TD.isAtomic(result)) {
        throw this.internalError(
          `the aggregate \`${result.name}\` of a query on a join is a ${result.type}, not a value`
        );
      }
      if (
        isQuerySegment(segment) &&
        (segment.expandedUngroupings ?? []).length > 0
      ) {
        return this.loggedErrorExpr(
          'join-query-shape',
          `all() and exclude() have nothing to ungroup in a query on '${name}' which gives one value; use the aggregate itself`
        );
      }
      return joinQueryValue(value, TD.atomicDef(result), join.onGivens);
    }
    // Any other query gives rows, an array of records: the query compiler
    // nests it in a query grouped by the keys. A last stage with no
    // `group_by:` or `select:` would be a nest of one record.
    if (pipeline.some(s => s.type === 'partial')) {
      return this.loggedErrorExpr(
        'join-query-shape',
        `A query on '${name}' needs a \`group_by:\`, \`aggregate:\` or \`select:\``
      );
    }
    const other = pipeline.find(s => !isQuerySegment(s));
    if (other !== undefined) {
      return this.loggedErrorExpr(
        'join-query-shape',
        `A query on '${name}' takes stages of \`group_by:\`, \`aggregate:\` and \`select:\`, not \`${other.type}:\``
      );
    }
    const last = pipeline[pipeline.length - 1];
    if (result === undefined || (isQuerySegment(last) && !givesRows(last))) {
      return this.loggedErrorExpr(
        'join-query-shape',
        `A query on '${name}' gives one value from one stage of \`aggregate:\` with one field, or rows from a last stage with \`group_by:\` or \`select:\``
      );
    }
    // The rows are a nest of the keyed query, so the dialect has to be able
    // to nest this pipeline.
    const dialect = fs.dialectObj();
    const unsupported = dialect && unsupportedStage(pipeline, dialect);
    if (dialect && unsupported) {
      const {segment, reason} = unsupported;
      const nest = `the rows of a query on '${name}'`;
      return errorFor(
        reason === 'nested-first-stage-unsupported'
          ? this.logError(reason, {
              dialect: dialect.name,
              stage: segment.type,
              nest,
            })
          : this.logError(reason, {dialect: dialect.name, nest})
      );
    }
    return joinQueryValue(
      value,
      {
        type: 'array',
        elementTypeDef: {type: 'record_element'},
        fields: outputStruct.fields,
      },
      join.onGivens
    );
  }
}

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
        'join-query-not-many',
        `'${name}' is not an array or a join_many; exists takes an array or a join_many`
      );
    }
    const join = queriedJoin(this.join, entry, 'exists');
    if (isJoinError(join)) {
      return joinErrorValue(this, join);
    }
    const space = new RowQuerySpace(
      join.source,
      fs,
      name,
      `the fields of '${name}'`
    );
    const {where, having} = this.conditions(space, join.source);
    const filterList = [...where, ...having];
    const segment: PipeSegment = {
      type: 'reduce',
      queryFields: [],
      filterList,
      outputStruct: {...join.source, fields: []},
      isRepeated: false,
      refSummary: mergeRefSummaries(...filterList.map(c => c.refSummary)),
    };
    const pipeline = expandedPipeline(join.source, [
      readingJoinedKeys(segment, join),
    ]);
    const outerJoin = outerJoinRead(join, pipeline);
    if (outerJoin !== undefined) {
      return this.loggedErrorExpr('join-query-unsupported', outerJoin);
    }
    return warnedInSource(
      this,
      'exists',
      join,
      joinQueryValue(
        joinQueryNode(join, pipeline, true),
        {type: 'boolean'},
        join.onGivens
      )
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
            'join-query-shape',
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
    const space = new RowQuerySpace(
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
    const segment: PipeSegment = {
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
  how: '->' | 'exists',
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
        'join-query-cost',
        `\`${how === '->' ? '' : 'exists '}${name} -> { ... }\` in a source reads all of '${name}' again in every query that uses it; to read it once, join a source of per-row facts with join_one, or add \`#! suppress { join_query_cost }\``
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
 * Whether `stage`, the last of a query on a join, gives rows: a `select:`,
 * or a `group_by:` among its fields. `aggregate:`, `nest:` and
 * `calculate:` alone give one row, a record. A reference to a measure of
 * the stage's own `extend:` is an `aggregate:`; the first stage's
 * references to measures are already fields (`namedMeasures`).
 */
function givesRows(stage: QuerySegment): boolean {
  const measure = (path: string[]) => {
    const def =
      path.length === 1
        ? stage.extendSource?.find(f => (f.as ?? f.name) === path[0])
        : undefined;
    return (
      def !== undefined &&
      hasExpression(def) &&
      expressionIsAggregate(def.expressionType)
    );
  };
  return (
    stage.type === 'project' ||
    stage.queryFields.some(f =>
      f.type === 'fieldref'
        ? !measure(f.path)
        : f.type !== 'turtle' &&
          (!hasExpression(f) || expressionIsScalar(f.expressionType))
    )
  );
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
  // The givens the join's `on:` reads, which the row's side of a key can
  // read too.
  onGivens: GivenUsage;
}

interface JoinError {
  code: 'join-query-not-many' | 'join-query-unsupported' | 'join-query-key';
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
  how: '->' | 'exists'
): QueriedJoin | JoinError {
  const name = ref.refString;
  const queried = how === '->' ? 'queried with ->' : 'tested with exists';
  if (entry instanceof JoinSpaceField && entry.join.translatingOn) {
    return {
      code: 'join-query-unsupported',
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
      code: 'join-query-unsupported',
      message: `'${name}' is reached through a join; only a join_many of the source itself can be ${queried}`,
    };
  }
  if (join.join !== 'many') {
    return {
      code: 'join-query-not-many',
      message: `'${name}' is a join_${join.join}; only a join_many can be ${queried}`,
    };
  }
  if (join.type === 'composite') {
    return {
      code: 'join-query-unsupported',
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
      code: 'join-query-key',
      message: `the on: of '${name}' has an error`,
      reported: true,
    };
  }
  const found = joinKeys(on, activeName(join));
  if ('noKeys' in found) {
    return {
      code: 'join-query-key',
      message: `'${name}' cannot be ${queried}: ${found.noKeys}`,
    };
  }
  const {keys} = found;
  // A key which reads no field of the row would match the same joined rows
  // for a row which is not there, read through a join which matched
  // nothing.
  if (!keys.some(k => [...exprWalk(k.row)].some(e => e.node === 'field'))) {
    return {
      code: 'join-query-key',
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
      code: 'join-query-unsupported',
      message: `'${name}' is given a parameter of this source, and cannot be ${queried}`,
    };
  }
  return {
    name,
    source: sourceOfJoin(join),
    path: ref.fieldReference.path,
    keys,
    onGivens: join.refSummary?.givenUsage ?? [],
  };
}

/**
 * `stage`, the first of a query on a join, reading the join's side of its
 * keys too, which the query on the join is grouped by: expanding the stage
 * then activates the joins their definitions read.
 */
function readingJoinedKeys(stage: PipeSegment, join: QueriedJoin): PipeSegment {
  if (!isQuerySegment(stage)) return stage;
  return {
    ...stage,
    refSummary: mergeRefSummaries(stage.refSummary, {
      fieldUsage: join.keys.map(k => ({path: k.joined})),
      givenUsage: [],
    }),
  };
}

/** The node for a query, `pipeline`, on the rows of `join`. */
function joinQueryNode(
  join: QueriedJoin,
  pipeline: PipeSegment[],
  exists: boolean
): JoinQueryExpr {
  return {
    node: 'joinQuery',
    kids: {rowKeys: join.keys.map(k => k.row)},
    path: join.path,
    joinedKeys: join.keys.map(k => k.joined),
    pipeline,
    ...(exists && {exists}),
  };
}

/**
 * A query on a join as a value of the row. The row's query reads the row's
 * side of the keys and nothing of the join, so the row is never fanned out
 * to it. The query on the join is finished IR, whose givens are those of a
 * query.
 */
function joinQueryValue(
  value: JoinQueryExpr,
  dataType: ExpressionValueTypeDef,
  onGivens: GivenUsage
): ExprValue {
  const reads = mkRefSummary({
    fieldUsage: value.kids.rowKeys.flatMap(k =>
      [...exprWalk(k)].flatMap(e =>
        e.node === 'field' ? [{path: e.path, ...(e.at && {at: e.at})}] : []
      )
    ),
    givenUsage: [...computeQueryGivenUsage(value.pipeline), ...onGivens],
  });
  return {
    ...computedExprValue({value, dataType, from: []}),
    expressionType: 'scalar',
    evalSpace: 'input',
    refSummary: reads,
  };
}

/**
 * The source of a row query: the fields of an array's elements, or of the
 * joined source. A name that is not one of them but is a field or parameter
 * of the row is reported as such: the query after `->` sees only the fields
 * of the rows it queries, which `sees` describes.
 */
class RowQuerySpace extends StaticSourceSpace {
  constructor(
    rows: SourceDef,
    private readonly row: FieldSpace,
    private readonly name: string,
    private readonly sees: string
  ) {
    super(rows, 'public');
  }

  explainMissing(path: FieldName[]): LookupError | undefined {
    const [head] = path;
    if (head === undefined || this.entry(head.refString) !== undefined) {
      return undefined;
    }
    // Looked up as any name is, so the reference to the row's field is
    // recorded.
    const outer = this.row.lookup([head]);
    if (outer.found === undefined) return undefined;
    const what =
      outer.found.refType === 'parameter'
        ? 'a parameter of the source'
        : 'a field of the row';
    return {
      error: {
        message: `'${head.refString}' is ${what}; the query after '${this.name} ->' sees only ${this.sees}`,
        code: 'field-not-found',
        at: head,
      },
      found: undefined,
    };
  }
}

/** The pipeline with each stage's usage expanded against its input. */
/**
 * Why a query on a join cannot read what its first stage reads, if it
 * reads a join of the joined source declared other than `left`
 * (`experimental.join_types`): an inner, right or full join changes which
 * rows the keyed query groups, and one-value queries on a join share one
 * keyed query, so one which reads it would change the others.
 */
function outerJoinRead(
  join: QueriedJoin,
  pipeline: PipeSegment[]
): string | undefined {
  const [stage] = pipeline;
  if (stage === undefined || !isQuerySegment(stage)) return undefined;
  for (const {path} of stage.activeJoins ?? []) {
    let fields = join.source.fields;
    for (const [i, name] of path.entries()) {
      const f = fields.find(f => (f.as ?? f.name) === name);
      if (f === undefined || !isJoined(f)) break;
      const op = f.matrixOperation ?? 'left';
      if (op !== 'left') {
        return `A query on '${join.name}' which reads '${path.slice(0, i + 1).join('.')}', declared as a${op === 'inner' ? 'n' : ''} ${op} join, is not supported`;
      }
      fields = f.fields;
    }
  }
  return undefined;
}

function expandedPipeline(
  elements: SourceDef,
  pipeline: PipeSegment[]
): PipeSegment[] {
  const expanded: PipeSegment[] = [];
  let input: SourceDef = elements;
  for (const segment of pipeline) {
    const stage = getExpandedSegment(segment, input);
    expanded.push(stage);
    input = stage.outputStruct ?? ErrorFactory.structDef;
  }
  return expanded;
}

/**
 * What the first stage of a query on an array reads from the elements: the
 * field usage of the stage's own `refSummary`, re-rooted through the array,
 * `arrayPath`. Each path is a weak reference (`inPlaceDepth`): it names the
 * array and the element fields it reads, and activates no join from the
 * array down. Expanding the row's query follows
 * a computed element field from there, keeping it weak.
 *
 * What the stage needs to compute its own aggregates, over the elements, is
 * not a need of the row's query, so no entry keeps a distinct-key
 * requirement or a window function; left in, they would unnest the array.
 * A later stage reads the stage before it, not the array. A `having:` or
 * `calculate:` names the stage's own output, which is not a read of the
 * elements; those entries are dropped here rather than left to resolve to
 * nothing.
 */
function readsThroughArray(
  arrayPath: string[],
  elementFields: FieldDef[],
  firstStage: PipeSegment | undefined
): FieldUsage {
  if (firstStage === undefined || firstStage.type === 'raw') return [];
  const reads = mapFieldUsage(firstStage.refSummary, u => ({
    path: [...arrayPath, ...u.path],
    ...(u.at && {at: u.at}),
    inPlaceDepth: 1 + u.path.length,
  }));
  const isElementField = (name: string) =>
    elementFields.some(f => activeName(f) === name);
  return fieldUsageFrom(reads).filter(
    u =>
      u.path.length > arrayPath.length &&
      isElementField(u.path[arrayPath.length])
  );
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

/**
 * `segment`, with a measure of `source`, or of the stage's own `extend:`,
 * named alone in `aggregate:` (`aggregate: order_count`), written as a field
 * computed from it (`order_count is order_count`), which says that it is an
 * aggregate.
 */
function namedMeasures(segment: PipeSegment, source: SourceDef): PipeSegment {
  if (!isQuerySegment(segment) || segment.type !== 'reduce') return segment;
  const queryFields = segment.queryFields.map((f): QueryFieldDef => {
    if (f.type !== 'fieldref') return f;
    const def = fieldAt(
      {...source, fields: [...(segment.extendSource ?? []), ...source.fields]},
      f.path
    );
    if (
      def === undefined ||
      !TD.isAtomic(def) ||
      !expressionIsAggregate(def.expressionType)
    ) {
      return f;
    }
    const name = f.path[f.path.length - 1];
    return {
      ...mkFieldDef(TD.atomicDef(def), name),
      expressionType: def.expressionType,
      e: {node: 'field', path: f.path, ...(f.at && {at: f.at})},
      ...(f.at && {location: f.at}),
    };
  });
  return {...segment, queryFields};
}

/** The field at `path` in `source`, through its joins. */
function fieldAt(source: SourceDef, path: string[]): FieldDef | undefined {
  const [head, ...rest] = path;
  const f = source.fields.find(x => activeName(x) === head);
  if (f === undefined || rest.length === 0) return f;
  return isSourceDef(f) ? fieldAt(f, rest) : undefined;
}
