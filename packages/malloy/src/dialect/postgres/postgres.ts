/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {indent} from '../../model/utils';
import type {
  Sampling,
  AtomicTypeDef,
  TypecastExpr,
  MeasureTimeExpr,
  BasicAtomicTypeDef,
  RecordLiteralNode,
  ArrayLiteralNode,
  TimestampUnit,
  ExtractUnit,
} from '../../model/malloy_types';
import {
  isRepeatedRecord,
  isSamplingEnable,
  isSamplingPercent,
  isSamplingRows,
  TD,
} from '../../model/malloy_types';
import type {DialectFunctionOverloadDef} from '../functions';
import {expandOverrideMap, expandBlueprintMap} from '../functions';
import {
  turtleGroupSetCondition,
  type CompiledOrderBy,
  type ArrayQuerySupport,
  type DialectFieldList,
  type FieldReferenceType,
  type QueryInfo,
  type CivilTime,
} from '../dialect';
import {PostgresBase, timeExtractMap} from '../pg_impl';
import {POSTGRES_DIALECT_FUNCTIONS} from './dialect_functions';
import {POSTGRES_MALLOY_STANDARD_OVERLOADS} from './function_overrides';

const pgMakeIntervalMap: Record<string, string> = {
  'year': 'years',
  'month': 'months',
  'week': 'weeks',
  'day': 'days',
  'hour': 'hours',
  'minute': 'mins',
  'second': 'secs',
};

const inSeconds: Record<string, number> = {
  'second': 1,
  'minute': 60,
  'hour': 3600,
  'day': 24 * 3600,
  'week': 7 * 24 * 3600,
};

// TODO there needs be an audit of this data structure
const postgresToMalloyTypes: {[key: string]: BasicAtomicTypeDef} = {
  'character varying': {type: 'string'},
  'name': {type: 'string'},
  'text': {type: 'string'},
  'date': {type: 'date'},
  'integer': {type: 'number', numberType: 'integer'},
  'bigint': {type: 'number', numberType: 'bigint'},
  'double precision': {type: 'number', numberType: 'float'},
  'timestamp without time zone': {type: 'timestamp'},
  'timestamp with time zone': {type: 'timestamptz'},
  'timestamptz': {type: 'timestamptz'},
  'oid': {type: 'string'},
  'boolean': {type: 'boolean'},
  'timestamp': {type: 'timestamp'},
  '"char"': {type: 'string'},
  'character': {type: 'string'},
  'smallint': {type: 'number', numberType: 'integer'},
  'xid': {type: 'string'},
  'real': {type: 'number', numberType: 'float'},
  'interval': {type: 'string'},
  'inet': {type: 'string'},
  'regtype': {type: 'string'},
  'numeric': {type: 'number', numberType: 'float'},
  'bytea': {type: 'string'},
  'pg_ndistinct': {type: 'number', numberType: 'integer'},
  'varchar': {type: 'string'},
};

export class PostgresDialect extends PostgresBase {
  name = 'postgres';
  defaultNumberType = 'DOUBLE PRECISION';
  udfPrefix = 'pg_temp.__udf';
  hasFinalStage = true;
  divisionIsInteger = true;
  unnestWithNumbers = false;
  defaultSampling = {rows: 50000};
  supportUnnestArrayAgg = true;
  // A query on an array computes one value, as a correlated subquery:
  // Postgres has no list lambdas.
  arrayQueries: ArrayQuerySupport = {value: 'subquery', arrays: false};
  supportsAggDistinct = true;
  supportsCTEinCoorelatedSubQueries = true;
  supportsSafeCast = false;
  dontUnionIndex = false;
  supportsQualify = false;
  supportsNesting = true;
  supportsNestedProjectionLimit = true;
  experimental = false;
  readsNestedData = false;
  supportsComplexFilteredSources = false;
  compoundObjectInSchema = false;
  likeEscape = false;
  maxIdentifierLength = 63;

  // Postgres bare-identifier continuation allows `$` (verified against
  // the live engine: `postgres.table('foo$bar')` resolves successfully).
  override tablePathBareIdentRegex = /^[A-Za-z_][A-Za-z0-9_$]*/;

  sqlGroupSetTable(groupSetCount: number): string {
    return `CROSS JOIN GENERATE_SERIES(0,${groupSetCount},1) as group_set`;
  }

  sqlAnyValue(groupSet: number, fieldName: string): string {
    return `MAX(${fieldName})`;
  }

  mapFields(fieldList: DialectFieldList): string {
    return fieldList
      .map(
        f =>
          `\n  ${f.sqlExpression}${
            f.typeDef.type === 'number' ? `::${this.defaultNumberType}` : ''
          } as ${this.sqlQuoteIdentifier(f.rawName)}`
      )
      .join(', ');
  }

  sqlAggregateTurtle(
    groupSet: number | undefined,
    fieldList: DialectFieldList,
    orderBy: CompiledOrderBy[] | undefined,
    limit?: number,
    filterSQL?: string
  ): string {
    const fields = this.mapFields(fieldList);
    const orderByClause = orderBy ? this.sqlTurtleOrderByClause(orderBy) : '';
    const cond = turtleGroupSetCondition(groupSet, filterSQL);
    const filterClause = cond ? ` FILTER (WHERE ${cond})` : '';
    const arrayAgg = `(ARRAY_AGG((SELECT TO_JSONB(__x) FROM (SELECT ${fields}\n  ) as __x) ${orderByClause} )${filterClause})`;
    // Slice the native ARRAY (1-based, inclusive) before TO_JSONB turns it into
    // a single jsonb value — a jsonb scalar can't be range-sliced.
    const limited = limit !== undefined ? `${arrayAgg}[1:${limit}]` : arrayAgg;
    return `COALESCE(TO_JSONB(${limited}),'[]'::JSONB)`;
  }

  sqlAnyValueTurtle(groupSet: number, fieldList: DialectFieldList): string {
    const fields = fieldList
      .map(f => `${f.sqlExpression} as ${this.sqlQuoteIdentifier(f.rawName)}`)
      .join(', ');
    return `ANY_VALUE(CASE WHEN group_set=${groupSet} THEN STRUCT(${fields}))`;
  }

  sqlAnyValueLastTurtle(
    name: string,
    groupSet: number,
    sqlName: string
  ): string {
    return `(ARRAY_AGG(${name}) FILTER (WHERE group_set=${groupSet} AND ${name} IS NOT NULL))[1] as ${sqlName}`;
  }

  sqlCoaleseMeasuresInline(
    groupSet: number,
    fieldList: DialectFieldList
  ): string {
    const fields = this.mapFields(fieldList);
    // A row of NULLs, as the record above is a row: a function call would
    // take two arguments per field, and Postgres allows 100.
    const nullValues = fieldList
      .map(f => `NULL as ${this.sqlQuoteIdentifier(f.rawName)}`)
      .join(', ');
    return `COALESCE(TO_JSONB((ARRAY_AGG((SELECT __x FROM (SELECT ${fields}) as __x)) FILTER (WHERE group_set=${groupSet}))[1]), (SELECT TO_JSONB(__x) FROM (SELECT ${nullValues}) as __x))`;
  }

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
        return `LEFT JOIN UNNEST(ARRAY((SELECT jsonb_build_object('__row_id', row_number() over (), 'value', v) FROM JSONB_ARRAY_ELEMENTS(TO_JSONB(${source})) as v))) as ${alias} ON true`;
      } else {
        return `LEFT JOIN UNNEST(ARRAY((SELECT jsonb_build_object('value', v) FROM JSONB_ARRAY_ELEMENTS(TO_JSONB(${source})) as v))) as ${alias} ON true`;
      }
    } else if (needDistinctKey) {
      // return `UNNEST(ARRAY(( SELECT AS STRUCT GENERATE_UUID() as __distinct_key, * FROM UNNEST(${source})))) as ${alias}`;
      // The key is `__row_id`, as sqlFieldReference reads it.
      return `LEFT JOIN UNNEST(ARRAY((SELECT jsonb_build_object('__row_id', row_number() over())|| __xx::jsonb as b FROM  JSONB_ARRAY_ELEMENTS(${source}) __xx ))) as ${alias} ON true`;
    } else {
      // return `CROSS JOIN LATERAL JSONB_ARRAY_ELEMENTS(${source}) as ${alias}`;
      return `LEFT JOIN JSONB_ARRAY_ELEMENTS(${source}) as ${alias} ON true`;
    }
  }

  sqlSumDistinctHashedKey(sqlDistinctKey: string): string {
    return `('x' || MD5(${sqlDistinctKey}::varchar))::bit(64)::bigint::DECIMAL(65,0)  *18446744073709551616 + ('x' || SUBSTR(MD5(${sqlDistinctKey}::varchar),17))::bit(64)::bigint::DECIMAL(65,0)`;
  }

  sqlGenerateUUID(): string {
    return 'GEN_RANDOM_UUID()';
  }

  sqlFieldReference(
    parentAlias: string,
    parentType: FieldReferenceType,
    childName: string,
    childType: string
  ): string {
    if (parentType === 'nest source') {
      // A nest source's element is its `value` column
      // (sqlUnnestPipelineHead), which a distinct key's wrapper keeps.
      parentAlias = `${parentAlias}.value`;
    }
    if (childName === '__row_id') {
      return `(${parentAlias}->>'__row_id')`;
    }
    if (parentType !== 'table') {
      const nameLit = this.sqlLiteralString(childName);
      let ret = `JSONB_EXTRACT_PATH_TEXT(${parentAlias},${nameLit})`;
      switch (childType) {
        case 'string':
          break;
        case 'number':
          ret = `${ret}::double precision`;
          break;
        case 'boolean':
          ret = `${ret}::boolean`;
          break;
        case 'timestamptz':
          ret = `${ret}::timestamptz`;
          break;
        case 'struct':
        case 'array':
        case 'record':
        case 'array[record]':
        case 'sql native':
          ret = `JSONB_EXTRACT_PATH(${parentAlias},${nameLit})`;
          break;
      }
      return ret;
    } else {
      const child = this.sqlQuoteIdentifier(childName);
      return `${parentAlias}.${child}`;
    }
  }

  // The head of a query over an array. Nested records are JSONB, and an
  // array of scalars, which may be a native array, is made JSONB and each
  // element wrapped as {"value": v}, the way sqlUnnestAlias does. Each
  // head's element is a JSONB column named `value`, as
  // JSONB_ARRAY_ELEMENTS's is, so that it survives the wrapper which adds a
  // distinct key to a query's source (`QueryQuery.generateSQLJoins`).
  sqlUnnestPipelineHead(
    isSingleton: boolean,
    sourceSQLExpression: string,
    _fieldList?: DialectFieldList,
    isScalarArray = false
  ): string {
    if (isSingleton) {
      return `(SELECT __e AS value FROM UNNEST(ARRAY((SELECT ${sourceSQLExpression}))) AS __e)`;
    } else if (isScalarArray) {
      return `(SELECT JSONB_BUILD_OBJECT('value', __v) AS value FROM JSONB_ARRAY_ELEMENTS(TO_JSONB(${sourceSQLExpression})) AS __v)`;
    } else {
      return `JSONB_ARRAY_ELEMENTS(${sourceSQLExpression})`;
    }
  }

  sqlCreateFunction(id: string, funcText: string): string {
    return `CREATE FUNCTION ${id}(JSONB) RETURNS JSONB AS $$\n${indent(
      funcText
    )}\n$$ LANGUAGE SQL;\n`;
  }

  //
  sqlCreateFunctionCombineLastStage(lastStageName: string): string {
    const list = this.sqlArrayOrEmpty(`JSONB_AGG(${lastStageName})`);
    return `SELECT ${list} FROM ${lastStageName}\n`;
  }

  sqlArrayOrEmpty(arraySQL: string): string {
    return `COALESCE(${arraySQL}, '[]'::JSONB)`;
  }

  sqlCreateFunctionCombineLastStageRecord(lastStageName: string): string {
    return `SELECT TO_JSONB(${lastStageName}) FROM ${lastStageName}\n`;
  }

  sqlFinalStage(lastStageName: string, _fields: string[]): string {
    return `SELECT row_to_json(finalStage) as row FROM ${lastStageName} AS finalStage`;
  }

  sqlSelectAliasAsStruct(alias: string): string {
    return `ROW(${alias})`;
  }

  // The simple way to do this is to add a comment on the table
  //  with the expiration time. https://www.postgresql.org/docs/current/sql-comment.html
  //  and have a reaper that read comments.
  sqlCreateTableAsSelect(_tableName: string, _sql: string): string {
    throw new Error('Not implemented Yet');
  }

  sqlOffsetTime(
    expr: string,
    op: '+' | '-',
    magnitude: string,
    unit: TimestampUnit,
    _civilType: CivilTime
  ): string {
    // Convert quarter/week to supported units
    let offsetUnit = unit;
    let offsetMag = magnitude;
    if (unit === 'quarter') {
      offsetUnit = 'month';
      offsetMag = `(${magnitude})*3`;
    } else if (unit === 'week') {
      offsetUnit = 'day';
      offsetMag = `(${magnitude})*7`;
    }

    // Map to make_interval parameter name
    const intervalParam = pgMakeIntervalMap[offsetUnit];
    const interval = `make_interval(${intervalParam}=>(${offsetMag})::integer)`;
    return `(${expr} ${op} ${interval})`;
  }

  sqlCast(qi: QueryInfo, cast: TypecastExpr): string {
    if (cast.safe) {
      throw new Error("Postgres dialect doesn't support Safe Cast");
    }
    return super.sqlCast(qi, cast);
  }

  sqlMeasureTimeExpr(df: MeasureTimeExpr): string {
    const from = df.kids.left;
    const to = df.kids.right;
    let lVal = from.sql;
    let rVal = to.sql;
    if (
      TD.isDate(from.typeDef) &&
      TD.isDate(to.typeDef) &&
      ['week', 'month', 'quarter', 'year'].includes(df.units)
    ) {
      const earlier = `LEAST(${lVal}, ${rVal})`;
      const later = `GREATEST(${lVal}, ${rVal})`;
      const age = `AGE(${later}, ${earlier})`;
      const months = `(EXTRACT(YEAR FROM ${age}) * 12 + EXTRACT(MONTH FROM ${age}))`;
      let measured: string;
      if (df.units === 'week') {
        measured = `TRUNC((${later} - ${earlier}) / 7.0)`;
      } else if (df.units === 'month') {
        measured = months;
      } else if (df.units === 'quarter') {
        measured = `TRUNC(${months} / 3.0)`;
      } else {
        measured = `EXTRACT(YEAR FROM ${age})`;
      }
      return `CASE
        WHEN ${lVal} IS NULL OR ${rVal} IS NULL THEN NULL
        WHEN ${rVal} >= ${lVal} THEN ${measured}
        ELSE -(${measured})
      END`;
    }
    if (inSeconds[df.units]) {
      lVal = `EXTRACT(EPOCH FROM ${lVal})`;
      rVal = `EXTRACT(EPOCH FROM ${rVal})`;
      const duration = `${rVal}-${lVal}`;
      return df.units === 'second'
        ? `FLOOR(${duration})`
        : `FLOOR((${duration})/${inSeconds[df.units].toString()}.0)`;
    }
    throw new Error(`Unknown or unhandled postgres time unit: ${df.units}`);
  }

  // This looks like a partial implementation of a method similar to how DuckDB
  // does symmetric aggregates, which was abandoned. Leaving it in here for now
  // in case the original author wants to pick it up again.
  // sqlSumDistinct(key: string, value: string, funcName: string): string {
  //   // return `sum_distinct(list({key:${key}, val: ${value}}))`;
  //   return `(
  //     SELECT ${funcName}((a::json->>'f2')::DOUBLE PRECISION) as value
  //     FROM (
  //       SELECT UNNEST(array_agg(distinct row_to_json(row(${key},${value}))::text)) a
  //     ) a
  //   )`;
  // }

  sqlSumDistinct(key: string, value: string, funcName: 'SUM' | 'AVG'): string {
    const hashKey = this.sqlSumDistinctHashedKey(key);

    // PostgreSQL requires CAST to NUMERIC before ROUND, which is different
    // than the generic implementation of sqlSumDistinct, but is OK in
    // PostgreSQL because NUMERIC has arbitrary precision.
    // The sum stays NUMERIC so later stages and derived expressions see the
    // exact value. A DOUBLE PRECISION cast would keep only ~16 digits. The
    // ROUND(..., 9) leaves a scale of 9, which would show up in string
    // conversions as trailing zeros; trim_scale removes it.
    const roundedValue = `ROUND(CAST(COALESCE(${value}, 0) AS NUMERIC), 9)`;
    const sumSQL = `SUM(DISTINCT ${roundedValue} + ${hashKey}) - SUM(DISTINCT ${hashKey})`;
    const ret = `trim_scale(${sumSQL})`;

    if (funcName === 'SUM') {
      return ret;
    }
    return `trim_scale((${sumSQL})/NULLIF(COUNT(DISTINCT CASE WHEN ${value} IS NOT NULL THEN ${key} END), 0))`;
  }

  // TODO this does not preserve the types of the arguments, meaning we have to hack
  // around this in the definitions of functions that use this to cast back to the correct
  // type (from text). See the postgres implementation of stddev.
  sqlAggDistinct(
    key: string,
    values: string[],
    func: (valNames: string[]) => string
  ): string {
    return `(
      SELECT ${func(values.map((v, i) => `(a::json->>'f${i + 2}')`))} as value
      FROM (
        SELECT UNNEST(array_agg(distinct row_to_json(row(${key},${values.join(
          ','
        )}))::text)) a
      ) a
    )`;
  }

  sqlSampleTable(tableSQL: string, sample: Sampling | undefined): string {
    if (sample !== undefined) {
      if (isSamplingEnable(sample) && sample.enable) {
        sample = this.defaultSampling;
      }
      if (isSamplingRows(sample)) {
        return `(SELECT * FROM ${tableSQL} TABLESAMPLE SYSTEM_ROWS(${sample.rows}))`;
      } else if (isSamplingPercent(sample)) {
        return `(SELECT * FROM ${tableSQL} TABLESAMPLE SYSTEM (${sample.percent}))`;
      }
    }
    return tableSQL;
  }

  sqlOrderBy(orderTerms: string[]): string {
    return `ORDER BY ${orderTerms.map(t => `${t} NULLS LAST`).join(',')}`;
  }

  getDialectFunctionOverrides(): {
    [name: string]: DialectFunctionOverloadDef[];
  } {
    return expandOverrideMap(POSTGRES_MALLOY_STANDARD_OVERLOADS);
  }

  getDialectFunctions(): {[name: string]: DialectFunctionOverloadDef[]} {
    return expandBlueprintMap(POSTGRES_DIALECT_FUNCTIONS);
  }

  malloyTypeToSQLType(malloyType: AtomicTypeDef): string {
    if (malloyType.type === 'number') {
      if (malloyType.numberType === 'integer') {
        return 'integer';
      } else if (malloyType.numberType === 'bigint') {
        return 'bigint';
      } else {
        return 'double precision';
      }
    } else if (malloyType.type === 'string') {
      return 'varchar';
    } else if (malloyType.type === 'record') {
      throw new Error('PostgreSQL does not support CAST to record type');
    } else if (malloyType.type === 'array') {
      if (isRepeatedRecord(malloyType)) {
        throw new Error('PostgreSQL does not support CAST to array of records');
      }
      return `${this.malloyTypeToSQLType(malloyType.elementTypeDef)}[]`;
    }
    return malloyType.type;
  }

  sqlTypeToMalloyType(rawSqlType: string): BasicAtomicTypeDef {
    const sqlType = rawSqlType.toLowerCase();
    // Remove trailing params
    const baseSqlType = sqlType.match(/^([\w\s]+)/)?.at(0) ?? sqlType;
    return (
      postgresToMalloyTypes[baseSqlType.trim().toLowerCase()] ?? {
        type: 'sql native',
        rawType: sqlType,
      }
    );
  }

  castToString(expression: string): string {
    return `CAST(${expression} as VARCHAR)`;
  }

  concat(...values: string[]): string {
    return values.join(' || ');
  }

  validateTypeName(sqlType: string): boolean {
    // Letters:              BIGINT
    // Numbers:              INT8
    // Spaces:               TIMESTAMP WITH TIME ZONE
    // Parentheses, Commas:  NUMERIC(5, 2)
    // Square Brackets:      INT64[]
    return sqlType.match(/^[A-Za-z\s(),[\]0-9]*$/) !== null;
  }

  sqlLiteralRecord(lit: RecordLiteralNode): string {
    const props: string[] = [];
    for (const [kName, kVal] of Object.entries(lit.kids)) {
      props.push(`${this.sqlLiteralString(kName)},${kVal.sql}`);
    }
    return `JSONB_BUILD_OBJECT(${props.join(', ')})`;
  }

  sqlLiteralArray(lit: ArrayLiteralNode): string {
    const array = lit.kids.values.map(val => val.sql);
    return 'JSONB_BUILD_ARRAY(' + array.join(',') + ')';
  }

  sqlCivilExtract(
    expr: string,
    units: ExtractUnit,
    _civilType: CivilTime
  ): string {
    // PostgreSQL before 14 returns a double precision for EXTRACT, cast to integer
    // since it is common to pass an extraction to mod ( like in fitler expressions )
    const extracted = `EXTRACT(${timeExtractMap[units] || units} FROM ${expr})::integer`;
    return units === 'day_of_week' ? `(${extracted}+1)` : `(${extracted})`;
  }
}
