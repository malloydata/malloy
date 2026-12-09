/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {zstdCompressSync, zstdDecompressSync} from 'node:zlib';
import type {AthenaClientConfig, QueryExecution} from '@aws-sdk/client-athena';
import {
  AthenaClient,
  GetQueryExecutionCommand,
  GetQueryResultStreamCommand,
  StartQueryExecutionCommand,
  StopQueryExecutionCommand,
} from '@aws-sdk/client-athena';
import type {Table} from 'apache-arrow';
import {CompressionType, compressionRegistry, tableFromIPC} from 'apache-arrow';

export interface AthenaConnectionConfiguration {
  region?: string;
  // A workgroup created with the DuckDB engine and Athena-managed query
  // results: only a managed result can be read back as Arrow.
  workGroup?: string;
  catalog?: string;
  database?: string;
  // A shared config/SSO profile. Unset, and with no static credentials, the
  // SDK's default chain applies (environment, shared config, instance or pod
  // role).
  profile?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
}

// The one AthenaClient method the runner calls, so a test can answer it with
// recorded responses.
export type AthenaCommandSender = Pick<AthenaClient, 'send'>;

export interface AthenaResult {
  table: Table;
  execution: QueryExecution;
}

export const DUCKDB_ENGINE = 'DuckDB';
const FIRST_POLL_MS = 50;
const MAX_POLL_MS = 1000;

// Athena compresses each record batch with ZSTD. Arrow's JS reader decodes a
// compressed batch only through a codec registered here; Node has ZSTD.
compressionRegistry.set(CompressionType.ZSTD, {
  encode: (data: Uint8Array) => new Uint8Array(zstdCompressSync(data)),
  decode: (data: Uint8Array) => new Uint8Array(zstdDecompressSync(data)),
});

function clientConfig(
  config: AthenaConnectionConfiguration
): AthenaClientConfig {
  const clientConfig: AthenaClientConfig = {region: config.region};
  if (config.accessKeyId && config.secretAccessKey) {
    clientConfig.credentials = {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      sessionToken: config.sessionToken,
    };
  } else if (config.profile) {
    clientConfig.profile = config.profile;
  }
  return clientConfig;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export class AthenaQueryError extends Error {
  constructor(
    message: string,
    readonly execution?: QueryExecution
  ) {
    super(message);
    this.name = 'AthenaQueryError';
  }
}

/**
 * Runs one statement: StartQueryExecution, poll GetQueryExecution until the
 * state is terminal, then read the whole result as one Arrow IPC stream from
 * GetQueryResultStream. The DuckDB engine takes one statement per query and
 * keeps no session between queries, so there is nothing to set up first.
 */
export class AthenaRunner {
  readonly client: AthenaCommandSender & {destroy?: () => void};

  constructor(
    private readonly config: AthenaConnectionConfiguration,
    client?: AthenaCommandSender
  ) {
    this.client = client ?? new AthenaClient(clientConfig(config));
  }

  async run(sql: string, abortSignal?: AbortSignal): Promise<AthenaResult> {
    const started = await this.client.send(
      new StartQueryExecutionCommand({
        QueryString: sql,
        WorkGroup: this.config.workGroup,
        // Athena rejects a context that names neither.
        QueryExecutionContext:
          this.config.catalog || this.config.database
            ? {Catalog: this.config.catalog, Database: this.config.database}
            : undefined,
      })
    );
    const id = started.QueryExecutionId;
    if (id === undefined) {
      throw new AthenaQueryError('Athena returned no QueryExecutionId');
    }
    const execution = await this.waitUntilDone(id, abortSignal);
    const status = execution.Status;
    if (status?.State !== 'SUCCEEDED') {
      throw new AthenaQueryError(
        status?.AthenaError?.ErrorMessage ??
          status?.StateChangeReason ??
          `Athena query ${status?.State ?? 'ended'} with no reason given`,
        execution
      );
    }
    // Engine version 3 runs Trino SQL and has no Arrow result to read.
    const engine = execution.EngineVersion?.EffectiveEngineVersion;
    if (engine !== DUCKDB_ENGINE) {
      throw new AthenaQueryError(
        `Athena workgroup ${this.config.workGroup ?? '(default)'} runs ${engine ?? 'an unknown engine'}; this connection needs a workgroup on the ${DUCKDB_ENGINE} engine`,
        execution
      );
    }
    const stream = await this.client.send(
      new GetQueryResultStreamCommand({QueryExecutionId: id})
    );
    if (stream.Body === undefined) {
      throw new AthenaQueryError('Athena returned no result stream', execution);
    }
    const table = tableFromIPC(await stream.Body.transformToByteArray());
    return {table, execution};
  }

  private async waitUntilDone(
    id: string,
    abortSignal?: AbortSignal
  ): Promise<QueryExecution> {
    let delay = FIRST_POLL_MS;
    for (;;) {
      if (abortSignal?.aborted) {
        await this.client.send(
          new StopQueryExecutionCommand({QueryExecutionId: id})
        );
        throw new AthenaQueryError('Query cancelled by the caller');
      }
      const {QueryExecution: execution} = await this.client.send(
        new GetQueryExecutionCommand({QueryExecutionId: id})
      );
      const state = execution?.Status?.State;
      if (execution && state !== 'QUEUED' && state !== 'RUNNING') {
        return execution;
      }
      await sleep(delay);
      delay = Math.min(delay * 2, MAX_POLL_MS);
    }
  }
}
