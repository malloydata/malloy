/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type * as Malloy from '@malloydata/malloy-interfaces';
import type {EventStream} from '../runtime_types';

// clang-format off

/**
 * A Record<string, V> used as a string-keyed map in serializable IR types.
 * Direct bracket access (record[key]) is UNSAFE because Object.prototype
 * property names like 'constructor', 'toString', 'valueOf' return inherited
 * functions instead of undefined. Use safeRecordGet() to read entries.
 */
export type SafeRecord<V> = Record<string, V>;

const hasOwn = Object.prototype.hasOwnProperty;

/** Safely read from a SafeRecord. Returns undefined for non-own properties. */
export function safeRecordGet<V>(
  record: SafeRecord<V>,
  key: string
): V | undefined {
  return hasOwn.call(record, key) ? record[key] : undefined;
}

/** Create an empty null-prototype SafeRecord (immune to prototype pollution). */
export function mkSafeRecord<V>(): SafeRecord<V> {
  return Object.create(null) as SafeRecord<V>;
}

/**
 * Field computations are compiled into an expression tree of "Expr"
 * type nodes. Each node is one of these three interfaces. The
 * final type "Expr" is a union type of all known nodes, so
 * that you can use "if (expr.node === 'nodeType')" instead of
 * having to write discriminator functions for every node type.
 */
export interface ExprLeaf {
  node: string;
  typeDef?: AtomicTypeDef;
  sql?: string;
}
export interface ExprE extends ExprLeaf {
  e: Expr;
}
export interface ExprOptionalE extends ExprLeaf {
  e?: Expr;
}

export interface ExprWithKids extends ExprLeaf {
  kids: Record<string, Expr | Expr[]>;
}
export type AnyExpr = ExprE | ExprOptionalE | ExprWithKids | ExprLeaf;

export function exprHasKids(e: AnyExpr): e is ExprWithKids {
  return 'kids' in e;
}
export function exprHasE(e: AnyExpr): e is ExprE {
  return 'e' in e;
}
export function exprIsLeaf(e: AnyExpr) {
  return !(exprHasKids(e) || exprHasE(e));
}

export type Expr =
  | BinaryExpr
  | UnaryExpr
  | FunctionCallNode
  | OutputFieldNode
  | FilterCondition
  | FilteredExpr
  | AggregateExpr
  | EmptyExpr
  | UngroupNode
  | FunctionParameterNode
  | SpreadExpr
  | AggregateOrderByNode
  | AggregateLimitNode
  | FieldnameNode
  | SourceReferenceNode
  | ParameterNode
  | GivenRefNode
  | NowNode
  | MeasureTimeExpr
  | TimeExtractExpr
  | TimeDeltaExpr
  | TimeTruncExpr
  | DateLiteralNode
  | TimestampLiteralNode
  | TimestamptzLiteralNode
  | TypecastExpr
  | RegexMatchExpr
  | RegexLiteralNode
  | FilterMatchExpr
  | FilterLiteralExpr
  | StringLiteralNode
  | NumberLiteralNode
  | BooleanLiteralNode
  | RecordLiteralNode
  | ArrayLiteralNode
  | FunctionOrderBy
  | GenericSQLExpr
  | NullNode
  | CaseExpr
  | InCompareExpr
  | InGivenExpr
  | CompositeFieldExpr
  | ArrayQueryExpr
  | ErrorNode;

export type BinaryOperator =
  | '+'
  | '-'
  | '*'
  | '%'
  | '/'
  | 'and'
  | 'or'
  | '='
  | '!='
  | '>'
  | '<'
  | '>='
  | '<='
  | 'coalesce'
  | 'like'
  | '!like';
export interface BinaryExpr extends ExprWithKids {
  node: BinaryOperator;
  kids: {left: Expr; right: Expr};
}

/**
 * `'()'` is written as parentheses around what it holds. The translator makes
 * none, and one found in IR is honored: see "Grouping comes from the tree" in
 * the CONTEXT.md beside this file.
 */
export type UnaryOperator = '()' | 'not' | 'unary-' | 'is-null' | 'is-not-null';
export interface UnaryExpr extends ExprE {
  node: UnaryOperator;
  e: Expr;
}

export interface FunctionCallNode extends ExprWithKids {
  node: 'function_call';
  name: string;
  overload: FunctionOverloadDef;
  expressionType: ExpressionType;
  kids: {args: Expr[]; orderBy?: FunctionOrderBy[]};
  limit?: number;
  // List of non-dotted output field references
  partitionBy?: string[];
  structPath?: string[];
}

export interface OutputFieldNode extends ExprLeaf {
  node: 'outputField';
  name: string;
}

export interface FilterCondition extends ExprE {
  node: 'filterCondition';
  code: string;
  expressionType: ExpressionType;
  refSummary?: RefSummary;
  // Attached to filters which come from a view rather than direct in the query
  // allows the renderer to know which filters should NOT be included in drill queries
  filterView?: string;
  stableFilter?: Malloy.Filter;
  isSourceFilter?: boolean;
  ungroupings?: AggregateUngrouping[];
}

export interface FilteredExpr extends ExprWithKids {
  node: 'filteredExpr';
  kids: {e: Expr; filterList: FilterCondition[]};
}

export type AggregateFunctionType =
  'sum' | 'avg' | 'count' | 'distinct' | 'max' | 'min';

export interface AggregateExpr extends ExprE {
  node: 'aggregate';
  function: AggregateFunctionType;
  structPath?: string[];
  at?: DocumentLocation;
}
export function isAsymmetricExpr(f: Expr): f is AggregateExpr {
  return (
    f.node === 'aggregate' &&
    ['sum', 'avg', 'count', 'distinct'].includes(f.function)
  );
}

export interface EmptyExpr extends ExprLeaf {
  node: '';
}

export interface UngroupNode extends ExprE {
  node: 'all' | 'exclude';
  fields?: string[];
}

export interface FunctionParameterNode extends ExprLeaf {
  node: 'function_parameter';
  name: string;
}

export interface AggregateOrderByNode extends ExprLeaf {
  node: 'aggregate_order_by';
  prefix?: string;
  suffix?: string;
}

export interface AggregateLimitNode extends ExprLeaf {
  node: 'aggregate_limit';
}

export interface SpreadExpr extends ExprE {
  node: 'spread';
  prefix: string | undefined;
  suffix: string | undefined;
}

export interface FieldnameNode extends ExprLeaf {
  node: 'field';
  path: string[];
  at?: DocumentLocation;
}

export interface SourceReferenceNode extends ExprLeaf {
  node: 'source-reference';
  path?: string[];
}

export interface ParameterNode extends ExprLeaf {
  node: 'parameter';
  path: string[];
  at?: DocumentLocation;
}

export interface GivenRefNode extends ExprLeaf {
  node: 'given';
  id: GivenID;
  refName: string;
  at?: DocumentLocation;
}

export interface NowNode extends ExprLeaf {
  node: 'now';
  typeDef: {type: 'timestamp'};
}

export interface HasTimeValue {
  typeDef: TemporalTypeDef;
}
export type TimeExpr = Expr & HasTimeValue;

/**
 * Return true if this node can be turned into a temporal node by simply
 * appending a time type to the typedef. The type systsem makes this hard
 * because while it is theoretically possible to pass an array typed Expr,
 * the reality is that type checking will stop this from ever happening.
 *
 * The list here is the list of Expr types which have a fixed typeDef,
 * which are not of time type.
 *
 * If !canMakeTemporal then mkTemporal is going to return something
 * which will probably error at SQL generation time, so don't do that.
 */
function canMakeTemporal(
  e: Expr
): e is Exclude<Expr, ArrayLiteralNode | RecordLiteralNode> {
  return e.node !== 'arrayLiteral' && e.node !== 'recordLiteral';
}
/**
 * Labels e with its own time type; it does not convert. A node which
 * already has a typeDef keeps it, and one without gets whatever type is
 * passed, so passing any type but e's own makes the IR lie about e.
 */
export function mkTemporal(
  e: Expr,
  timeType: TemporalTypeDef | TemporalFieldType
): TimeExpr {
  if (!('typeDef' in e)) {
    const ttd: TemporalTypeDef =
      typeof timeType === 'string' ? {type: timeType} : timeType;
    if (canMakeTemporal(e)) {
      return {...e, typeDef: {...ttd}};
    }
  }
  return e as TimeExpr;
}

export interface MeasureTimeExpr extends ExprWithKids {
  node: 'timeDiff';
  units: TimestampUnit;
  kids: {left: TimeExpr; right: TimeExpr};
}

export interface TimeDeltaExpr extends ExprWithKids {
  node: 'delta';
  kids: {base: TimeExpr; delta: Expr};
  op: '+' | '-';
  units: TimestampUnit;
}

export interface TimeTruncExpr extends ExprE {
  node: 'trunc';
  e: TimeExpr;
  units: TimestampUnit;
}

export interface TimeExtractExpr extends ExprE {
  node: 'extract';
  e: TimeExpr;
  units: ExtractUnit;
}

export interface MalloyTypecastExpr extends ExprE {
  node: 'cast';
  safe: boolean;
  e: Expr;
  dstType: AtomicTypeDef;
  srcType?: BasicAtomicTypeDef;
}

interface RawTypeCastExpr extends ExprE {
  node: 'cast';
  safe: boolean;
  e: Expr;
  dstSQLType: string;
  srcType?: BasicAtomicTypeDef;
}
export type TypecastExpr = MalloyTypecastExpr | RawTypeCastExpr;
export function isRawCast(te: TypecastExpr): te is RawTypeCastExpr {
  return 'dstSQLType' in te;
}

export interface RegexMatchExpr extends ExprWithKids {
  node: 'regexpMatch';
  kids: {expr: Expr; regex: Expr};
}

export type FilterExprType =
  'string' | 'number' | 'boolean' | 'date' | 'timestamp' | 'timestamptz';
export function isFilterExprType(s: string): s is FilterExprType {
  return [
    'string',
    'number',
    'boolean',
    'date',
    'timestamp',
    'timestamptz',
  ].includes(s);
}

export interface FilterMatchExpr extends ExprWithKids {
  node: 'filterMatch';
  dataType: FilterExprType;
  kids: {filterExpr: Expr; expr: Expr};
}

export interface FilterLiteralExpr extends ExprLeaf {
  node: 'filterLiteral';
  filterSrc: string;
}

export interface DateLiteralNode extends ExprLeaf {
  node: 'dateLiteral';
  literal: string;
  typeDef: DateTypeDef;
}

export interface TimestampLiteralNode extends ExprLeaf {
  node: 'timestampLiteral';
  literal: string;
  typeDef: TimestampTypeDef;
  timezone?: string; // Used for SQL generation (CONVERT_TZ, etc.)
}

export interface TimestamptzLiteralNode extends ExprLeaf {
  node: 'timestamptzLiteral';
  literal: string;
  typeDef: TimestamptzTypeDef;
  timezone: string; // Always required for timestamptz
}

export type TimeLiteralExpr =
  DateLiteralNode | TimestampLiteralNode | TimestamptzLiteralNode;

export function isTimeLiteral(e: Expr): e is TimeLiteralExpr {
  return (
    e.node === 'dateLiteral' ||
    e.node === 'timestampLiteral' ||
    e.node === 'timestamptzLiteral'
  );
}

export interface StringLiteralNode extends ExprLeaf {
  node: 'stringLiteral';
  literal: string;
}

export interface RegexLiteralNode extends ExprLeaf {
  node: 'regexpLiteral';
  literal: string;
}

export interface NumberLiteralNode extends ExprLeaf {
  node: 'numberLiteral';
  literal: string;
}

export interface BooleanLiteralNode extends ExprLeaf {
  node: 'true' | 'false';
}

export interface RecordLiteralNode extends ExprWithKids {
  node: 'recordLiteral';
  kids: SafeRecord<Expr>;
  typeDef: RecordTypeDef;
}

export interface ArrayLiteralNode extends ExprWithKids {
  node: 'arrayLiteral';
  kids: {values: Expr[]};
  typeDef: ArrayTypeDef;
}

export interface ErrorNode extends ExprLeaf {
  node: 'error';
  message?: string;
}

export interface GenericSQLExpr extends ExprWithKids {
  node: 'genericSQLExpr';
  kids: {args: Expr[]};
  src: string[];
}

export interface NullNode extends ExprLeaf {
  node: 'null';
}

export interface CaseExpr extends ExprWithKids {
  node: 'case';
  kids: {
    caseValue?: Expr;
    caseWhen: Expr[];
    caseThen: Expr[];
    caseElse?: Expr;
  };
}

export interface CompositeFieldExpr extends ExprLeaf {
  node: 'compositeField';
}

/**
 * A query run on the elements of an array of the current row, whose result
 * is a value of that row: one value, `items -> { aggregate: price.sum() }`
 * (`arrayQueryReturnsValue`), or otherwise its rows, as an array of
 * records. `kids.array` is the array, and `pipeline` runs with its elements
 * as the source, the way a later stage of a nest runs on the stage before
 * it. Experimental (`##! experimental.array_queries`).
 */
export interface ArrayQueryExpr extends ExprWithKids {
  node: 'arrayQuery';
  kids: {array: Expr};
  pipeline: PipeSegment[];
}

/**
 * Whether a query on an array (`ArrayQueryExpr`) returns one value of the
 * row, rather than an array of records: one stage of `aggregate:` alone,
 * with one field, which returns exactly one row with one column.
 */
export function arrayQueryReturnsValue(pipeline: PipeSegment[]): boolean {
  const [segment, ...moreSegments] = pipeline;
  return (
    moreSegments.length === 0 &&
    segment?.type === 'reduce' &&
    segment.outputStruct.fields.length === 1 &&
    arrayQueryOnlyAggregates(segment)
  );
}

/** Whether a stage of a query on an array has only `aggregate:` fields. */
export function arrayQueryOnlyAggregates(segment: QuerySegment): boolean {
  return segment.queryFields.every(
    f =>
      f.type !== 'fieldref' &&
      f.type !== 'turtle' &&
      expressionIsAggregate(f.expressionType)
  );
}

/**
 * Why a query on an array which returns one value cannot be computed with
 * a dialect's array functions (`ArrayQuerySupport.value` 'lambdas'), which
 * take one aggregate, filtered or not; undefined if it can be. What an
 * expression in it reads is checked only when the SQL is written.
 */
export function arrayValueNotOneAggregate(
  segment: QuerySegment
): string | undefined {
  const [field] = segment.queryFields;
  if (
    field !== undefined &&
    field.type !== 'fieldref' &&
    hasExpression(field)
  ) {
    const e = field.e.node === 'filteredExpr' ? field.e.kids.e : field.e;
    if (e.node !== 'aggregate') {
      return `\`${field.name}\` is not one aggregate`;
    }
  }
  return undefined;
}

export interface InCompareExpr extends ExprWithKids {
  node: 'in';
  not: boolean;
  kids: {e: Expr; oneOf: Expr[]};
}

/**
 * Test against a runtime-bound array given: `expr in $ARRAY_GIVEN`.
 *
 * Uses ExprE (one child `e`, the LHS). The given reference is embedded
 * as a top-level field rather than a kid so the auto-visitor in
 * `compileExpr` doesn't descend into it; resolution and per-element
 * SQL emission happen in the `case 'inGiven':` handler.
 */
export interface InGivenExpr extends ExprE {
  node: 'inGiven';
  not: boolean;
  givenRef: GivenRefNode;
}

export type ExpressionType =
  | 'scalar'
  | 'aggregate'
  | 'scalar_analytic'
  | 'aggregate_analytic'
  | 'ungrouped_aggregate';

export interface Expression {
  e?: Expr;
  refSummary?: RefSummary;
  expressionType?: ExpressionType;
  code?: string;
  drillExpression?: Malloy.Expression;
}

export type ConstantExpr = Expr;

interface ParameterInfo {
  name: string;
  value: ConstantExpr | null;
}

interface FilterExpressionParamTypeDef {
  type: 'filter expression';
  filterType: FilterExprType;
}

export type ParameterType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'date'
  | 'timestamp'
  | 'timestamptz'
  | 'filter expression'
  | 'error';

export function isParameterType(t: string): t is ParameterType {
  return [
    'string',
    'number',
    'boolean',
    'date',
    'timestamp',
    'timestamptz',
    'filter expression',
    'error',
  ].includes(t);
}

export type ParameterTypeDef =
  | StringTypeDef
  | NumberTypeDef
  | BooleanTypeDef
  | TemporalTypeDef
  | FilterExpressionParamTypeDef
  | ErrorTypeDef;

export type Parameter = ParameterTypeDef & ParameterInfo;
export type Argument = Parameter;

/**
 * Type of a given declaration. The grammar's `malloyType` already excludes
 * `json` and `sql native`, so any value of this union is a legal given type.
 *
 * The fully-narrowed recursive form (a fresh union over a smaller atomic
 * base) lands with the IR work; the shape here is the conservative
 * "not yet narrowed" version.
 */
export type GivenTypeDef = AtomicTypeDef | FilterExpressionParamTypeDef;

export interface Given extends HasLocation, HasAnnotations {
  /** The name as written at the declaration site. Used by diagnostics
   *  that need a readable surface name out of an opaque GivenID. */
  name: string;
  type: GivenTypeDef;
  /** Non-optional so the no-default case is explicit at every read site. */
  default: ConstantExpr | undefined;
  /** Pre-rendered source text of the default expression, captured at
   *  declaration time so hover (`DocumentGivenReference`) can show it
   *  without re-rendering an Expr back to source. Absent when there's
   *  no default. */
  defaultText?: string;
  /** Transitive closure of givens this declaration references — only
   *  reachable through the default's expression chain (a Given has no
   *  other given-referencing surface). Precomputed at declaration time.
   *  For `A is $B + 1` where `B is $C`: A's `givenUsage` is `[B, C]`.
   *  The satisfiability check expands each Query.givenUsage entry
   *  through this closure and verifies each id is in-namespace or has
   *  its own default. Empty/undefined when the default is a closed
   *  literal. */
  givenUsage?: GivenUsage;
  /** Marked with the `inline` modifier — the default is eager-evaluated
   *  to a literal at bind time and substituted as that literal in SQL.
   *  Translator validates the default is eager-evaluable; bind-time
   *  evaluator (`model/inline_expr.ts`) performs the reduction. */
  inline?: boolean;
}

export interface GivenEntry {
  type: 'given';
  name: string;
  id: GivenID;
}

export function paramHasValue(p: Parameter): boolean {
  return p.value !== null;
}

export interface DocumentRange {
  start: DocumentPosition;
  end: DocumentPosition;
}

export interface DocumentPosition {
  line: number;
  character: number;
}

export interface ImportLocation {
  importURL: string;
  location: DocumentLocation;
}

export interface DocumentLocation {
  url: string;
  range: DocumentRange;
}

/**
 * Used by the IDE to get information about what a reference refers to. Was once the
 * entire definition, which created very large model files where the definition
 * of an object would be repeated N+1 times, where N is the number of references.
 *
 * The IDE currently only uses these three fields, so as a stop-gap measure we
 * create a LightweightDefinition with just these three fields.
 *
 * I believe there are future plans for the IDE to need more information about
 * the references, and in that case, this should include something like an
 * index or pointer to the full definition elsewhere in the model.
 */
export interface LightweightDefinition extends HasLocation, HasAnnotations {
  type: string;
}

interface DocumentReferenceBase {
  text: string;
  location: DocumentLocation;
  definition: LightweightDefinition;
}

export interface DocumentExploreReference extends DocumentReferenceBase {
  type: 'exploreReference';
}

export interface DocumentJoinReference extends DocumentReferenceBase {
  type: 'joinReference';
}

export interface DocumentSQLBlockReference extends DocumentReferenceBase {
  type: 'sqlBlockReference';
}

export interface DocumentQueryReference extends DocumentReferenceBase {
  type: 'queryReference';
}

export interface DocumentFieldReference extends DocumentReferenceBase {
  type: 'fieldReference';
}

/**
 * Definition info attached to a `DocumentGivenReference`. Extends the
 * base with `defaultText` — the pre-rendered source of the given's
 * default expression, if one was declared.
 */
export interface GivenLightweightDefinition extends LightweightDefinition {
  defaultText?: string;
}

export interface DocumentGivenReference extends DocumentReferenceBase {
  type: 'givenReference';
  definition: GivenLightweightDefinition;
}

export type DocumentReference =
  | DocumentExploreReference
  | DocumentQueryReference
  | DocumentSQLBlockReference
  | DocumentFieldReference
  | DocumentJoinReference
  | DocumentGivenReference;

/** put location into the parse tree. */
export interface HasLocation {
  location?: DocumentLocation;
}

export interface HasAnnotations {
  annotations?: AnnotationsDef;
}

/** All names have their source names and how they will appear in the symbol table that owns them */
export interface AliasedName {
  name: string;
  as?: string;
}

/**
 * The name an `AliasedName` goes by in its current context: its `as` binding
 * if it has one, otherwise its intrinsic `name`. This is the only correct way
 * to ask "what is this called here" — see the `name`/`as` invariant in
 * model/CONTEXT.md.
 */
export function activeName(an: AliasedName): string {
  return an.as ?? an.name;
}

/** all named objects have a type an a name (optionally aliased) */
export interface NamedObject extends AliasedName, HasLocation {
  type: string;
}

// result metadata for a field
export interface ResultMetadataDef {
  sourceField: string;
  sourceExpression?: string;
  sourceClasses: string[];
  filterList?: FilterCondition[];
  fieldKind: 'measure' | 'dimension' | 'struct';
  referenceId?: string;
  drillExpression?: Malloy.Expression | undefined;
  drillable?: boolean;
}

export interface Ordered {
  orderBy?: OrderBy[];
  defaultOrderBy?: boolean;
}
// struct specific metadta
export interface ResultStructMetadataDef extends ResultMetadataDef, Ordered {
  limit?: number;
}

export interface ResultMetadata {
  resultMetadata?: ResultMetadataDef;
}

export interface ResultStructMetadata {
  resultMetadata?: ResultStructMetadataDef;
}

export function expressionIsScalar(e: ExpressionType | undefined): boolean {
  return e === undefined || e === 'scalar';
}

export function expressionIsAggregate(e: ExpressionType | undefined): boolean {
  return e === 'aggregate' || e === 'ungrouped_aggregate';
}

export function expressionIsUngroupedAggregate(
  e: ExpressionType | undefined
): boolean {
  return e === 'ungrouped_aggregate';
}

export function expressionInvolvesAggregate(
  e: ExpressionType | undefined
): boolean {
  return (
    e === 'aggregate' ||
    e === 'ungrouped_aggregate' ||
    e === 'aggregate_analytic'
  );
}

export function expressionIsCalculation(
  e: ExpressionType | undefined
): boolean {
  return (
    e === 'aggregate' ||
    e === 'scalar_analytic' ||
    e === 'aggregate_analytic' ||
    e === 'ungrouped_aggregate'
  );
}

export function expressionIsAnalytic(e: ExpressionType | undefined): boolean {
  return e === 'aggregate_analytic' || e === 'scalar_analytic';
}

function expressionTypeLevel(e: ExpressionType): number {
  return {
    scalar: 0,
    aggregate: 1,
    ungrouped_aggregate: 2,
    scalar_analytic: 2,
    aggregate_analytic: 3,
  }[e];
}

export function isExpressionTypeLEQ(
  e1: ExpressionType,
  e2: ExpressionType
): boolean {
  return e1 === e2 || expressionTypeLevel(e1) < expressionTypeLevel(e2);
}

// TODO rename this to be like `combineExpressionTypes`
export function maxExpressionType(
  e1: ExpressionType,
  e2: ExpressionType
): ExpressionType {
  // TODO handle the case where e1 is analytic and e2 is ungrouped_aggregate
  let ret: ExpressionType = 'scalar';
  if (e1 === 'aggregate' || e2 === 'aggregate') {
    ret = 'aggregate';
  }
  if (e1 === 'ungrouped_aggregate' || e2 === 'ungrouped_aggregate') {
    ret = 'ungrouped_aggregate';
  }
  if (e1 === 'scalar_analytic' || e2 === 'scalar_analytic') {
    ret = 'scalar_analytic';
  }
  if (e1 === 'aggregate_analytic' || e2 === 'aggregate_analytic') {
    ret = 'aggregate_analytic';
  }
  if (e1 === 'scalar_analytic' && e2 === 'aggregate') {
    ret = 'aggregate_analytic';
  } else if (e1 === 'aggregate' && e2 === 'scalar_analytic') {
    ret = 'aggregate_analytic';
  }
  return ret;
}

export function maxOfExpressionTypes(types: ExpressionType[]): ExpressionType {
  return types.reduce(maxExpressionType, 'scalar');
}

/**  Grants access to the expression properties of a FieldDef */
export interface HasExpression {
  e: Expr;
}
export function hasExpression<T extends FieldDef>(
  f: T
): f is T & Expression & HasExpression {
  return 'e' in f && f.e !== undefined;
}

export type TemporalFieldType = 'date' | 'timestamp' | 'timestamptz';
export function isTemporalType(s: string): s is TemporalFieldType {
  return s === 'date' || s === 'timestamp' || s === 'timestamptz';
}
export type BasicAtomicType =
  | 'string'
  | 'number'
  | TemporalFieldType
  | 'boolean'
  | 'json'
  | 'sql native'
  | 'error';
export function isBasicAtomicType(s: string): s is BasicAtomicType {
  return [
    'string',
    'number',
    'date',
    'timestamp',
    'timestamptz',
    'boolean',
    'json',
    'sql native',
    'error',
  ].includes(s);
}
export type AtomicFieldType = BasicAtomicType | 'record' | 'array';
export function isAtomicFieldType(s: string): s is AtomicFieldType {
  return isBasicAtomicType(s) || s === 'record' || s === 'array';
}
export function canOrderBy(s: string) {
  return [
    'string',
    'number',
    'date',
    'boolean',
    'date',
    'timestamp',
    'timestamptz',
  ].includes(s);
}

/**
 * Fields which contain scalar data all inherit from this. The field
 * value could be an expression, and this is one of the objects
 * which might have an annotation.
 */

export interface FieldBase
  extends NamedObject, Expression, ResultMetadata, HasAnnotations {
  accessModifier?: NonDefaultAccessModifierLabel | undefined;
  requiresGroupBy?: RequiredGroupBy[];
  ungroupings?: AggregateUngrouping[];
  drillExpression?: Malloy.Expression | undefined;
}

// this field definition represents something in the database.
export function fieldIsIntrinsic(f: FieldDef): f is AtomicFieldDef {
  return isAtomicFieldType(f.type) && !hasExpression(f);
}

export interface StringTypeDef {
  type: 'string';
  bucketFilter?: string;
  bucketOther?: string;
}
export type StringFieldDef = StringTypeDef & AtomicFieldDef;

export interface NumberTypeDef {
  type: 'number';
  numberType?: 'integer' | 'float' | 'bigint';
}
export type NumberFieldDef = NumberTypeDef & AtomicFieldDef;

export interface BooleanTypeDef {
  type: 'boolean';
}
export type BooleanFieldDef = BooleanTypeDef & AtomicFieldDef;

export interface JSONTypeDef {
  type: 'json';
}
export type JSONFieldDef = JSONTypeDef & AtomicFieldDef;

export interface NativeUnsupportedTypeDef {
  type: 'sql native';
  rawType?: string;
}
export type NativeUnsupportedFieldDef = NativeUnsupportedTypeDef &
  AtomicFieldDef;

export interface BasicArrayTypeDef {
  type: 'array';
  elementTypeDef: Exclude<AtomicTypeDef, RecordTypeDef>;
}
export interface BasicArrayDef
  extends BasicArrayTypeDef, StructDefBase, JoinBase, FieldBase {
  type: 'array';
  join: 'many';
}

/**
 * Create a clean FieldDef from a TypeDef descendent
 * @param atd Usually a TypeDesc
 * @param name
 * @returns Field with `name` and no type meta data
 */
export function mkFieldDef(atd: AtomicTypeDef, name: string): AtomicFieldDef {
  if (isBasicArray(atd)) {
    return mkArrayDef(atd.elementTypeDef, name);
  }
  if (isRepeatedRecord(atd)) {
    const {type, fields, elementTypeDef} = atd;
    return {type, fields, elementTypeDef, join: 'many', name};
  }
  if (atd.type === 'record') {
    const {type, fields} = atd;
    return {type, fields, join: 'one', name};
  }
  const ret = {name, type: atd.type};
  switch (atd.type) {
    case 'sql native':
      return {...ret, rawType: atd.rawType};
    case 'number': {
      const numberType = atd.numberType;
      return numberType ? {...ret, numberType} : ret;
    }
    case 'date': {
      const timeframe = atd.timeframe;
      return timeframe ? {name, type: 'date', timeframe} : ret;
    }
    case 'timestamp': {
      const ret: TimestampFieldDef = {name, type: 'timestamp'};
      if (atd.timeframe) ret.timeframe = atd.timeframe;
      return ret;
    }
    case 'timestamptz': {
      const ret: TimestamptzFieldDef = {name, type: 'timestamptz'};
      if (atd.timeframe) ret.timeframe = atd.timeframe;
      return ret;
    }
  }
  return ret;
}

export function mkArrayDef(ofType: AtomicTypeDef, name: string): ArrayDef {
  if (ofType.type === 'record') {
    return {
      type: 'array',
      join: 'many',
      name,
      elementTypeDef: {type: 'record_element'},
      fields: ofType.fields,
    };
  }
  const valueEnt = mkFieldDef(ofType, 'value');
  return {
    type: 'array',
    join: 'many',
    name,
    elementTypeDef: ofType,
    fields: [
      valueEnt,
      {...valueEnt, name: 'each', e: {node: 'field', path: ['value']}},
    ],
  };
}

export function mkArrayTypeDef(
  ofType: AtomicTypeDef
): BasicArrayTypeDef | RepeatedRecordTypeDef {
  if (ofType.type === 'record') {
    return {
      type: 'array',
      elementTypeDef: {type: 'record_element'},
      fields: ofType.fields,
    };
  }
  return {type: 'array', elementTypeDef: ofType};
}

export interface RecordTypeDef {
  type: 'record';
  fields: FieldDef[];
}
export interface RecordDef
  extends RecordTypeDef, StructDefBase, JoinBase, FieldBase {
  type: 'record';
  join: 'one';
  queryTimezone?: string;
}

// While repeated records are mostly treated like arrays of records,
// for historical reasons in the IR, a field which is a repeated record
// and a field which is record both have the record schema in "fields"
//
// This is signified by the datatype of a array of records being
//  {elementType: record_element, fields: [schema]}
//     instead of
//  {elementType: record{record schema}}
//
// This made it easier to re-factor structdef, however this might make
// actual record types more difficult, so this might get re-visited
// when record types are finalized.

export interface RecordElementTypeDef {
  type: 'record_element';
}

export interface RepeatedRecordTypeDef {
  type: 'array';
  elementTypeDef: RecordElementTypeDef;
  fields: FieldDef[];
}
export interface RepeatedRecordDef
  extends RepeatedRecordTypeDef, StructDefBase, JoinBase, FieldBase {
  type: 'array';
  join: 'many';
  queryTimezone?: string;
}
export type ArrayTypeDef = BasicArrayTypeDef | RepeatedRecordTypeDef;
export type ArrayDef = BasicArrayDef | RepeatedRecordDef;

export function isRepeatedRecordFunctionParam(
  paramT: FunctionParameterTypeDef
): paramT is RepeatedRecordFunctionParameterTypeDef {
  return (
    paramT.type === 'array' && paramT.elementTypeDef.type === 'record_element'
  );
}

export function isRepeatedRecord(
  fd: FieldDef | QueryFieldDef | StructDef | AtomicTypeDef
): fd is RepeatedRecordTypeDef {
  return fd.type === 'array' && fd.elementTypeDef.type === 'record_element';
}

export function isRecordOrRepeatedRecord(
  fd: FieldDef | StructDef
): fd is RecordDef | RepeatedRecordDef {
  return (
    fd.type === 'record' ||
    (fd.type === 'array' &&
      'elementTypeDef' in fd &&
      fd.elementTypeDef.type === 'record_element')
  );
}

export function isBasicArray(
  td: AtomicTypeDef | FieldDef | QueryFieldDef | StructDef
): td is BasicArrayTypeDef {
  return td.type === 'array' && td.elementTypeDef.type !== 'record_element';
}

export interface ErrorTypeDef {
  type: 'error';
}
export type ErrorFieldDef = ErrorTypeDef & AtomicFieldDef;

export type JoinType = 'one' | 'many' | 'cross';
export type JoinRelationship =
  'one_to_one' | 'one_to_many' | 'many_to_one' | 'many_to_many';

export type MatrixOperation = 'left' | 'right' | 'full' | 'inner';

export function isMatrixOperation(x: string): x is MatrixOperation {
  return ['left', 'right', 'full', 'inner'].includes(x);
}

export type JoinElementType =
  | 'composite'
  | 'table'
  | 'sql_select'
  | 'query_source'
  | 'virtual'
  | 'array'
  | 'record';

export interface JoinBase {
  type: JoinElementType;
  join: JoinType;
  matrixOperation?: MatrixOperation;
  onExpression?: Expr;
  refSummary?: RefSummary;
  accessModifier?: NonDefaultAccessModifierLabel | undefined;
}

export type Joinable =
  | CompositeSourceDef
  | TableSourceDef
  | SQLSourceDef
  | QuerySourceDef
  | VirtualSourceDef
  | RepeatedRecordDef
  | RecordDef
  | ArrayDef;
export type JoinFieldDef = Joinable & JoinBase;

export function isJoinable(sd: StructDef): sd is Joinable {
  return [
    'composite',
    'table',
    'sql_select',
    'query_source',
    'virtual',
    'array',
    'record',
  ].includes(sd.type);
}

export function isJoined(sd: TypedDef): sd is JoinFieldDef {
  return 'join' in sd;
}

export function isJoinedSource(sd: StructDef): sd is SourceDef & JoinBase {
  return isSourceDef(sd) && isJoined(sd);
}

export type DateUnit = 'day' | 'week' | 'month' | 'quarter' | 'year';
export function isDateUnit(str: string): str is DateUnit {
  return ['day', 'week', 'month', 'quarter', 'year'].includes(str);
}
export type TimestampUnit = DateUnit | 'hour' | 'minute' | 'second';
export function isTimestampUnit(s: string): s is TimestampUnit {
  return isDateUnit(s) || ['hour', 'minute', 'second'].includes(s);
}
export type ExtractUnit = TimestampUnit | 'day_of_week' | 'day_of_year';
export function isExtractUnit(s: string): s is ExtractUnit {
  return isTimestampUnit(s) || s === 'day_of_week' || s === 'day_of_year';
}
/** Value types distinguished by their usage in generated SQL, particularly with respect to filters. */
export enum ValueType {
  Date = 'date',
  Timestamp = 'timestamp',
  Number = 'number',
  String = 'string',
}

export type TimeValueType = ValueType.Date | ValueType.Timestamp;

export interface DateTypeDef {
  type: 'date';
  timeframe?: DateUnit;
}
export type DateFieldDef = DateTypeDef & AtomicFieldDef;

export interface TimestampTypeDef {
  type: 'timestamp';
  timeframe?: TimestampUnit;
}
export type TimestampFieldDef = TimestampTypeDef & AtomicFieldDef;

export interface TimestamptzTypeDef {
  type: 'timestamptz';
  timeframe?: TimestampUnit;
}
export type TimestamptzFieldDef = TimestamptzTypeDef & AtomicFieldDef;

// Union type for both timestamp types
export type ATimestampTypeDef = TimestampTypeDef | TimestamptzTypeDef;
export type ATimestampFieldDef = TimestampFieldDef | TimestamptzFieldDef;

/** parameter to order a query */
export interface OrderBy {
  field: string | number;
  dir?: 'asc' | 'desc';
}

export interface FunctionOrderByExpression extends ExprE {
  node: 'functionOrderBy';
  dir?: 'asc' | 'desc';
}

export interface FunctionOrderByDefaultExpression extends ExprLeaf {
  node: 'functionDefaultOrderBy';
  dir: 'asc' | 'desc';
}

export type FunctionOrderBy =
  FunctionOrderByExpression | FunctionOrderByDefaultExpression;

/** reference to a data source */
// TODO this should be renamed to `SourceRef`
export type StructRef = string | SourceDef;
export function refIsStructDef(ref: StructRef): ref is SourceDef {
  return typeof ref !== 'string';
}

export type InvokedStructRef = {
  structRef: StructRef;
  sourceArguments?: SafeRecord<Argument>;
};

export interface Filtered {
  filterList?: FilterCondition[];
}

/**
 * First element in a pipeline might be a reference to a turtle
 */
export interface TurtleSegment extends Filtered {
  name: string;
}
export interface Pipeline extends HasAnnotations, HasLocation {
  pipeline: PipeSegment[];
}
export interface Query extends Pipeline, Filtered {
  type?: 'query';
  name?: string;
  structRef: StructRef;
  sourceArguments?: SafeRecord<Argument>;
  compositeResolvedSourceDef?: SourceDef;
  // Dedup'd union of every segment's `expandedGivenUsage` (and nested turtle
  // stages'). Populated when the Query is finalized; consumers that need the
  // per-query given set (PreparedQuery.givens, satisfiability check) read it
  // here instead of re-walking segments. The encapsulation point that lets
  // outer walkers see givens hidden inside `QuerySourceDef.query` etc. — see
  // `givenUsageOfSource` in composite-source-utils.ts.
  givenUsage?: GivenUsage;
}

export type NamedQueryDef = Query & NamedObject;

export type PipeSegment = QuerySegment | IndexSegment | RawSegment;

export function segmentHasErrors(segment: PipeSegment): boolean {
  if (
    segment.type === 'reduce' ||
    segment.type === 'project' ||
    segment.type === 'partial'
  ) {
    if (segment.extendSource) {
      if (segment.extendSource.some(f => f.type === 'error')) {
        return true;
      }
    }
    if (segment.queryFields.some(f => f.type === 'error')) {
      return true;
    }
  }
  return false;
}

export function structHasErrors(struct: StructDef): boolean {
  return struct.fields.some(f => f.type === 'error');
}

export interface ReduceSegment extends QuerySegment {
  type: 'reduce';
}
export function isReduceSegment(pe: PipeSegment): pe is ReduceSegment {
  return pe.type === 'reduce';
}

export interface PartialSegment extends QuerySegment {
  type: 'partial';
}
export function isPartialSegment(pe: PipeSegment): pe is PartialSegment {
  return pe.type === 'partial';
}

export interface ProjectSegment extends QuerySegment {
  type: 'project';
}
export function isProjectSegment(pe: PipeSegment): pe is ProjectSegment {
  return pe.type === 'project';
}

export function isQuerySegment(pe: PipeSegment): pe is QuerySegment {
  return isProjectSegment(pe) || isReduceSegment(pe);
}

export type Sampling = SamplingRows | SamplingEnable | SamplingPercent;

interface SamplingRows {
  rows: number;
}

export function isSamplingRows(s: Sampling): s is SamplingRows {
  return (s as SamplingRows).rows !== undefined;
}

interface SamplingPercent {
  percent: number;
}

export function isSamplingPercent(s: Sampling): s is SamplingPercent {
  return (s as SamplingPercent).percent !== undefined;
}

interface SamplingEnable {
  enable: boolean;
}

export function isSamplingEnable(s: Sampling): s is SamplingEnable {
  return (s as SamplingEnable).enable !== undefined;
}

export interface RawSegment extends Filtered {
  type: 'raw';
  fields: never[];
  referencedAt?: DocumentLocation;
  outputStruct: SourceDef;
}
export function isRawSegment(pe: PipeSegment): pe is RawSegment {
  return (pe as RawSegment).type === 'raw';
}

export type IndexFieldDef = RefToField;
export type SegmentFieldDef = IndexFieldDef | QueryFieldDef;

/**
 * The compiler needs to know a number of things computed for a query.
 * We've modified the fieldUsage code from composite sources to collect
 * the information needed by the compiler and a query is processed
 * as a final step to append this information.
 *
 *   0) An ordered list list of active joins
 *   1) Each field that is referenced, even indirectly
 *   2) Each join path ending in a count
 *   3) Each join path ending in an assymmetric aggregate
 *   4) Each join path ending in an analytic funtion
 */

export interface ActiveJoin {
  path: string[];
  /**
   * The segment's filters keep no row in which this join is unmatched, so
   * it may be written as an INNER join, and no row reaching an aggregate
   * is one where it is unmatched.
   */
  inner?: true;
}

export interface SegmentUsageSummary {
  activeJoins?: ActiveJoin[];
  expandedFieldUsage?: FieldUsage;
  expandedGivenUsage?: GivenUsage;
  expandedUngroupings?: AggregateUngrouping[];
}

export interface IndexSegment extends Filtered, SegmentUsageSummary {
  type: 'index';
  indexFields: IndexFieldDef[];
  limit?: number;
  weightMeasure?: string; // only allow the name of the field to use for weights
  sample?: Sampling;
  alwaysJoins?: string[];
  refSummary?: RefSummary;
  referencedAt?: DocumentLocation;
  outputStruct: SourceDef;
}
export function isIndexSegment(pe: PipeSegment): pe is IndexSegment {
  return (pe as IndexSegment).type === 'index';
}

export interface FieldUsageEntry {
  path: string[];
  at?: DocumentLocation;
  /**
   * An asymmetric aggregate (`count`, `sum`, `avg`, or an aggregate function
   * which is not symmetric) is computed at this path, so the source there
   * needs a key.
   */
  uniqueKeyRequirement?: boolean;
  analyticFunctionUse?: boolean;
  /**
   * A weak reference, made from inside an array query (`items -> { ... }`):
   * the last `inPlaceDepth` names of `path` are the array and the fields of
   * its elements, which the array query reads as a column of the row. The
   * joins on the path above the array activate as for any reference; the
   * array, and anything below it, does not, so the reference does not fan
   * the row out.
   */
  inPlaceDepth?: number;
}

/** Plural alias — most "field usage" data is a collection of entries. */
export type FieldUsage = FieldUsageEntry[];

export function bareFieldUsage(fu: FieldUsageEntry): boolean {
  return (
    fu.uniqueKeyRequirement === undefined &&
    fu.analyticFunctionUse === undefined
  );
}

/**
 * What a `givenRef` IR node references, accumulated while walking IR.
 * `id` is the global GivenID; `at` carries the reference site for diagnostics.
 */
export interface GivenUsageEntry {
  id: GivenID;
  at?: DocumentLocation;
}

/** Plural alias — most "given usage" data is a collection of entries. */
export type GivenUsage = GivenUsageEntry[];

/**
 * `refSummary` is the IR-level reference-tracking field — what fields and
 * givens does this IR fragment reference. `fieldUsage` carries source-rooted
 * field paths (paths-rooted-in-source invariant unchanged); `givenUsage`
 * carries GivenIDs reachable from this fragment, populated by the same
 * walker that populates `fieldUsage`.
 *
 * Read sites use `fieldUsageFrom` / `givenUsageFrom` accessors so callers
 * don't have to handle the optional-`refSummary` case.
 */
export interface RefSummary {
  fieldUsage: FieldUsage;
  givenUsage?: GivenUsage;
}

export function fieldUsageFrom(rs: RefSummary | undefined): FieldUsage {
  return rs?.fieldUsage ?? [];
}

export function givenUsageFrom(rs: RefSummary | undefined): GivenUsage {
  return rs?.givenUsage ?? [];
}

/**
 * Construct a `RefSummary` from optionally-supplied component arrays. Returns
 * undefined when no component is supplied (matching the IR convention that an
 * absent `refSummary` means "I never set this"). An explicitly-empty array
 * is preserved (e.g. `{fieldUsage: []}` mirrors the pre-rename "I checked,
 * found nothing" state distinct from "I never set the field").
 *
 * Object-arg shape is the forward-compatible seam for `givenUsage` and any
 * future RefSummary slots — they get added as additional optional keys on
 * the destructured param without touching call sites that don't supply them.
 */
export function mkRefSummary({
  fieldUsage,
  givenUsage,
}: {
  fieldUsage?: FieldUsage;
  givenUsage?: GivenUsage;
}): RefSummary | undefined {
  if (fieldUsage === undefined && givenUsage === undefined) return undefined;
  return {
    fieldUsage: fieldUsage ?? [],
    ...(givenUsage && {givenUsage}),
  };
}

/**
 * Apply `fn` to each `FieldUsageEntry` in a `RefSummary`, preserving all other
 * RefSummary fields. Returns undefined when `rs` is undefined. The site that
 * needs to rewrite usage paths (e.g. rename, location-rebrand) goes through
 * here so future RefSummary fields like `givenUsage` are carried along
 * untouched without each call site having to know about them.
 */
export function mapFieldUsage(
  rs: RefSummary | undefined,
  fn: (u: FieldUsageEntry) => FieldUsageEntry
): RefSummary | undefined {
  return rs && {...rs, fieldUsage: rs.fieldUsage.map(fn)};
}

export interface QuerySegment extends Filtered, Ordered, SegmentUsageSummary {
  type: 'reduce' | 'project' | 'partial';
  queryFields: QueryFieldDef[];
  extendSource?: FieldDef[];
  limit?: number;
  queryTimezone?: string;
  alwaysJoins?: string[];
  refSummary?: RefSummary;
  referencedAt?: DocumentLocation;
  outputStruct: SourceDef;
  isRepeated: boolean;
}

export type NonDefaultAccessModifierLabel = 'private' | 'internal';
export type AccessModifierLabel = NonDefaultAccessModifierLabel | 'public';

export interface TurtleDef extends NamedObject, Pipeline {
  type: 'turtle';
  accessModifier?: NonDefaultAccessModifierLabel | undefined;
  refSummary?: RefSummary;
  requiredGroupBys?: string[][];
}

export interface TurtleDefPlusFilters extends TurtleDef, Filtered {}

interface StructDefBase extends HasLocation, NamedObject, HasAnnotations {
  type: string;
  fields: FieldDef[];
  /** Marker for error placeholder structs created by ErrorFactory */
  errorFactory?: boolean;
}

export interface PartitionCompositeDesc {
  partitionField: string;
  partitions: {id: string; fields: string[]}[];
  compositeFields: string[];
}

interface SourceDefBase extends StructDefBase, Filtered, ResultStructMetadata {
  arguments?: SafeRecord<Argument>;
  parameters?: SafeRecord<Parameter>;
  queryTimezone?: string;
  connection: string;
  primaryKey?: PrimaryKeyRef;
  dialect: string;
  partitionComposite?: PartitionCompositeDesc;
  /**
   * Identity of this source's own definition (`name@modelURL`). Set for every
   * source when it is defined. The persistence machinery reads this (gated by
   * `isPersistableSourceDef`).
   */
  sourceID?: SourceID;
  /**
   * Set only when this source was created as an unmodified reference to another
   * source (`source: a is b`, or a plain join) — then it holds the `sourceID`
   * of the *immediately* referenced source. Absent when the source defines its
   * own shape (table/sql/query, or a modified/extended source). So
   * `referenceID !== undefined` means "created as a reference", and the value
   * resolves through `ModelDef.sourceRegistry` to the referenced source and its
   * namespace name (see `sourceNamespaceReference`).
   */
  referenceID?: SourceID;
  /**
   * The `sourceID` of the source this one was made from by `extend` (or a
   * refinement), when that source had one. Set for every kind of source, so
   * an extension of a `table()` source points at its base too. An
   * unmodified rename (`source: b is a`) carries its target's `extends`
   * unchanged. Persistence follows it only for persistable sources; for the
   * whole chain, renames included, see `ancestors`.
   */
  extends?: SourceID;
  /**
   * Every named source this one was derived from, nearest first: the source
   * it extends or renames, then that source's own ancestors. Set in the
   * translator when the source is made, so it is complete without the
   * source registry, and it survives import. `source: b is a extend {…}`
   * and `source: b is a` both give `b` the ancestors `[a, …a's ancestors]`.
   */
  ancestors?: SourceID[];
}
/** which field is the primary key in this struct */
export type PrimaryKeyRef = string;

export interface TableSourceDef extends SourceDefBase {
  type: 'table';
  tablePath: string;
}

export interface CompositeSourceDef extends SourceDefBase {
  type: 'composite';
  // TODO make composite sources support StructRefs
  sources: SourceDef[];
}

// the name: of a virtual source def is the key to the virtualMap
export interface VirtualSourceDef extends SourceDefBase {
  type: 'virtual';
}

/*
 * Malloy has a kind of "strings" which is a list of segments. Each segment
 * is either a string, or a query, which is meant to be replaced
 * by the text of the query when the query is compiled to SQL.
 */
export interface SQLStringSegment {
  sql: string;
}
export type SQLPhraseSegment = Query | PersistableSourceDef | SQLStringSegment;
export function isSegmentSQL(f: SQLPhraseSegment): f is SQLStringSegment {
  return 'sql' in f;
}
export function isSegmentSource(
  f: SQLPhraseSegment
): f is PersistableSourceDef {
  return 'type' in f && (f.type === 'sql_select' || f.type === 'query_source');
}

/** Format: "name@modelUrl" - uniquely identifies a defined source */
export type SourceID = string;

/** Created with `mkGivenID`. */
export type GivenID = string;

/** Hash of (connectionDigest, sql) - uniquely identifies a built artifact */
export type BuildID = string;

/**
 * Identifies the model a definition came from. Either a real model URL or a
 * synthetic `"internal <uuid>"` for URL-less models. The space makes the
 * synthetic form an illegal URL, so it can never collide with a real model
 * URL. Created with `mkModelID`.
 */
export type ModelID = string;

/**
 * Reference to a source in modelDef.contents by name.
 * Used in sourceRegistry to avoid duplicating SourceDefs that are in the namespace.
 */
export interface SourceRegistryReference {
  type: 'source_registry_reference';
  name: string;
}

/**
 * Inner entry type: either a reference to contents or an actual PersistableSourceDef.
 * - SourceRegistryReference: source is in namespace (contents), look it up by name
 * - PersistableSourceDef: source is not in namespace (hidden dependency), stored directly
 */
export type SourceRegistryEntry =
  SourceRegistryReference | PersistableSourceDef;

/**
 * Value in the sourceRegistry, wrapping the entry with persistence info.
 * persist is lazily computed: undefined = not checked, true/false = checked
 */
export interface SourceRegistryValue {
  entry: SourceRegistryEntry;
  persist?: boolean;
}

export function isSourceRegistryReference(
  entry: SourceRegistryEntry
): entry is SourceRegistryReference {
  return entry.type === 'source_registry_reference';
}

export interface PersistableSourceProperties {
  persistent?: boolean;
}

export interface SQLSourceDef
  extends SourceDefBase, PersistableSourceProperties {
  type: 'sql_select';
  selectStr: string;
  selectSegments?: SQLPhraseSegment[];
}

/**
 * A SELECT whose output schema the translator needs, with any Malloy
 * embedded in it already compiled to SQL. A connection answers it with
 * `fetchSchemaForSQLStruct`.
 */
export interface SQLSchemaRequest {
  connection: string;
  selectStr: string;
}

/** @deprecated Use `SQLSchemaRequest`. */
export type SQLSourceRequest = SQLSchemaRequest;

export interface QuerySourceDef
  extends SourceDefBase, PersistableSourceProperties {
  type: 'query_source';
  query: Query;
}

export interface QueryResultDef extends SourceDefBase {
  type: 'query_result';
}

// Describes the schema which flows between pipe elements
export interface NestSourceDef extends SourceDefBase {
  type: 'nest_source';
  pipeSQL: string;
}

// Used by PostGres to un-JSonify at the end of a query
export interface FinalizeSourceDef extends SourceDefBase {
  type: 'finalize';
}

// The gesture {...sourceStruct moreProperties}  happens everywhere, now that
// structs aren't all identical, we need a way to make one from any of the
// exisitng structs

export function sourceBase(sd: SourceDefBase): SourceDefBase {
  return {...sd};
}

export function isSourceDef(sd: NamedModelObject | FieldDef): sd is SourceDef {
  return (
    sd.type === 'table' ||
    sd.type === 'sql_select' ||
    sd.type === 'query_source' ||
    sd.type === 'query_result' ||
    sd.type === 'finalize' ||
    sd.type === 'nest_source' ||
    sd.type === 'virtual' ||
    sd.type === 'composite'
  );
}

/**
 * Union of all source definition types.
 *
 * When building a *persisted/derived* source in the compiler, use the factory
 * methods in source_def_utils.ts rather than object spread:
 * - mkSQLSourceDef(base, ...) - create SQLSourceDef from base
 * - mkQuerySourceDef(base, ...) - create QuerySourceDef from base
 *
 * These factories explicitly copy only safe fields, dropping the identity
 * fields (sourceID/referenceID/extends/persistent) so they are not propagated
 * onto a freshly built source. In the translator, by contrast, object spread is
 * used deliberately to *carry* sourceID/referenceID through an unmodified
 * reference; DefineSource then sets them, and DynamicSpace clears referenceID
 * on the modification path.
 */
export type SourceDef =
  | TableSourceDef
  | SQLSourceDef
  | QuerySourceDef
  | QueryResultDef
  | FinalizeSourceDef
  | NestSourceDef
  | VirtualSourceDef
  | CompositeSourceDef;

/** Sources that can be persisted (materialized to tables) */
export type PersistableSourceDef = SQLSourceDef | QuerySourceDef;

export function isPersistableSourceDef(
  sd: SourceDef
): sd is PersistableSourceDef {
  return sd.type === 'sql_select' || sd.type === 'query_source';
}

/** Is this the "FROM" table of a query tree */
export function isBaseTable(def: StructDef): def is SourceDef {
  if (isJoinedSource(def)) {
    return false;
  }
  if (isSourceDef(def)) {
    return true;
  }
  return false;
}

export type StructDef = SourceDef | RecordDef | ArrayDef;

export type SourceComponentInfo =
  | {type: 'table'; tableName: string; componentID?: string; sourceID?: string}
  | {
      type: 'sql';
      selectStatement: string;
      componentID?: string;
      sourceID?: string;
    };

export type TurtleType = 'turtle';

export type TurtleTypeDef = {
  type: 'turtle';
  pipeline: PipeSegment[];
};

// "NonAtomic" are types that a name lookup or a computation might
// have which are not AtomicFieldDefs. I asked an AI for a word for
// for "non-atomic" and even the AI couldn't think of the right word.
export type NonAtomicType =
  | Exclude<JoinElementType, 'array' | 'record'>
  | 'null'
  | 'duration'
  | 'regular expression'
  | 'filter expression';
export interface NonAtomicTypeDef {
  type: NonAtomicType;
}

export type ExpressionValueType = AtomicFieldType | NonAtomicType | TurtleType;
export type ExpressionValueTypeDef =
  AtomicTypeDef | NonAtomicTypeDef | TurtleTypeDef;
export type BasicExpressionType = Exclude<
  ExpressionValueType,
  JoinElementType | 'turtle'
>;

export interface RequiredGroupBy {
  fieldUsage?: FieldUsageEntry;
  at?: DocumentLocation;
  path: string[];
}

export interface AggregateUngrouping {
  ungroupedFields: string[][] | '*';
  fieldUsage: FieldUsage;
  requiresGroupBy?: RequiredGroupBy[];
  exclude: boolean;
  path: string[];
  refFields?: string[];
}

export type TypeInfo = {
  expressionType: ExpressionType;
  evalSpace: EvalSpace;
  refSummary?: RefSummary;
  requiresGroupBy?: RequiredGroupBy[];
  ungroupings?: AggregateUngrouping[];
};

export type TypeDesc = ExpressionValueTypeDef & TypeInfo;

export type FunctionParameterTypeDef =
  ExpressionValueExtTypeDef<FunctionParameterTypeExtensions>;
export type FunctionParamTypeDesc = FunctionParameterTypeDef & {
  expressionType: ExpressionType | undefined;
  evalSpace: EvalSpace;
};

interface BasicArrayExtTypeDef<TypeExtensions> {
  type: 'array';
  elementTypeDef: Exclude<
    ExpressionValueExtTypeDef<TypeExtensions>,
    RecordExtTypeDef<TypeExtensions>
  >;
}

type ExpressionValueExtTypeDef<TypeExtensions> =
  | AtomicTypeDef
  | NonAtomicTypeDef
  | TurtleTypeDef
  | BasicArrayExtTypeDef<TypeExtensions>
  | RecordExtTypeDef<TypeExtensions>
  | RepeatedRecordExtTypeDef<TypeExtensions>
  | TypeExtensions;

interface RecordExtTypeDef<TypeExtensions> {
  type: 'record';
  fields: ExtFieldDef<TypeExtensions>[];
}

type ExtFieldDef<TypeExtensions> = FieldDef | (TypeExtensions & FieldBase);

interface RepeatedRecordExtTypeDef<TypeExtensions> {
  type: 'array';
  elementTypeDef: RecordElementTypeDef;
  fields: ExtFieldDef<TypeExtensions>[];
}

type FunctionReturnTypeExtensions = GenericTypeDef;

export type BasicArrayFunctionReturnTypeDef =
  BasicArrayExtTypeDef<FunctionReturnTypeExtensions>;

export type FunctionReturnFieldDef = ExtFieldDef<FunctionReturnTypeExtensions>;

export type RecordFunctionReturnTypeDef =
  RecordExtTypeDef<FunctionReturnTypeExtensions>;

export type RepeatedRecordFunctionReturnTypeDef =
  RepeatedRecordExtTypeDef<FunctionReturnTypeExtensions>;

type FunctionParameterTypeExtensions = GenericTypeDef | AnyTypeDef;

export type BasicArrayFunctionParameterTypeDef =
  BasicArrayExtTypeDef<FunctionParameterTypeExtensions>;

export type FunctionParameterFieldDef =
  ExtFieldDef<FunctionParameterTypeExtensions>;

export type RecordFunctionParameterTypeDef =
  RecordExtTypeDef<FunctionParameterTypeExtensions>;

export type RepeatedRecordFunctionParameterTypeDef =
  RepeatedRecordExtTypeDef<FunctionParameterTypeExtensions>;

type FunctionGenericTypeExtensions = AnyTypeDef;

export type BasicArrayFunctionGenericTypeDef =
  BasicArrayExtTypeDef<FunctionGenericTypeExtensions>;

export type FunctionGenericFieldDef =
  ExtFieldDef<FunctionGenericTypeExtensions>;

export type RecordFunctionGenericTypeDef =
  RecordExtTypeDef<FunctionGenericTypeExtensions>;

export type RepeatedRecordFunctionGenericTypeDef =
  RepeatedRecordExtTypeDef<FunctionGenericTypeExtensions>;

export interface GenericTypeDef {
  type: 'generic';
  generic: string;
}

export interface AnyTypeDef {
  type: 'any';
}

export type TypeDescExtensions = {
  expressionType: ExpressionType | undefined;
  evalSpace: EvalSpace;
};

export type FunctionReturnTypeDef =
  ExpressionValueExtTypeDef<FunctionReturnTypeExtensions>;
export type FunctionReturnTypeDesc = FunctionReturnTypeDef & TypeDescExtensions;

export type EvalSpace = 'constant' | 'input' | 'output' | 'literal';

export function isLiteral(evalSpace: EvalSpace) {
  return evalSpace === 'literal';
}

export function mergeEvalSpaces(...evalSpaces: EvalSpace[]): EvalSpace {
  if (evalSpaces.length <= 1 && evalSpaces.every(e => e === 'literal')) {
    return 'literal';
  } else if (evalSpaces.every(e => e === 'constant' || e === 'literal')) {
    return 'constant';
  } else if (
    evalSpaces.every(e => e === 'output' || e === 'constant' || e === 'literal')
  ) {
    return 'output';
  }
  return 'input';
}

export interface FunctionParameterDef {
  name: string;
  // These expression types are MAXIMUM types -- e.g. if you specify "scalar",
  // you cannot pass in an "aggregate" and if you specify "aggregate", you can
  // pass in "scalar" or "aggregate", but not "analytic"
  allowedTypes: FunctionParamTypeDesc[];
  isVariadic: boolean;
}

export type FunctionGenericTypeDef =
  ExpressionValueExtTypeDef<FunctionGenericTypeExtensions>;

export interface FunctionOverloadDef {
  // The expression type here is the MINIMUM return type
  returnType: FunctionReturnTypeDesc;
  isSymmetric?: boolean;
  params: FunctionParameterDef[];
  supportsOrderBy?: boolean | 'only_default';
  supportsLimit?: boolean;
  /** The result is one of the values bound to the generic it returns */
  selector?: true;
  genericTypes?: {name: string; acceptibleTypes: FunctionGenericTypeDef[]}[];
  dialect: {
    [dialect: string]: {
      e: Expr;
      between?: {preceding: number | string; following: number | string};
      defaultOrderByArgIndex?: number;
      needsWindowOrderBy?: boolean;
    };
  };
}

export interface FunctionDef extends NamedObject {
  type: 'function';
  overloads: FunctionOverloadDef[];
}

export interface ConnectionDef extends NamedObject {
  type: 'connection';
}

export type TemporalTypeDef =
  DateTypeDef | TimestampTypeDef | TimestamptzTypeDef;
export type BasicAtomicTypeDef =
  | StringTypeDef
  | TemporalTypeDef
  | NumberTypeDef
  | BooleanTypeDef
  | JSONTypeDef
  | NativeUnsupportedTypeDef
  | ErrorTypeDef;
export type BasicAtomicDef = BasicAtomicTypeDef & FieldBase;

export type AtomicTypeDef =
  | BasicAtomicTypeDef
  | BasicArrayTypeDef
  | RecordTypeDef
  | RepeatedRecordTypeDef;
export type AtomicFieldDef =
  BasicAtomicDef | BasicArrayDef | RecordDef | RepeatedRecordDef;

export function isBasicAtomic(
  fd: FieldDef | QueryFieldDef | AtomicTypeDef
): fd is BasicAtomicDef {
  return (
    fd.type === 'string' ||
    isTemporalType(fd.type) ||
    fd.type === 'number' ||
    fd.type === 'boolean' ||
    fd.type === 'json' ||
    fd.type === 'sql native' ||
    fd.type === 'error'
  );
}

// Sources have fields like this ...
export type FieldDef = BasicAtomicDef | JoinFieldDef | TurtleDef;
export type FieldDefType = AtomicFieldType | 'turtle' | JoinElementType;

// Queries have fields like this ..

export interface RefToField extends HasAnnotations {
  type: 'fieldref';
  path: string[];
  at?: DocumentLocation;
  drillExpression?: Malloy.Expression | undefined;
}
export type QueryFieldDef = AtomicFieldDef | TurtleDef | RefToField;

// All these share the same "type" space
export type TypedDef =
  AtomicTypeDef | JoinFieldDef | TurtleDef | RefToField | StructDef;

export interface UserTypeFieldDef extends HasAnnotations {
  name: string;
  typeDef: AtomicTypeDef;
}

export interface UserTypeDef extends NamedObject, HasAnnotations {
  type: 'userType';
  fields: UserTypeFieldDef[];
}

export function isUserTypeDef(sd: NamedModelObject): sd is UserTypeDef {
  return sd.type === 'userType';
}

export type NamedModelObject =
  | SourceDef
  | NamedQueryDef
  | FunctionDef
  | ConnectionDef
  | UserTypeDef
  | GivenEntry;

export interface DependencyTree {
  [url: string]: DependencyTree;
}

/** Result of parsing a model file */
export interface ModelDef {
  name: string;
  modelID: ModelID;
  exports: string[];
  contents: SafeRecord<NamedModelObject>;
  /**
   * Registry mapping sourceID to source definitions for build graph construction.
   * For sources in namespace: maps to SourceRegistryReference (look up in contents)
   * For hidden dependencies: maps to actual PersistableSourceDef (not in namespace)
   * Each entry includes a lazily-computed persist flag.
   */
  sourceRegistry: Record<SourceID, SourceRegistryValue>;
  givens?: Record<GivenID, Given>;
  /**
   * Model (`##`) annotations of every model involved in this compile, keyed by
   * {@link ModelID} — this model plus everything it imported or extended (the
   * whole closure, so any model's annotations are answerable from this
   * `ModelDef` alone, even after it crosses the wire). Each entry carries that
   * model's own `##` (`ownNotes`) and its direct import/extend predecessors
   * (`inheritsFrom`, the DAG of edges, extend-base prepended as `import₀`).
   * {@link getModelAnnotations} folds `inheritsFrom` from any model to produce
   * that model's deduped, ordered annotation set.
   */
  modelAnnotations: Record<ModelID, ModelAnnotationEntry>;
  queryList: Query[];
  dependencies: DependencyTree;
  references?: DocumentReference[];
  imports?: ImportLocation[];
}

/** Very common record type */
export type NamedSourceDefs = SafeRecord<SourceDef>;
export type NamedModelObjects = SafeRecord<NamedModelObject>;

/** Bundle of source annotations attached to one object: the `notes` and
 *  `blockNotes` written on it, plus the bundle from the spiritual parent
 *  via `inherits`. The IR shape paired with the `Annotations` view class.
 *
 *  This is the one annotation bundle type for both `#` object annotations (on
 *  fields, views, sources, queries, …) and `##` model annotations. Object
 *  annotations carry no model provenance: `##` is model-level, resolved by
 *  folding {@link ModelDef.modelAnnotations} keyed by {@link ModelID}, not by
 *  per-object stamping. A model's own `##` is just an `AnnotationsDef` whose
 *  `inherits` chain is unused as stored (`ModelAnnotationEntry.ownNotes`) and,
 *  when returned by {@link getModelAnnotations}, *is* the folded order (local at the
 *  top) so the `Annotations` view / `notesInOrder` read it with no new code. */
export interface AnnotationsDef {
  inherits?: AnnotationsDef;
  blockNotes?: Note[];
  notes?: Note[];
}
export interface Note {
  text: string;
  at: DocumentLocation;
  /**
   * For multi-line annotations (`#|`…`|#`): characters of leading whitespace
   * removed from each body line by the dedent pass. Used to map
   * payload-parser error columns back to source
   * (`source_col = indentStripped + parser_col` for body lines). Omitted for
   * single-line annotations and for multi-line annotations with no common
   * indent.
   */
  indentStripped?: number;
}
/** One model's entry in {@link ModelDef.modelAnnotations}: its own `##`
 *  (`ownNotes`) plus its **direct** import/extend predecessors (`inheritsFrom`),
 *  in fold order with the extend-base prepended as `import₀`. Direct edges only
 *  — the lineage DAG, not the resolved order; {@link getModelAnnotations} resolves. */
export interface ModelAnnotationEntry {
  ownNotes: AnnotationsDef;
  inheritsFrom: ModelID[];
}

export type QueryScalar =
  string | boolean | number | bigint | Date | Buffer | null;

/** One value in one column of returned data. */
export type QueryValue = QueryScalar | QueryData | QueryRecord | QueryValue[];

/** A row of returned data. */
export type QueryRecord = {[columnName: string]: QueryValue};

/** Returned query data. */
export type QueryData = QueryRecord[];

/** Type guard: is this array value compound (array of records) vs basic (array of scalars)? */
export function isCompoundArrayData(v: QueryValue): v is QueryData {
  return (
    Array.isArray(v) &&
    (v.length === 0 ||
      (typeof v[0] === 'object' && v[0] !== null && !Array.isArray(v[0])))
  );
}

/** Query execution stats. */
export type QueryRunStats = {
  queryCostBytes?: number;
};

/** Returned Malloy query data */
export type MalloyQueryData = {
  rows: QueryRecord[];
  totalRows: number;
  runStats?: QueryRunStats;
  profilingUrl?: string;
};

export interface DrillSource {
  sourceExplore: string;
  sourceFilters?: FilterCondition[];
  sourceArguments?: SafeRecord<Argument>;
}

export interface CompiledQuery extends DrillSource, HasAnnotations {
  structs: SourceDef[];
  sql: string;
  lastStageName: string;
  malloy: string;
  queryName?: string | undefined;
  connectionName: string;
  queryTimezone?: string;
  defaultRowLimitAdded?: number;
}

/** Result type for running a Malloy query. */
export interface QueryResult extends CompiledQuery {
  result: QueryData;
  totalRows: number;
  error?: string;
  runStats?: QueryRunStats;
  profilingUrl?: string;
}

export function isTurtle(def: TypedDef): def is TurtleDef {
  return def.type === 'turtle';
}

export function isAtomic(
  def: TypedDef | ExpressionValueTypeDef
): def is AtomicTypeDef {
  return isAtomicFieldType(def.type);
}

export interface SearchResultRow {
  field_name: string;
  field_value: string;
  weight: number;
}

export type SearchResult = SearchResultRow[];

export function isValueString(
  value: QueryValue,
  field: FieldDef
): value is string | null {
  return field.type === 'string';
}

export function isValueNumber(
  value: QueryValue,
  field: FieldDef
): value is number | null {
  return field.type === 'number';
}

export function isValueBoolean(
  value: QueryValue,
  field: FieldDef
): value is boolean | null {
  return field.type === 'boolean';
}

export function isValueTimestamp(
  value: QueryValue,
  field: FieldDef
): value is {value: string} | null {
  return field.type === 'timestamp';
}

export function isValueDate(
  value: QueryValue,
  field: FieldDef
): value is {value: string} | null {
  return field.type === 'date';
}

/** @deprecated The result of the deprecated `ModelMaterializer.search()`. */
export interface SearchIndexResult {
  fieldName: string;
  fieldValue: string;
  fieldType: string;
  weight: number;
}

export interface SearchValueMapResult {
  fieldName: string;
  cardinality: number;
  values: {fieldValue: string; weight: number}[];
}

/**
 * Maps virtual source names to actual table paths, keyed by connection name.
 * Uses Map instead of Record because both keys are user-provided strings.
 */
export type VirtualMap = Map<string, Map<string, string>>;

/** JS-side accepted shapes for caller-supplied given values. */
export type GivenValue =
  | string
  | number
  | bigint
  | boolean
  | Date
  | null
  | GivenValue[]
  | {[key: string]: GivenValue};

export interface PrepareResultOptions {
  defaultRowLimit?: number;
  isPartialQuery?: boolean; // Query is being used as a sql_block
  eventStream?: EventStream;
  /** Manifest of built tables for persist source substitution */
  buildManifest?: BuildManifest;
  /** Map from connectionName to connectionDigest (from Connection.getDigest()) */
  connectionDigests?: SafeRecord<string>;
  /** Map from connectionName → virtualName → tablePath for virtual source resolution */
  virtualMap?: VirtualMap;
  resolvedGivens?: Map<GivenID, Expr>;
  /**
   * The relation map: what each relation a query reads is bound to; see
   * `RelationBindings`. `virtualMap` and `buildManifest` are normalized into
   * it under `virtual:` and `build:` keys, and an entry here wins over theirs.
   */
  relationBindings?: RelationBindings;
  /**
   * What a persistent source with no `build:` entry does; see
   * `OnMissingBuild`. `buildManifest.strict: true` normalizes to `'refuse'`;
   * when both are given and disagree, this option wins.
   */
  onMissingBuild?: OnMissingBuild;
  /**
   * @internal The normalized map, built once from the options above by
   * `relationMapOf` and carried down so nested compiles do not rebuild it.
   */
  relationMap?: RelationMap;
}

/**
 * A point in a table's history, for a dialect that can read one. Which forms
 * a dialect accepts is up to `Dialect.sqlTableSnapshot`.
 *
 * - `version`: a table version or snapshot id (DuckDB: DuckLake, Iceberg).
 * - `timestamp`: an ISO 8601 instant with an explicit zone
 *   (`2026-01-31T12:00:00Z`, `2026-01-31 12:00:00+01:00`).
 * - `offsetSeconds`: this many seconds before the query runs (BigQuery,
 *   Snowflake, whose `AT(OFFSET => -n)` takes the same count negated).
 */
export type RelationSnapshot =
  {version: number} | {timestamp: string} | {offsetSeconds: number};

/**
 * What a relation is bound to.
 *
 * - `table`: read this table instead of the relation's own definition.
 *   `tablePath` must be a canonical table path for the dialect (the
 *   `virtualMap` rule). With a `snapshot`, the dialect reads the table as of
 *   that point.
 * - `live`: compute the relation from its own definition; no later key (a
 *   `build:` entry, a strict manifest) is consulted for it.
 * - `refused`: do not read the relation. Generating SQL that reads it throws
 *   `runtime-relation-refused` with `message`.
 */
export type RelationBinding =
  | {kind: 'table'; tablePath: string; snapshot?: RelationSnapshot}
  | {kind: 'live'}
  | {kind: 'refused'; message: string};

/**
 * The key of a relation binding. Make one only with `sourceBindingKey`,
 * `buildBindingKey`, `tableBindingKey` or `virtualBindingKey`: each escapes
 * `\` as `\\` and `:` as `\:` in every part, so two different parts can
 * never spell the same key (`a:b` + `c` and `a` + `b:c` stay apart). A key
 * written by hand is only right when no part contains either character.
 *
 * - `source:<sourceID>`: a named source. It also binds every source derived
 *   from it (see `ancestors`), unless one of those has a binding of its own.
 * - `build:<buildID>`: a persistable source by the BuildID of its SQL; what a
 *   `buildManifest` entry is normalized to.
 * - `table:<connection>:<tablePath>`: a `table()` relation, under whatever
 *   source reads it.
 * - `virtual:<connection>:<name>`: a `virtual()` relation; what a
 *   `virtualMap` entry is normalized to.
 *
 * A composite source is not a relation: when a query resolves it, the
 * chosen input's own source answers, so a composite's `source:` key binds
 * nothing. Bind its inputs.
 */
export type RelationBindingKey =
  | `source:${SourceID}`
  | `build:${BuildID}`
  | `table:${string}:${string}`
  | `virtual:${string}:${string}`;

/**
 * Host-supplied bindings, consulted when SQL is generated for each relation
 * a query reads (the FROM, every join, and every source a `%{ }` embeds).
 * For each relation the first key with an entry decides: `source:` (its own,
 * then each ancestor's), then `build:` (persistable sources), then `table:`
 * (`table()` sources), then `virtual:` (virtual sources). Only `virtual:`
 * entries enter a BuildID, as `virtualMap` entries always have.
 */
export type RelationBindings = ReadonlyMap<RelationBindingKey, RelationBinding>;

/**
 * The map-level rule for a persistent source that reaches its `build:` key
 * and finds no entry: `'live'` computes it from its definition (the default),
 * `'refuse'` refuses it with `runtime-manifest-strict-miss`. A `source:`
 * entry, including `live`, is tried first and is never refused by this rule.
 */
export type OnMissingBuild = 'refuse' | 'live';

/** Which option an entry of the normalized map came from. */
export type RelationBindingOrigin =
  'relationBindings' | 'virtualMap' | 'buildManifest';

export interface RelationMapEntry {
  binding: RelationBinding;
  /** Decides the error code a bad entry reports, and whether it is checked */
  from: RelationBindingOrigin;
}

/**
 * `relationBindings`, `virtualMap` and `buildManifest` as one map. `strict`
 * is set when the map's `onMissingBuild` rule is `'refuse'` (from the option,
 * or from `buildManifest.strict`): a persistent source with no `build:` entry
 * (and no earlier key) is refused. It carries the manifest's `loadError`.
 */
export interface RelationMap {
  entries: ReadonlyMap<RelationBindingKey, RelationMapEntry>;
  strict?: {
    loadError?: string;
    /** Set by `buildManifest.strict`, or by an explicit `onMissingBuild` */
    rule: 'strict' | 'onMissingBuild';
    /** Whether a manifest was given, so the refusal can name it */
    manifest: boolean;
  };
  /** Whether any `build:` entry exists, so a BuildID is worth computing */
  hasBuildEntries: boolean;
  /** The options it was built from; a spread that swaps one rebuilds */
  inputs: [unknown, unknown, unknown, unknown];
}

type UTD =
  | AtomicTypeDef
  | TypedDef
  | FunctionParameterTypeDef
  | FunctionReturnTypeDef
  | undefined;
/**
 * A set of utilities for asking questions TypeDef/TypeDesc
 * (which is OK because TypeDesc is an extension of a TypeDef)
 */
export const TD = {
  isAtomic(td: UTD): td is AtomicTypeDef {
    return td !== undefined && isAtomicFieldType(td.type);
  },
  isBasicAtomic(td: UTD): td is BasicAtomicTypeDef {
    return td !== undefined && isBasicAtomic({type: td.type} as AtomicTypeDef);
  },
  isString: (td: UTD): td is StringTypeDef => td?.type === 'string',
  isNumber: (td: UTD): td is NumberTypeDef => td?.type === 'number',
  isBoolean: (td: UTD): td is BooleanTypeDef => td?.type === 'boolean',
  isJSON: (td: UTD): td is JSONTypeDef => td?.type === 'json',
  isSQL: (td: UTD): td is NativeUnsupportedTypeDef => td?.type === 'sql native',
  isDate: (td: UTD): td is DateTypeDef => td?.type === 'date',
  isTimestamp: (td: UTD): td is TimestampTypeDef => td?.type === 'timestamp',
  isTimestamptz: (td: UTD): td is TimestamptzTypeDef =>
    td?.type === 'timestamptz',
  isAnyTimestamp(td: UTD): td is ATimestampTypeDef {
    return td?.type === 'timestamp' || td?.type === 'timestamptz';
  },
  isTemporal(td: UTD): td is TemporalTypeDef {
    const typ = td?.type ?? '';
    return isTemporalType(typ);
  },
  isError: (td: UTD): td is ErrorTypeDef => td?.type === 'error',
  /**
   * Strip non-type metadata (name, joins, expressionType, evalSpace, ...)
   * off a typed def, leaving a clean AtomicTypeDef. Used when copying a
   * field's type onto an Expr's typeDef, where the field metadata would
   * pollute the IR. Returns `{type: 'error'}` for non-atomic inputs.
   */
  atomicDef(td: UTD): AtomicTypeDef {
    if (!TD.isAtomic(td)) return {type: 'error'};
    switch (td.type) {
      case 'array':
        return isRepeatedRecord(td)
          ? {
              type: 'array',
              elementTypeDef: td.elementTypeDef,
              fields: td.fields,
            }
          : {type: 'array', elementTypeDef: td.elementTypeDef};
      case 'record':
        return {type: 'record', fields: td.fields};
      case 'number':
        return td.numberType
          ? {type: 'number', numberType: td.numberType}
          : {type: 'number'};
      case 'sql native':
        return td.rawType
          ? {type: 'sql native', rawType: td.rawType}
          : {type: 'sql native'};
      case 'timestamp':
      case 'timestamptz':
        return td.timeframe
          ? {type: td.type, timeframe: td.timeframe}
          : {type: td.type};
      default:
        return {type: td.type};
    }
  },
  eq(x: UTD, y: UTD): boolean {
    if (x === undefined || y === undefined) {
      return false;
    }
    function checkFields(a: AtomicTypeDef, b: AtomicTypeDef): boolean {
      const aSchema: Record<string, AtomicTypeDef> = {};
      const aFields = a['fields'] || [];
      const bFields = b['fields'] || [];
      if (aFields.length !== bFields.length) {
        return false;
      }
      for (const aEnt of aFields) {
        if (aEnt.name) {
          aSchema[aEnt.name] = aEnt;
        } else {
          return false;
        }
      }
      for (const bEnt of bFields) {
        if (!TD.eq(aSchema[bEnt.name], bEnt)) {
          return false;
        }
      }
      return true;
    }
    if (x.type === 'array' && y.type === 'array') {
      if (x.elementTypeDef.type !== y.elementTypeDef.type) {
        return false;
      }
      if (
        x.elementTypeDef.type !== 'record_element' && // Both are equal, but to make this
        y.elementTypeDef.type !== 'record_element' //    typecheck, we need the && clause.
      ) {
        return TD.eq(x.elementTypeDef, y.elementTypeDef);
      }
      return TD.isAtomic(x) && TD.isAtomic(y) && checkFields(x, y);
    } else if (x.type === 'record' && y.type === 'record') {
      return TD.isAtomic(x) && TD.isAtomic(y) && checkFields(x, y);
    }
    if (x.type === 'sql native' && y.type === 'sql native') {
      return x.rawType !== undefined && x.rawType === y.rawType;
    }
    return x.type === y.type;
  },
};

/**
 * Entry in a BuildManifest for a persisted table.
 */
export interface BuildManifestEntry {
  tableName: string;
}

/**
 * Manifest of persisted build results (the build cache).
 * Used by compileQuery to substitute persist sources with table references.
 * Content-addressable: same SQL + same connection digest = same BuildID
 * regardless of which model produced it.
 *
 * When `strict` is true, a missing entry for a persist source throws an error
 * instead of falling through to inline SQL.
 *
 * `loadError` is set by Runtime's auto-read path when the manifest file was
 * present but unreadable or unparseable. In that case `entries` is `{}` so
 * non-strict compiles still soft-fall-through to inline SQL, but strict
 * compiles can surface the underlying load error in their "not found in
 * manifest" message — telling the user *why* every entry is missing instead
 * of just *that* it is.
 */
export interface BuildManifest {
  entries: Record<BuildID, BuildManifestEntry>;
  strict?: boolean;
  loadError?: string;
}

// clang-format on
