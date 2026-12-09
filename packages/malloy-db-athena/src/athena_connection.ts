/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {
  MalloyQueryData,
  QueryRecord,
  QueryRunStats,
  RunSQLOptions,
  SQLSchemaRequest,
  SQLSourceDef,
  StreamingConnection,
  StructDef,
  TableSourceDef,
  TestableConnection,
} from '@malloydata/malloy';
import {
  DuckDBDialect,
  makeDigest,
  mkFieldDef,
  sqlKey,
} from '@malloydata/malloy';
import {BaseConnection} from '@malloydata/malloy/connection';
import type {QueryExecution} from '@aws-sdk/client-athena';
import type {
  AthenaCommandSender,
  AthenaConnectionConfiguration,
} from './athena_runner';
import {AthenaRunner} from './athena_runner';
import {tableToRows} from './arrow_rows';

function runStats(execution: QueryExecution): QueryRunStats {
  return {queryCostBytes: execution.Statistics?.DataScannedInBytes};
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

const unquoteName = (name: string) => {
  const match = /^"(.*)"$/.exec(name);
  return match ? match[1].replace(/""/g, '"') : name;
};

/**
 * Amazon Athena through its DuckDB engine. The engine runs DuckDB SQL, so the
 * connection speaks the `duckdb` dialect, and returns typed Arrow, so a nested
 * result arrives as the objects and arrays it is.
 *
 * What the engine keeps from one query to the next is nothing: each runs on
 * its own capacity, one statement at a time, with the session time zone
 * fixed at UTC. So there is no `setupSQL`, and no temporary table for a later
 * query to read (`canPersist()` is false).
 */
export class AthenaConnection
  extends BaseConnection
  implements TestableConnection, StreamingConnection
{
  private readonly dialect = new DuckDBDialect();
  private readonly runner: AthenaRunner;

  constructor(
    public readonly name: string,
    private readonly config: AthenaConnectionConfiguration = {},
    client?: AthenaCommandSender
  ) {
    super();
    this.runner = new AthenaRunner(config, client);
  }

  get dialectName(): string {
    return this.dialect.name;
  }

  getDigest(): string {
    return makeDigest(
      'athena',
      this.config.region,
      this.config.workGroup,
      this.config.catalog,
      this.config.database,
      // The principal, never a secret.
      this.config.accessKeyId ?? this.config.profile
    );
  }

  canStream(): this is StreamingConnection {
    return true;
  }

  private async run(sql: string, options: RunSQLOptions) {
    const {table, execution} = await this.runner.run(
      this.sqlWithQueryMetadata(sql, options.queryMetadata),
      options.abortSignal
    );
    let rows = tableToRows(table);
    if (options.rowLimit !== undefined && rows.length > options.rowLimit) {
      rows = rows.slice(0, options.rowLimit);
    }
    return {rows, execution};
  }

  async runSQL(
    sql: string,
    options: RunSQLOptions = {}
  ): Promise<MalloyQueryData> {
    const {rows, execution} = await this.run(sql, options);
    return {rows, totalRows: rows.length, runStats: runStats(execution)};
  }

  // The result arrives whole, so the stream starts once the query is done.
  async *runSQLStream(
    sql: string,
    options: RunSQLOptions = {}
  ): AsyncIterableIterator<QueryRecord> {
    const {rows, execution} = await this.run(sql, options);
    options.onRunStats?.(runStats(execution));
    for (const row of rows) {
      if (options.abortSignal?.aborted) {
        return;
      }
      yield row;
    }
  }

  private async describe(
    selectStr: string,
    structDef: StructDef
  ): Promise<string | undefined> {
    try {
      const {rows} = await this.run(`DESCRIBE ${selectStr}`, {});
      for (const row of rows) {
        const malloyType = this.dialect.parseDuckDBType(
          row['column_type'] as string
        );
        structDef.fields.push(
          mkFieldDef(malloyType, unquoteName(row['column_name'] as string))
        );
      }
      return undefined;
    } catch (e) {
      return errorText(e);
    }
  }

  async fetchTableSchema(
    tableKey: string,
    tablePath: string
  ): Promise<TableSourceDef | string> {
    const structDef: TableSourceDef = {
      type: 'table',
      name: tableKey,
      dialect: this.dialectName,
      tablePath,
      connection: this.name,
      fields: [],
    };
    return (
      (await this.describe(`SELECT * FROM ${tablePath}`, structDef)) ??
      structDef
    );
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
    return (
      (await this.describe(`SELECT * FROM (${sqlRef.selectStr})`, structDef)) ??
      structDef
    );
  }

  // Every query fails on a workgroup that is not on the DuckDB engine, this
  // one included.
  async test(): Promise<void> {
    await this.run('SELECT 1', {});
  }

  async close(): Promise<void> {
    this.runner.client.destroy?.();
  }
}
