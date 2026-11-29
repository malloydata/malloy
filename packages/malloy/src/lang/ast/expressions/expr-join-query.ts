/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {
  AtomicTypeDef,
  Expr,
  FieldDef,
  FieldUsage,
  FilterCondition,
  JoinFieldDef,
  ExpressionValueTypeDef,
  PipeSegment,
  QueryFieldDef,
  QuerySegment,
  RefSummary,
  SourceDef,
  StructDef,
} from '../../../model/malloy_types';
import {
  TD,
  activeName,
  exprHasE,
  exprHasKids,
  expressionIsAggregate,
  hasExpression,
  isAtomic,
  isJoined,
  isQuerySegment,
  isSourceDef,
  mkRefSummary,
} from '../../../model/malloy_types';
import {exprWalk} from '../../../model/utils';
import {
  hasCompositesAnywhere,
  mergeRefSummaries,
} from '../../composite-source-utils';
import {ErrorFactory} from '../error-factory';
import {DynamicSpace} from '../field-space/dynamic-space';
import {
  JoinQueryJoin,
  PipelineJoinQuery,
  expandPipeline,
  keyColumn,
  perKeyStage,
} from '../field-space/join-query-join';
import type {JoinQueryKey} from '../field-space/join-query-join';
import {streamedNests} from '../query-elements/streamed-nests';
import {JoinSpaceField} from '../field-space/join-space-field';
import {PassthroughSpace} from '../field-space/passthrough-space';
import {StaticSourceSpace} from '../field-space/static-space';
import {StructSpaceFieldBase} from '../field-space/struct-space-field-base';
import {ExpressionJoin} from '../source-properties/join';
import {Filter} from '../query-properties/filters';
import type {QOpDesc} from '../query-properties/qop-desc';
import {errorFor} from '../ast-utils';
import type {ExprValue} from '../types/expr-value';
import type {FieldName, FieldSpace} from '../types/field-space';
import type {LookupError} from '../types/lookup-result';
import {ExpressionDef} from '../types/expression-def';
import type {View} from '../view-elements/view';
import type {ExprIdReference} from './expr-id-reference';

/**
 * A query on a join of the row, `orders -> { aggregate: n is count() }`, or
 * `exists orders -> { where: ... }`. Like a query on an array, its result
 * is a value of the row: the query runs on the rows the join's `on:`
 * matches for this row, and the row is never fanned out to them.
 *
 * It is translated into an ordinary hidden join of the source
 * (`JoinQueryJoin`): a `join_one` to a query on the joined source, grouped
 * by the join's key, joined back on that key. The value is a column of that
 * join, or, for a row which matched nothing, what the query returns on no
 * rows (`emptyValue`). The compiler sees only a join and a column.
 */

/** A join the left side of `->` names: a `join_many` or `join_cross`. */
export interface JoinQueryTarget {
  joinDef: JoinFieldDef;
  entry: StructSpaceFieldBase;
}

/** The join a reference names, if it is a joined source, not an array. */
export function joinQueryTarget(entry: unknown): JoinQueryTarget | undefined {
  if (!(entry instanceof StructSpaceFieldBase)) {
    return undefined;
  }
  const def = entry.fieldDef();
  if (!isJoined(def) || !isSourceDef(def)) {
    return undefined;
  }
  return {joinDef: def, entry};
}

/**
 * The space a source's fields are declared in, which makes the source's
 * hidden joins: the source being defined, or the input of a query.
 */
function owningSpace(fs: FieldSpace): DynamicSpace | 'nest' | undefined {
  if (fs instanceof PassthroughSpace) {
    return owningSpace(fs.realFS);
  }
  if (fs.isQueryFieldSpace()) {
    // A nest's input is not the query's source, which is where the hidden
    // join has to be.
    if (fs.outputSpace().nestParent !== undefined) {
      return 'nest';
    }
    if (fs.isQueryOutputSpace()) {
      return owningSpace(fs.inputSpace());
    }
  }
  if (fs instanceof DynamicSpace) {
    return fs;
  }
  return undefined;
}

/** The joined source as a source of its own, without the join's properties. */
function joinedSource(joinDef: JoinFieldDef): SourceDef {
  const {
    join: _join,
    matrixOperation: _matrixOperation,
    onExpression: _onExpression,
    refSummary: _refSummary,
    accessModifier: _accessModifier,
    ...source
  } = joinDef;
  return source as SourceDef;
}

type Problem = {
  code: JoinQueryErrorCode;
  message: string;
  /** Already reported, where the join's own `on:` failed. */
  reported?: boolean;
};
type JoinQueryErrorCode =
  | 'join-query-not-supported'
  | 'join-query-join-type'
  | 'join-query-on'
  | 'join-query-shape'
  | 'join-query-no-rows';

/** The join a query on a join reads, and its key. */
interface QueriedJoin {
  space: DynamicSpace;
  joinName: string;
  source: SourceDef;
  keys: JoinQueryKey[];
  rowRefs: RefSummary | undefined;
}

/** Each space's joins' keys, worked out once per join. */
const keysOfJoins = new WeakMap<
  DynamicSpace,
  Map<string, JoinQueryKey[] | Problem>
>();

/**
 * What a query on a join needs from the join: the space which makes its
 * hidden joins, the joined source, and the key; or why it cannot have them.
 */
function queriedJoin(
  fs: FieldSpace,
  ref: ExprIdReference,
  target: JoinQueryTarget,
  exists: boolean
): QueriedJoin | Problem {
  const {joinDef, entry} = target;
  const joinName = activeName(joinDef);
  const label = exists ? '`exists`' : 'A query on a join';
  if (ErrorFactory.didCreate(joinDef)) {
    // The join's source failed, which is already reported.
    return {
      code: 'join-query-not-supported',
      message: `'${ref.refString}' is not a join which can be queried`,
      reported: true,
    };
  }
  if (joinDef.join === 'one') {
    return {
      code: 'join-query-join-type',
      message: `'${ref.refString}' is a join_one, which has at most one row; reference its fields directly`,
    };
  }
  if (exists && joinDef.join !== 'many') {
    return {
      code: 'join-query-join-type',
      message: `\`exists\` must be followed by a join_many; '${ref.refString}' is a join_${joinDef.join}`,
    };
  }
  if (ref.fieldReference.path.length !== 1) {
    return {
      code: 'join-query-not-supported',
      message: `${label} must name a join of this source, not '${ref.refString}'; define the query as a dimension of the source which has the join`,
    };
  }
  const space = owningSpace(fs);
  if (space === 'nest') {
    return {
      code: 'join-query-not-supported',
      message: `${label} cannot be written in a nest yet; define it as a dimension of the source`,
    };
  }
  if (space === undefined || space.entry(joinName) !== entry) {
    return {
      code: 'join-query-not-supported',
      message: `${label} can only be written in a source, or in a query on a source, which has the join '${joinName}'`,
    };
  }
  const source = joinedSource(joinDef);
  if (hasCompositesAnywhere(source)) {
    return {
      code: 'join-query-not-supported',
      message: `${label} cannot query '${joinName}', which is a composite source`,
    };
  }
  let spaceKeys = keysOfJoins.get(space);
  if (spaceKeys === undefined) {
    spaceKeys = new Map();
    keysOfJoins.set(space, spaceKeys);
  }
  let keys = spaceKeys.get(joinName);
  if (keys === undefined) {
    const on = onExpressionOf(fs, target);
    keys = on === undefined ? [] : joinKeys(on, joinName, source);
    spaceKeys.set(joinName, keys);
  }
  if (!Array.isArray(keys)) {
    return keys;
  }
  return {space, joinName, source, keys, rowRefs: rowRefs(keys)};
}

const notHere = (label: string): Problem => ({
  code: 'join-query-not-supported',
  message: `${label} cannot be written here; define it as a dimension of the source`,
});

/** The hidden join every one-value query on a join shares. */
function sharedJoin(q: QueriedJoin, label: string): JoinQueryJoin | Problem {
  const jq = q.space.hiddenJoin(
    q.joinName,
    freshName =>
      new JoinQueryJoin(
        freshName(`__${q.joinName}_query`),
        q.source,
        q.keys,
        q.rowRefs
      )
  );
  return jq ?? notHere(label);
}

/**
 * The join's `on:`. A join declared in the source being defined has its
 * `on:` translated only after the source's fields, so it is translated here.
 */
function onExpressionOf(
  fs: FieldSpace,
  target: JoinQueryTarget
): Expr | undefined {
  const {joinDef, entry} = target;
  if (entry instanceof JoinSpaceField && entry.join instanceof ExpressionJoin) {
    const on = entry.join.joinOn;
    return on === undefined ? undefined : on.getExpression(fs).value;
  }
  return joinDef.onExpression;
}

/**
 * The key of a join, from its `on:`: a conjunction of equalities, each with
 * one side reading only the joined source and the other only the row. The
 * joined side, rooted in the joined source, is a column of the hidden query;
 * the row side is what the hidden join compares it to.
 */
function joinKeys(
  on: Expr,
  joinName: string,
  source: SourceDef
): JoinQueryKey[] | Problem {
  const notEqualities: Problem = {
    code: 'join-query-on',
    message: `A query on '${joinName}' needs its \`on:\` to be equalities joined by \`and\`, each between a field of '${joinName}' and the row, such as \`${joinName}.user_id = id\``,
  };
  const keys: JoinQueryKey[] = [];
  for (const node of exprWalk(on)) {
    if (node.node === 'error') {
      return {...notEqualities, reported: true};
    }
  }
  const walk = (e: Expr): Problem | undefined => {
    if (e.node === 'and') {
      return walk(e.kids.left) ?? walk(e.kids.right);
    }
    if (e.node === '()') {
      return walk(e.e);
    }
    if (e.node !== '=') {
      return notEqualities;
    }
    const left = sideOf(e.kids.left, joinName);
    const right = sideOf(e.kids.right, joinName);
    let joinedSide: Expr;
    let rowSide: Expr;
    if (left === 'joined' && right === 'row') {
      joinedSide = e.kids.left;
      rowSide = e.kids.right;
    } else if (left === 'row' && right === 'joined') {
      joinedSide = e.kids.right;
      rowSide = e.kids.left;
    } else {
      return notEqualities;
    }
    const joined = rerootFields(joinedSide, p => p.slice(1));
    const type = keyType(joined, source);
    if (type === undefined) {
      return {
        code: 'join-query-on',
        message: `A query on '${joinName}' needs each equality of its \`on:\` to compare a field of '${joinName}', not an expression of its fields`,
      };
    }
    keys.push({
      joined,
      joinedRefs: refsOf(joined),
      row: rowSide,
      type,
    });
    return undefined;
  };
  return walk(on) ?? keys;
}

/** Which side of an equality an expression is on. */
function sideOf(e: Expr, joinName: string): 'joined' | 'row' | 'both' {
  let joined = false;
  let row = false;
  for (const node of exprWalk(e)) {
    if (node.node === 'field') {
      if (node.path[0] === joinName) {
        joined = true;
      } else {
        row = true;
      }
    } else if (node.node === 'outputField') {
      row = true;
    }
  }
  if (joined && row) return 'both';
  return joined ? 'joined' : 'row';
}

function rowRefs(keys: JoinQueryKey[]): RefSummary | undefined {
  return mergeRefSummaries(...keys.map(k => refsOf(k.row)));
}

function refsOf(e: Expr): RefSummary | undefined {
  const fieldUsage: FieldUsage = [];
  for (const node of exprWalk(e)) {
    if (node.node === 'field') {
      fieldUsage.push({path: node.path, ...(node.at && {at: node.at})});
    }
  }
  return mkRefSummary({fieldUsage});
}

/** The expression with every field reference's path changed by `f`. */
function rerootFields(e: Expr, f: (path: string[]) => string[]): Expr {
  if (e.node === 'field') {
    return {...e, path: f(e.path)};
  }
  const copy = {...e} as Expr & {kids?: Record<string, unknown>; e?: Expr};
  if (exprHasKids(e)) {
    const kids: Record<string, unknown> = {};
    for (const [name, kid] of Object.entries(e.kids)) {
      if (Array.isArray(kid)) {
        kids[name] = kid.map(k => rerootFields(k, f));
      } else if (kid !== null && kid !== undefined) {
        kids[name] = rerootFields(kid as Expr, f);
      }
    }
    copy.kids = kids;
  }
  if (exprHasE(e)) {
    copy.e = rerootFields(e.e, f);
  }
  return copy;
}

/** The field a path names in a struct, and the struct which holds it. */
function fieldAt(
  struct: StructDef,
  path: string[]
): {field: FieldDef; in: StructDef} | undefined {
  const [head, ...rest] = path;
  const field = struct.fields.find(f => activeName(f) === head);
  if (field === undefined) return undefined;
  if (rest.length === 0) return {field, in: struct};
  if ('fields' in field) {
    return fieldAt(field as StructDef, rest);
  }
  return undefined;
}

function keyType(e: Expr, source: SourceDef): AtomicTypeDef | undefined {
  if (e.node !== 'field') return undefined;
  const found = fieldAt(source, e.path);
  if (found === undefined || !isAtomic(found.field)) return undefined;
  return TD.atomicDef(found.field);
}

const zero: Expr = {node: 'numberLiteral', literal: '0'};
const nullValue: Expr = {node: 'null'};

/**
 * What an aggregate expression is on no rows, as a constant: each aggregate
 * in it replaced by its value on no rows. A count, and Malloy's `sum`, are
 * 0; any other aggregate is NULL, as SQL's are, except a count by another
 * name (`count_approx`). A measure of the joined source is replaced by
 * what its own expression is on no rows.
 */
export function emptyValue(e: Expr, struct: StructDef): Expr | string {
  switch (e.node) {
    case 'aggregate':
      return e.function === 'count' ||
        e.function === 'distinct' ||
        e.function === 'sum'
        ? zero
        : nullValue;
    case 'function_call':
      if (expressionIsAggregate(e.expressionType)) {
        return e.name.startsWith('count') ? zero : nullValue;
      }
      break;
    case 'filteredExpr':
      return emptyValue(e.kids.e, struct);
    case 'all':
    case 'exclude':
      return '`all()` and `exclude()`';
    case 'field': {
      const found = fieldAt(struct, e.path);
      if (
        found !== undefined &&
        hasExpression(found.field) &&
        expressionIsAggregate(found.field.expressionType)
      ) {
        const inStruct =
          e.path.length > 1
            ? (fieldAt(struct, e.path.slice(0, -1))?.field as StructDef)
            : struct;
        return emptyValue(found.field.e, inStruct ?? struct);
      }
      return `\`${e.path.join('.')}\`, which is not inside an aggregate`;
    }
    case 'parameter':
    case 'outputField':
    case 'source-reference':
      return 'a reference outside an aggregate';
  }
  // Anything else is an operator or a function of what it holds.
  let problem: string | undefined;
  const mapped = mapKids(e, kid => {
    const v = emptyValue(kid, struct);
    if (typeof v === 'string') {
      problem ??= v;
      return kid;
    }
    return v;
  });
  return problem ?? mapped;
}

function mapKids(e: Expr, f: (kid: Expr) => Expr): Expr {
  const copy = {...e} as Expr & {kids?: Record<string, unknown>; e?: Expr};
  if (exprHasKids(e)) {
    const kids: Record<string, unknown> = {};
    for (const [name, kid] of Object.entries(e.kids)) {
      if (Array.isArray(kid)) {
        kids[name] = kid.map(k => f(k));
      } else if (kid !== null && kid !== undefined) {
        kids[name] = f(kid as Expr);
      }
    }
    copy.kids = kids;
  }
  if (exprHasE(e)) {
    copy.e = f(e.e);
  }
  return copy;
}

/**
 * The elements' space for a query on a join: the joined source. A name
 * which is not one of its fields but is a field or parameter of the row is
 * reported as such.
 */
export class JoinedRowsSpace extends StaticSourceSpace {
  constructor(
    source: SourceDef,
    private readonly row: FieldSpace,
    private readonly joinName: string
  ) {
    super(source, 'public');
  }

  explainMissing(path: FieldName[]): LookupError | undefined {
    const [head] = path;
    if (head === undefined || this.entry(head.refString) !== undefined) {
      return undefined;
    }
    const outer = this.row.lookup([head]);
    if (outer.found === undefined) return undefined;
    const what =
      outer.found.refType === 'parameter'
        ? 'a parameter of the source'
        : 'a field of the row';
    return {
      error: {
        message: `'${head.refString}' is ${what}; the query after '${this.joinName} ->' sees only the fields of '${this.joinName}'`,
        code: 'field-not-found',
        at: head,
      },
      found: undefined,
    };
  }
}

/**
 * The value of `join -> { ... }`, `owner` being the expression which wrote
 * it. What it returns depends on the query's shape, as for an array: one
 * stage of `aggregate:` with one field is that value; any other query
 * returns its rows, as an array of records.
 *
 * A value is a column of the join's shared hidden join where its value on
 * no rows is known when it is translated; otherwise, and for rows, the
 * query gets hidden joins of its own (`PipelineJoinQuery`).
 */
export function joinQueryValue(
  owner: ExpressionDef,
  fs: FieldSpace,
  ref: ExprIdReference,
  target: JoinQueryTarget,
  view: View
): ExprValue {
  const label = 'A query on a join';
  const q = queriedJoin(fs, ref, target, false);
  if (!('space' in q)) {
    return problemExpr(owner, q);
  }
  const {pipeline, outputStruct} = view.pipelineComp(
    new JoinedRowsSpace(q.source, fs, q.joinName)
  );
  const shape = queryShape(pipeline, outputStruct.fields.length, q.source);
  if (shape === 'record') {
    return owner.loggedErrorExpr(
      'join-query-shape',
      'A query on a join with only `aggregate:` must have one field'
    );
  }
  const [segment] = pipeline;
  const [result] = outputStruct.fields;
  if (shape === 'value' && isQuerySegment(segment) && result !== undefined) {
    if (!isAtomic(result)) {
      return owner.loggedErrorExpr(
        'join-query-shape',
        'A query on a join must compute one value'
      );
    }
    if (
      (segment.filterList ?? []).some(f =>
        expressionIsAggregate(f.expressionType)
      )
    ) {
      return owner.loggedErrorExpr(
        'join-query-shape',
        'A query on a join which computes one value cannot have a `having:`'
      );
    }
    const fieldExpr = valueExpr(segment.queryFields[0]);
    const empty =
      fieldExpr === undefined ? undefined : emptyValue(fieldExpr, q.source);
    if (fieldExpr !== undefined && typeof empty === 'object') {
      const jq = sharedJoin(q, label);
      if (!(jq instanceof JoinQueryJoin)) {
        return problemExpr(owner, jq);
      }
      return sharedValue(owner, jq, segment, fieldExpr, empty, result);
    }
    // The query as written, run per key, with the database computing its
    // value on no rows.
    return pipelineValue(owner, fs, q, pipeline, {
      rows: false,
      resultName: result.name,
      dataType: TD.atomicDef(result),
      label,
    });
  }
  const dialect = fs.dialectObj();
  if (dialect !== undefined && !dialect.supportsNesting) {
    return owner.loggedErrorExpr(
      'join-query-not-supported',
      `The ${dialect.name} dialect cannot return the rows of a query on a join, since it has no arrays of records; a query of one stage of \`aggregate:\` with one field returns one value`
    );
  }
  // Rows are an array of records, as an array's are, even from a last stage
  // of only aggregates, which a nest makes one record: rows of that stage's
  // own, selected after it, are an array.
  const rowsPipeline = lastHasDimensions(pipeline, q.source)
    ? pipeline
    : [...pipeline, selectAll(pipeline[pipeline.length - 1])];
  return pipelineValue(owner, fs, q, rowsPipeline, {
    rows: true,
    dataType: {
      type: 'array',
      elementTypeDef: {type: 'record_element'},
      fields: outputStruct.fields,
    },
    label,
  });
}

/** A one-value query, as a column of the join's shared hidden join. */
function sharedValue(
  owner: ExpressionDef,
  jq: JoinQueryJoin,
  segment: QuerySegment,
  fieldExpr: Expr,
  empty: Expr,
  result: FieldDef
): ExprValue {
  const type = TD.atomicDef(result);
  const column = jq.column(owner, () => ({
    e: filtered(fieldExpr, segment.filterList),
    type,
    refSummary: segment.refSummary,
  }));
  const valueRef: Expr = {node: 'field', path: [jq.name, column]};
  const matched = jq.matchedTest();
  const value: Expr =
    matched === undefined
      ? valueRef
      : {
          node: 'case',
          kids: {caseWhen: [matched], caseThen: [valueRef], caseElse: empty},
        };
  return {
    ...type,
    value,
    expressionType: 'scalar',
    evalSpace: 'input',
    refSummary: readsOf(jq, column),
  };
}

/**
 * A query with hidden joins of its own (`PipelineJoinQuery`): the query,
 * nested in a stage grouped by the join's key, and, for a value, the query
 * on no rows, which a row which matches nothing gets.
 */
function pipelineValue(
  owner: ExpressionDef,
  fs: FieldSpace,
  q: QueriedJoin,
  pipeline: PipeSegment[],
  how: {
    rows: boolean;
    resultName?: string;
    dataType: ExpressionValueTypeDef;
    label: string;
  }
): ExprValue {
  const dialect = fs.dialectObj();
  if (dialect !== undefined && !dialect.supportsNesting) {
    return owner.loggedErrorExpr(
      'join-query-not-supported',
      `The ${dialect.name} dialect cannot run this query on a join, which needs a nest`
    );
  }
  const streamed = streamedNests(
    q.source.dialect,
    owner.inExperiment('streamed_nests', true)
  );
  const perKey = expandPipeline(
    q.source,
    [perKeyStage(q.source, q.keys, pipeline, how.rows)],
    streamed
  );
  const valuePath =
    how.rows || how.resultName === undefined
      ? ['__v']
      : ['__v', how.resultName];
  // A row which matches nothing gets the query run on no rows: a value's
  // one row, or the rows nested in one stage with no key, which are an
  // empty array.
  let empty: PipeSegment[] | undefined;
  if (q.keys.length > 0) {
    empty = how.rows
      ? expandPipeline(
          q.source,
          withNoRows([perKeyStage(q.source, [], pipeline, true)]),
          streamed
        )
      : expandPipeline(q.source, withNoRows(pipeline), streamed);
  }
  const pj = q.space.hiddenJoin(
    owner,
    freshName =>
      new PipelineJoinQuery(
        freshName(`__${q.joinName}_query`),
        empty === undefined ? undefined : freshName(`__${q.joinName}_empty`),
        q.source,
        q.keys,
        q.rowRefs,
        perKey,
        empty,
        valuePath,
        how.rows || how.resultName === undefined ? ['__v'] : [how.resultName]
      )
  );
  if (pj === undefined) {
    return problemExpr(owner, notHere(how.label));
  }
  return {
    ...how.dataType,
    value: pj.value(),
    expressionType: 'scalar',
    evalSpace: 'input',
    refSummary: pj.reads(),
  } as ExprValue;
}

/** A stage after `stage` which selects every field of its output. */
function selectAll(stage: PipeSegment): QuerySegment {
  const fields = stage.outputStruct?.fields ?? [];
  return {
    type: 'project',
    queryFields: fields.map(f => ({
      type: 'fieldref' as const,
      path: [activeName(f)],
    })),
    outputStruct: stage.outputStruct ?? ErrorFactory.structDef,
    isRepeated: true,
    refSummary: mkRefSummary({
      fieldUsage: fields.map(f => ({path: [activeName(f)]})),
    }),
  };
}

/**
 * Whether the last stage has a field which is not an aggregate. A field a
 * later stage names is a column of the stage before, so a dimension.
 */
function lastHasDimensions(
  pipeline: PipeSegment[],
  source: SourceDef
): boolean {
  const last = pipeline[pipeline.length - 1];
  if (last === undefined || !isQuerySegment(last)) {
    return true;
  }
  if (last.type === 'project') {
    return true;
  }
  return last.queryFields.some(f => {
    if (f.type === 'fieldref') {
      if (pipeline.length > 1) return true;
      const found = fieldAt(source, f.path);
      return !(
        found !== undefined &&
        'expressionType' in found.field &&
        expressionIsAggregate(found.field.expressionType)
      );
    }
    return f.type !== 'turtle' && !expressionIsAggregate(f.expressionType);
  });
}

/** The pipeline with its first stage reading no rows. */
function withNoRows(pipeline: PipeSegment[]): PipeSegment[] {
  const [first, ...rest] = pipeline;
  if (first === undefined || !isQuerySegment(first)) {
    return pipeline;
  }
  const none: FilterCondition = {
    node: 'filterCondition',
    e: {node: 'false'},
    code: 'false',
    expressionType: 'scalar',
  };
  return [{...first, filterList: [...(first.filterList ?? []), none]}, ...rest];
}

/** The expression of a query's one field. */
function valueExpr(field: QueryFieldDef | undefined): Expr | undefined {
  if (field === undefined) return undefined;
  if (field.type === 'fieldref') {
    return {node: 'field', path: field.path, ...(field.at && {at: field.at})};
  }
  return hasExpression(field) ? field.e : undefined;
}

/**
 * The value of `exists join -> { where: ... }`: true when one of the rows
 * the join matches passes the filters. It is a count of those rows, in the
 * same hidden join as the join's other one-value queries, and never NULL.
 */
export function existsValue(
  owner: ExpressionDef,
  fs: FieldSpace,
  ref: ExprIdReference,
  target: JoinQueryTarget,
  props: QOpDesc
): ExprValue {
  const q = queriedJoin(fs, ref, target, true);
  if (!('space' in q)) {
    return problemExpr(owner, q);
  }
  const jq = sharedJoin(q, '`exists`');
  if (!(jq instanceof JoinQueryJoin)) {
    return problemExpr(owner, jq);
  }
  const space = new JoinedRowsSpace(jq.source, fs, q.joinName);
  const filters: FilterCondition[] = [];
  for (const prop of props.list) {
    if (!(prop instanceof Filter) || prop.havingClause) {
      return owner.loggedErrorExpr(
        'join-query-shape',
        `The query after \`exists ${ref.refString} ->\` can only have \`where:\``
      );
    }
    filters.push(...prop.getFilterList(space));
  }
  const refSummary = mergeRefSummaries(...filters.map(f => f.refSummary));
  const column = jq.column(owner, () => ({
    e: filtered({node: 'aggregate', function: 'count', e: {node: ''}}, filters),
    type: {type: 'number', numberType: 'integer'},
    refSummary: mergeRefSummaries(
      refSummary,
      mkRefSummary({fieldUsage: [{path: [], uniqueKeyRequirement: true}]})
    ),
  }));
  const value: Expr = {
    node: '>',
    kids: {
      left: {
        node: 'coalesce',
        kids: {left: {node: 'field', path: [jq.name, column]}, right: zero},
      },
      right: zero,
    },
  };
  return {
    type: 'boolean',
    value,
    expressionType: 'scalar',
    evalSpace: 'input',
    refSummary: readsOf(jq, column),
  };
}

function problemExpr(owner: ExpressionDef, problem: Problem): ExprValue {
  return problem.reported
    ? errorFor(problem.message)
    : owner.loggedErrorExpr(problem.code, problem.message);
}

function readsOf(jq: JoinQueryJoin, column: string): RefSummary | undefined {
  const fieldUsage: FieldUsage = [{path: [jq.name, column]}];
  if (jq.keys.length > 0) {
    fieldUsage.push({path: [jq.name, keyColumn(0)]});
  }
  return mkRefSummary({fieldUsage});
}

function filtered(e: Expr, filterList: FilterCondition[] | undefined): Expr {
  if (filterList === undefined || filterList.length === 0) {
    return e;
  }
  return {node: 'filteredExpr', kids: {e, filterList}};
}

/**
 * What a query on a join returns: one value (one stage of `aggregate:`
 * with one field); a record, which is refused (one stage of `aggregate:`
 * with several fields); or rows.
 */
function queryShape(
  pipeline: PipeSegment[],
  resultCount: number,
  source: SourceDef
): 'value' | 'record' | 'rows' {
  const [segment, ...moreSegments] = pipeline;
  if (
    segment === undefined ||
    moreSegments.length > 0 ||
    !isQuerySegment(segment) ||
    segment.type !== 'reduce'
  ) {
    return 'rows';
  }
  const onlyAggregates = segment.queryFields.every(f => {
    if (f.type === 'fieldref') {
      // A measure of the joined source
      const found = fieldAt(source, f.path);
      return (
        found !== undefined &&
        !isJoined(found.field) &&
        'expressionType' in found.field &&
        expressionIsAggregate(found.field.expressionType)
      );
    }
    return f.type !== 'turtle' && expressionIsAggregate(f.expressionType);
  });
  if (!onlyAggregates) {
    return 'rows';
  }
  return resultCount === 1 ? 'value' : 'record';
}

/** `exists join -> { where: ... }` */
export class ExprExists extends ExpressionDef {
  elementType = 'exists';

  constructor(
    readonly join: ExprIdReference,
    readonly props: QOpDesc
  ) {
    super({join, props});
  }

  protected computeExpression(fs: FieldSpace): ExprValue {
    const lookup = this.join.fieldReference.getField(fs);
    if (lookup.found === undefined) {
      return this.join.getExpression(fs);
    }
    const target = lookup.isOutputField
      ? undefined
      : joinQueryTarget(lookup.found);
    if (target === undefined) {
      return this.loggedErrorExpr(
        'join-query-join-type',
        `\`exists\` must be followed by a join_many; '${this.join.refString}' is not a join`
      );
    }
    return existsValue(this, fs, this.join, target, this.props);
  }
}
