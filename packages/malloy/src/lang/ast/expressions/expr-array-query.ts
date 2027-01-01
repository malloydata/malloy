/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {
  AccessModifierLabel,
  ArrayDef,
  ArrayQueryExpr,
  FieldDef,
  FieldUsage,
  NestSourceDef,
  PipeSegment,
  SourceDef,
} from '../../../model/malloy_types';
import {
  TD,
  arrayQueryOnlyAggregates,
  arrayQueryReturnsValue,
  activeName,
  arrayValueNotOneAggregate,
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
import {ErrorFactory} from '../error-factory';
import {StaticSourceSpace} from '../field-space/static-space';
import {StructSpaceFieldBase} from '../field-space/struct-space-field-base';
import type {ExprValue} from '../types/expr-value';
import {computedExprValue} from '../types/expr-value';
import type {FieldName, FieldSpace} from '../types/field-space';
import type {LookupError, LookupResult} from '../types/lookup-result';
import {ExpressionDef} from '../types/expression-def';
import type {MalloyElement} from '../types/malloy-element';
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
    const dialect = fs.dialectObj();
    const support = dialect?.arrayQueries;
    if (dialect !== undefined && support === undefined) {
      return this.loggedErrorExpr(
        'array-query-not-supported',
        `The ${dialect.name} dialect cannot query an array with ->`
      );
    }
    const lookup = this.array.fieldReference.getField(fs);
    if (lookup.found === undefined) {
      // Reports that the name is not defined, once.
      return this.array.getExpression(fs);
    }
    if (lookup.isOutputField) {
      return this.loggedErrorExpr(
        'array-query-not-array',
        `'${this.array.refString}' is an output field of this query; only an array of the source can be queried with ->`
      );
    }
    const entry = lookup.found;
    const arrayDef =
      entry instanceof StructSpaceFieldBase ? entry.fieldDef() : undefined;
    if (arrayDef?.type !== 'array') {
      return this.loggedErrorExpr(
        'array-query-not-array',
        `'${this.array.refString}' is not an array; only an array can be queried with ->`
      );
    }
    const elements = elementSource(arrayDef, fs);
    const {pipeline: written, outputStruct} = this.view.pipelineComp(
      new RowQuerySpace(
        elements,
        fs,
        this.array.refString,
        'the fields of its elements'
      )
    );
    const {value, from} = arrayQueryOn(this.array, fs, elements, written);
    const {pipeline} = value;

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
}

/** The elements of an array of the row, as a source to query. */
export function elementSource(
  arrayDef: ArrayDef,
  fs: FieldSpace
): NestSourceDef {
  return {
    type: 'nest_source',
    name: arrayDef.name,
    pipeSQL: '',
    fields: arrayDef.fields,
    connection: fs.connectionName(),
    dialect: fs.dialectName(),
  };
}

/**
 * The query `written`, on `elements`, the elements of `array`, as an
 * expression of the row, and what an expression made from it reads.
 */
export function arrayQueryOn(
  array: ExprIdReference,
  fs: FieldSpace,
  elements: NestSourceDef,
  written: PipeSegment[]
): {value: ArrayQueryExpr; from: ExprValue[]} {
  const arrayValue = array.getExpression(fs);
  // Each stage's usage is expanded, as a query's are, so that the query
  // on the elements knows which joins of its own (an array inside the
  // elements) it needs.
  const pipeline = expandedPipeline(elements, written, array);
  // What the query reads from the elements is read in place, through the
  // array, without fanning the row out. The query on the elements is
  // finished IR, expanded above, so its givens are those of a query: every
  // stage's and every nest's (`computeQueryGivenUsage`).
  const reads = mergeRefSummaries(
    arrayValue.refSummary,
    mkRefSummary({
      fieldUsage: readsThroughArray(
        array.fieldReference.path,
        elements.fields,
        written[0]
      ),
      givenUsage: computeQueryGivenUsage(pipeline),
    })
  );
  return {
    value: {node: 'arrayQuery', kids: {array: arrayValue.value}, pipeline},
    from: [{...arrayValue, refSummary: reads}],
  };
}

/**
 * The source of a query on rows which belong to the current row: the
 * elements of an array, or the rows of a join. `sees` says what they offer.
 * A name that is not one of their fields but is a field or parameter of the
 * row is reported as such, since the query after `->` sees only the rows.
 * `accessLevel` is what may be named of them.
 */
export class RowQuerySpace extends StaticSourceSpace {
  constructor(
    rows: SourceDef,
    private readonly row: FieldSpace,
    private readonly queried: string,
    private readonly sees: string,
    accessLevel: AccessModifierLabel = 'public'
  ) {
    super(rows, accessLevel);
  }

  lookup(path: FieldName[], accessLevel?: AccessModifierLabel): LookupResult {
    const result = super.lookup(path, accessLevel);
    return result.found ? result : (this.explainMissing(path) ?? result);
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
        message: `'${head.refString}' is ${what}; the query after '${this.queried} ->' sees only ${this.sees}`,
        code: 'field-not-found',
        at: head,
      },
      found: undefined,
    };
  }
}

/** The pipeline with each stage's usage expanded against its input. */
function expandedPipeline(
  source: SourceDef,
  pipeline: PipeSegment[],
  logTo: MalloyElement
): PipeSegment[] {
  const expanded: PipeSegment[] = [];
  let input = source;
  for (const segment of pipeline) {
    const stage = getExpandedSegment(segment, input, logTo);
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
