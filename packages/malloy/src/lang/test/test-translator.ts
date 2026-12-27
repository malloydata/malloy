/* eslint-disable no-console */
/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {inspect} from 'util';
import type {
  ActiveJoin,
  FieldUsage,
  SQLSchemaRequest,
  DocumentLocation,
  FieldDef,
  ModelDef,
  NamedModelObject,
  PipeSegment,
  Query,
  QueryFieldDef,
  StructDef,
  TurtleDef,
  SourceDef,
  JoinBase,
  TableSourceDef,
  SQLSourceDef,
  NumberTypeDef,
  UserTypeDef,
  VirtualMap,
} from '../../model/malloy_types';
import {
  activeName,
  isQuerySegment,
  isSourceDef,
  isUserTypeDef,
  mkArrayDef,
} from '../../model/malloy_types';
import {ExpressionDef, MalloyElement} from '../ast';
import type {NameSpace} from '../ast/types/name-space';
import type {ModelEntry} from '../ast/types/model-entry';
import type {MalloyTranslation} from '../parse-malloy';
import {MalloyImportTranslator, MalloyTranslator} from '../parse-malloy';
import {Zone} from '../zone';
import type {
  DataRequestResponse,
  TranslateResponse,
} from '../translate-response';
import {StaticSourceSpace} from '../ast/field-space/static-space';
import type {Forms} from '../ast/types/forms';
import {defaultMoment} from '../ast/types/forms';
import type {ExprValue} from '../ast/types/expr-value';
import {GlobalNameSpace} from '../ast/types/global-name-space';
import type {
  LogSeverity,
  MessageCode,
  MessageParameterType,
} from '../parse-log';
import type {EventStream} from '../../runtime_types';
import {sqlKey} from '../../model/sql_block';
import {mkModelDef} from '../../model/utils';

/**
 * A segment's join tree as a list in the order the SQL writes it, each join
 * with only its path and what the proofs mark (`inner`,
 * `unmatchedWithParent`).
 */
export function flatActiveJoins(
  joins: ActiveJoin[] | undefined
): Pick<ActiveJoin, 'path' | 'inner' | 'unmatchedWithParent'>[] {
  return (joins ?? []).flatMap(j => [
    {
      path: j.path,
      ...(j.inner && {inner: j.inner}),
      ...(j.unmatchedWithParent && {
        unmatchedWithParent: j.unmatchedWithParent,
      }),
    },
    ...flatActiveJoins(j.joins),
  ]);
}

export function pretty(thing: unknown): string {
  return inspect(thing, {breakLength: 100, depth: Infinity});
}

/**
 * For human inspection of IR objects, there is a lot of noise which makes
 * it diifficult to read. This function makes a deep copy of the object
 * stripping out location meta data and and fields with undefined values.
 * Then it pretty-prints the result.
 * @param value Some IR object
 * @returns prettified printable version
 */
export function humanify(value: unknown): string {
  const seen = new WeakMap<object, unknown>();

  function isObject(u: unknown): u is object {
    return typeof u === 'object' && u !== null;
  }

  function walk(u: unknown): unknown {
    // primitives & null
    if (u === null || typeof u !== 'object') return u;

    // Date
    if (u instanceof Date) return new Date(u.getTime());

    // RegExp
    if (u instanceof RegExp) return new RegExp(u.source, u.flags);

    // Already visited (handle cycles)
    if (seen.has(u as object)) return seen.get(u as object);

    // Array
    if (Array.isArray(u)) {
      const out: unknown[] = [];
      seen.set(u as object, out);
      for (let i = 0; i < u.length; i++) {
        out[i] = walk(u[i]);
      }
      return out;
    }

    // Map
    if (u instanceof Map) {
      const out = new Map<unknown, unknown>();
      seen.set(u as object, out);
      for (const [k, v] of u.entries()) {
        out.set(k, walk(v));
      }
      return out;
    }

    // Set
    if (u instanceof Set) {
      const out = new Set<unknown>();
      seen.set(u as object, out);
      for (const v of u.values()) {
        out.add(walk(v));
      }
      return out;
    }

    // Plain object or class instance: copy enumerable own properties,
    // skipping keys "at" and "location"
    if (isObject(u)) {
      const out: Record<string, unknown> = {};
      seen.set(u as object, out);
      const src = u as Record<string, unknown>;
      for (const key of Object.keys(src)) {
        // skip location metadata
        if (key === 'at' || key === 'location') continue;
        const val = src[key];
        // drop properties that exist but have undefined value
        if (val === undefined) continue;
        const w = walk(val);
        // if the walked value is undefined, skip adding the property
        if (w === undefined) continue;
        out[key] = w;
      }
      return out;
    }

    // Fallback
    return u;
  }

  return pretty(walk(value));
}

const intType: NumberTypeDef = {type: 'number', numberType: 'integer'};
const bigintType: NumberTypeDef = {type: 'number', numberType: 'bigint'};
// Base fields shared by both duckdb and BigQuery table definitions
const baseFields: FieldDef[] = [
  {type: 'string', name: 'astr'},
  {type: 'number', name: 'af', numberType: 'float'},
  {...intType, name: 'ai'},
  {...bigintType, name: 'abig'},
  {type: 'date', name: 'ad'},
  {type: 'boolean', name: 'abool'},
  {type: 'timestamp', name: 'ats'},
  {type: 'sql native', name: 'aun'},
  {type: 'sql native', name: 'aweird', rawType: 'weird'},
  {
    type: 'array',
    name: 'astruct',
    elementTypeDef: {type: 'record_element'},
    join: 'many',
    fields: [
      {
        name: 'column',
        type: 'number',
        numberType: 'integer',
      },
    ],
  },
  {
    type: 'record',
    name: 'aninline',
    fields: [{...intType, name: 'column'}],
    join: 'one',
    matrixOperation: 'left',
  },
  mkArrayDef(intType, 'ais'),
];

export const TEST_DIALECT = 'duckdb';
export const aTableDef: TableSourceDef = {
  type: 'table',
  name: 'aTable',
  dialect: TEST_DIALECT,
  tablePath: 'aTable',
  connection: '_db_',
  fields: [
    ...baseFields,
    {type: 'timestamptz', name: 'atstz'}, // duckdb supports timestamptz
  ],
};

/**
 * A second connection speaking the same dialect as `_db_`. Two sources can
 * then compile to identical SQL on different connections, which isolates the
 * connection check from the dialect check, and is exactly the case where
 * persistence could forget that a build target is a table on a connection.
 */
export const db2TableDef: TableSourceDef = {
  ...aTableDef,
  connection: '_db2_',
};

// BigQuery-compatible table definition (no timestamptz support)
export const bqTableDef: SourceDef = {
  type: 'table',
  name: 'aTable',
  dialect: 'standardsql',
  tablePath: 'aTable',
  connection: '_bq_',
  fields: baseFields,
};

// Postgres table definition — Postgres is the only dialect with
// `hasFinalStage = true`, so it is the one that exercises the persist-source
// finalize=false path (see PersistSource.getSQL).
export const pgTableDef: SourceDef = {
  type: 'table',
  name: 'aTable',
  dialect: 'postgres',
  tablePath: 'aTable',
  connection: '_pg_',
  fields: baseFields,
};

// Presto computes a query on an array only in place, with lambdas: it has
// no correlated subquery to fall back on.
export const prestoTableDef: SourceDef = {
  type: 'table',
  name: 'aTable',
  dialect: 'presto',
  tablePath: 'aTable',
  connection: '_presto_',
  fields: baseFields,
};

// Snowflake runs a nest's later stages as a tail query.
export const snowflakeTableDef: SourceDef = {
  type: 'table',
  name: 'aTable',
  dialect: 'snowflake',
  tablePath: 'aTable',
  connection: '_snowflake_',
  fields: baseFields,
};

// SQL Server has no boolean values (booleanType 'none'), so no column of
// its table is a boolean
export const mssqlTableDef: SourceDef = {
  type: 'table',
  name: 'aTable',
  dialect: 'sqlserver',
  tablePath: 'aTable',
  connection: '_mssql_',
  fields: baseFields.filter(f => f.name !== 'abool'),
};

/**
 * A TestTranlator never actually talks to connection, instead uses
 * some mocked schema definitions.
 */

export const mockSchema: TableSourceDef[] = [
  aTableDef,
  db2TableDef,
  bqTableDef,
  pgTableDef,
  prestoTableDef,
  snowflakeTableDef,
  mssqlTableDef,
  {
    type: 'table',
    name: 'carriers',
    dialect: TEST_DIALECT,
    tablePath: 'malloytest.carriers',
    connection: '_db_',
    fields: [
      {name: 'code', type: 'string'},
      {name: 'name', type: 'string'},
      {name: 'nickname', type: 'string'},
    ],
  },
  {
    type: 'table',
    name: 'flights',
    dialect: TEST_DIALECT,
    tablePath: 'malloytest.flights',
    connection: '_db_',
    fields: [
      {name: 'carrier', type: 'string'},
      {name: 'origin', type: 'string'},
      {name: 'destination', type: 'string'},
      {name: 'flight_num', type: 'string'},
      {name: 'flight_time', type: 'number', numberType: 'integer'},
      {name: 'tail_num', type: 'string'},
      {name: 'dep_time', type: 'timestamp'},
      {name: 'arr_time', type: 'timestamp'},
      {name: 'dep_delay', type: 'number', numberType: 'integer'},
      {name: 'arr_delay', type: 'number', numberType: 'integer'},
      {name: 'taxi_out', type: 'number', numberType: 'integer'},
      {name: 'taxi_in', type: 'number', numberType: 'integer'},
      {name: 'distance', type: 'number', numberType: 'integer'},
      {name: 'cancelled', type: 'string'},
      {name: 'diverted', type: 'string'},
      {name: 'id2', type: 'number', numberType: 'integer'},
    ],
  },
  {
    type: 'table',
    name: 'airports',
    dialect: TEST_DIALECT,
    tablePath: 'malloytest.airports',
    connection: '_db_',
    fields: [
      {name: 'id', type: 'number', numberType: 'integer'},
      {name: 'code', type: 'string'},
      {name: 'site_number', type: 'string'},
      {name: 'fac_type', type: 'string'},
      {name: 'fac_use', type: 'string'},
      {name: 'faa_region', type: 'string'},
      {name: 'faa_dist', type: 'string'},
      {name: 'city', type: 'string'},
      {name: 'county', type: 'string'},
      {name: 'state', type: 'string'},
      {name: 'full_name', type: 'string'},
      {name: 'own_type', type: 'string'},
      {name: 'longitude', type: 'number', numberType: 'float'},
      {name: 'latitude', type: 'number', numberType: 'float'},
      {name: 'elevation', type: 'number', numberType: 'integer'},
      {name: 'aero_cht', type: 'string'},
      {name: 'cbd_dist', type: 'number', numberType: 'integer'},
      {name: 'cbd_dir', type: 'string'},
      {name: 'act_date', type: 'string'},
      {name: 'cert', type: 'string'},
      {name: 'fed_agree', type: 'string'},
      {name: 'cust_intl', type: 'string'},
      {name: 'c_ldg_rts', type: 'string'},
      {name: 'joint_use', type: 'string'},
      {name: 'mil_rts', type: 'string'},
      {name: 'cntl_twr', type: 'string'},
      {name: 'major', type: 'string'},
    ],
  },
];

const bJoinedIntoA: TableSourceDef & JoinBase = {
  ...aTableDef,
  name: 'b',
  join: 'one',
  matrixOperation: 'left',
  onExpression: {
    node: '=',
    kids: {
      left: {node: 'field', path: ['astr']},
      right: {node: 'field', path: ['b', 'astr']},
    },
  },
};

/**
 * When translating partial trees, there will not be a document node
 * to handle namespace requests, this stands in for document in that case.
 */
class TestRoot extends MalloyElement implements NameSpace {
  elementType = 'test root';
  globalNameSpace: NameSpace = new GlobalNameSpace();

  constructor(
    child: MalloyElement,
    forTranslator: MalloyTranslator,
    private modelDef: ModelDef
  ) {
    super({child});
    this.setTranslator(forTranslator);
  }

  namespace(): NameSpace {
    return this;
  }

  getEntry(name: string): ModelEntry | undefined {
    const global = this.globalNameSpace.getEntry(name);
    if (global) return global;
    const struct = this.modelDef.contents[name];
    if (isSourceDef(struct)) {
      const exported = this.modelDef.exports.includes(name);
      return {entry: struct, exported};
    }
  }

  setEntry(_name: string, _val: ModelEntry): void {
    throw new Error("Can't add entries to test model def");
  }
}

export class TestImportTranslator extends MalloyImportTranslator {
  translate(): TranslateResponse {
    if (this.root instanceof TestTranslator) {
      return super.translate(this.root.internalModel);
    } else {
      return super.translate();
    }
  }
}

const testURI = 'internal://test/langtests/root.malloy';

export interface TestTranslatorOptions {
  rootRule?: string;
  importBaseURL?: string | null;
  eventStream?: EventStream | null;
  internalModel?: ModelDef;
  restrictedMode?: boolean;
  virtualMap?: VirtualMap;
  /**
   * Each entry is a compiler-flag tag fragment — the content that
   * would follow `##! ` in a Malloy source annotation. Rendered to
   * `##! <flag>\n` and pushed onto compilerFlagSrc ahead of the flags
   * `ASTStep` gathers, so they are in force for the whole translation.
   */
  compilerFlags?: string[];
}

/**
 * Every connection name a test mentions resolves to a dialect, as it would
 * through a host's connection lookup: the seven listed below to theirs, and
 * any other name to `TEST_DIALECT`.
 */
class TestConnectionDialectZone extends Zone<string> {
  reference(str: string, loc: DocumentLocation): void {
    super.reference(str, loc);
    if (this.getEntry(str).status === 'reference') {
      this.define(str, TEST_DIALECT);
    }
  }
}

export class TestTranslator extends MalloyTranslator {
  testRoot?: TestRoot;
  connectionDialectZone = new TestConnectionDialectZone();
  /*
   * There are seven connections:
   *   _db_  - duckdb dialect, with the following tables ...
   *      aTable, malloytest.carriers, malloytest.flights, malloytest.airports
   *   _db2_ - duckdb dialect, with one table, aTable. A second connection
   *      on the same dialect as _db_, for cross-connection tests.
   *   _bq_  - bigquery/standardsql dialect, with one table
   *      aTable
   *   _pg_  - postgres dialect, with one table
   *      aTable
   *   _presto_ - presto dialect, with one table, aTable
   *   _snowflake_ - snowflake dialect, with one table, aTable
   *   _mssql_ - sqlserver dialect, which has no boolean values, with one
   *      table, aTable
   *
   * The "aTable" table is a mocked table with one column of each type.
   * The _bq_ version does not have the timestamptz column, and when
   * DATETIME support is added, the _db_ version will not have that.
   *
   * All test source files can assume that an import of this
   *
   *   source:
   *     bq_a is _bq_.table('aTable') extend { primary_key: astr }
   *     carriers is _db_.table('malloytest.carriers')
   *     flights is _db_.table('malloytest.flights')
   *     airports is _db_.table('malloytest.airports')
   *     a is _db_.table('aTable') extend { primary_key: astr }
   *     b is a
   *     ab is a extend {
   *       join_one: b with astr
   *       measure: acount is count()
   *       view: aturtle is { group_by: astr; aggregate: acount }
   *     }
   *
   */

  internalModel: ModelDef = {
    ...mkModelDef(testURI, testURI),
    contents: {
      _db_: {type: 'connection', name: '_db_'},
      _db2_: {type: 'connection', name: '_db2_'},
      _bq_: {type: 'connection', name: '_bq_'},
      _pg_: {type: 'connection', name: '_pg_'},
      _presto_: {type: 'connection', name: '_presto_'},
      _snowflake_: {type: 'connection', name: '_snowflake_'},
      _mssql_: {type: 'connection', name: '_mssql_'},
      a: {...aTableDef, primaryKey: 'astr', name: 'a'},
      b: {...aTableDef, primaryKey: 'astr', name: 'b'},
      bq_a: {...bqTableDef, primaryKey: 'astr', name: 'bq_a'},
      ab: {
        ...aTableDef,
        primaryKey: 'astr',
        fields: [
          ...aTableDef.fields,
          bJoinedIntoA,
          {
            type: 'number',
            name: 'acount',
            numberType: 'integer',
            expressionType: 'aggregate',
            e: {node: 'aggregate', function: 'count', e: {node: ''}},
            code: 'count()',
          },
          {
            type: 'turtle',
            name: 'aturtle',
            pipeline: [
              {
                type: 'reduce',
                queryFields: [
                  {type: 'fieldref', path: ['astr']},
                  {type: 'fieldref', path: ['acount']},
                ],
                outputStruct: {
                  type: 'query_result',
                  name: 'result',
                  fields: [
                    {type: 'string', name: 'astr'},
                    {type: 'string', name: 'acount'},
                  ],
                  connection: 'test',
                  dialect: TEST_DIALECT,
                },
                isRepeated: true,
              },
            ],
          },
        ],
      },
    },
  };

  constructor(
    readonly testSrc: string,
    options: TestTranslatorOptions = {}
  ) {
    super(
      testURI,
      options.importBaseURL ?? null,
      null,
      options.eventStream ?? null,
      options.restrictedMode ?? false,
      options.virtualMap
    );
    this.grammarRule = options.rootRule ?? 'malloyDocument';
    this.update({urls: {[testURI]: testSrc}});
    if (options.internalModel !== undefined) {
      this.internalModel = options.internalModel;
    }
    for (const actualSchema of mockSchema) {
      this.schemaZone.define(
        `${actualSchema.connection}:${actualSchema.tablePath}`,
        actualSchema
      );
    }
    this.connectionDialectZone.define('_db_', TEST_DIALECT);
    this.connectionDialectZone.define('_db2_', TEST_DIALECT);
    this.connectionDialectZone.define('_bq_', 'standardsql');
    this.connectionDialectZone.define('_pg_', 'postgres');
    this.connectionDialectZone.define('_presto_', 'presto');
    this.connectionDialectZone.define('_snowflake_', 'snowflake');
    this.connectionDialectZone.define('_mssql_', 'sqlserver');
    for (const flag of options.compilerFlags ?? []) {
      this.compilerFlagSrc.push(`##! ${flag}\n`);
    }
  }

  translate(): TranslateResponse {
    return super.translate(this.internalModel);
  }

  translatorForDependency(url: string): MalloyTranslation | undefined {
    return this.urlTranslators.get(url);
  }

  protected newURLTranslator(url: string): MalloyTranslation {
    return new TestImportTranslator(url, this);
  }

  ast(): MalloyElement | undefined {
    const astAsk = this.astStep.step(this, this.internalModel);
    if (astAsk.ast) {
      if (this.grammarRule !== 'malloyDocument') {
        this.testRoot = new TestRoot(astAsk.ast, this, this.internalModel);
      }
      return astAsk.ast;
    }
    this.explainFailure();
  }

  private explainFailure() {
    let mysterious = true;
    if (this.logger.empty()) {
      const whatImports = this.importZone.getUndefined();
      if (whatImports) {
        mysterious = false;
        this.logger.log({
          code: 'missing-imports',
          at: this.defaultLocation(),
          message: `Missing imports: ${whatImports.join(',')}`,
          severity: 'error',
        });
      }
      const needThese = this.schemaZone.getUndefined();
      if (needThese) {
        mysterious = false;
        this.logger.log({
          code: 'missing-schema',
          at: this.defaultLocation(),
          message: `Missing schema: ${needThese.join(',')}`,
          severity: 'error',
        });
      }
      if (mysterious) {
        this.logger.log({
          code: 'mysterious-translation-failure',
          at: this.defaultLocation(),
          message: 'mysterious translation failure',
          severity: 'error',
        });
      }
    }
  }

  get nameSpace(): Record<string, NamedModelObject> {
    const gotModel = this.translate();
    return gotModel?.modelDef?.contents || {};
  }

  exploreFor(exploreName: string): StructDef {
    const explore = this.nameSpace[exploreName];
    if (explore && isSourceDef(explore)) {
      return explore;
    }
    throw new Error(`Expected model to contain source '${exploreName}'`);
  }

  static inspectCompile = false;
  compile(): void {
    const compileTo = this.translate();
    if (compileTo.modelDef && TestTranslator.inspectCompile) {
      console.log('MODEL: ', pretty(compileTo.modelDef));
    }
    // All the stuff to ask the ast for a translation is already in TestTranslator
  }

  unresolved(): DataRequestResponse {
    return this.resolveImports();
  }

  getSourceDef(srcName: string): SourceDef | undefined {
    const t = this.translate().modelDef;
    const s = t?.contents[srcName];
    if (s && isSourceDef(s)) {
      return s;
    }
    return undefined;
  }

  getQuery(queryName: string | number): Query | undefined {
    const t = this.translate().modelDef;
    if (t) {
      const s =
        typeof queryName === 'string'
          ? t.contents[queryName]
          : t.queryList[queryName];
      if (s?.type === 'query') {
        return s;
      }
    }
    return undefined;
  }

  getUserTypeDef(name: string): UserTypeDef | undefined {
    const t = this.translate().modelDef;
    const s = t?.contents[name];
    if (s && isUserTypeDef(s)) {
      return s;
    }
    return undefined;
  }
}

export class BetaExpression extends TestTranslator {
  private compiled?: Forms;
  constructor(
    src: string,
    model?: ModelDef,
    readonly sourceName: string = 'ab',
    options: Omit<TestTranslatorOptions, 'rootRule' | 'internalModel'> = {}
  ) {
    super(src, {...options, rootRule: 'debugExpr', internalModel: model});
  }

  private testFS() {
    const aStruct = this.internalModel.contents[this.sourceName];
    if (isSourceDef(aStruct)) {
      const tstFS = new StaticSourceSpace(aStruct, 'public');
      return tstFS;
    } else {
      throw new Error("Can't get simple namespace for expression tests");
    }
  }

  compile(): void {
    const exprAst = this.ast();
    if (exprAst instanceof ExpressionDef) {
      const tstFS = this.testFS();
      const forms = exprAst.getForms(tstFS);
      this.compiled = forms;
      if (TestTranslator.inspectCompile) {
        console.log('EXPRESSION: ', pretty(forms));
      }
    } else if (this.logger.hasErrors()) {
      return;
    } else {
      const whatIsIt = exprAst?.toString() || 'NO AST GENERATED';
      throw new Error(`Not an expression: ${whatIsIt}`);
    }
  }

  generated(): ExprValue {
    return defaultMoment(this.forms());
  }

  /** Every form of the expression's value */
  forms(): Forms {
    if (!this.compiled) {
      throw new Error('Must compile expression before fetching generated code');
    }
    return this.compiled;
  }
}

export function getExplore(modelDef: ModelDef, name: string): StructDef {
  return modelDef.contents[name] as StructDef;
}

export function getModelQuery(modelDef: ModelDef, name: string): Query {
  return modelDef.contents[name] as Query;
}

export function getFieldDef(source: StructDef, name: string): FieldDef {
  for (const f of source.fields) {
    if (activeName(f) === name) {
      return f;
    }
  }
  throw new Error(`Compiled source did not contain expected field '${name}'`);
}

export function getQueryFieldDef(
  query: PipeSegment,
  name: string
): QueryFieldDef {
  if (isQuerySegment(query)) {
    for (const f of query.queryFields) {
      if (f.type === 'fieldref') {
        if (name === f.path[f.path.length - 1]) {
          return f;
        }
      } else if (activeName(f) === name) {
        return f;
      }
    }
  }
  throw new Error(`Compiled query did not contain expected field '${name}'`);
}

// TODO "as" is almost always a code smell ...
export function getQueryField(structDef: StructDef, name: string): TurtleDef {
  return getFieldDef(structDef, name) as TurtleDef;
}

// TODO "as" is almost always a code smell ...
export function getJoinField(structDef: StructDef, name: string): StructDef {
  return getFieldDef(structDef, name) as StructDef;
}

export interface MarkedSource {
  code: string;
  locations: DocumentLocation[];
  translator?: TestTranslator;
}

interface HasTranslator<TT extends TestTranslator> extends MarkedSource {
  translator: TT;
}

export function expr(
  unmarked: TemplateStringsArray,
  ...marked: string[]
): HasTranslator<BetaExpression> {
  const ms = markSource(unmarked, ...marked);
  return {
    ...ms,
    translator: new BetaExpression(ms.code),
  };
}

export function model(
  unmarked: TemplateStringsArray,
  ...marked: string[]
): HasTranslator<TestTranslator> {
  const ms = markSource(unmarked, ...marked);
  return {
    ...ms,
    translator: new TestTranslator(ms.code),
  };
}

export function makeModelFunc(
  options: TestTranslatorOptions & {
    prefix?: string;
    wrap?: (code: string) => string;
  }
) {
  return function model(
    unmarked: TemplateStringsArray,
    ...marked: string[]
  ): HasTranslator<TestTranslator> {
    const ms = markSource(unmarked, ...marked);
    const {prefix, wrap, ...ttOptions} = options;
    return {
      ...ms,
      // A marked location is where the mark sits in the whole source, after
      // the prefix. A wrap could put the code anywhere, so marks stay as
      // they are.
      locations: wrap ? ms.locations : ms.locations.map(l => after(prefix, l)),
      translator: new TestTranslator(
        (prefix ?? '') + (wrap ? wrap(ms.code) : ms.code),
        ttOptions
      ),
    };
  };
}

function after(prefix: string | undefined, l: DocumentLocation) {
  if (!prefix) return l;
  const lines = prefix.split('\n');
  const dLine = lines.length - 1;
  const dChar = lines[dLine].length;
  const shift = (p: {line: number; character: number}) => ({
    line: p.line + dLine,
    character: p.line === 0 ? p.character + dChar : p.character,
  });
  return {
    ...l,
    range: {start: shift(l.range.start), end: shift(l.range.end)},
  };
}

export function makeExprFunc(
  model?: ModelDef,
  sourceName: string = 'ab',
  options: Omit<TestTranslatorOptions, 'rootRule' | 'internalModel'> = {}
) {
  return function expr(
    unmarked: TemplateStringsArray,
    ...marked: string[]
  ): HasTranslator<TestTranslator> {
    const ms = markSource(unmarked, ...marked);
    return {
      ...ms,
      translator: new BetaExpression(ms.code, model, sourceName, options),
    };
  };
}

export function markSource(
  unmarked: TemplateStringsArray,
  ...marked: string[]
): MarkedSource {
  let code = '';
  const locations: DocumentLocation[] = [];
  for (let index = 0; index < marked.length; index++) {
    const mark = marked[index];
    code += unmarked[index];
    const lines = code.split('\n');
    const start = {
      line: lines.length - 1,
      character: lines[lines.length - 1].length,
    };
    const bitLines = mark.split('\n');
    const location = {
      url: testURI,
      range: {
        start,
        end: {
          line: start.line + bitLines.length - 1,
          character:
            bitLines.length === 1
              ? start.character + mark.length
              : bitLines[bitLines.length - 1].length,
        },
      },
    };
    locations.push(location);
    code += mark;
  }
  code += unmarked[marked.length];
  return {code, locations};
}

export function getSelectOneStruct(sqlBlock: SQLSchemaRequest): {
  [key: string]: SQLSourceDef;
} {
  const key = sqlKey(sqlBlock.connection, sqlBlock.selectStr);
  return {
    [key]: {
      type: 'sql_select',
      name: key,
      dialect: TEST_DIALECT,
      connection: '_db_',
      selectStr: sqlBlock.selectStr,
      fields: [{type: 'number', name: 'one'}],
    },
  };
}

export function error<T extends MessageCode>(
  code: T,
  data?: MessageParameterType<T>
): {code: T; data: MessageParameterType<T> | undefined; severity: LogSeverity} {
  return {code, data, severity: 'error'};
}

export function warning<T extends MessageCode>(
  code: T,
  data?: MessageParameterType<T>
): {code: T; data: MessageParameterType<T> | undefined; severity: LogSeverity} {
  return {code, data, severity: 'warn'};
}

export function errorMessage(message: string | RegExp): {
  message: string | RegExp;
  severity: LogSeverity;
} {
  return {message, severity: 'error'};
}

export function warningMessage(message: string | RegExp): {
  message: string | RegExp;
  severity: LogSeverity;
} {
  return {message, severity: 'warn'};
}

/**
 * Drain a translation's SQL schema requests, answering each with the schema of
 * `aTable` on the connection which asked, until it stops asking. A `sql()`
 * source needs a schema before the translation can finish, and nothing in a
 * TestTranslator provides one.
 *
 * @param selectStr What to record as the block's SELECT. Defaults to the
 *   statement which was requested; pass a value to hand back something else.
 */
export function answerSQLSchemaRequests(
  translator: TestTranslator,
  selectStr?: string
): void {
  for (;;) {
    const compileSQL = translator.translate().compileSQL;
    if (compileSQL === undefined) return;
    const key = sqlKey(compileSQL.connection, compileSQL.selectStr);
    const schema: SQLSourceDef = {
      type: 'sql_select',
      name: key,
      dialect: TEST_DIALECT,
      connection: compileSQL.connection,
      selectStr: selectStr ?? compileSQL.selectStr,
      fields: aTableDef.fields,
    };
    translator.update({compileSQL: {[key]: schema}});
  }
}

function pathToKey(path: string[]): string {
  return path.map(el => `${el.length}-${el}`).join(':');
}

/**
 * Whether the first segment of `query` has each of `refs` in its
 * `expandedFieldUsage`, with the distinct-key and window-function flags each
 * asks for. A path's flags may be spread over several entries. Returns
 * `[true, ...]`, or `[false, message]` saying what is missing.
 */
export function checkForFieldUsage(
  query: Query | undefined,
  ...refs: FieldUsage
): [boolean, string] {
  if (!query) {
    return [false, 'Query not found'];
  }
  const ps = query.pipeline[0];
  if (!isQuerySegment(ps)) {
    return [false, 'Pipeline did not contain a query segment'];
  }
  const usages = ps.expandedFieldUsage || [];
  const errors: string[] = [];
  for (const ref of refs) {
    const pathStr = ref.path.length > 0 ? ref.path.join('.') : '[]';
    let found = false;
    const refKey = pathToKey(ref.path);
    let needAnalytic = ref.analyticFunctionUse || false;
    let needUniqueKey = ref.uniqueKeyRequirement || false;
    for (const fu of usages) {
      if (pathToKey(fu.path) !== refKey) continue;
      found = true;
      if (needAnalytic && fu.analyticFunctionUse) needAnalytic = false;
      if (needUniqueKey && fu.uniqueKeyRequirement) needUniqueKey = false;
    }
    if (!found) {
      errors.push(`Did not find usage reference to path ${pathStr}`);
    } else {
      const missing: string[] = [];
      if (needAnalytic) missing.push('analytic');
      if (needUniqueKey) missing.push('uniqueKey');
      if (missing.length > 0) {
        errors.push(
          `Missing properties for path ${pathStr}: ${missing.join(',')}`
        );
      }
    }
  }
  if (errors.length > 0) {
    return [false, errors.join('\n')];
  }
  return [true, 'Found all usage references'];
}
