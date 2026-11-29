/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {v4 as uuidv4} from 'uuid';
import type {
  AtomicFieldDef,
  AtomicTypeDef,
  Expr,
  FieldDef,
  JoinFieldDef,
  PipeSegment,
  Query,
  QuerySegment,
  ReduceSegment,
  RefSummary,
  SourceDef,
  TurtleDef,
} from '../../../model/malloy_types';
import {
  TD,
  activeName,
  isQuerySegment,
  mkFieldDef,
  mkRefSummary,
} from '../../../model/malloy_types';
import {mkQuerySourceDef} from '../../../model/source_def_utils';
import {
  computeQueryGivenUsage,
  getExpandedSegment,
  mergeRefSummaries,
} from '../../composite-source-utils';
import {ErrorFactory} from '../error-factory';
import {withStreamedNests} from '../query-elements/streamed-nests';

/**
 * One equality of a join's `on:`, split into its two sides: `joined`, rooted
 * in the joined source, and `row`, rooted where the join is declared.
 */
export interface JoinQueryKey {
  joined: Expr;
  joinedRefs: RefSummary | undefined;
  row: Expr;
  type: AtomicTypeDef;
}

export function keyColumn(index: number): string {
  return `__k${index}`;
}

/**
 * A join a source keeps for its queries on joins, which the source's
 * `DynamicSpace` adds to the source after its fields are translated
 * (`DynamicSpace.hiddenJoin`).
 */
export interface HiddenJoin {
  names(): string[];
  joinDefs(): JoinFieldDef[];
}

/**
 * Each stage expanded against the stage before it, as a query's are, with
 * its nests of more than one stage streamed where `streamed` says so
 * (`withStreamedNests`).
 */
export function expandPipeline(
  source: SourceDef,
  pipeline: PipeSegment[],
  streamed: (pipeline: PipeSegment[]) => boolean = () => false
): PipeSegment[] {
  const expanded: PipeSegment[] = [];
  let input: SourceDef = source;
  for (const segment of pipeline) {
    const stage = withStreamedNests(
      getExpandedSegment(segment, input),
      streamed
    );
    expanded.push(stage);
    input = stage.outputStruct ?? ErrorFactory.structDef;
  }
  return expanded;
}

/**
 * A `join_one` named `name`, to the query `pipeline` on `source`, joined on
 * its key columns equalling the row's side of each key. With no key, it is
 * joined `ON TRUE`, and the query is expected to have one row.
 */
function queryJoinDef(
  name: string,
  source: SourceDef,
  pipeline: PipeSegment[],
  keys: JoinQueryKey[],
  rowRefs: RefSummary | undefined
): JoinFieldDef {
  const last = pipeline[pipeline.length - 1];
  const outputStruct = last?.outputStruct ?? ErrorFactory.structDef;
  const query: Query = {
    structRef: source,
    pipeline,
    givenUsage: computeQueryGivenUsage(pipeline),
  };
  const onExpression: Expr = keys.reduce<Expr | undefined>((on, k, i) => {
    const eq: Expr = {
      node: '=',
      kids: {
        left: {node: 'field', path: [name, keyColumn(i)]},
        right: k.row,
      },
    };
    return on === undefined ? eq : {node: 'and', kids: {left: on, right: eq}};
  }, undefined) ?? {node: 'true'};
  const refSummary = mergeRefSummaries(
    rowRefs,
    mkRefSummary({
      fieldUsage: keys.map((_k, i) => ({path: [name, keyColumn(i)]})),
    })
  );
  return {
    ...mkQuerySourceDef(outputStruct, query, `JoinQuery-${uuidv4()}`),
    as: name,
    join: 'one',
    matrixOperation: 'left',
    onExpression,
    refSummary,
    accessModifier: 'internal',
  };
}

/** A row of the hidden join `name` exists: one of its key columns is set. */
function matchedTest(name: string, keys: JoinQueryKey[]): Expr | undefined {
  if (keys.length === 0) {
    return undefined;
  }
  return {
    node: 'is-not-null',
    e: {node: 'field', path: [name, keyColumn(0)]},
  };
}

/**
 * The hidden join which computes every one-value query on one join of a
 * source, `orders -> { aggregate: ... }`: a `join_one` to a query on the
 * joined source, grouped by the join's key, with one column per query. The
 * value of each query is a column of this join, so the row it belongs to is
 * never fanned out to the joined rows.
 *
 * Every such query on the same join, in the same source, is a column of the
 * same hidden join, so that they cost one scan of the joined source. The
 * `where:` of each query is a filter on its own aggregate, not on the hidden
 * query. Its value on a row which matches nothing is computed when it is
 * translated (`emptyValue`).
 */
export class JoinQueryJoin implements HiddenJoin {
  private readonly values: AtomicFieldDef[] = [];
  private valueRefs: RefSummary | undefined;
  private readonly columns = new Map<object, string>();

  constructor(
    readonly name: string,
    readonly source: SourceDef,
    readonly keys: JoinQueryKey[],
    readonly rowRefs: RefSummary | undefined
  ) {}

  names(): string[] {
    return [this.name];
  }

  /**
   * The column which holds the value of one query, `owner`, added the first
   * time the query is translated. A query translated again (a field can be
   * translated more than once) reads the column it already has.
   */
  column(
    owner: object,
    make: () => {
      e: Expr;
      type: AtomicTypeDef;
      refSummary: RefSummary | undefined;
    }
  ): string {
    const already = this.columns.get(owner);
    if (already !== undefined) {
      return already;
    }
    const name = `__v${this.values.length}`;
    const {e, type, refSummary} = make();
    this.values.push({
      ...mkFieldDef(type, name),
      e,
      expressionType: 'aggregate',
      refSummary,
    } as AtomicFieldDef);
    this.valueRefs = mergeRefSummaries(this.valueRefs, refSummary);
    this.columns.set(owner, name);
    return name;
  }

  matchedTest(): Expr | undefined {
    return matchedTest(this.name, this.keys);
  }

  joinDefs(): JoinFieldDef[] {
    const keyFields: AtomicFieldDef[] = this.keys.map(
      (k, i) =>
        ({
          ...mkFieldDef(k.type, keyColumn(i)),
          e: k.joined,
          expressionType: 'scalar',
          refSummary: k.joinedRefs,
        }) as AtomicFieldDef
    );
    const queryFields = [...keyFields, ...this.values];
    const outputStruct: SourceDef = {
      type: 'query_result',
      name: 'query_result',
      dialect: this.source.dialect,
      connection: this.source.connection,
      fields: queryFields.map(f => mkFieldDef(TD.atomicDef(f), activeName(f))),
    };
    const segment: ReduceSegment = {
      type: 'reduce',
      queryFields,
      outputStruct,
      isRepeated: false,
      refSummary: mergeRefSummaries(
        ...this.keys.map(k => k.joinedRefs),
        this.valueRefs
      ),
    };
    return [
      queryJoinDef(
        this.name,
        this.source,
        expandPipeline(this.source, [segment]),
        this.keys,
        this.rowRefs
      ),
    ];
  }
}

/**
 * The hidden joins of one query on a join which is not a value the shared
 * hidden join can hold: a query with rows, which returns an array of
 * records, or a value which needs the query run as written (an ungrouped
 * aggregate, or an aggregate whose value on no rows is not known).
 *
 * `perKey` is one stage on the joined source, grouped by the join's key,
 * with the query, as written, nested in it as `__v`: a nest runs its query
 * once per row of the stage it is in, which is once per key, with every
 * stage's `order_by:`, `limit:`, `having:`, ungrouped aggregates and window
 * functions applied per key. It is joined on the key, and the query's value
 * is at `valuePath` in it.
 *
 * For a value, `empty`, the query run on no rows, is joined `ON TRUE`, and
 * gives the value, at `emptyPath`, for a row which matches nothing, as the
 * database computes the query on no rows. Rows have no `empty`: a row which
 * matches nothing has NULL. With no key there is no `empty` either: the
 * query, run once, is the value of every row.
 */
export class PipelineJoinQuery implements HiddenJoin {
  constructor(
    readonly name: string,
    readonly emptyName: string | undefined,
    readonly source: SourceDef,
    readonly keys: JoinQueryKey[],
    readonly rowRefs: RefSummary | undefined,
    readonly perKey: PipeSegment[],
    readonly empty: PipeSegment[] | undefined,
    readonly valuePath: string[],
    readonly emptyPath: string[]
  ) {}

  names(): string[] {
    return this.emptyName === undefined
      ? [this.name]
      : [this.name, this.emptyName];
  }

  /** The value: in the per-key join, or in the empty one. */
  value(): Expr {
    const keyed: Expr = {node: 'field', path: [this.name, ...this.valuePath]};
    const matched = matchedTest(this.name, this.keys);
    if (matched === undefined || this.emptyName === undefined) {
      return keyed;
    }
    return {
      node: 'case',
      kids: {
        caseWhen: [matched],
        caseThen: [keyed],
        caseElse: {node: 'field', path: [this.emptyName, ...this.emptyPath]},
      },
    };
  }

  reads(): RefSummary | undefined {
    const fieldUsage = [{path: [this.name, ...this.valuePath]}];
    if (this.keys.length > 0) {
      fieldUsage.push({path: [this.name, keyColumn(0)]});
    }
    if (this.emptyName !== undefined) {
      fieldUsage.push({path: [this.emptyName, ...this.emptyPath]});
    }
    return mkRefSummary({fieldUsage});
  }

  joinDefs(): JoinFieldDef[] {
    const ret = [
      queryJoinDef(
        this.name,
        this.source,
        this.perKey,
        this.keys,
        this.rowRefs
      ),
    ];
    if (this.emptyName !== undefined && this.empty !== undefined) {
      ret.push(
        queryJoinDef(this.emptyName, this.source, this.empty, [], undefined)
      );
    }
    return ret;
  }
}

/**
 * The stage a query on a join runs in, once per key: grouped by the join's
 * key, with the query nested in it as `__v`, rows or one record.
 */
export function perKeyStage(
  source: SourceDef,
  keys: JoinQueryKey[],
  pipeline: PipeSegment[],
  rows: boolean
): QuerySegment {
  const last = pipeline[pipeline.length - 1];
  const nestOutput = last?.outputStruct ?? ErrorFactory.structDef;
  const first = pipeline[0];
  const firstRefs =
    first && isQuerySegment(first) ? first.refSummary : undefined;
  const nest: TurtleDef = {
    type: 'turtle',
    name: '__v',
    pipeline,
    refSummary: firstRefs,
  };
  const nestField = (
    rows
      ? {
          ...nestOutput,
          elementTypeDef: {type: 'record_element'},
          name: '__v',
          type: 'array',
          join: 'many',
          as: undefined,
        }
      : {...nestOutput, name: '__v', type: 'record', join: 'one', as: undefined}
  ) as FieldDef;
  const keyFields: AtomicFieldDef[] = keys.map(
    (k, i) =>
      ({
        ...mkFieldDef(k.type, keyColumn(i)),
        e: k.joined,
        expressionType: 'scalar',
        refSummary: k.joinedRefs,
      }) as AtomicFieldDef
  );
  return {
    type: 'reduce',
    queryFields: [...keyFields, nest],
    outputStruct: {
      type: 'query_result',
      name: 'query_result',
      dialect: source.dialect,
      connection: source.connection,
      fields: [
        ...keyFields.map(f => mkFieldDef(TD.atomicDef(f), activeName(f))),
        nestField,
      ],
    },
    isRepeated: false,
    refSummary: mergeRefSummaries(...keys.map(k => k.joinedRefs), firstRefs),
  };
}
