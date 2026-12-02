import type {RunSQLOptions} from '../run_sql_options';
import type {
  MalloyQueryData,
  QueryRecord,
  QueryRunStats,
  SQLSourceDef,
  TableSourceDef,
} from '../model/malloy_types';
import type {SQLSourceRequest} from '../lang/translate-response';

/**
 * Options passed to fetchSchema methods.
 */
export interface FetchSchemaOptions {
  // Fetch a fresh copy of the schema instead of using cache
  refreshTimestamp?: number;
}

/**
 * An object capable of reading schemas for given table names.
 */
export interface InfoConnection {
  // TODO should we really be exposing StructDef like this?
  // TODO should this be a Map instead of a Record in the public interface?
  /**
   * Fetch schemas for multiple tables.
   *
   * @param tables The names of tables to fetch schemas for, represented
   * as a map of keys to table names.
   * @return A mapping of table keys to schemas.
   */
  fetchSchemaForTables(
    tables: Record<string, string>,
    options: FetchSchemaOptions
  ): Promise<{
    schemas: Record<string, TableSourceDef>;
    errors: Record<string, string>;
  }>;

  /**
   * Fetch schemas an SQL blocks
   *
   * @param block The SQL blocks to fetch schemas for.
   * @return A mapping of SQL block names to schemas.
   */

  fetchSchemaForSQLStruct(
    sentence: SQLSourceRequest,
    options: FetchSchemaOptions
  ): Promise<
    | {structDef: SQLSourceDef; error?: undefined}
    | {error: string; structDef?: undefined}
  >;

  /**
   * The name of the connection.
   */
  get name(): string;
  get dialectName(): string;

  /**
   * Get a digest identifying this connection's target database.
   * Used for cache key computation in persist manifests.
   */
  getDigest(): string;
}

export type ConnectionParameterValue =
  | string
  | number
  | boolean
  | null
  | Array<ConnectionParameterValue>
  | {[key: string]: ConnectionParameterValue};

/**
 * A value with no declared shape, supplied by a host overlay rather than
 * written in a config file — an auth client, a session handle, anything live.
 * Malloy never inspects one; it carries it from the overlay to the factory.
 */
export type OpaqueConnectionValue = object;

export interface ConnectionConfig {
  name: string;
  [key: string]: ConnectionParameterValue | OpaqueConnectionValue | undefined;
}

export interface ConnectionMetadata {
  url?: string;
}

export interface TableMetadata {
  url?: string;
}

/**
 * An object capable of running SQL.
 */
export interface Connection extends InfoConnection {
  /**
   * Run some SQL and yield results.
   *
   * @param sql The SQL to run.
   * @param options.pageSize Maximum number of results to return at once.
   * @return The rows of data resulting from running the given SQL query
   * and the total number of rows available.
   */
  runSQL(sql: string, options?: RunSQLOptions): Promise<MalloyQueryData>;

  // TODO feature-sql-block Comment
  isPool(): this is PooledConnection;

  /** @deprecated See `PersistSQLResults`. */
  canPersist(): this is PersistSQLResults;

  canStream(): this is StreamingConnection;

  close(): Promise<void>;

  /**
   * Release expensive backend resources (file locks, sockets, sub-processes,
   * pooled connections) but remain logically valid. The next operation
   * transparently reattaches whatever was released; schema cache and other
   * in-process state survive.
   *
   * The default is a no-op for backends that hold no release-able resources
   * between operations. Backends that hold OS-level resources (DuckDB file
   * locks, persistent socket pools) should override.
   *
   * Hosts that share a connection across concurrent operations should not
   * call `idle()` while an operation is in flight.
   */
  idle(): Promise<void>;

  estimateQueryCost(sqlCommand: string): Promise<QueryRunStats>;

  fetchMetadata: () => Promise<ConnectionMetadata>;

  fetchTableMetadata: (tablePath: string) => Promise<TableMetadata>;
}

// TODO feature-sql-block Comment
export interface TestableConnection extends Connection {
  // TODO feature-sql-block Comment
  test(): Promise<void>;
}

export interface PooledConnection extends Connection {
  // Most pool implementations require a specific call to release connection handles. If a Connection is a
  // PooledConnection, drain() should be called when connection usage is over
  drain(): Promise<void>;
  isPool(): this is PooledConnection;
}

/**
 * @deprecated A temporary table belongs to the database session that created
 * it, and a connection does not promise that two queries share a session, so
 * the query that reads the table may not find it. This exists only for the
 * deprecated `ModelMaterializer.search()`, and is removed with it.
 */
export interface PersistSQLResults extends Connection {
  /** @deprecated See `PersistSQLResults`. */
  manifestTemporaryTable(sqlCommand: string): Promise<string>;
}

export interface StreamingConnection extends Connection {
  runSQLStream(
    sqlCommand: string,
    options?: RunSQLOptions
  ): AsyncIterableIterator<QueryRecord>;
}

/**
 * A mapping of connection names to connections.
 */
export interface LookupConnection<T extends InfoConnection> {
  /**
   * @param connectionName The name of the connection for which a `Connection` is required.
   * @return A promise to a `Connection` for the connection named `connectionName`.
   */
  lookupConnection(connectionName?: string): Promise<T>;
}
