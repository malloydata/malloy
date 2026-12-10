/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {
  ArrayQueryExpr,
  Expr,
  FieldDef,
  FieldUsage,
  JoinFieldDef,
  JoinQueryExpr,
  NestSourceDef,
  PipeSegment,
  QueryFieldDef,
  SourceDef,
} from '../../../model/malloy_types';
import {
  TD,
  exprHasE,
  exprHasKids,
  isSourceDef,
  arrayQueryOnlyAggregates,
  arrayQueryReturnsValue,
  activeName,
  arrayValueNotOneAggregate,
  expressionIsAggregate,
  fieldUsageFrom,
  isQuerySegment,
  mapFieldUsage,
  mkRefSummary,
} from '../../../model/malloy_types';
import {
  computeQueryGivenUsage,
  getExpandedSegment,
  mergeRefSummaries,
} from '../../composite-source-utils';
import {exprWalk} from '../../../model/utils';
import {ErrorFactory} from '../error-factory';
import {StaticSourceSpace} from '../field-space/static-space';
import {JoinSpaceField} from '../field-space/join-space-field';
import {StructSpaceFieldBase} from '../field-space/struct-space-field-base';
import type {ExprValue} from '../types/expr-value';
import {computedExprValue} from '../types/expr-value';
import type {FieldName, FieldSpace} from '../types/field-space';
import type {LookupError} from '../types/lookup-result';
import {ExpressionDef} from '../types/expression-def';
import type {View} from '../view-elements/view';
import type {ExprIdReference} from './expr-id-reference';

/**
 * `items -> { aggregate: price.sum() }`: a query run on the elements of an
 * array of the current row, whose one result is a value of that row.
 *
 * The view runs with the array's elements as its source: a record's fields,
 * or `value` and `each` for an array of scalars. One stage of `aggregate:`
 * alone, with one field, returns that field's value; any other query
 * returns its rows, as an array of records, where the dialect returns
 * arrays (`ArrayQuerySupport.arrays`). One stage of `aggregate:` with
 * several fields, which would be a record, is refused.
 */
export class ExprArrayQuery extends ExpressionDef {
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
      // A join of the source being defined has its `on:` only from here.
      const join =
        entry instanceof JoinSpaceField ? entry.fieldDefWithOn() : arrayDef;
      return isSourceDef(join)
        ? this.joinQuery(fs, join)
        : this.loggedErrorExpr(
            'join-query-not-supported',
            `'${this.array.refString}' cannot be queried with ->`
          );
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
      new ArrayElementSpace(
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
  private joinQuery(fs: FieldSpace, join: JoinFieldDef & SourceDef): ExprValue {
    const name = this.array.refString;
    if (join.join !== 'many') {
      return this.loggedErrorExpr(
        'join-query-not-many',
        `'${name}' is a join_${join.join}; only a join_many can be queried with ->`
      );
    }
    if (join.type === 'composite') {
      return this.loggedErrorExpr(
        'join-query-not-supported',
        `'${name}' joins a composite source, which cannot be queried with -> yet`
      );
    }
    const keys = joinKeys(join.onExpression, activeName(join));
    if (typeof keys === 'string') {
      return this.loggedErrorExpr(
        'join-query-key',
        `'${name}' cannot be queried with ->: ${keys}`
      );
    }
    const {
      join: _join,
      matrixOperation: _matrixOperation,
      onExpression: _onExpression,
      accessModifier: _accessModifier,
      ...source
    } = join;
    const {pipeline: written, outputStruct} = this.view.pipelineComp(
      new ArrayElementSpace(source, fs, name, `the fields of '${name}'`)
    );
    const pipeline = expandedPipeline(
      source,
      written.map(s => namedMeasures(s, source))
    );
    // The row's side of each key, in the terms of the row the arrow is
    // written in: the join's `on:` names fields from the source which
    // declares the join.
    const joinPath = this.array.fieldReference.path;
    const rowKeys = keys.map(k => prefixPaths(k.row, joinPath.slice(0, -1)));
    const value: JoinQueryExpr = {
      node: 'joinQuery',
      kids: {rowKeys},
      path: joinPath,
      joinedKeys: keys.map(k => k.joined),
      pipeline,
    };
    // The row's query reads the row's side of the keys and nothing of the
    // join. The query on the join is finished IR, whose givens are those of
    // a query.
    const reads = mkRefSummary({
      fieldUsage: rowKeys.flatMap(k =>
        [...exprWalk(k)].flatMap(e =>
          e.node === 'field' ? [{path: e.path, ...(e.at && {at: e.at})}] : []
        )
      ),
      givenUsage: computeQueryGivenUsage(pipeline),
    });
    // A value of the row, reading the row's side of the keys.
    const rowValue = (dataType: ExprValue): ExprValue => ({
      ...dataType,
      value,
      expressionType: 'scalar',
      evalSpace: 'input',
      refSummary: reads,
    });

    const [result] = outputStruct.fields;
    const [segment] = pipeline;
    if (arrayQueryReturnsValue(pipeline) && result !== undefined) {
      if (!TD.isAtomic(result)) {
        return this.loggedErrorExpr(
          'array-query-not-scalar',
          `Internal error in the translator: the aggregate \`${result.name}\` of a query on a join is a ${result.type}, not a value`
        );
      }
      if (
        isQuerySegment(segment) &&
        (segment.expandedUngroupings ?? []).length > 0
      ) {
        return this.loggedErrorExpr(
          'join-query-not-supported',
          `all() and exclude() in a query on '${name}' are not supported yet`
        );
      }
      return rowValue(
        computedExprValue({value, dataType: TD.atomicDef(result), from: []})
      );
    }
    return this.loggedErrorExpr(
      'join-query-not-supported',
      `A query on '${name}' must be one stage of \`aggregate:\` with one field, for now`
    );
  }
}

/**
 * The source of a query on an array: the fields of its elements. A name
 * that is not one of them but is a field or parameter of the row is
 * reported as such, since the query after `->` sees only the elements.
 */
class ArrayElementSpace extends StaticSourceSpace {
  constructor(
    elements: SourceDef,
    private readonly row: FieldSpace,
    private readonly arrayName: string,
    private readonly sees: string
  ) {
    super(elements, 'public');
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
        message: `'${head.refString}' is ${what}; the query after '${this.arrayName} ->' sees only ${this.sees}`,
        code: 'field-not-found',
        at: head,
      },
      found: undefined,
    };
  }
}

/** The pipeline with each stage's usage expanded against its input. */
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
 * `arrayPath`. Each path is a weak reference
 * (`inPlaceDepth`): it names the array and the element fields it reads, and
 * activates no join from the array down. Expanding the row's query follows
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
 * field of the joined source, `joinName`, on one side (`joined`, its path in
 * the joined source) and an expression which reads nothing of it on the
 * other (`row`). Otherwise why there are none.
 */
function joinKeys(
  on: Expr | undefined,
  joinName: string
): {joined: string[]; row: Expr}[] | string {
  if (on === undefined) {
    return 'it has no on: to take its key from';
  }
  const unparen = (e: Expr): Expr => (e.node === '()' ? unparen(e.e) : e);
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
  const keys: {joined: string[]; row: Expr}[] = [];
  for (const c of conditions) {
    if (c.node !== '=') {
      return 'its on: must be equalities joined by and';
    }
    const sides = [unparen(c.kids.left), unparen(c.kids.right)];
    const j = sides.findIndex(
      s => s.node === 'field' && s.path[0] === joinName && s.path.length > 1
    );
    const joined = sides[j];
    const row = sides[1 - j];
    if (j < 0 || joined.node !== 'field' || readsJoin(row)) {
      return `each equality in its on: must have a field of '${joinName}' on one side, and nothing of '${joinName}' on the other`;
    }
    keys.push({joined: joined.path.slice(1), row});
  }
  return keys;
}

/** `e`, with `prefix` in front of the path of each field it names. */
function prefixPaths(e: Expr, prefix: string[]): Expr {
  if (prefix.length === 0) return e;
  if (e.node === 'field') return {...e, path: [...prefix, ...e.path]};
  if (exprHasKids(e)) {
    const kids: Record<string, Expr | Expr[]> = {};
    for (const [k, kid] of Object.entries(e.kids)) {
      kids[k] = Array.isArray(kid)
        ? kid.map(x => prefixPaths(x, prefix))
        : prefixPaths(kid, prefix);
    }
    return {...e, kids} as Expr;
  }
  if (exprHasE(e)) return {...e, e: prefixPaths(e.e, prefix)} as Expr;
  return e;
}

/**
 * `segment`, with a measure of `source` named alone in `aggregate:`
 * (`aggregate: order_count`) written as a field computed from it
 * (`order_count is order_count`), which says that it is an aggregate.
 */
function namedMeasures(segment: PipeSegment, source: SourceDef): PipeSegment {
  if (!isQuerySegment(segment) || segment.type !== 'reduce') return segment;
  const queryFields = segment.queryFields.map((f): QueryFieldDef => {
    if (f.type !== 'fieldref') return f;
    const def = fieldAt(source, f.path);
    if (
      def === undefined ||
      !TD.isAtomic(def) ||
      !expressionIsAggregate(def.expressionType)
    ) {
      return f;
    }
    const name = f.path[f.path.length - 1];
    return {
      ...TD.atomicDef(def),
      name,
      expressionType: def.expressionType,
      e: {node: 'field', path: f.path, ...(f.at && {at: f.at})},
      ...(f.at && {location: f.at}),
    } as QueryFieldDef;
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
