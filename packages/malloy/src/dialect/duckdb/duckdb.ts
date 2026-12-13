/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {
  Sampling,
  RelationSnapshot,
  AtomicTypeDef,
  RegexMatchExpr,
  MeasureTimeExpr,
  BasicAtomicTypeDef,
  RecordLiteralNode,
  OrderBy,
  TimestampUnit,
} from '../../model/malloy_types';
import {
  isAtomic,
  isRepeatedRecord,
  isSamplingEnable,
  isSamplingPercent,
  isSamplingRows,
  TD,
  mkFieldDef,
} from '../../model/malloy_types';
import {indent} from '../../model/utils';
import type {DialectFunctionOverloadDef} from '../functions';
import {expandOverrideMap, expandBlueprintMap} from '../functions';
import {flattenNested} from '../array_lambdas';
import type {
  ArrayAggregate,
  ArrayQuerySupport,
  CivilTime,
  CompiledOrderBy,
  DialectFieldList,
  FieldReferenceType,
  IntegerTypeMapping,
} from '../dialect';
import {
  inDays,
  MIN_INT32,
  MAX_INT32,
  MIN_INT128,
  MAX_INT128,
  turtleGroupSetCondition,
} from '../dialect';
import {PostgresBase} from '../pg_impl';
import {DUCKDB_DIALECT_FUNCTIONS} from './dialect_functions';
import {DUCKDB_MALLOY_STANDARD_OVERLOADS} from './function_overrides';
import type {TinyToken} from '../tiny_parser';
import {TinyParseError, TinyParser} from '../tiny_parser';
import type {ValidateTablePathResult} from '../table-path';
import {validateDuckDBTablePath} from './table-path-parser';

// DuckDB 1.3 added `lambda x: body`; 2.0 refuses the older `x -> body`.
function duckdbLambda(param: string, body: string): string {
  return `lambda ${param}: ${body}`;
}

// need to refactor runSQL to take a SQLBlock instead of just a sql string.
const hackSplitComment = '-- hack: split on this';

const duckDBToMalloyTypes: {[key: string]: BasicAtomicTypeDef} = {
  'BIGINT': {type: 'number', numberType: 'bigint'},
  'INTEGER': {type: 'number', numberType: 'integer'},
  'TINYINT': {type: 'number', numberType: 'integer'},
  'SMALLINT': {type: 'number', numberType: 'integer'},
  'UBIGINT': {type: 'number', numberType: 'bigint'},
  'UINTEGER': {type: 'number', numberType: 'integer'},
  'UTINYINT': {type: 'number', numberType: 'integer'},
  'USMALLINT': {type: 'number', numberType: 'integer'},
  'HUGEINT': {type: 'number', numberType: 'bigint'},
  'UHUGEINT': {type: 'number', numberType: 'bigint'},
  'DOUBLE': {type: 'number', numberType: 'float'},
  'FLOAT': {type: 'number', numberType: 'float'},
  'VARCHAR': {type: 'string'},
  'DATE': {type: 'date'},
  'TIMESTAMP': {type: 'timestamp'},
  'TIME': {type: 'string'},
  'DECIMAL': {type: 'number', numberType: 'float'},
  'BOOLEAN': {type: 'boolean'},
};

export class DuckDBDialect extends PostgresBase {
  name = 'duckdb';
  experimental = false;
  defaultNumberType = 'DOUBLE';
  hasFinalStage = false;
  // Both DuckDB connections return integers too large for a JS number as strings
  supportsBigIntPrecision = true;
  divisionIsInteger = true;
  unnestWithNumbers = false;
  defaultSampling = {rows: 50000};
  supportUnnestArrayAgg = true;
  // An aggregate is computed with list functions; any other query on an
  // array is a correlated subquery over UNNEST.
  arrayQueries: ArrayQuerySupport = {
    value: 'lambdas',
    innerLambdaReadsOuter: true,
    arrays: true,
  };
  supportsAggDistinct = true;
  supportsCTEinCoorelatedSubQueries = true;
  dontUnionIndex = true;
  supportsQualify = true;
  supportsSafeCast = true;
  supportsNesting = true;
  supportsNestedProjectionLimit = true;
  supportsCountApprox = true;

  // DuckDB UNNEST in LATERAL JOINs doesn't preserve array element order
  requiresExplicitUnnestOrdering = true;

  // DuckDB: 32-bit INTEGER is safe, larger integers need bigint
  override integerTypeMappings: IntegerTypeMapping[] = [
    {min: BigInt(MIN_INT32), max: BigInt(MAX_INT32), numberType: 'integer'},
    {min: MIN_INT128, max: MAX_INT128, numberType: 'bigint'},
  ];

  // hack until they support temporary macros.
  get udfPrefix(): string {
    return `__udf${Math.floor(Math.random() * 100000)}`;
  }

  // DuckDB's table-path grammar is too rich for the shared ANSI parser
  // (it has file-path and explicit-single-quoted-literal branches in
  // addition to dotted identifier paths). See
  // `duckdb/table-path-parser.ts` for the grammar.
  override sqlValidateTableName(input: string): ValidateTablePathResult {
    return validateDuckDBTablePath(input);
  }

  sqlGroupSetTable(groupSetCount: number): string {
    return `CROSS JOIN (SELECT UNNEST(GENERATE_SERIES(0,${groupSetCount},1)) as group_set  ) as group_set`;
  }

  sqlAnyValue(groupSet: number, fieldName: string): string {
    return `FIRST(${fieldName}) FILTER (WHERE ${fieldName} IS NOT NULL)`;
  }

  // DuckDB WASM has an issue with returning invalid DecimalBigNum
  // values unless we explicitly cast to DOUBLE
  override sqlLiteralNumber(literal: string): string {
    return literal.includes('.')
      ? `${literal}::${this.defaultNumberType}`
      : literal;
  }

  mapFields(fieldList: DialectFieldList): string {
    return fieldList.join(', ');
  }

  sqlAggregateTurtle(
    groupSet: number | undefined,
    fieldList: DialectFieldList,
    orderBy: CompiledOrderBy[] | undefined,
    limit?: number,
    filterSQL?: string
  ): string {
    const fields = fieldList
      .map(f => `\n  ${this.sqlQuoteIdentifier(f.rawName)}: ${f.sqlExpression}`)
      .join(', ');
    const orderByClause = orderBy ? this.sqlTurtleOrderByClause(orderBy) : '';
    const cond = turtleGroupSetCondition(groupSet, filterSQL);
    const list =
      `LIST({${fields}} ${orderByClause})` +
      (cond ? ` FILTER (WHERE ${cond})` : '');
    // A projection nest's limit is applied by slicing the aggregated array
    // (duckdb lists are 1-based, inclusive).
    const limited = limit !== undefined ? `(${list})[1:${limit}]` : list;
    return `COALESCE(${limited},[])`;
  }

  sqlAnyValueTurtle(groupSet: number, fieldList: DialectFieldList): string {
    const fields = fieldList
      .map(f => `${this.sqlQuoteIdentifier(f.rawName)}:=${f.sqlExpression}`)
      .join(', ');
    return `ANY_VALUE(CASE WHEN group_set=${groupSet} THEN STRUCT_PACK(${fields}) END)`;
  }

  sqlAnyValueLastTurtle(
    name: string,
    groupSet: number,
    sqlName: string
  ): string {
    return `MAX(CASE WHEN group_set=${groupSet} THEN ${name} END) as ${sqlName}`;
  }

  sqlCoaleseMeasuresInline(
    groupSet: number,
    fieldList: DialectFieldList
  ): string {
    const fields = fieldList
      .map(f => `${this.sqlQuoteIdentifier(f.rawName)}: ${f.sqlExpression} `)
      .join(', ');
    const nullValues = fieldList
      .map(f => `${this.sqlQuoteIdentifier(f.rawName)}: NULL`)
      .join(', ');

    return `COALESCE(FIRST({${fields}}) FILTER(WHERE group_set=${groupSet}), {${nullValues}})`;
  }

  // sqlUnnestAlias(
  //   source: string,
  //   alias: string,
  //   _fieldList: DialectFieldList,
  //   _needDistinctKey: boolean
  // ): string {
  //   return `LEFT JOIN (select UNNEST(generate_series(1,
  //       100000, --
  //       -- (SELECT genres_length FROM movies limit 1),
  //       1)) as __row_id) as ${alias} ON  ${alias}.__row_id <= array_length(${source})`;
  //   // When DuckDB supports lateral joins...
  //   //return `,(select UNNEST(generate_series(1, length(${source}),1))) as ${alias}(__row_id)`;
  // }

  sqlUnnestAlias(
    source: string,
    alias: string,
    _fieldList: DialectFieldList,
    _needDistinctKey: boolean,
    _isArray: boolean,
    isInNestedPipeline: boolean
  ): string {
    if (this.unnestWithNumbers) {
      // Duckdb can't unnest in a coorelated subquery at the moment so we hack it.
      const arrayLen = isInNestedPipeline
        ? '100000'
        : `array_length(${source})`;
      return `LEFT JOIN (select UNNEST(generate_series(1,
        ${arrayLen},
        1)) as __row_id) as ${alias} ON  ${alias}.__row_id <= array_length(${source})`;
    }
    // DuckDB runs a LEFT JOIN LATERAL as a delim join, hashing every row,
    // array included, to unnest the distinct ones and join them back, which
    // costs several times what the unnest does. A CROSS JOIN LATERAL over a
    // select-list UNNEST is rewritten into a plain unnest of each row. The
    // CASE keeps a row with an empty or null array, once, with a null element
    // and row number, as the LEFT JOIN did. The two UNNESTs run in step, so
    // each element is paired with its position.
    const keep = `LEN(${source}) > 0`;
    const elements = `CASE WHEN ${keep} THEN ${source} ELSE [NULL] END`;
    const rowIds = `CASE WHEN ${keep} THEN GENERATE_SERIES(1, LEN(${source})) ELSE [NULL] END`;
    return `CROSS JOIN LATERAL (SELECT UNNEST(${elements}) AS ${alias}, UNNEST(${rowIds}) AS __row_id) AS ${alias}_outer`;
  }

  // The element is the column `alias`. The row number is read as a member of
  // `alias_outer`, so it goes out as a struct of that name, and goes out
  // always: unnested rows are ordered by it whether or not a key needs it.
  sqlSelectUnnestedArray(
    alias: string,
    _fieldList: DialectFieldList,
    _needDistinctKey: boolean,
    _isArray: boolean
  ): Map<string, string> {
    const rowId = this.sqlFieldReference(alias, 'table', '__row_id', 'string');
    return new Map([
      [alias, alias],
      [`${alias}_outer`, `STRUCT_PACK(${rowId})`],
    ]);
  }

  sqlSumDistinctHashedKey(_sqlDistinctKey: string): string {
    throw new Error(
      'DuckDB sums distinct rows without a hash, so asking it for one is a bug in the compiler'
    );
  }

  sqlGenerateUUID(): string {
    return 'GEN_RANDOM_UUID()';
  }

  sqlDateToString(sqlDateExp: string): string {
    return `(${sqlDateExp})::date::varchar`;
  }

  sqlFieldReference(
    parentAlias: string,
    parentType: FieldReferenceType,
    childName: string,
    _childType: string
  ): string {
    // LTNOTE: hack, in duckdb we can't have structs as tables so we kind of simulate it.
    if (!this.unnestWithNumbers && childName === '__row_id') {
      return `${parentAlias}_outer.__row_id`;
    } else if (
      parentType === 'array[scalar]' ||
      parentType === 'element[scalar]'
    ) {
      return parentAlias;
    } else {
      return `${parentAlias}.${this.sqlQuoteIdentifier(childName)}`;
    }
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
    const name = isScalarArray ? this.sqlQuoteIdentifier('value') : 'base';
    return `(SELECT UNNEST(${p}) as ${name})`;
  }

  // DuckDB runs a correlated subquery over UNNEST as a full unnest and join,
  // so a query on an array which is one aggregate is computed with list
  // functions instead.
  sqlArrayAggregate(aggregate: ArrayAggregate): string {
    const {
      source,
      element,
      function: func,
      value,
      filter,
      resultType,
    } = aggregate;
    const flat = flattenNested(aggregate, {
      filter: 'LIST_FILTER',
      transform: 'LIST_TRANSFORM',
      flatten: 'FLATTEN',
      empty: '[]',
      lambda: duckdbLambda,
    });
    if (flat) {
      return this.sqlArrayAggregate({...flat, function: func, resultType});
    }
    const elements = filter
      ? `LIST_FILTER(${source}, ${duckdbLambda(element, filter)})`
      : source;
    const values = value
      ? `LIST_TRANSFORM(${elements}, ${duckdbLambda(element, value)})`
      : elements;
    switch (func) {
      case 'count':
        return `COALESCE(LEN(${elements}), 0)`;
      case 'distinct':
        return `COALESCE(LIST_UNIQUE(${values}), 0)`;
      case 'sum':
        return `COALESCE(LIST_SUM(${values}), 0)`;
      case 'avg':
        return `LIST_AVG(${values})`;
      case 'min':
        return `LIST_MIN(${values})`;
      case 'max':
        return `LIST_MAX(${values})`;
    }
  }

  // LIST() over no rows is null.
  sqlArrayOrEmpty(arraySQL: string): string {
    return `COALESCE(${arraySQL}, [])`;
  }

  sqlCreateFunction(id: string, funcText: string): string {
    return `DROP MACRO IF EXISTS ${id}; \n${hackSplitComment}\n CREATE MACRO ${id}(_param) AS (\n${indent(
      funcText
    )}\n);\n${hackSplitComment}\n`;
  }

  sqlCreateFunctionCombineLastStage(
    lastStageName: string,
    dialectFieldList: DialectFieldList,
    orderBy: OrderBy[] | undefined
  ): string {
    const o = this.sqlCombineLastStageOrderBy(orderBy, dialectFieldList);
    const list = `LIST(STRUCT_PACK(${dialectFieldList
      .map(d => this.sqlQuoteIdentifier(d.rawName))
      .join(',')})${o})`;
    return `SELECT ${this.sqlArrayOrEmpty(list)} FROM ${lastStageName}\n`;
  }

  sqlCreateFunctionCombineLastStageRecord(
    lastStageName: string,
    dialectFieldList: DialectFieldList
  ): string {
    return `SELECT STRUCT_PACK(${dialectFieldList
      .map(d => this.sqlQuoteIdentifier(d.rawName))
      .join(',')}) FROM ${lastStageName}\n`;
  }

  sqlSelectAliasAsStruct(
    alias: string,
    dialectFieldList: DialectFieldList
  ): string {
    return `STRUCT_PACK(${dialectFieldList
      .map(d => `${alias}.${this.sqlQuoteIdentifier(d.rawName)}`)
      .join(', ')})`;
  }

  // The simple way to do this is to add a comment on the table
  //  with the expiration time. https://www.postgresql.org/docs/current/sql-comment.html
  //  and have a reaper that read comments.
  sqlCreateTableAsSelect(_tableName: string, _sql: string): string {
    throw new Error('Not implemented Yet');
  }

  sqlSumDistinct(key: string, value: string, funcName: 'SUM' | 'AVG'): string {
    // return `sum_distinct(list({key:${key}, val: ${value}}))`;
    return `(
      SELECT ${funcName}(a.val) as value
      FROM (
        SELECT UNNEST(list(distinct {key:${key}, val: ${value}})) a
      )
    )`;
  }

  sqlAggDistinct(
    key: string,
    values: string[],
    func: (valNames: string[]) => string
  ): string {
    return `(
      SELECT ${func(values.map((v, i) => `a.val${i}`))} as value
      FROM (
        SELECT UNNEST(list(distinct {key:${key}, ${values
          .map((v, i) => `val${i}: ${v}`)
          .join(',')}})) a
      )
    )`;
  }

  // sqlSumDistinct(key: string, value: string): string {
  //   const _factor = 32;
  //   const precision = 0.000001;
  //   const keySQL = `md5_number_lower(${key}::varchar)::int128`;
  //   return `
  //   (SUM(DISTINCT ${keySQL} + FLOOR(IFNULL(${value},0)/${precision})::int128) -  SUM(DISTINCT ${keySQL}))*${precision}
  //   `;
  // }

  // DuckLake time travel: a snapshot version or an instant.
  sqlTableSnapshot(
    tablePath: string,
    snapshot: RelationSnapshot
  ): string | undefined {
    if ('version' in snapshot) {
      return `${tablePath} AT (VERSION => ${snapshot.version})`;
    }
    if ('timestamp' in snapshot) {
      return `${tablePath} AT (TIMESTAMP => TIMESTAMPTZ '${snapshot.timestamp}')`;
    }
    return undefined;
  }

  // default duckdb to sampling 50K rows.
  sqlSampleTable(tableSQL: string, sample: Sampling | undefined): string {
    if (sample !== undefined) {
      if (isSamplingEnable(sample) && sample.enable) {
        sample = this.defaultSampling;
      }
      if (isSamplingRows(sample)) {
        return `(SELECT * FROM ${tableSQL} USING SAMPLE ${sample.rows})`;
      } else if (isSamplingPercent(sample)) {
        return `(SELECT * FROM ${tableSQL} USING SAMPLE ${sample.percent} PERCENT (bernoulli))`;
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
    return expandOverrideMap(DUCKDB_MALLOY_STANDARD_OVERLOADS);
  }

  getDialectFunctions(): {[name: string]: DialectFunctionOverloadDef[]} {
    return expandBlueprintMap(DUCKDB_DIALECT_FUNCTIONS);
  }

  malloyTypeToSQLType(malloyType: AtomicTypeDef): string {
    if (malloyType.type === 'number') {
      if (malloyType.numberType === 'integer') {
        return 'integer';
      } else if (malloyType.numberType === 'bigint') {
        return 'hugeint';
      } else {
        return 'double precision';
      }
    } else if (malloyType.type === 'string') {
      return 'varchar';
    } else if (malloyType.type === 'timestamptz') {
      return 'timestamp with time zone';
    } else if (malloyType.type === 'record') {
      const typeSpec: string[] = [];
      for (const f of malloyType.fields) {
        if (isAtomic(f)) {
          typeSpec.push(
            `${this.sqlQuoteIdentifier(f.name)} ${this.malloyTypeToSQLType(f)}`
          );
        }
      }
      return `STRUCT(${typeSpec.join(', ')})`;
    } else if (malloyType.type === 'array') {
      if (isRepeatedRecord(malloyType)) {
        const typeSpec: string[] = [];
        for (const f of malloyType.fields) {
          if (isAtomic(f)) {
            typeSpec.push(
              `${this.sqlQuoteIdentifier(f.name)} ${this.malloyTypeToSQLType(f)}`
            );
          }
        }
        return `STRUCT(${typeSpec.join(', ')})[]`;
      }
      return `${this.malloyTypeToSQLType(malloyType.elementTypeDef)}[]`;
    }
    return malloyType.type;
  }

  parseDuckDBType(sqlType: string): AtomicTypeDef {
    const parser = new DuckDBTypeParser(sqlType);
    try {
      return parser.typeDef();
    } catch (e) {
      if (e instanceof TinyParseError) {
        return {type: 'sql native', rawType: sqlType};
      } else {
        throw e;
      }
    }
  }

  sqlTypeToMalloyType(rawSqlType: string): BasicAtomicTypeDef {
    const sqlType = rawSqlType.toUpperCase();
    if (sqlType === 'TIMESTAMP WITH TIME ZONE') {
      return {type: 'timestamptz'};
    }
    // Remove decimal precision
    const ddbType = sqlType.replace(/^DECIMAL\(\d+,\d+\)/g, 'DECIMAL');
    // Remove trailing params
    const baseSqlType = ddbType.match(/^(\w+)/)?.at(0) ?? ddbType;
    return (
      duckDBToMalloyTypes[baseSqlType.toUpperCase()] ?? {
        type: 'sql native',
        rawType: sqlType.toLowerCase(),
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
    // Parentheses, Commas:  DECIMAL(1, 1)
    // Brackets:             INT[ ]
    return sqlType.match(/^[A-Za-z\s(),[\]0-9]*$/) !== null;
  }

  sqlOffsetTime(
    expr: string,
    op: '+' | '-',
    magnitude: string,
    unit: TimestampUnit,
    _civilType: CivilTime
  ): string {
    // DuckDB doesn't support INTERVAL '1' WEEK, convert to days
    let offsetUnit = unit;
    let offsetMag = magnitude;
    if (unit === 'week') {
      offsetUnit = 'day';
      offsetMag = `(${magnitude})*7`;
    }

    const interval = `INTERVAL (${offsetMag}) ${offsetUnit}`;
    return `(${expr} ${op} ${interval})`;
  }

  sqlRegexpMatch(df: RegexMatchExpr): string {
    return `REGEXP_MATCHES(${df.kids.expr.sql},${df.kids.regex.sql})`;
  }

  sqlMeasureTimeExpr(df: MeasureTimeExpr): string {
    const from = df.kids.left;
    const to = df.kids.right;
    let lVal = from.sql || '';
    let rVal = to.sql || '';
    if (!inDays(df.units)) {
      if (TD.isDate(from.typeDef)) {
        lVal = `${lVal}::TIMESTAMP`;
      }
      if (TD.isDate(to.typeDef)) {
        rVal = `${rVal}::TIMESTAMP`;
      }
    }
    return `DATE_SUB('${df.units}', ${lVal}, ${rVal})`;
  }

  sqlLiteralRecord(lit: RecordLiteralNode): string {
    const pairs = Object.entries(lit.kids).map(
      ([propName, propVal]) =>
        `${this.sqlQuoteIdentifier(propName)}:${propVal.sql}`
    );
    return '{' + pairs.join(',') + '}';
  }
}

class DuckDBTypeParser extends TinyParser {
  constructor(input: string) {
    super(input, {
      /* whitespace           */ space: /^\s+/,
      /* single quoted string */ qsingle: /^'([^']|'')*'/,
      /* double quoted string */ qdouble: /^"([^"]|"")*"/,
      /* (n) size             */ size: /^\(\d+\)/,
      /* (n1,n2) precision    */ precision: /^\(\d+,\d+\)/,
      /* T[] -> array of T    */ arrayOf: /^\[]/,
      /* other punctuation    */ char: /^[,:[\]()-]/,
      /* unquoted word        */ id: /^\w+/,
    });
  }

  unquoteName(token: TinyToken): string {
    if (token.type === 'qsingle') {
      return token.text.replace("''", '');
    } else if (token.type === 'qdouble') {
      return token.text.replace('""', '');
    }
    return token.text;
  }

  sqlID(token: TinyToken) {
    return token.text.toUpperCase();
  }

  typeDef(): AtomicTypeDef {
    const wantID = this.expect('id');
    const id = this.sqlID(wantID);
    let baseType: AtomicTypeDef;
    if (id === 'VARCHAR') {
      this.match('size');
    }
    if ((id === 'DECIMAL' || id === 'NUMERIC') && this.match('precision')) {
      baseType = {type: 'number', numberType: 'float'};
    } else if (id === 'TIMESTAMP') {
      if (this.matchText('WITH', 'TIME', 'ZONE')) {
        baseType = {type: 'timestamptz'};
      } else {
        baseType = {type: 'timestamp'};
      }
    } else if (duckDBToMalloyTypes[id]) {
      baseType = duckDBToMalloyTypes[id];
    } else if (id === 'STRUCT') {
      this.expect('(');
      baseType = {type: 'record', fields: []};
      for (;;) {
        const fieldName =
          this.match('qsingle') ?? this.match('qdouble') ?? this.match('id');
        if (!fieldName) {
          if (!this.match(')')) {
            throw this.parseError('Expected identifier or ) to end STRUCT');
          }
          break;
        }
        const fieldType = this.typeDef();
        baseType.fields.push(
          mkFieldDef(fieldType, this.unquoteName(fieldName))
        );
        if (!this.match(',')) {
          this.expect(')');
          break;
        }
      }
    } else {
      if (wantID.type === 'id') {
        // unknown field type, strip all type decorations, there was a regex for this
        // in the pre-parser code, but no tests, so this is also untested
        let idEnd = wantID.cursor + wantID.text.length;
        this.match('precision');
        if (this.eof()) {
          idEnd = this.input.length;
        }
        baseType = {
          type: 'sql native',
          rawType: this.input.slice(wantID.cursor, idEnd),
        };
      } else {
        throw this.parseError('Could not understand type');
      }
    }
    while (this.match('arrayOf')) {
      if (baseType.type === 'record') {
        baseType = {
          type: 'array',
          elementTypeDef: {type: 'record_element'},
          fields: baseType.fields,
        };
      } else {
        baseType = {
          type: 'array',
          elementTypeDef: baseType,
        };
      }
    }
    return baseType;
  }
}
