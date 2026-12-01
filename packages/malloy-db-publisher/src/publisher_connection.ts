/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {
  MalloyQueryData,
  PersistSQLResults,
  PooledConnection,
  QueryRecord,
  QueryRunStats,
  StreamingConnection,
  SQLSourceDef,
  SQLSourceRequest,
  TableSourceDef,
  RunSQLOptions,
  TestableConnection,
} from '@malloydata/malloy';
import {makeDigest} from '@malloydata/malloy';
import {BaseConnection} from '@malloydata/malloy/connection';
import type {
  Connection,
  ConnectionAttributes,
  PostSqlsourceRequest,
  PostQuerydataRequest,
  RawAxiosRequestConfig,
} from './client';
import {Configuration, ConnectionsApi, ConnectionsTestApi} from './client';
import {AxiosError} from 'axios';

/**
 * Supplies a bearer token for each request to the remote Publisher.
 *
 * The connection calls it before every request and does no caching of its
 * own, so the provider owns caching. When the remote Publisher answers 401,
 * the connection calls it once more with `forceRefresh: true` and retries
 * the request once.
 */
export type PublisherAccessTokenProvider = (opts?: {
  forceRefresh?: boolean;
}) => Promise<string>;

export interface PublisherConnectionOptions {
  connectionUri: string;
  /**
   * A fixed token, or a provider called before each request. A fixed token
   * is sent as is and never refreshed.
   */
  accessToken?: string | PublisherAccessTokenProvider;
}

/**
 * The remote Publisher rejected the access token (HTTP 401) even after the
 * token provider was asked for a fresh one.
 */
export class PublisherAuthError extends Error {
  public readonly status = 401;

  constructor(connectionName: string) {
    super(
      `The remote Publisher rejected the access token (401) for connection "${connectionName}", ` +
        'even after requesting a fresh token. Check that the token provider ' +
        'returns a valid token for this Publisher.'
    );
    this.name = 'PublisherAuthError';
  }
}

type AccessToken = PublisherConnectionOptions['accessToken'];

function isUnauthorized(error: unknown): boolean {
  return error instanceof AxiosError && error.response?.status === 401;
}

export class PublisherConnection
  extends BaseConnection
  implements
    Connection,
    StreamingConnection,
    TestableConnection,
    PersistSQLResults
{
  public readonly name: string;
  public readonly projectName: string;
  private connectionsApi: ConnectionsApi;
  private connectionsTestApi: ConnectionsTestApi;
  private connectionAttributes: ConnectionAttributes;
  private connectionData: Connection;
  private accessToken: AccessToken;

  static async create(name: string, options: PublisherConnectionOptions) {
    const url = new URL(options.connectionUri);
    const urlParts = url.pathname.split('/');
    if (urlParts.length !== 7) {
      const fmt = '/api/v0/projects/{projectName}/connections/{connectionName}';
      throw new Error(
        `Invalid connection URI: ${options.connectionUri}. Expected format: ${fmt}`
      );
    }
    const apiTag = urlParts[1];
    const versionTag = urlParts[2];
    const projectName = urlParts[4];
    const connectionName = urlParts[6];

    if (name !== connectionName) {
      throw new Error(
        `Connection name mismatch: ${name} !== ${connectionName}. Connection name must match the URI path.`
      );
    }
    const apiUrl = `${url.origin}/${apiTag}/${versionTag}`;
    const configuration = new Configuration({
      basePath: apiUrl,
      baseOptions: {
        timeout: 600000,
      },
    });
    const connectionsApi = new ConnectionsApi(configuration);
    const connectionsTestApi = new ConnectionsTestApi(configuration);
    const response = await PublisherConnection.withAuth(
      name,
      options.accessToken,
      requestOptions =>
        connectionsApi.getConnection(projectName, name, requestOptions)
    );
    if (!response || !response.data) {
      throw new Error(
        `Failed to get connection: ${name} from project: ${projectName}`
      );
    }
    const connectionData = response.data as Connection;
    const connectionAttributes =
      connectionData.attributes as ConnectionAttributes;
    const connection = new PublisherConnection(
      name,
      projectName,
      connectionsApi,
      connectionsTestApi,
      connectionAttributes,
      connectionData,
      options.accessToken
    );
    await connection.test();
    return connection;
  }

  private static async requestOptions(
    accessToken: AccessToken,
    forceRefresh: boolean
  ): Promise<RawAxiosRequestConfig> {
    const token =
      typeof accessToken === 'function'
        ? await accessToken(forceRefresh ? {forceRefresh} : undefined)
        : accessToken;
    return {
      headers: {
        ...(token && {Authorization: `Bearer ${token}`}),
      },
    };
  }

  /**
   * Runs one request with a bearer token. With a token provider, a 401 asks
   * the provider for a fresh token and retries once; a second 401 throws
   * `PublisherAuthError`. A fixed token is sent once, as before.
   */
  private static async withAuth<T>(
    connectionName: string,
    accessToken: AccessToken,
    request: (options: RawAxiosRequestConfig) => Promise<T>
  ): Promise<T> {
    const first = await PublisherConnection.requestOptions(accessToken, false);
    try {
      return await request(first);
    } catch (error) {
      if (typeof accessToken !== 'function' || !isUnauthorized(error)) {
        throw error;
      }
    }
    const retry = await PublisherConnection.requestOptions(accessToken, true);
    try {
      return await request(retry);
    } catch (error) {
      if (isUnauthorized(error)) {
        throw new PublisherAuthError(connectionName);
      }
      throw error;
    }
  }

  private withAuth<T>(
    request: (options: RawAxiosRequestConfig) => Promise<T>
  ): Promise<T> {
    return PublisherConnection.withAuth(this.name, this.accessToken, request);
  }

  private constructor(
    name: string,
    projectName: string,
    connectionsApi: ConnectionsApi,
    connectionsTestApi: ConnectionsTestApi,
    connectionAttributes: ConnectionAttributes,
    connectionData: Connection,
    accessToken: AccessToken
  ) {
    super();
    this.name = name;
    this.projectName = projectName;
    this.connectionsApi = connectionsApi;
    this.connectionsTestApi = connectionsTestApi;
    this.connectionAttributes = connectionAttributes;
    this.connectionData = connectionData;
    this.accessToken = accessToken;
  }

  public get dialectName(): string {
    return this.connectionAttributes.dialectName as string;
  }

  public isPool(): this is PooledConnection {
    return this.connectionAttributes.isPool as boolean;
  }

  /** @deprecated See `PersistSQLResults`. */
  public canPersist(): this is PersistSQLResults {
    return this.connectionAttributes.canPersist as boolean;
  }

  public canStream(): this is StreamingConnection {
    return this.connectionAttributes.canStream as boolean;
  }

  public getDigest(): string {
    const data = `publisher:${this.projectName}:${this.name}`;
    return makeDigest(data);
  }

  public async fetchTableSchema(
    _tableKey: string,
    tablePath: string
  ): Promise<TableSourceDef> {
    let result = {} as TableSourceDef;
    try {
      const response = await this.withAuth(requestOptions =>
        this.connectionsApi.getTable(
          this.projectName,
          this.name,
          tablePath.split('.')[0],
          tablePath,
          requestOptions
        )
      );
      result = JSON.parse(response.data.source as string) as TableSourceDef;
    } catch (error: AxiosError | unknown) {
      this.extractAndThrowError(
        error,
        `Failed to fetch table schema for ${tablePath}`
      );
    }
    return result;
  }

  public async fetchSelectSchema(
    sqlRef: SQLSourceRequest
  ): Promise<SQLSourceDef> {
    let result = {} as SQLSourceDef;
    try {
      const request: PostSqlsourceRequest = {
        sqlStatement: sqlRef.selectStr,
      };
      const response = await this.withAuth(requestOptions =>
        this.connectionsApi.postSqlsource(
          this.projectName,
          this.name,
          request,
          requestOptions
        )
      );
      result = JSON.parse(response.data.source as string) as SQLSourceDef;
    } catch (error: AxiosError | unknown) {
      this.extractAndThrowError(
        error,
        'Failed to fetch select schema for SQL query'
      );
    }
    return result;
  }

  public async estimateQueryCost(_sqlCommand: string): Promise<QueryRunStats> {
    // Most connection types don't support cost estimation.
    return {};
  }

  public async runSQL(
    sql: string,
    options: RunSQLOptions = {}
  ): Promise<MalloyQueryData> {
    let result = {} as MalloyQueryData;
    try {
      // TODO: Add support for abortSignal.
      options.abortSignal = undefined;
      const request: PostQuerydataRequest = {
        sqlStatement: sql,
        options: JSON.stringify(options),
      };
      const response = await this.withAuth(requestOptions =>
        this.connectionsApi.postQuerydata(
          this.projectName,
          this.name,
          request,
          requestOptions
        )
      );
      result = JSON.parse(response.data.data as string) as MalloyQueryData;
    } catch (error: AxiosError | unknown) {
      this.extractAndThrowError(error, 'Failed to execute SQL query');
    }
    return result;
  }

  public async *runSQLStream(
    sqlCommand: string,
    options: RunSQLOptions = {}
  ): AsyncIterableIterator<QueryRecord> {
    try {
      // TODO: Add support for abortSignal.
      options.abortSignal = undefined;
      // TODO: Add real streaming support to publisher API.
      const request: PostQuerydataRequest = {
        sqlStatement: sqlCommand,
        options: JSON.stringify(options),
      };
      const response = await this.withAuth(requestOptions =>
        this.connectionsApi.postQuerydata(
          this.projectName,
          this.name,
          request,
          requestOptions
        )
      );
      const queryData = JSON.parse(
        response.data.data as string
      ) as MalloyQueryData;
      for (const row of queryData.rows) {
        yield row;
      }
    } catch (error: AxiosError | unknown) {
      this.extractAndThrowError(error, 'Failed to execute streaming SQL query');
      return;
    }
  }

  public async test(): Promise<void> {
    try {
      await this.withAuth(requestOptions =>
        this.connectionsTestApi.testConnectionConfiguration(
          this.connectionData,
          requestOptions
        )
      );
    } catch (error: AxiosError | unknown) {
      this.extractAndThrowError(
        error,
        'Failed to test connection configuration'
      );
    }
  }

  /** @deprecated See `PersistSQLResults`. */
  public async manifestTemporaryTable(sqlCommand: string): Promise<string> {
    let result = '';
    try {
      const request: PostSqlsourceRequest = {
        sqlStatement: sqlCommand,
      };
      const response = await this.withAuth(requestOptions =>
        this.connectionsApi.postTemporarytable(
          this.projectName,
          this.name,
          request,
          requestOptions
        )
      );
      result = response.data.table as string;
    } catch (error: AxiosError | unknown) {
      this.extractAndThrowError(error, 'Failed to manifest temporary table');
    }
    return result;
  }

  public async close(): Promise<void> {
    // Can't close the remote connection.
    return;
  }

  private extractAndThrowError(
    error: AxiosError | unknown,
    defaultMessage: string
  ): void {
    if (error instanceof AxiosError) {
      const errorMessage =
        error?.response?.data?.message || error?.message || defaultMessage;
      throw new Error(errorMessage);
    }
    throw error;
  }
}
