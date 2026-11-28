/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {
  Connection,
  MalloyQueryData,
  PooledConnection,
  QueryData,
  QueryRecord,
  QueryOptionsReader,
  RunSQLOptions,
  SQLSourceDef,
  TableSourceDef,
  StreamingConnection,
  StructDef,
  SQLSourceRequest,
} from '@malloydata/malloy';
import {
  SQLServerDialect,
  sqlKey,
  makeDigest,
  decodeDottedTablePath,
} from '@malloydata/malloy';
import {BaseConnection} from '@malloydata/malloy/connection';
import * as mssql from 'mssql';

/**
 * `sql` is a SQL Server login; the `azure-*` kinds are Microsoft Entra ID,
 * `azure-default` being the DefaultAzureCredential chain (managed identity,
 * workload identity, environment service principal, az CLI).
 */
export type SQLServerAuthentication =
  | 'sql'
  | 'azure-default'
  | 'azure-service-principal'
  | 'azure-msi'
  | 'azure-access-token'
  | 'ntlm';

export interface SQLServerConfiguration {
  server?: string;
  port?: number;
  database?: string;
  authentication?: SQLServerAuthentication;
  user?: string;
  password?: string;
  /** Windows domain, for `ntlm` */
  domain?: string;
  /** Entra application (client) id, for `azure-service-principal` and a user-assigned `azure-msi` */
  clientId?: string;
  tenantId?: string;
  clientSecret?: string;
  /** A token the caller already holds, for `azure-access-token` */
  accessToken?: string;
  /** Encrypt the connection; on by default, as tedious defaults it */
  encrypt?: boolean;
  /** Accept a certificate the client cannot verify, e.g. a local container's */
  trustServerCertificate?: boolean;
  /** The name the server's certificate is issued to, when it is not `server` */
  hostNameInCertificate?: string;
  /** A named instance, located through SQL Browser; `port` is then not used */
  instanceName?: string;
  /** What the server records as program_name for this connection */
  applicationName?: string;
  /** Ask an availability group for a readable secondary */
  readOnlyIntent?: boolean;
  /** Try every IP an availability group listener resolves to at once */
  multiSubnetFailover?: boolean;
  /**
   * An ADO.NET-style connection string, instead of the fields above. Only one
   * of the two may be given.
   */
  connectionString?: string;
  setupSQL?: string;
  /** tedious defaults to 15 s, which a scan can exceed */
  requestTimeoutMs?: number;
  poolMin?: number;
  poolMax?: number;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 10 * 60 * 1000;

// Sent ahead of every batch, since the pool hands out whichever connection is
// free. Nothing the dialect writes reads DATEFIRST; it is set so a raw
// DATEPART(weekday) in a model answers alike for every login's language.
const SESSION_SETUP = [
  'SET DATEFIRST 7',
  'SET QUOTED_IDENTIFIER ON',
  'SET ANSI_NULLS ON',
  'SET ANSI_WARNINGS ON',
];

export class SQLServerExecutor {
  /** The test harness's connection, from the MSSQL_* variables; empty when unset */
  public static getConnectionOptionsFromEnv(): SQLServerConfiguration {
    const server = process.env['MSSQL_HOST'];
    if (!server) {
      return {};
    }
    const port = process.env['MSSQL_PORT'];
    const trust = process.env['MSSQL_TRUST_SERVER_CERTIFICATE'];
    return {
      server,
      port: port ? Number(port) : undefined,
      user: process.env['MSSQL_USER'],
      password: process.env['MSSQL_PASSWORD'],
      database: process.env['MSSQL_DATABASE'],
      trustServerCertificate:
        trust === undefined ? undefined : trust === 'true',
    };
  }
}

/**
 * What each authentication kind means to the driver, and who the connection
 * runs as. Two principals can see different rows, so the principal is part of
 * the digest; a secret never is.
 */
interface AuthenticationKind {
  driver(config: SQLServerConfiguration): mssql.config['authentication'];
  principal(config: SQLServerConfiguration): string | undefined;
}

const AUTHENTICATION: Record<SQLServerAuthentication, AuthenticationKind> = {
  'sql': {
    driver: c => ({
      type: 'default',
      options: {userName: c.user, password: c.password},
    }),
    principal: c => c.user,
  },
  'ntlm': {
    driver: c => ({
      type: 'ntlm',
      options: {
        userName: c.user ?? '',
        password: c.password ?? '',
        domain: c.domain ?? '',
      },
    }),
    principal: c => (c.domain ? `${c.domain}\\${c.user}` : c.user),
  },
  'azure-default': {
    driver: c => ({
      type: 'azure-active-directory-default',
      options: {clientId: c.clientId},
    }),
    principal: c => c.clientId,
  },
  'azure-msi': {
    driver: c => ({
      type: 'azure-active-directory-msi-vm',
      options: {clientId: c.clientId},
    }),
    principal: c => c.clientId,
  },
  'azure-service-principal': {
    driver: c => {
      if (!c.clientId || !c.clientSecret || !c.tenantId) {
        throw new Error(
          'SQL Server azure-service-principal authentication needs clientId, clientSecret and tenantId'
        );
      }
      return {
        type: 'azure-active-directory-service-principal-secret',
        options: {
          clientId: c.clientId,
          clientSecret: c.clientSecret,
          tenantId: c.tenantId,
        },
      };
    },
    principal: c => c.clientId,
  },
  'azure-access-token': {
    driver: c => {
      if (!c.accessToken) {
        throw new Error(
          'SQL Server azure-access-token authentication needs accessToken'
        );
      }
      return {
        type: 'azure-active-directory-access-token',
        options: {token: c.accessToken},
      };
    },
    principal: () => undefined,
  },
};

function authenticationKind(
  config: SQLServerConfiguration
): AuthenticationKind {
  const name = config.authentication ?? 'sql';
  const kind = AUTHENTICATION[name];
  if (kind === undefined) {
    throw new Error(
      `SQL Server authentication '${name}' is not one of ${Object.keys(AUTHENTICATION).join(', ')}`
    );
  }
  return kind;
}

// A connection string without its secrets: the keys the driver reads a
// password, a client or MSI secret or a token from, in any case and spacing,
// dropped whole. A value in braces may hold a semicolon.
export function connectionStringIdentity(connectionString: string): string {
  const secret = /^(password|pwd|client ?secret|msi ?secret|token)$/i;
  return connectionString
    .split(/;(?=(?:[^{}]|\{[^}]*\})*$)/)
    .filter(part => !secret.test(part.split('=')[0].trim()))
    .join(';');
}

// The keys a connectionString may be accompanied by; the pool and timeout
// keys merge into what the string says. Every other key describes the same
// connection a second way and is refused beside a string.
const CONNECTION_STRING_COMPANIONS: ReadonlySet<keyof SQLServerConfiguration> =
  new Set<keyof SQLServerConfiguration>([
    'connectionString',
    'setupSQL',
    'poolMin',
    'poolMax',
    'requestTimeoutMs',
  ]);

/** The driver's config; a connection string and structured fields are not merged */
export function driverConfig(config: SQLServerConfiguration): mssql.config {
  const structured = (
    Object.keys(config) as (keyof SQLServerConfiguration)[]
  ).filter(
    k => !CONNECTION_STRING_COMPANIONS.has(k) && config[k] !== undefined
  );
  if (config.connectionString !== undefined && structured.length > 0) {
    throw new Error(
      `SQL Server connection sets connectionString and also ${structured.join(', ')}; use one or the other`
    );
  }
  const pool = {
    min: config.poolMin ?? 0,
    max: config.poolMax ?? 4,
  };
  const requestTimeout = config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  if (config.connectionString !== undefined) {
    // The driver parses a string only when handed one in place of a config
    const parsed = mssql.ConnectionPool.parseConnectionString(
      config.connectionString
    );
    return {
      ...parsed,
      pool: {...pool, ...parsed.pool},
      requestTimeout: parsed.requestTimeout ?? requestTimeout,
    };
  }
  // `host,port` is how SSMS and Looker write a non-default port
  const [host, hostPort] = (config.server ?? 'localhost').split(',', 2);
  const port = config.port ?? (hostPort ? Number(hostPort) : 1433);
  return {
    server: host,
    port: config.instanceName === undefined ? port : undefined,
    database: config.database,
    authentication: authenticationKind(config).driver(config),
    options: {
      encrypt: config.encrypt ?? true,
      trustServerCertificate: config.trustServerCertificate ?? false,
      useUTC: true,
      instanceName: config.instanceName,
      appName: config.applicationName,
      readOnlyIntent: config.readOnlyIntent ?? false,
      multiSubnetFailover: config.multiSubnetFailover ?? false,
      serverName: config.hostNameInCertificate,
    },
    pool,
    requestTimeout,
  };
}

/** A canonical table path in T-SQL's own quoting: bracketed segments */
function bracketedPath(dialect: SQLServerDialect, tablePath: string): string {
  if (
    dialect.identifierEscapeStyle !== 'doubled' &&
    dialect.identifierEscapeStyle !== 'backslash'
  ) {
    throw new Error(`${dialect.name}: identifierEscapeStyle is not set`);
  }
  const decoded = decodeDottedTablePath(tablePath, {
    quoteChar: dialect.identifierQuoteChar,
    escapeStyle: dialect.identifierEscapeStyle,
    bareIdentRegex: dialect.tablePathBareIdentRegex,
    dialectName: dialect.name,
  });
  if (!decoded.ok) {
    throw new Error(decoded.error);
  }
  return decoded.segments
    .map(seg => `[${seg.value.replace(/]/g, ']]')}]`)
    .join('.');
}

/**
 * The result columns whose driver values are not Malloy's: a bigint arrives
 * as text so no digit is lost, and a bit as a JavaScript boolean. Malloy reads
 * a number for both (supportsBigIntPrecision is false; a bit is an integer).
 */
interface DecodedColumns {
  bigints: Set<string>;
  bits: Set<string>;
}

function decodedColumns(
  columns: mssql.IColumnMetadata | undefined
): DecodedColumns {
  const bigints = new Set<string>();
  const bits = new Set<string>();
  for (const [name, c] of Object.entries(columns ?? {})) {
    if (c.type === mssql.TYPES.BigInt) {
      bigints.add(name);
    } else if (c.type === mssql.TYPES.Bit) {
      bits.add(name);
    }
  }
  return {bigints, bits};
}

function decodeRow(row: QueryRecord, decoded: DecodedColumns): QueryRecord {
  const out: QueryRecord = {...row};
  for (const name of decoded.bigints) {
    const v = out[name];
    if (typeof v === 'string') {
      out[name] = Number(v);
    }
  }
  for (const name of decoded.bits) {
    const v = out[name];
    if (typeof v === 'boolean') {
      out[name] = v ? 1 : 0;
    }
  }
  return out;
}

export interface SQLServerConnectionOptions extends SQLServerConfiguration {
  name: string;
}

/**
 * How a server that lacks sys.dm_exec_describe_first_result_set refuses it.
 * Microsoft Fabric says "DMV (Dynamic Management View)
 * 'dm_exec_describe_first_result_set' is not supported."
 */
const DESCRIBE_DMV_UNSUPPORTED =
  /dm_exec_describe_first_result_set'? is not supported/i;

export class SQLServerConnection
  extends BaseConnection
  implements Connection, StreamingConnection, PooledConnection
{
  public readonly name: string;
  private readonly dialect = new SQLServerDialect();
  private readonly config: SQLServerConfiguration;
  private readonly queryOptions: QueryOptionsReader;
  private pool: mssql.ConnectionPool | undefined;
  // Set once the server refuses sys.dm_exec_describe_first_result_set, as a
  // Microsoft Fabric warehouse or lakehouse SQL endpoint does, so each later
  // schema read goes straight to sp_describe_first_result_set.
  private describeWithProcedure = false;
  private connecting: Promise<mssql.ConnectionPool> | undefined;

  constructor(
    options: SQLServerConnectionOptions,
    queryOptions?: QueryOptionsReader
  );
  constructor(
    name: string,
    config?: SQLServerConfiguration,
    queryOptions?: QueryOptionsReader
  );
  constructor(
    arg: string | SQLServerConnectionOptions,
    configOrQueryOptions?: SQLServerConfiguration | QueryOptionsReader,
    queryOptions?: QueryOptionsReader
  ) {
    super();
    if (typeof arg === 'string') {
      this.name = arg;
      this.config = (configOrQueryOptions as SQLServerConfiguration) ?? {};
      this.queryOptions = queryOptions ?? {};
    } else {
      const {name, ...config} = arg;
      this.name = name;
      this.config = config;
      this.queryOptions = (configOrQueryOptions as QueryOptionsReader) ?? {};
    }
  }

  get dialectName(): string {
    return this.dialect.name;
  }

  public isPool(): this is PooledConnection {
    return true;
  }

  public canStream(): this is StreamingConnection {
    return true;
  }

  public getDigest(): string {
    const c = this.config;
    return makeDigest(
      'sqlserver',
      c.connectionString === undefined
        ? undefined
        : connectionStringIdentity(c.connectionString),
      c.server,
      c.port !== undefined ? String(c.port) : undefined,
      c.instanceName,
      c.database,
      c.authentication ?? 'sql',
      authenticationKind(c).principal(c),
      c.setupSQL
    );
  }

  private readQueryOptions(): RunSQLOptions {
    return typeof this.queryOptions === 'function'
      ? this.queryOptions()
      : this.queryOptions;
  }

  private batchPrefix(): string {
    const setup = [...SESSION_SETUP];
    if (this.config.setupSQL) {
      setup.push(this.config.setupSQL);
    }
    return setup.join(';\n') + ';\n';
  }

  private async getPool(): Promise<mssql.ConnectionPool> {
    if (this.pool) {
      return this.pool;
    }
    if (!this.connecting) {
      const pool = new mssql.ConnectionPool(driverConfig(this.config));
      this.connecting = pool.connect().then(
        p => {
          this.pool = p;
          return p;
        },
        e => {
          // A refused connect is tried again on the next call
          this.connecting = undefined;
          throw e;
        }
      );
    }
    return this.connecting;
  }

  public async test(): Promise<void> {
    await this.runRawSQL('SELECT 1 AS one');
  }

  // The stream stops reading at the row limit and on the abort signal, so a
  // query that returns more than it is asked for is not read whole.
  public async runSQL(
    sql: string,
    options: RunSQLOptions = {}
  ): Promise<MalloyQueryData> {
    const rowLimit = options.rowLimit ?? this.readQueryOptions().rowLimit;
    const rows: QueryRecord[] = [];
    for await (const row of this.runSQLStream(sql, {...options, rowLimit})) {
      rows.push(row);
    }
    return {rows, totalRows: rows.length};
  }

  public async runRawSQL(sql: string): Promise<MalloyQueryData> {
    return this.runBatch(sql);
  }

  // Each parameter is an NVARCHAR(MAX) the batch reads as @name
  private async runBatch(
    sql: string,
    parameters: Record<string, string> = {}
  ): Promise<MalloyQueryData & {decoded: DecodedColumns}> {
    const pool = await this.getPool();
    const request = pool.request();
    for (const [name, value] of Object.entries(parameters)) {
      request.input(name, mssql.NVarChar(mssql.MAX), value);
    }
    const result = await request.query(this.batchPrefix() + sql);
    const rows = (result.recordset ?? []) as QueryData;
    return {
      rows,
      totalRows: rows.length,
      decoded: decodedColumns(result.recordset?.columns),
    };
  }

  public async *runSQLStream(
    sqlCommand: string,
    options: RunSQLOptions = {}
  ): AsyncIterableIterator<QueryRecord> {
    const {rowLimit, abortSignal} = options;
    const pool = await this.getPool();
    const request = pool.request();
    request.stream = true;
    let decoded: DecodedColumns = {bigints: new Set(), bits: new Set()};
    request.on('recordset', cols => {
      decoded = decodedColumns(cols);
    });
    const stream = request.toReadableStream();
    const cancel = () => request.cancel();
    abortSignal?.addEventListener('abort', cancel, {once: true});
    // A request not read to its end holds its pooled connection until it is
    // cancelled.
    let readToEnd = false;
    try {
      request.query(
        this.batchPrefix() +
          this.sqlWithQueryMetadata(sqlCommand, options.queryMetadata)
      );
      let index = 0;
      for await (const row of stream) {
        yield decodeRow(row as QueryRecord, decoded);
        index += 1;
        if (rowLimit !== undefined && index >= rowLimit) {
          break;
        }
      }
      readToEnd = rowLimit === undefined || index < rowLimit;
    } finally {
      abortSignal?.removeEventListener('abort', cancel);
      if (!readToEnd) {
        request.cancel();
      }
    }
  }

  // Each row is one column of the statement's first result set, as
  // describeColumns reports it.
  // An expression without an alias (COUNT(*)) is described with a NULL name;
  // Malloy has no field for it, so it is left out.
  private async fieldsFromDescribedColumns(
    rows: QueryData,
    structDef: StructDef
  ): Promise<void> {
    for (const row of rows) {
      const name = row['column_name'] as string | null;
      if (name === null) {
        continue;
      }
      const sqlType = row['data_type'] as string;
      const malloyType = this.dialect.sqlTypeToMalloyType(sqlType);
      structDef.fields.push({...malloyType, name});
    }
  }

  async fetchTableSchema(
    tableName: string,
    tablePath: string
  ): Promise<TableSourceDef | string> {
    const structDef: TableSourceDef = {
      type: 'table',
      name: tableName,
      tablePath,
      dialect: this.dialectName,
      connection: this.name,
      fields: [],
    };
    let path: string;
    try {
      path = bracketedPath(this.dialect, tablePath);
    } catch (e) {
      return `Invalid table path ${tablePath}: ${e.message}`;
    }
    // dm_exec_describe_first_result_set resolves a three-part name
    // (database.schema.table) anywhere on the instance, so a table in another
    // database is described without switching databases.
    const described = await this.describeColumns(`SELECT * FROM ${path}`);
    if (typeof described === 'string') {
      return described.startsWith('208:')
        ? `Table ${tablePath} not found`
        : `Error fetching schema for table ${tablePath}: ${described}`;
    }
    await this.fieldsFromDescribedColumns(described, structDef);
    return structDef;
  }

  /**
   * The columns a statement returns, without running it; an error is
   * `number: message`, the number being SQL Server's (208 is an unknown
   * object).
   */
  private async describeColumns(sql: string): Promise<QueryData | string> {
    if (this.describeWithProcedure) {
      return this.describeColumnsWithProcedure(sql);
    }
    const infoQuery = `
      SELECT
        name AS column_name,
        system_type_name AS data_type,
        error_number,
        error_message
      FROM sys.dm_exec_describe_first_result_set(@sql, NULL, 0)
      ORDER BY column_ordinal`;
    try {
      const result = await this.runBatch(infoQuery, {sql});
      const failed = result.rows.find(r => r['error_message'] !== null);
      if (failed) {
        return `${failed['error_number']}: ${failed['error_message']}`;
      }
      return result.rows;
    } catch (error) {
      if (DESCRIBE_DMV_UNSUPPORTED.test(error.message)) {
        this.describeWithProcedure = true;
        return this.describeColumnsWithProcedure(sql);
      }
      return `0: ${error.message}`;
    }
  }

  /**
   * {@link describeColumns} through sp_describe_first_result_set, for a server
   * without the DMV. The procedure describes the same columns under the same
   * names, but raises a statement it cannot describe as an error rather than
   * returning it as a row, so the number comes from the error that caused it.
   */
  private async describeColumnsWithProcedure(
    sql: string
  ): Promise<QueryData | string> {
    try {
      const result = await this.runBatch(
        'EXEC sp_describe_first_result_set @tsql = @sql',
        {sql}
      );
      return result.rows.map(r => ({
        column_name: r['name'],
        data_type: r['system_type_name'],
      }));
    } catch (error) {
      // A statement it cannot describe raises 11529 ("every code path results
      // in an error") after the error that says why, such as 208 for an
      // unknown object; mssql keeps those earlier ones in precedingErrors.
      const cause = error.precedingErrors?.[0] ?? error;
      return `${cause.number ?? 0}: ${cause.message}`;
    }
  }

  async fetchSelectSchema(
    sqlRef: SQLSourceRequest
  ): Promise<SQLSourceDef | string> {
    const structDef: SQLSourceDef = {
      type: 'sql_select',
      ...sqlRef,
      dialect: this.dialectName,
      fields: [],
      name: sqlKey(sqlRef.connection, sqlRef.selectStr),
    };
    const described = await this.describeColumns(sqlRef.selectStr);
    if (typeof described === 'string') {
      return `Error fetching schema for SQL block: ${described.replace(/^\d+: /, '')}`;
    }
    await this.fieldsFromDescribedColumns(described, structDef);
    if (structDef.fields.length === 0) {
      return 'Error fetching schema for SQL block: no column has a name; alias each expression (COUNT(*) AS n)';
    }
    return structDef;
  }

  public async drain(): Promise<void> {
    const pool = this.pool;
    this.pool = undefined;
    this.connecting = undefined;
    await pool?.close();
  }

  async close(): Promise<void> {
    await this.drain();
  }
}
