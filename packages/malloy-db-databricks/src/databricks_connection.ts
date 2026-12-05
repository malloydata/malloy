/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {
  Connection,
  MalloyQueryData,
  PersistSQLResults,
  QueryRunStats,
  QueryData,
  SQLSourceDef,
  TableSourceDef,
  SQLSchemaRequest,
  QueryOptionsReader,
  RunSQLOptions,
  StructDef,
  AtomicTypeDef,
  FieldDef,
  RecordTypeDef,
} from '@malloydata/malloy';
import {
  DatabricksDialect,
  sqlKey,
  makeDigest,
  mkFieldDef,
} from '@malloydata/malloy';
import {TinyParser} from '@malloydata/malloy/internal';
import {BaseConnection} from '@malloydata/malloy/connection';
import {DBSQLClient, DBSQLLogger, LogLevel} from '@databricks/sql';

// Suppress noisy SDK logging by default
const quietLogger = new DBSQLLogger({level: LogLevel.error});

class DatabricksTypeParser extends TinyParser {
  constructor(
    typeStr: string,
    private readonly dialect: DatabricksDialect
  ) {
    super(typeStr, {
      space: /^\s+/,
      char: /^[<>:,()]/,
      id: /^\w+/,
    });
  }

  typeDef(): AtomicTypeDef {
    const typToken = this.read();
    if (typToken.type === 'eof') {
      throw this.parseError('Unexpected EOF parsing type');
    }
    const typText = typToken.text.toLowerCase();

    if (typText === 'struct' && this.match('<')) {
      const fields: FieldDef[] = [];
      for (;;) {
        const name = this.expect('id');
        this.expect(':');
        const fieldType = this.typeDef();
        fields.push(mkFieldDef(fieldType, name.text));
        if (this.match('>')) break;
        this.expect(',');
      }
      return {type: 'record', fields} as RecordTypeDef;
    }

    if (typText === 'array' && this.match('<')) {
      const elType = this.typeDef();
      this.expect('>');
      return elType.type === 'record'
        ? {
            type: 'array',
            elementTypeDef: {type: 'record_element'},
            fields: elType.fields,
          }
        : {type: 'array', elementTypeDef: elType};
    }

    if (typText === 'map' && this.match('<')) {
      this.typeDef(); // key type
      this.expect(',');
      this.typeDef(); // value type
      this.expect('>');
      return {type: 'sql native'};
    }

    // Atomic type — parse parameters for DECIMAL, skip for others
    if (typToken.type === 'id') {
      if (typText === 'decimal' && this.match('(')) {
        this.expect('id'); // precision
        let numberType: 'integer' | 'float' = 'integer';
        if (this.match(',')) {
          const scale = this.expect('id');
          if (scale.text !== '0') numberType = 'float';
        }
        this.expect(')');
        return {type: 'number', numberType};
      }
      if (this.match('(')) {
        let depth = 1;
        while (depth > 0) {
          const t = this.read();
          if (t.text === '(') depth++;
          else if (t.text === ')') depth--;
        }
      }
      return this.dialect.sqlTypeToMalloyType(typText);
    }

    throw this.parseError(`Unexpected '${typToken.text}' while parsing type`);
  }
}

export interface DatabricksConfiguration {
  host: string;
  path: string;
  token?: string;
  oauthClientId?: string;
  oauthClientSecret?: string;
  defaultCatalog?: string;
  defaultSchema?: string;
  setupSQL?: string;
  // Client-side query timeout in ms; the operation is cancelled if it runs
  // longer. Defaults to TIMEOUT_MS (10 min); a non-positive value falls back
  // to that default.
  timeoutMs?: number;
  // HTTP(S) or SOCKS proxy URL, e.g. http://user:pass@host:3128, with
  // credentials percent-encoded. Needed because @databricks/sql ignores
  // HTTPS_PROXY. TLS to the workspace is verified through the tunnel, so a
  // TLS-intercepting proxy needs its CA in NODE_EXTRA_CA_CERTS.
  proxy?: string;
}

export type DatabricksProxyOptions = NonNullable<
  Parameters<DBSQLClient['connect']>[0]['proxy']
>;

const PROXY_DEFAULT_PORTS: Record<DatabricksProxyOptions['protocol'], number> =
  {
    http: 80,
    https: 443,
    socks: 1080,
    socks4: 1080,
    socks4a: 1080,
    socks5: 1080,
    socks5h: 1080,
  };

function isProxyProtocol(p: string): p is DatabricksProxyOptions['protocol'] {
  return Object.prototype.hasOwnProperty.call(PROXY_DEFAULT_PORTS, p);
}

// Everything before the last '@' may be credentials, whether or not the
// URL parses: an unencoded '/' in a password, or a missing scheme, leaves
// them outside any userinfo a URL parser would find.
function maskCredentials(proxyUrl: string): string {
  const at = proxyUrl.lastIndexOf('@');
  if (at < 0) return proxyUrl;
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(proxyUrl)?.[0] ?? '';
  return `${scheme}***${proxyUrl.slice(at)}`;
}

/**
 * Turn a proxy URL into the driver's proxy options. Throws an error naming
 * the setting when the URL is malformed or uses an unsupported scheme; the
 * error never includes the URL's credentials.
 */
export function parseProxyUrl(proxyUrl: string): DatabricksProxyOptions {
  const shown = maskCredentials(proxyUrl);
  let u: URL;
  try {
    u = new URL(proxyUrl);
  } catch {
    throw new Error(
      `Databricks proxy: invalid URL '${shown}' (expected e.g. http://host:3128)`
    );
  }
  const protocol = u.protocol.replace(/:$/, '');
  if (!isProxyProtocol(protocol) || !u.hostname) {
    throw new Error(
      `Databricks proxy: unsupported URL '${shown}' (expected ${Object.keys(PROXY_DEFAULT_PORTS).join('/')}://host[:port])`
    );
  }
  const options: DatabricksProxyOptions = {
    protocol,
    host: u.hostname,
    port: u.port ? Number(u.port) : PROXY_DEFAULT_PORTS[protocol],
  };
  if (u.username) {
    // Leave these percent-encoded: @databricks/sql pastes them back into a
    // proxy URL string without encoding them, and proxy-agent decodes them
    // from there. Decoding here breaks passwords containing # / ? or %.
    options.auth = {username: u.username, password: u.password};
  }
  return options;
}

/**
 * Default query timeout, 10 minutes. Bounds how long the client waits for a
 * statement before cancelling it.
 */
const TIMEOUT_MS = 1000 * 60 * 10;

export class DatabricksConnection
  extends BaseConnection
  implements Connection, PersistSQLResults
{
  private readonly dialect = new DatabricksDialect();
  private client?: DBSQLClient;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private session?: any;
  private connectPromise?: Promise<void>;
  private readonly proxyOptions?: DatabricksProxyOptions;
  config: DatabricksConfiguration;
  queryOptions: QueryOptionsReader | undefined;
  public name: string;

  get dialectName(): string {
    return this.dialect.name;
  }

  constructor(
    name: string,
    config: DatabricksConfiguration,
    queryOptions?: QueryOptionsReader
  ) {
    super();
    this.config = config;
    this.proxyOptions = config.proxy ? parseProxyUrl(config.proxy) : undefined;
    this.queryOptions = queryOptions;
    this.name = name;
  }

  private async ensureConnected(): Promise<void> {
    if (this.session) {
      return;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }
    this.connectPromise = this.doConnect();
    return this.connectPromise;
  }

  private async doConnect(): Promise<void> {
    this.client = new DBSQLClient({logger: quietLogger});

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const connectOptions: any = {
      host: this.config.host,
      path: this.config.path,
    };

    if (this.config.oauthClientId && this.config.oauthClientSecret) {
      connectOptions.authType = 'databricks-oauth';
      connectOptions.oauthClientId = this.config.oauthClientId;
      connectOptions.oauthClientSecret = this.config.oauthClientSecret;
    } else if (this.config.token) {
      connectOptions.token = this.config.token;
    }

    if (this.proxyOptions) {
      connectOptions.proxy = this.proxyOptions;
    }

    await this.client.connect(connectOptions);
    this.session = await this.client.openSession();

    // Malloy timestamps are UTC wallclock
    await this.executeRaw("SET TIME ZONE 'UTC'");

    // Set catalog and schema if configured
    if (this.config.defaultCatalog) {
      await this.executeRaw(`USE CATALOG ${this.config.defaultCatalog}`);
    }
    if (this.config.defaultSchema) {
      await this.executeRaw(`USE SCHEMA ${this.config.defaultSchema}`);
    }

    // Run user-provided setup SQL
    if (this.config.setupSQL) {
      for (const stmt of this.config.setupSQL.split(';\n')) {
        const trimmed = stmt.trim();
        if (trimmed) {
          await this.executeRaw(trimmed);
        }
      }
    }
  }

  /**
   * The effective query timeout in milliseconds. A configured value that is
   * unset, non-numeric, zero, or negative falls back to TIMEOUT_MS; only a
   * positive number overrides the default.
   */
  private resolvedTimeoutMs(): number {
    const configured = Number(this.config.timeoutMs);
    return configured > 0 ? configured : TIMEOUT_MS;
  }

  private async executeRaw(
    sql: string,
    abortSignal?: AbortSignal
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): Promise<any[]> {
    await this.ensureConnected();
    if (abortSignal?.aborted) {
      throw new Error('Databricks query was aborted before it started.');
    }
    // The SDK always submits asynchronously and polls in fetchAll (the runAsync
    // option is deprecated and ignored), so no execute options are needed.
    const operation = await this.session.executeStatement(sql);
    const timeoutMs = this.resolvedTimeoutMs();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;

    // Bound the wait on the client side and cancel the operation (which cancels
    // the statement server-side too) if it runs past timeoutMs or the caller
    // aborts. The SDK's server-side queryTimeout is ignored on SQL Warehouses,
    // so a client-side cancel is the portable mechanism.
    const guard = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        void operation.cancel().catch(() => {});
        reject(
          new Error(
            `Databricks query did not complete within the configured timeout of ${timeoutMs}ms. ` +
              "Raise the connection's timeoutMs to allow longer-running queries."
          )
        );
      }, timeoutMs);
      if (abortSignal) {
        onAbort = () => {
          void operation.cancel().catch(() => {});
          reject(
            new Error('Databricks query was aborted before it completed.')
          );
        };
        if (abortSignal.aborted) {
          onAbort();
        } else {
          abortSignal.addEventListener('abort', onAbort, {once: true});
        }
      }
    });

    const fetchAll = operation.fetchAll();
    // Handle a late rejection from the losing side of the race (fetchAll
    // erroring after we cancelled) so it is not an unhandled rejection.
    void fetchAll.catch(() => {});
    try {
      const rows = await Promise.race([fetchAll, guard]);
      // The operation completed, so closing it is a quick round-trip.
      await operation.close().catch(() => {});
      return rows;
    } catch (e) {
      // We may be here because the connection is unresponsive (that is why the
      // query timed out or was aborted); do not block the caller's error on a
      // close() that could hang on that same connection.
      void operation.close().catch(() => {});
      throw e;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (onAbort !== undefined) {
        abortSignal?.removeEventListener('abort', onAbort);
      }
    }
  }

  /** @deprecated See `PersistSQLResults`. */
  async manifestTemporaryTable(sqlCommand: string): Promise<string> {
    const hash = makeDigest(sqlCommand);
    const tableName = `tt${hash.slice(0, this.dialect.maxIdentifierLength - 2)}`;
    const cmd = `CREATE TABLE IF NOT EXISTS ${tableName} AS (${sqlCommand})`;
    await this.executeRaw(cmd);
    return tableName;
  }

  public async test(): Promise<void> {
    await this.runRawSQL('SELECT 1');
  }

  async runSQL(sql: string, options?: RunSQLOptions): Promise<MalloyQueryData> {
    const result = await this.runRawSQL(
      this.sqlWithQueryMetadata(sql, options?.queryMetadata),
      options?.abortSignal
    );
    if (options?.rowLimit && result.rows.length > options.rowLimit) {
      return {
        rows: result.rows.slice(0, options.rowLimit),
        totalRows: result.totalRows,
      };
    }
    return result;
  }

  public getDigest(): string {
    const {host, path, defaultCatalog, defaultSchema} = this.config;
    return makeDigest(
      'databricks',
      host,
      path,
      defaultCatalog,
      defaultSchema,
      this.config.setupSQL
    );
  }

  /** @deprecated See `PersistSQLResults`. */
  canPersist(): this is PersistSQLResults {
    return true;
  }

  async close(): Promise<void> {
    if (this.session) {
      await this.session.close();
      this.session = undefined;
    }
    if (this.client) {
      await this.client.close();
      this.client = undefined;
    }
    this.connectPromise = undefined;
  }

  async estimateQueryCost(_sqlCommand: string): Promise<QueryRunStats> {
    return {};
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

    try {
      const result = await this.runRawSQL(`DESCRIBE TABLE ${tablePath}`);
      this.fillStructDefFromDescribe(result, structDef);
      return structDef;
    } catch (e) {
      return `Error fetching schema for ${tablePath}: ${e.message}`;
    }
  }

  async fetchSelectSchema(
    sqlRef: SQLSchemaRequest
  ): Promise<SQLSourceDef | string> {
    const structDef: SQLSourceDef = {
      type: 'sql_select',
      ...sqlRef,
      dialect: this.dialectName,
      fields: [],
      name: sqlKey(sqlRef.connection, sqlRef.selectStr),
    };

    try {
      // Use DESCRIBE on a subquery via a temporary view
      const tempViewName = `_malloy_tmp_${makeDigest(sqlRef.selectStr).slice(0, 20)}`;
      await this.executeRaw(
        `CREATE OR REPLACE TEMPORARY VIEW ${tempViewName} AS (${sqlRef.selectStr})`
      );
      const result = await this.runRawSQL(`DESCRIBE TABLE ${tempViewName}`);
      this.fillStructDefFromDescribe(result, structDef);
      await this.executeRaw(`DROP VIEW IF EXISTS ${tempViewName}`);
      return structDef;
    } catch (e) {
      return `Error fetching schema for SQL block: ${e.message}`;
    }
  }

  private fillStructDefFromDescribe(
    result: MalloyQueryData,
    structDef: StructDef
  ): void {
    for (const row of result.rows) {
      const colName = row['col_name'] as string;
      const dataType = row['data_type'] as string;

      // DESCRIBE TABLE includes partition info and blank separators; skip them
      if (!colName || colName.startsWith('#') || colName.trim() === '') {
        continue;
      }

      const parser = new DatabricksTypeParser(dataType, this.dialect);
      const malloyType = parser.typeDef();
      structDef.fields.push(mkFieldDef(malloyType, colName));
    }
  }

  async runRawSQL(
    sql: string,
    abortSignal?: AbortSignal
  ): Promise<MalloyQueryData> {
    try {
      const rows = (await this.executeRaw(sql, abortSignal)) as QueryData;
      return {rows, totalRows: rows.length};
    } catch (e) {
      throw new Error(`Databricks SQL error: ${e.message}`);
    }
  }
}
