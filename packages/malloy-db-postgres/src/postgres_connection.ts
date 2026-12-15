/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

// LTNOTE: we need this extension to be installed to correctly index
//  postgres data...  We should probably do this on connection creation...
//
//     create extension if not exists tsm_system_rows
//

import {AsyncLocalStorage} from 'async_hooks';
import type {
  Connection,
  ConnectionConfig,
  FetchSchemaOptions,
  MalloyQueryData,
  PersistSQLResults,
  PooledConnection,
  QueryData,
  QueryRecord,
  QueryOptionsReader,
  QueryRunStats,
  RunSQLOptions,
  SQLSourceDef,
  TableSourceDef,
  StreamingConnection,
  StructDef,
  SQLSchemaRequest,
} from '@malloydata/malloy';
import {
  PostgresDialect,
  mkArrayDef,
  sqlKey,
  makeDigest,
  decodeDottedTablePath,
} from '@malloydata/malloy';
import {BaseConnection} from '@malloydata/malloy/connection';

import {Client, Pool} from 'pg';
import type {ClientBase, ClientConfig, FieldDef} from 'pg';
import QueryStream from 'pg-query-stream';

/**
 * Serializable TLS options for a Postgres connection, forwarded verbatim into
 * pg's native `Object.assign(clientOptions, ssl)`. This is the subset that can
 * live in a saved/registry connection config (all PEM strings + booleans).
 *
 * Semantics (these mirror pg / Node `tls`, NOT libpq):
 * - `ssl: true` (or `rejectUnauthorized: true`, the default) → full
 *   verification against the trust store, including hostname (verify-full).
 * - `rejectUnauthorized: false` → encrypt but do NOT verify (libpq's
 *   `sslmode=require` / `no-verify`); use only when you can't verify.
 * - `ca` pins a trusted CA (PEM, or an array of PEMs).
 *
 * `servername` only takes effect when the connection `host` is an IP literal
 * (e.g. `127.0.0.1`) — pg overwrites `servername` with `host` whenever `host`
 * is a DNS name like `localhost`, so servername-based verification through a
 * tunnel requires connecting via IP. When the certificate doesn't match the
 * host pg connected to, pg throws; the connector annotates that error with
 * this servername/host guidance.
 *
 * verify-ca against a cert with no matching SAN/CN (e.g. Cloud SQL legacy
 * per-instance certs) needs `checkServerIdentity`, a function — not
 * expressible here or in `type: 'json'` config. Pass the full pg `ssl`
 * (`tls.ConnectionOptions`) via the config-reader constructor form
 * (`new PostgresConnection(name, queryOptions, () => ({..., ssl}))`) for that
 * case; the serializable options object is limited to this subset.
 *
 * `ssl` is passed through literally — `type: 'json'` config is never
 * reference-resolved (a malloy security invariant), so secret `key`/
 * `passphrase` material cannot be pulled from an `{env:...}`/overlay
 * reference. Inject secrets programmatically at construction; never persist
 * them in a shared connection config. Secrets are never logged.
 */
export type PostgresSSLConfig = {
  ca?: string | string[];
  cert?: string;
  key?: string;
  passphrase?: string;
  crl?: string | string[];
  servername?: string;
  rejectUnauthorized?: boolean;
};

interface PostgresConnectionConfiguration {
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  databaseName?: string;
  connectionString?: string;
  setupSQL?: string;
  // Programmatic callers get pg's full ssl surface (incl. `checkServerIdentity`
  // for verify-ca). Saved/registry config is limited to the serializable
  // PostgresSSLConfig subset — see PostgresConnectionOptions.
  ssl?: ClientConfig['ssl'];
}

interface InfoSchemaColumn {
  columnName: string;
  dataType: string; // c.data_type    (e.g. 'ARRAY', 'integer', 'USER-DEFINED')
  elementType: string | null; // e.data_type    (or NULL for scalars)
}

/** internal shape of pg_type we care about */
interface PgTypeRow {
  oid: number;
  typname: string;
  typtype: string; // 'b'=base, 'd'=domain, 'e'=enum, 'c'=composite, 'r'=range, 'm'=multirange, 'p'=pseudo
  typcategory: string; // 'A'=array
  typelem: number; // element OID if array
  typbasetype: number; // base OID if domain
  formatted: string; // format_type(oid,NULL)
}

type PostgresConnectionConfigurationReader =
  | PostgresConnectionConfiguration
  | (() => Promise<PostgresConnectionConfiguration>);

const DEFAULT_PAGE_SIZE = 1000;
const SCHEMA_PAGE_SIZE = 1000;

// pg verifies the server certificate against the host it actually connects to,
// not `ssl.servername` (which pg drops when the host is a DNS name). When that
// check fails, pg throws a terse altname error; augment it with how to fix a
// tunneled connection rather than trying to predict pg's host resolution up
// front. Mutates and returns the original error so its type and stack survive.
function addTlsHint(err: unknown): unknown {
  if (!(err instanceof Error)) return err;
  const code = (err as {code?: unknown}).code;
  const isCertHostMismatch =
    code === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
    (/certificate/i.test(err.message) &&
      /altname|does not match/i.test(err.message));
  if (isCertHostMismatch) {
    err.message +=
      "\n[malloy-db-postgres] The server certificate does not match the host pg connected to. pg verifies against the connection host, not ssl.servername, unless the host is an IP. For a tunnel, connect via the DB's IP (e.g. host '127.0.0.1') and set ssl.servername to the real hostname; or omit ssl.servername to verify against the host directly.";
  }
  return err;
}

// Closes an unpooled client without making the caller wait for it. In pg 8.7.3,
// end() resolves on the connection's next 'end' event and never checks whether
// one already fired, so after the socket has closed on its own (the server or
// the network dropped it) an awaited end() never returns.
function closeClient(client: Client): void {
  client.end().catch(() => {});
}

// Fails a row stream when the connection under it drops. pg-query-stream 4.2.3
// tears a failed stream down by closing its cursor, which waits for a server
// reply that a dead connection never sends, so without this the stream neither
// ends nor errors. Returns a function that detaches the listener; call it before
// the client is closed or released.
function failStreamOnClientError(
  client: ClientBase,
  stream: QueryStream
): () => void {
  const onError = (err: Error) => stream.emit('error', err);
  client.on('error', onError);
  return () => client.removeListener('error', onError);
}

/**
 * Decode a canonical Postgres dotted-table path into its underlying
 * identifier strings as they appear in `information_schema`. The schema
 * lookup is a string-literal comparison, not an identifier reference,
 * so Postgres's bare-name lowercase folding doesn't happen for us — we
 * apply it here: bare segments → lowercase, `"…"` segments → as-is.
 */
function decodeDottedSegments(input: string): string[] | undefined {
  const result = decodeDottedTablePath(input, {
    quoteChar: '"',
    escapeStyle: 'doubled',
    bareIdentRegex: /^[A-Za-z_][A-Za-z0-9_$]*/,
    dialectName: 'Postgres',
  });
  if (!result.ok) return undefined;
  return result.segments.map(s => (s.quoted ? s.value : s.value.toLowerCase()));
}

/** One `information_schema.columns` row of a table's schema read. */
type ColumnRow = Record<string, unknown>;

/**
 * A request's tables in one schema, read together by one catalog query the
 * first time `fetchTableSchema` needs any of them.
 */
interface SchemaBatch {
  tables: string[];
  read?: Promise<Map<string, ColumnRow[]>>;
  // When the catalog query was sent: the time its columns were observed.
  readAt?: number;
  // The table schemas answered from the read, by table path.
  served: Map<string, StructDef>;
}

// The column read for one table and for a schema's tables together. The
// LEFT JOIN supplies an array column's element type.
const COLUMNS_SELECT = `
      FROM information_schema.columns c LEFT JOIN information_schema.element_types e
        ON ((c.table_catalog, c.table_schema, c.table_name, 'TABLE', c.dtd_identifier)
          = (e.object_catalog, e.object_schema, e.object_name, e.object_type, e.collection_type_identifier))`;

export interface PostgresConnectionOptions
  extends ConnectionConfig, Omit<PostgresConnectionConfiguration, 'ssl'> {
  // Serializable subset only. Full pg TLS options (functions/Buffers) are not
  // representable in `type: 'json'` config; pass them programmatically via the
  // `PostgresConnectionConfiguration` (name/configReader) constructor form.
  ssl?: boolean | PostgresSSLConfig;
}

export class PostgresConnection
  extends BaseConnection
  implements Connection, StreamingConnection, PersistSQLResults
{
  public readonly name: string;
  protected setupSQL: string | undefined;
  private queryOptionsReader: QueryOptionsReader = {};
  private configReader: PostgresConnectionConfigurationReader = {};

  private readonly dialect = new PostgresDialect();

  // The schema batches of the fetchSchemaForTables call in progress, so that
  // concurrent calls on one connection never share or clobber each other's.
  private readonly schemaBatches = new AsyncLocalStorage<
    Map<string, SchemaBatch>
  >();

  constructor(
    options: PostgresConnectionOptions,
    queryOptionsReader?: QueryOptionsReader
  );
  constructor(
    name: string,
    queryOptionsReader?: QueryOptionsReader,
    configReader?: PostgresConnectionConfigurationReader
  );
  constructor(
    arg: string | PostgresConnectionOptions,
    queryOptionsReader?: QueryOptionsReader,
    configReader?: PostgresConnectionConfigurationReader
  ) {
    super();
    if (typeof arg === 'string') {
      this.name = arg;
      if (configReader) {
        this.configReader = configReader;
      }
    } else {
      const {name, setupSQL, ...configReader} = arg;
      this.name = name;
      this.setupSQL = setupSQL;
      this.configReader = configReader;
    }
    if (queryOptionsReader) {
      this.queryOptionsReader = queryOptionsReader;
    }
  }

  private async readQueryConfig(): Promise<RunSQLOptions> {
    if (this.queryOptionsReader instanceof Function) {
      return this.queryOptionsReader();
    } else {
      return this.queryOptionsReader;
    }
  }

  protected async readConfig(): Promise<PostgresConnectionConfiguration> {
    if (this.configReader instanceof Function) {
      return this.configReader();
    } else {
      return this.configReader;
    }
  }

  get dialectName(): string {
    return 'postgres';
  }

  public isPool(): this is PooledConnection {
    return false;
  }

  /** @deprecated See `PersistSQLResults`. */
  public canPersist(): this is PersistSQLResults {
    return true;
  }

  public canStream(): this is StreamingConnection {
    return true;
  }

  public getDigest(): string {
    // If configReader is an object (not a function), use its properties
    if (typeof this.configReader !== 'function') {
      const {host, port, username, databaseName, connectionString} =
        this.configReader;
      return makeDigest(
        'postgres',
        host,
        port !== undefined ? String(port) : undefined,
        username,
        databaseName,
        connectionString,
        this.setupSQL
      );
    }
    // Fall back to connection name if config is async
    return makeDigest('postgres', this.name);
  }

  public get supportsNesting(): boolean {
    return true;
  }

  protected buildClientConfig(
    cfg: PostgresConnectionConfiguration
  ): ClientConfig {
    return {
      user: cfg.username,
      password: cfg.password,
      database: cfg.databaseName,
      port: cfg.port,
      host: cfg.host,
      connectionString: cfg.connectionString,
      ssl: cfg.ssl,
    };
  }

  // Runs a connect/query op, annotating pg's terse certificate-mismatch error
  // with actionable TLS guidance (see addTlsHint).
  protected async withTlsHint<T>(op: () => Promise<T>): Promise<T> {
    try {
      return await op();
    } catch (e) {
      throw addTlsHint(e);
    }
  }

  protected async getClient(): Promise<Client> {
    const client = new Client(this.buildClientConfig(await this.readConfig()));
    // When the socket drops, pg emits 'error' on the client whether or not a
    // query is running. A running query fails on its own (a row stream through
    // failStreamOnClientError); without this listener the event itself would
    // be an uncaught exception.
    client.on('error', () => {});
    return client;
  }

  protected async runPostgresQuery(
    sqlCommand: string,
    _pageSize: number,
    _rowIndex: number,
    deJSON: boolean,
    values?: unknown[]
  ): Promise<MalloyQueryData> {
    const client = await this.getClient();
    try {
      await this.withTlsHint(() => client.connect());
      await this.connectionSetup(client);

      let result = await client.query(sqlCommand, values);
      if (Array.isArray(result)) {
        result = result.pop();
      }
      if (deJSON) {
        for (let i = 0; i < result.rows.length; i++) {
          result.rows[i] = result.rows[i].row;
        }
      }
      return {
        rows: result.rows as QueryData,
        totalRows: result.rows.length,
      };
    } finally {
      closeClient(client);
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
    const client = await this.getClient();
    try {
      await this.withTlsHint(() => client.connect());
      await this.connectionSetup(client);
      // 1) Get row-descriptor without fetching data
      const res = await client.query({
        text: `SELECT * FROM (${sqlRef.selectStr}) _t LIMIT 0`,
      });

      // 2) Resolve every OID we might touch (field, array element, domain base)
      const neededOids = new Set<number>();

      res.fields.forEach(f => neededOids.add(f.dataTypeID));
      // we'll add more OIDs later (typelem / typebasetype) lazily

      // helper to fetch pg_type rows on demand, with cache
      const pgTypeCache = new Map<number, PgTypeRow>();

      const loadTypes = async (oids: number[]) => {
        if (oids.length === 0) return;
        const params = oids.map((_, i) => `$${i + 1}`).join(',');
        const {rows} = await client.query<PgTypeRow>(
          `
      SELECT
        oid,
        typname,
        typtype,
        typcategory,
        typelem,
        typbasetype,
        format_type(oid, NULL) AS formatted
      FROM pg_type
      WHERE oid IN (${params})
      `,
          oids
        );
        rows.forEach(r => pgTypeCache.set(r.oid, r));
      };

      // Prime the cache
      await loadTypes([...neededOids]);

      // 3) recursive mapper → info-schema compliant strings
      const mapDataType = async (oid: number): Promise<string> => {
        let t = pgTypeCache.get(oid);
        if (!t) {
          await loadTypes([oid]);
          t = pgTypeCache.get(oid)!;
        }

        // ARRAY?
        if (t.typcategory === 'A') return 'ARRAY';

        // DOMAIN?  recurse to its base type
        if (t.typtype === 'd') return mapDataType(t.typbasetype);

        // ENUM, COMPOSITE, RANGE, MULTIRANGE, PSEUDO  → USER-DEFINED
        if (['e', 'c', 'r', 'm', 'p'].includes(t.typtype))
          return 'USER-DEFINED';

        // built-in scalar or base type of domain
        return t.formatted;
      };

      // helper to resolve element_type (NULL for scalars)
      const mapElementType = async (oid: number): Promise<string | null> => {
        let t = pgTypeCache.get(oid);
        if (!t) {
          await loadTypes([oid]);
          t = pgTypeCache.get(oid)!;
        }
        if (t.typcategory !== 'A') return null; // not an array

        // Ensure element row cached
        if (!pgTypeCache.has(t.typelem)) await loadTypes([t.typelem]);
        return mapDataType(t.typelem);
      };

      // 4) Build final array in original column order
      const result: InfoSchemaColumn[] = [];
      for (const field of res.fields as FieldDef[]) {
        result.push({
          columnName: field.name,
          dataType: await mapDataType(field.dataTypeID),
          elementType: await mapElementType(field.dataTypeID),
        });
      }
      for (const row of result) {
        const postgresDataType = row.dataType;
        const name = row.columnName;
        if (postgresDataType === 'ARRAY') {
          const elementType = this.dialect.sqlTypeToMalloyType(
            row.elementType as string
          );
          structDef.fields.push(mkArrayDef(elementType, name));
        } else {
          const malloyType = this.dialect.sqlTypeToMalloyType(postgresDataType);
          structDef.fields.push({...malloyType, name});
        }
      }
    } finally {
      closeClient(client);
    }
    return structDef;
  }

  private async schemaFromQuery(
    infoQuery: string,
    structDef: StructDef,
    values?: unknown[]
  ): Promise<void> {
    const {rows} = await this.runPostgresQuery(
      infoQuery,
      SCHEMA_PAGE_SIZE,
      0,
      false,
      values
    );
    this.addColumnFields(rows, structDef);
  }

  private addColumnFields(rows: ColumnRow[], structDef: StructDef): void {
    if (rows.length === 0) {
      throw new Error('Unable to read schema.');
    }
    for (const row of rows) {
      const postgresDataType = row['data_type'] as string;
      const name = row['column_name'] as string;
      if (postgresDataType === 'ARRAY') {
        const elementType = this.dialect.sqlTypeToMalloyType(
          row['element_type'] as string
        );
        structDef.fields.push(mkArrayDef(elementType, name));
      } else {
        const malloyType = this.dialect.sqlTypeToMalloyType(postgresDataType);
        structDef.fields.push({...malloyType, name});
      }
    }
  }

  async fetchTableSchema(
    tableKey: string,
    tablePath: string
  ): Promise<TableSourceDef | string> {
    const structDef: StructDef = {
      type: 'table',
      name: tableKey,
      dialect: 'postgres',
      tablePath,
      connection: this.name,
      fields: [],
    };
    // tablePath is canonical SQL — bare segments (case-folded to lower by
    // Postgres) or `"…"` quoted segments (case-preserving, `""` escape).
    // The information_schema lookup needs the raw identifier strings, not
    // the SQL surface form, so decode each segment.
    const segments = decodeDottedSegments(tablePath);
    if (segments === undefined || segments.length < 2) {
      return 'Default schema not yet supported in Postgres';
    }
    const [schema, table] = segments.slice(-2);
    const batch = this.schemaBatches.getStore()?.get(schema);

    try {
      if (batch?.tables.includes(table)) {
        const columns = await this.readSchemaBatch(schema, batch);
        this.addColumnFields(columns.get(table) ?? [], structDef);
        batch.served.set(tablePath, structDef);
      } else {
        const infoQuery = `
      SELECT column_name, c.data_type, e.data_type as element_type${COLUMNS_SELECT}
        WHERE table_name = $1
          AND table_schema = $2
    `;
        await this.schemaFromQuery(infoQuery, structDef, [table, schema]);
      }
    } catch (error) {
      return `Error fetching schema for ${tablePath}: ${error.message}`;
    }
    return structDef;
  }

  /**
   * Reads a request's tables one catalog query per schema rather than one per
   * table. Tables are grouped by schema, and the first table of a schema that
   * the schema cache misses reads every requested table of that schema
   * together; `fetchTableSchema` answers the rest from that read. A schema
   * with one table in the request is read as before, and the cache, path
   * validation and error strings are the base class's.
   */
  public override async fetchSchemaForTables(
    missing: Record<string, string>,
    options: FetchSchemaOptions
  ): Promise<{
    schemas: Record<string, TableSourceDef>;
    errors: Record<string, string>;
  }> {
    const tablesBySchema = new Map<string, Set<string>>();
    for (const tablePath of Object.values(missing)) {
      const segments = decodeDottedSegments(tablePath);
      if (segments === undefined || segments.length < 2) continue;
      const [schema, table] = segments.slice(-2);
      const tables = tablesBySchema.get(schema) ?? new Set<string>();
      tables.add(table);
      tablesBySchema.set(schema, tables);
    }
    const batches = new Map<string, SchemaBatch>();
    for (const [schema, tables] of tablesBySchema) {
      if (tables.size > 1) {
        batches.set(schema, {tables: [...tables], served: new Map()});
      }
    }
    if (batches.size === 0) {
      return super.fetchSchemaForTables(missing, options);
    }
    const result = await this.schemaBatches.run(batches, () =>
      super.fetchSchemaForTables(missing, options)
    );
    // Without a refreshTimestamp the base class stamps a cache entry with the
    // time it was filled. A table answered from a batch was observed when the
    // batch was read, which can be well before that, after reads of other
    // schemas in between; stamp its entry with the read's time, so that a
    // refresh asked for after the read reads it again.
    if (options.refreshTimestamp === undefined) {
      for (const batch of batches.values()) {
        if (batch.readAt === undefined) continue;
        for (const [tablePath, structDef] of batch.served) {
          const cached = this.schemaCache[tablePath];
          if (cached?.schema === structDef && cached.timestamp > batch.readAt) {
            cached.timestamp = batch.readAt;
          }
        }
      }
    }
    return result;
  }

  /** The columns of a batch's tables, by table, read once for the batch. */
  private readSchemaBatch(
    schema: string,
    batch: SchemaBatch
  ): Promise<Map<string, ColumnRow[]>> {
    batch.read ??= (async () => {
      batch.readAt = Date.now();
      const {rows} = await this.runPostgresQuery(
        `
      SELECT c.table_name, column_name, c.data_type, e.data_type as element_type${COLUMNS_SELECT}
        WHERE c.table_schema = $1
          AND c.table_name = ANY($2::text[])
        ORDER BY c.table_name, c.ordinal_position
    `,
        SCHEMA_PAGE_SIZE,
        0,
        false,
        [schema, batch.tables]
      );
      const columns = new Map<string, ColumnRow[]>();
      for (const row of rows) {
        const table = row['table_name'] as string;
        const tableColumns = columns.get(table) ?? [];
        tableColumns.push(row);
        columns.set(table, tableColumns);
      }
      return columns;
    })();
    return batch.read;
  }

  public async test(): Promise<void> {
    await this.runSQL('SELECT 1');
  }

  public async connectionSetup(client: ClientBase): Promise<void> {
    await client.query("SET TIME ZONE 'UTC'");
    if (this.setupSQL) {
      for (const stmt of this.setupSQL.split(';\n')) {
        const trimmed = stmt.trim();
        if (trimmed) {
          await client.query(trimmed);
        }
      }
    }
  }

  public async runSQL(
    sql: string,
    options: RunSQLOptions = {},
    rowIndex = 0
  ): Promise<MalloyQueryData> {
    const config = await this.readQueryConfig();

    return this.runPostgresQuery(
      this.sqlWithQueryMetadata(sql, options.queryMetadata),
      options.rowLimit ?? config.rowLimit ?? DEFAULT_PAGE_SIZE,
      rowIndex,
      true
    );
  }

  public async *runSQLStream(
    sqlCommand: string,
    options: RunSQLOptions = {}
  ): AsyncIterableIterator<QueryRecord> {
    const {rowLimit, abortSignal} = options;
    const query = new QueryStream(
      this.sqlWithQueryMetadata(sqlCommand, options.queryMetadata)
    );
    const client = await this.getClient();
    let detach = () => {};
    try {
      await this.withTlsHint(() => client.connect());
      await this.connectionSetup(client);
      const rowStream = client.query(query);
      detach = failStreamOnClientError(client, rowStream);
      let index = 0;
      for await (const row of rowStream) {
        yield row.row as QueryRecord;
        index += 1;
        if (
          (rowLimit !== undefined && index >= rowLimit) ||
          abortSignal?.aborted
        ) {
          query.destroy();
          break;
        }
      }
    } finally {
      detach();
      closeClient(client);
    }
  }

  public async estimateQueryCost(_: string): Promise<QueryRunStats> {
    return {};
  }

  /** @deprecated See `PersistSQLResults`. */
  public async manifestTemporaryTable(sqlCommand: string): Promise<string> {
    const hash = makeDigest(sqlCommand);
    const tableName = `tt${hash.slice(0, this.dialect.maxIdentifierLength - 2)}`;

    const cmd = `CREATE TEMPORARY TABLE IF NOT EXISTS ${tableName} AS (${sqlCommand});`;
    // console.log(cmd);
    await this.runPostgresQuery(cmd, 1000, 0, false);
    return tableName;
  }

  async close(): Promise<void> {
    return;
  }
}

export class PooledPostgresConnection
  extends PostgresConnection
  implements PooledConnection
{
  private _pool: Pool | undefined;

  constructor(
    options: PostgresConnectionOptions,
    queryOptionsReader?: QueryOptionsReader
  );
  constructor(
    name: string,
    queryOptionsReader?: QueryOptionsReader,
    configReader?: PostgresConnectionConfigurationReader
  );
  constructor(
    arg: string | PostgresConnectionOptions,
    queryOptionsReader?: QueryOptionsReader,
    configReader?: PostgresConnectionConfigurationReader
  ) {
    if (typeof arg === 'string') {
      super(arg, queryOptionsReader, configReader);
    } else {
      super(arg, queryOptionsReader);
    }
  }

  public isPool(): this is PooledConnection {
    return true;
  }

  public async drain(): Promise<void> {
    await this._pool?.end();
  }

  async getPool(): Promise<Pool> {
    if (!this._pool) {
      this._pool = new Pool({
        ...this.buildClientConfig(await this.readConfig()),
        // Session setup belongs to the session, so it runs once, when the pool
        // opens a connection. If it fails, the pool discards the connection
        // and the query that asked for it fails with the setup error.
        onConnect: client => this.connectionSetup(client),
      });
      // An idle client whose socket drops reaches the pool as an 'error' event.
      // pg-pool has already removed the dead client by then, and there is no
      // caller to report to, so there is nothing to act on; without a listener
      // the event would be an uncaught exception.
      this._pool.on('error', () => {});
    }
    return this._pool;
  }

  protected async runPostgresQuery(
    sqlCommand: string,
    _pageSize: number,
    _rowIndex: number,
    deJSON: boolean,
    values?: unknown[]
  ): Promise<MalloyQueryData> {
    const pool = await this.getPool();
    let result = await this.withTlsHint(() => pool.query(sqlCommand, values));

    if (Array.isArray(result)) {
      result = result.pop();
    }
    if (deJSON) {
      for (let i = 0; i < result.rows.length; i++) {
        result.rows[i] = result.rows[i].row;
      }
    }
    return {
      rows: result.rows as QueryData,
      totalRows: result.rows.length,
    };
  }

  public async *runSQLStream(
    sqlCommand: string,
    options: RunSQLOptions = {}
  ): AsyncIterableIterator<QueryRecord> {
    const {rowLimit, abortSignal} = options;
    const query = new QueryStream(
      this.sqlWithQueryMetadata(sqlCommand, options.queryMetadata)
    );
    let index = 0;
    // This is a strange hack... `this.pool.query(query)` seems to return the wrong
    // type. Because `query` is a `QueryStream`, the result is supposed to be a
    // `QueryStream` as well, but it's not. So instead, we get a client and call
    // `client.query(query)`, which does what it's supposed to.
    const pool = await this.getPool();
    const client = await this.withTlsHint(() => pool.connect());
    // pg-pool takes its own 'error' listener off a client while it is checked
    // out, so this listener is also what keeps a dropped connection from
    // surfacing as an uncaught exception.
    const detach = failStreamOnClientError(client, query);
    let drained = false;
    try {
      const resultStream: QueryStream = client.query(query);
      for await (const row of resultStream) {
        yield row.row as QueryRecord;
        index += 1;
        if (
          (rowLimit !== undefined && index >= rowLimit) ||
          abortSignal?.aborted
        ) {
          // The rows of a result that fits in one batch arrive with its end.
          // Once pg-cursor 2.7.3 has that end its state is 'done': no fetch is
          // in flight and closing it sends nothing, so the client can be reused.
          drained = query.cursor.state === 'done';
          query.destroy();
          return;
        }
      }
      drained = true;
    } finally {
      // release(), not end(): this client came from pool.connect(), so it goes
      // back to the pool rather than closing its session. Nothing else returns
      // it on a throw or an early consumer exit, and a client that is never
      // released holds one of the pool's `max` slots for good.
      //
      // A stream that stopped before its end can leave a fetch in flight on
      // the client, so it is released with an error, which makes the pool
      // discard it instead of handing the next caller a client mid-query.
      detach();
      client.release(
        drained
          ? undefined
          : new Error('row stream stopped before reading all its rows')
      );
    }
  }

  async close(): Promise<void> {
    await this.drain();
  }
}
