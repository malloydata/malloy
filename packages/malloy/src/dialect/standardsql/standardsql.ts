/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {indent} from '../../model/utils';
import type {
  Sampling,
  RelationSnapshot,
  AtomicTypeDef,
  TypecastExpr,
  RegexMatchExpr,
  MeasureTimeExpr,
  BasicAtomicTypeDef,
  RecordLiteralNode,
  ArrayLiteralNode,
  TimestampUnit,
  ATimestampTypeDef,
  ExtractUnit,
} from '../../model/malloy_types';
import {
  isAtomic,
  isRepeatedRecord,
  isSamplingEnable,
  isSamplingPercent,
  isSamplingRows,
  TD,
} from '../../model/malloy_types';
import type {DialectFunctionOverloadDef} from '../functions';
import {expandOverrideMap, expandBlueprintMap} from '../functions';
import type {
  CompiledOrderBy,
  DialectFieldList,
  IntegerTypeMapping,
  OrderByRequest,
  QueryInfo,
  ArrayQuerySupport,
  SumDistinctByHash,
} from '../dialect';
import {
  CivilTime,
  Dialect,
  EscapeStyle,
  MIN_INT64,
  MAX_INT64,
  turtleGroupSetCondition,
  type LateralJoinExpression,
} from '../dialect';
import {STANDARDSQL_DIALECT_FUNCTIONS} from './dialect_functions';
import {STANDARDSQL_MALLOY_STANDARD_OVERLOADS} from './function_overrides';

// These are the units that "TIMESTAMP_ADD" "TIMESTAMP_DIFF" accept
function timestampMeasureable(units: string): boolean {
  return [
    'microsecond',
    'millisecond',
    'second',
    'minute',
    'hour',
    'day',
  ].includes(units);
}

const extractMap: Record<string, string> = {
  'day_of_week': 'dayofweek',
  'day_of_year': 'dayofyear',
};

declare interface TimeMeasure {
  use: string;
  ratio: number;
}

const bqToMalloyTypes: {[key: string]: BasicAtomicTypeDef} = {
  'DATE': {type: 'date'},
  'STRING': {type: 'string'},
  'INTEGER': {type: 'number', numberType: 'bigint'},
  'INT64': {type: 'number', numberType: 'bigint'},
  'FLOAT': {type: 'number', numberType: 'float'},
  'FLOAT64': {type: 'number', numberType: 'float'},
  'NUMERIC': {type: 'number', numberType: 'float'},
  'BIGNUMERIC': {type: 'number', numberType: 'float'},
  'TIMESTAMP': {type: 'timestamp'},
  'BOOLEAN': {type: 'boolean'},
  'BOOL': {type: 'boolean'},
  'JSON': {type: 'json'},
  // TODO (https://cloud.google.com/bigquery/docs/reference/rest/v2/tables#tablefieldschema):
  // BYTES
  // DATETIME
  // TIME
  // GEOGRAPHY
};

export class StandardSQLDialect extends Dialect {
  name = 'standardsql';
  stringLiteralStyle = EscapeStyle.Backslash;
  identifierEscapeStyle = EscapeStyle.Backslash;
  identifierQuoteChar = '`';
  experimental = false;
  defaultNumberType = 'FLOAT64';
  udfPrefix = '__udf';
  hasFinalStage = false;
  divisionIsInteger = false;
  sumDistinctByHash: SumDistinctByHash = {
    form: 'direct',
    decimalType: 'NUMERIC',
    resultType: 'FLOAT64',
  };
  unnestWithNumbers = false;
  defaultSampling = {enable: false};
  supportUnnestArrayAgg = false;
  // A query on an array is a correlated subquery over UNNEST, whatever it
  // returns.
  arrayQueries: ArrayQuerySupport = {value: 'subquery', arrays: true};
  supportsAggDistinct = false;
  supportsCTEinCoorelatedSubQueries = false;
  dontUnionIndex = true; // bigquery can't use a sample table more than once in a query.
  supportsQualify = true;
  supportsSafeCast = true;
  supportsNesting = true;
  supportsNestedProjectionLimit = true;
  cantPartitionWindowFunctionsOnExpressions = true;
  hasModOperator = false;

  sqlLateralJoinBag(expressions: LateralJoinExpression[]): string {
    const fields = expressions.map(e => `${e.sql} as ${e.name}`);
    return `LEFT JOIN UNNEST([STRUCT(${fields.join(',\n')})]) as __lateral_join_bag\n`;
  }
  nestedArrays = false; // Can't have an array of arrays for some reason
  supportsHyperLogLog = true;
  likeEscape = false; // Uses \ instead of ESCAPE 'X' in like clauses

  // BigQuery only has INT64 - all integers can exceed JS Number precision
  override integerTypeMappings: IntegerTypeMapping[] = [
    {min: MIN_INT64, max: MAX_INT64, numberType: 'bigint'},
  ];

  // BigQuery's parser accepts `\`` as a backtick escape inside quoted
  // identifiers, but BigQuery's schema layer rejects field/table names
  // containing a literal backtick. Refuse here so the error names the
  // dialect; the rest of the escape (backslash-doubling) is handled by
  // the base via identifierEscapeStyle.
  // Reference: https://cloud.google.com/bigquery/docs/reference/standard-sql/lexical
  private bqRejectBacktick(name: string, kind: string): void {
    if (name.includes('`')) {
      throw new Error(
        `BigQuery ${kind} cannot contain a backtick: ${JSON.stringify(name)}`
      );
    }
  }

  sqlQuoteIdentifier(identifier: string): string {
    this.bqRejectBacktick(identifier, 'identifier');
    return super.sqlQuoteIdentifier(identifier);
  }

  // BigQuery bare-identifier continuation allows dashes (verified
  // against the live engine: `proj-foo.dataset.table` resolves to a
  // table reference, both bare and inside per-segment backticks). The
  // base `sqlValidateTableName` handles every shape we accept —
  // bare-dotted, whole-backticked, and per-segment-backticked — because
  // its grammar is `Segment ('.' Segment)*` and a segment is either
  // bare or quoted with this dialect's `identifierQuoteChar` /
  // `identifierEscapeStyle` (`` ` `` / Backslash). The whole-path form
  // (`` `proj.dataset.table` ``) is accepted naturally as a single
  // quoted segment.
  //
  // `*` is intentionally NOT in this regex. BigQuery's parser only
  // accepts `*` inside backticks (wildcard tables must be quoted, e.g.
  // `` `dataset.events_*` ``). Bare wildcards would fail at the engine,
  // so we reject them up front and require the user to type the
  // backticks they'd need anyway.
  override tablePathBareIdentRegex = /^[A-Za-z_][A-Za-z0-9_-]*/;

  sqlGroupSetTable(groupSetCount: number): string {
    return `CROSS JOIN (SELECT row_number() OVER() -1  group_set FROM UNNEST(GENERATE_ARRAY(0,${groupSetCount},1)))`;
  }

  sqlAnyValue(groupSet: number, fieldName: string): string {
    return `ANY_VALUE(CASE WHEN group_set=${groupSet} THEN ${fieldName} END)`;
  }

  sqlOrderBy(orderTerms: string[], obr?: OrderByRequest): string {
    if (obr === 'analytical' || obr === 'turtle') {
      return `ORDER BY ${orderTerms.join(',')}`;
    }
    return `ORDER BY ${orderTerms.map(t => `${t} NULLS LAST`).join(',')}`;
  }

  // can array agg or any_value a struct...
  sqlAggregateTurtle(
    groupSet: number | undefined,
    fieldList: DialectFieldList,
    orderBy: CompiledOrderBy[] | undefined,
    limit?: number,
    filterSQL?: string
  ): string {
    const fields = fieldList
      .map(
        f => `\n  ${f.sqlExpression} as ${this.sqlQuoteIdentifier(f.rawName)}`
      )
      .join(', ');
    const orderByClause = orderBy ? this.sqlTurtleOrderByClause(orderBy) : '';
    // BigQuery ARRAY_AGG takes LIMIT as its final sub-clause, after ORDER BY.
    const limitClause = limit !== undefined ? ` LIMIT ${limit}` : '';
    const cond = turtleGroupSetCondition(groupSet, filterSQL);
    const struct = `STRUCT(${fields}\n  )`;
    const element = cond ? `CASE WHEN ${cond} THEN ${struct} END` : struct;
    return `ARRAY_AGG(${element} IGNORE NULLS ${orderByClause}${limitClause})`;
  }

  sqlAnyValueTurtle(groupSet: number, fieldList: DialectFieldList): string {
    const fields = fieldList
      .map(f => `${f.sqlExpression} as ${this.sqlQuoteIdentifier(f.rawName)}`)
      .join(', ');
    return `ANY_VALUE(CASE WHEN group_set=${groupSet} THEN STRUCT(${fields}) END)`;
  }

  sqlAnyValueLastTurtle(
    name: string,
    groupSet: number,
    sqlName: string
  ): string {
    return `ANY_VALUE(CASE WHEN group_set=${groupSet} THEN ${name} END) as ${sqlName}`;
  }

  sqlCoaleseMeasuresInline(
    groupSet: number,
    fieldList: DialectFieldList
  ): string {
    const fields = fieldList
      .map(f => `${f.sqlExpression} as ${this.sqlQuoteIdentifier(f.rawName)}`)
      .join(', ');
    const nullValues = fieldList
      .map(f => `NULL as ${this.sqlQuoteIdentifier(f.rawName)}`)
      .join(', ');

    return `COALESCE(ANY_VALUE(CASE WHEN group_set=${groupSet} THEN STRUCT(${fields}) END), STRUCT(${nullValues}))`;
  }

  //
  // this code used to be:
  //
  //   from += `JOIN UNNEST(GENERATE_ARRAY(0,${this.maxGroupSet},1)) as group_set\n`;
  //
  // BigQuery will allocate more resources if we use a CROSS JOIN so we do that instead.
  //
  sqlUnnestAlias(
    source: string,
    alias: string,
    fieldList: DialectFieldList,
    needDistinctKey: boolean,
    isArray: boolean,
    _isInNestedPipeline: boolean
  ): string {
    if (isArray) {
      if (needDistinctKey) {
        return `LEFT JOIN UNNEST(ARRAY(( SELECT AS STRUCT row_number() over() as __row_id, value FROM UNNEST(${source}) value))) as ${alias}`;
      } else {
        return `LEFT JOIN UNNEST(ARRAY((SELECT AS STRUCT value FROM unnest(${source}) value))) as ${alias}`;
      }
    } else if (needDistinctKey) {
      return `LEFT JOIN UNNEST(ARRAY(( SELECT AS STRUCT row_number() over() as __row_id, * FROM UNNEST(${source})))) as ${alias}`;
    } else {
      return `LEFT JOIN UNNEST(${source}) as ${alias}`;
    }
  }

  // Every unnest above leaves `alias` a struct holding the element, and the
  // row number when there is one.
  sqlSelectUnnestedArray(
    alias: string,
    _fieldList: DialectFieldList,
    _needDistinctKey: boolean,
    _isArray: boolean
  ): Map<string, string> {
    return new Map([[alias, alias]]);
  }

  sqlSumDistinctHashedKey(sqlDistinctKey: string): string {
    sqlDistinctKey = `CAST(${sqlDistinctKey} AS STRING)`;
    const upperPart = `cast(cast(concat('0x', substr(to_hex(md5(${sqlDistinctKey})), 1, 15)) as int64) as numeric) * 4294967296`;
    const lowerPart = `cast(cast(concat('0x', substr(to_hex(md5(${sqlDistinctKey})), 16, 8)) as int64) as numeric)`;
    // Scaled down so that a sum of hashes fits in the 29 whole digits of a
    // NUMERIC, the type a value is added to it in.
    const precisionShiftMultiplier = '0.000000001';
    return `(${upperPart} + ${lowerPart}) * ${precisionShiftMultiplier}`;
  }

  sqlGenerateUUID(): string {
    return 'GENERATE_UUID()';
  }

  sqlFieldReference(
    parentAlias: string,
    _parentType: unknown,
    childName: string,
    _childType: string
  ): string {
    const child = this.sqlQuoteIdentifier(childName);
    return `${parentAlias}.${child}`;
  }

  sqlUnnestPipelineHead(
    isSingleton: boolean,
    sourceSQLExpression: string,
    _fieldList?: DialectFieldList,
    isScalarArray = false
  ): string {
    let p = sourceSQLExpression;
    if (isSingleton) {
      p = `[${p}]`;
    }
    if (isScalarArray) {
      return `(SELECT value FROM UNNEST(${p}) AS value)`;
    }
    return `UNNEST(${p})`;
  }

  sqlCreateFunction(id: string, funcText: string): string {
    return `CREATE TEMPORARY FUNCTION ${id}(__param ANY TYPE) AS ((\n${indent(
      funcText
    )}));\n`;
  }

  sqlCreateTableAsSelect(tableName: string, sql: string): string {
    return `
CREATE TABLE IF NOT EXISTS \`${tableName}\`
OPTIONS (
    expiration_timestamp=TIMESTAMP_ADD(current_timestamp(),  INTERVAL 1 hour)
)
AS (
${indent(sql)}
);
`;
  }

  sqlCreateFunctionCombineLastStage(lastStageName: string): string {
    return `SELECT ARRAY((SELECT AS STRUCT * FROM ${lastStageName}))\n`;
  }

  // BigQuery returns a NULL array as [].
  sqlArrayOrEmpty(arraySQL: string): string {
    return arraySQL;
  }

  sqlCreateFunctionCombineLastStageRecord(lastStageName: string): string {
    return `SELECT AS STRUCT * FROM ${lastStageName}\n`;
  }

  sqlSelectAliasAsStruct(
    alias: string,
    dialectFieldList: DialectFieldList
  ): string {
    const fields = dialectFieldList
      .map(d => `${alias}.${this.sqlQuoteIdentifier(d.rawName)}`)
      .join(', ');
    return `(SELECT AS STRUCT ${fields})`;
  }

  sqlNowExpr(): string {
    return 'CURRENT_TIMESTAMP()';
  }

  sqlCivilExtract(
    expr: string,
    units: ExtractUnit,
    _civilType: CivilTime
  ): string {
    return `EXTRACT(${extractMap[units] || units} FROM ${expr})`;
  }

  // Civil time is a DATETIME, which has no zone
  sqlConvertToCivilTime(
    expr: string,
    timezone: string,
    _typeDef: ATimestampTypeDef
  ): string {
    return `DATETIME(${expr}, ${this.sqlTimezoneLiteral(timezone)})`;
  }

  sqlConvertFromCivilTime(
    expr: string,
    timezone: string,
    _destTypeDef: ATimestampTypeDef
  ): string {
    return `TIMESTAMP(${expr}, ${this.sqlTimezoneLiteral(timezone)})`;
  }

  sqlTruncate(expr: string, unit: TimestampUnit, civilType: CivilTime): string {
    return civilType === CivilTime.Date
      ? `DATE_TRUNC(${expr}, ${unit})`
      : `DATETIME_TRUNC(${expr}, ${unit})`;
  }

  sqlOffsetTime(
    expr: string,
    op: '+' | '-',
    magnitude: string,
    unit: TimestampUnit,
    civilType: CivilTime
  ): string {
    const funcType = civilType === CivilTime.Date ? 'DATE' : 'DATETIME';
    const funcName = `${funcType}_${op === '+' ? 'ADD' : 'SUB'}`;
    return `${funcName}(${expr}, INTERVAL ${magnitude} ${unit})`;
  }

  sqlCivilToDate(expr: string): string {
    return `DATE(${expr})`;
  }

  sqlDateToCivil(expr: string): string {
    return `DATETIME(${expr})`;
  }

  ignoreInProject(fieldName: string): boolean {
    return fieldName === '_PARTITIONTIME';
  }

  sqlCast(_qi: QueryInfo, cast: TypecastExpr): string {
    const {srcTypeDef, dstTypeDef, dstSQLType} = this.sqlCastPrep(cast);
    const src = cast.e.sql || '';
    if (!TD.eq(srcTypeDef, dstTypeDef)) {
      const castFunc = cast.safe ? 'SAFE_CAST' : 'CAST';
      return `${castFunc}(${src} AS ${dstSQLType})`;
    }
    return src;
  }

  sqlRegexpMatch(match: RegexMatchExpr): string {
    return `REGEXP_CONTAINS(${match.kids.expr.sql},${match.kids.regex.sql})`;
  }

  sqlDateLiteral(_qi: QueryInfo, literal: string): string {
    return `DATE('${literal}')`;
  }

  sqlCivilLiteral(literal: string): string {
    return `DATETIME '${literal}'`;
  }

  sqlTimestamptzLiteral(
    _qi: QueryInfo,
    _literal: string,
    _timezone: string
  ): string {
    throw new Error('BigQuery does not support timestamptz');
  }

  sqlMeasureTimeExpr(measure: MeasureTimeExpr): string {
    const measureMap: Record<string, TimeMeasure> = {
      'microsecond': {use: 'microsecond', ratio: 1},
      'millisecond': {use: 'microsecond', ratio: 1000},
      'second': {use: 'millisecond', ratio: 1000},
      'minute': {use: 'second', ratio: 60},
      'hour': {use: 'minute', ratio: 60},
      'day': {use: 'hour', ratio: 24},
      'week': {use: 'day', ratio: 7},
    };
    const from = measure.kids.left;
    const to = measure.kids.right;
    let lVal = from.sql;
    let rVal = to.sql;
    if (
      TD.isDate(from.typeDef) &&
      TD.isDate(to.typeDef) &&
      ['week', 'month', 'quarter', 'year'].includes(measure.units)
    ) {
      const earlier = `LEAST(${lVal},${rVal})`;
      const later = `GREATEST(${lVal},${rVal})`;
      const unit = measure.units.toUpperCase();
      const candidate = `DATE_DIFF(${later},${earlier},${unit})`;
      const anniversary = `DATE_ADD(${earlier}, INTERVAL ${candidate} ${unit})`;
      const measured = `(${candidate} - CASE WHEN ${anniversary} > ${later} THEN 1 ELSE 0 END)`;
      return `CASE
        WHEN ${lVal} IS NULL OR ${rVal} IS NULL THEN NULL
        WHEN ${rVal} >= ${lVal} THEN ${measured}
        ELSE -(${measured})
      END`;
    }
    if (measureMap[measure.units]) {
      const {use: measureIn, ratio} = measureMap[measure.units];
      if (!timestampMeasureable(measureIn)) {
        throw new Error(`Measure in '${measureIn} not implemented`);
      }
      if (!TD.eq(from.typeDef, to.typeDef)) {
        throw new Error("Can't measure difference between different types");
      }
      if (TD.isDate(from.typeDef)) {
        lVal = `TIMESTAMP(${lVal})`;
        rVal = `TIMESTAMP(${rVal})`;
      }
      let measured = `TIMESTAMP_DIFF(${rVal},${lVal},${measureIn})`;
      if (ratio !== 1) {
        measured = `FLOOR(${measured}/${ratio.toString()}.0)`;
      }
      return measured;
    }
    throw new Error(`Measure '${measure.units} not implemented`);
  }

  // Time travel reads an instant within the table's time-travel window.
  sqlTableSnapshot(
    tablePath: string,
    snapshot: RelationSnapshot
  ): string | undefined {
    if ('timestamp' in snapshot) {
      return `${tablePath} FOR SYSTEM_TIME AS OF TIMESTAMP '${snapshot.timestamp}'`;
    }
    if ('offsetSeconds' in snapshot) {
      return (
        `${tablePath} FOR SYSTEM_TIME AS OF ` +
        `TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL ${snapshot.offsetSeconds} SECOND)`
      );
    }
    return undefined;
  }

  sqlSampleTable(tableSQL: string, sample: Sampling | undefined): string {
    if (sample !== undefined) {
      if (isSamplingEnable(sample) && sample.enable) {
        sample = this.defaultSampling;
      }
      if (isSamplingRows(sample)) {
        throw new Error(
          "StandardSQL doesn't support sampling by rows only percent"
        );
      } else if (isSamplingPercent(sample)) {
        return `(SELECT * FROM ${tableSQL}  TABLESAMPLE SYSTEM (${sample.percent} PERCENT))`;
      }
    }
    return tableSQL;
  }

  getDialectFunctionOverrides(): {
    [name: string]: DialectFunctionOverloadDef[];
  } {
    return expandOverrideMap(STANDARDSQL_MALLOY_STANDARD_OVERLOADS);
  }

  getDialectFunctions(): {[name: string]: DialectFunctionOverloadDef[]} {
    return expandBlueprintMap(STANDARDSQL_DIALECT_FUNCTIONS);
  }

  malloyTypeToSQLType(malloyType: AtomicTypeDef): string {
    if (malloyType.type === 'number') {
      if (
        malloyType.numberType === 'integer' ||
        malloyType.numberType === 'bigint'
      ) {
        return 'INT64';
      } else {
        return 'FLOAT64';
      }
    } else if (malloyType.type === 'record') {
      const typeSpec: string[] = [];
      for (const f of malloyType.fields) {
        if (isAtomic(f)) {
          typeSpec.push(`${f.name} ${this.malloyTypeToSQLType(f)}`);
        }
      }
      return `STRUCT<${typeSpec.join(', ')}>`;
    } else if (malloyType.type === 'array') {
      if (isRepeatedRecord(malloyType)) {
        const typeSpec: string[] = [];
        for (const f of malloyType.fields) {
          if (isAtomic(f)) {
            typeSpec.push(`${f.name} ${this.malloyTypeToSQLType(f)}`);
          }
        }
        return `ARRAY<STRUCT<${typeSpec.join(', ')}>>`;
      }
      return `ARRAY<${this.malloyTypeToSQLType(malloyType.elementTypeDef)}>`;
    }
    return malloyType.type;
  }

  sqlTypeToMalloyType(sqlType: string): BasicAtomicTypeDef {
    // Remove trailing params
    const baseSqlType = sqlType.match(/^(\w+)/)?.at(0) ?? sqlType;
    return (
      bqToMalloyTypes[baseSqlType.toUpperCase()] ?? {
        type: 'sql native',
        rawType: sqlType.toLowerCase(),
      }
    );
  }

  castToString(expression: string): string {
    return `CAST(${expression} as STRING)`;
  }

  concat(...values: string[]): string {
    return values.join(' || ');
  }

  validateTypeName(sqlType: string): boolean {
    // Letters:              BIGINT
    // Numbers:              INT8
    // Spaces,
    // Parentheses, Commas:  NUMERIC(5, 2)
    // Angle Brackets:       ARRAY<INT64>
    return sqlType.match(/^[A-Za-z\s(),<>0-9]*$/) !== null;
  }

  sqlLiteralRecord(lit: RecordLiteralNode): string {
    const ents: string[] = [];
    for (const [name, val] of Object.entries(lit.kids)) {
      const expr = val.sql || 'internal-error-literal-record';
      ents.push(`${expr} AS ${this.sqlQuoteIdentifier(name)}`);
    }
    return `STRUCT(${ents.join(',')})`;
  }

  sqlLiteralArray(lit: ArrayLiteralNode): string {
    const array = lit.kids.values.map(val => val.sql);
    return '[' + array.join(',') + ']';
  }
}
