/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {
  BigQueryOptions,
  QueryResultsOptions,
} from '@google-cloud/bigquery';
import type {QueryOptionsReader} from '@malloydata/malloy';
import {BigQueryConnection} from './bigquery_connection';

// The callback overload yields (err, rows, nextQuery, apiResponse).
type Cb = (
  err: unknown,
  rows: unknown,
  nextQuery: unknown,
  apiResponse: unknown
) => void;
type Step = (cb: Cb) => void;

const stillRunning: Step = cb =>
  cb(new Error('The query did not complete before 120000ms'), null, null, {
    jobComplete: false,
  });
// A completed page: with a pageToken when another page follows, and with
// the bytes the query processed when given.
const complete =
  (
    rows: unknown[] = [{n: 1}],
    {
      pageToken,
      bytes,
      totalRows = rows.length,
    }: {pageToken?: string; bytes?: string; totalRows?: number} = {}
  ): Step =>
  cb =>
    cb(null, rows, pageToken ? {pageToken} : null, {
      jobComplete: true,
      totalRows: String(totalRows),
      totalBytesProcessed: bytes,
    });
// A poll that never answers, so only an abort can end the query.
const neverAnswers: Step = () => {};

// Pages of one result of `totalRows` rows, each continuing to the next.
const pages = (totalRows: number, ...sizes: number[]): Step[] => {
  let n = 0;
  return sizes.map((size, i) =>
    complete(
      Array.from({length: size}, () => ({n: ++n})),
      {pageToken: i < sizes.length - 1 ? `p${i + 2}` : undefined, totalRows}
    )
  );
};
const ns = (...values: number[]) => values.map(n => ({n}));

// A BigQueryConnection with its BigQuery SDK and config stubbed, so runSQL
// and runSQLStream drive the real createBigQueryJob ->
// getQueryResultsUntilComplete seam without a live warehouse. Each
// getQueryResults call plays the next step; the last step repeats.
function hermeticConnection(
  steps: Step[],
  {
    timeoutMs,
    cancel = jest.fn(),
    duringCreate = () => {},
    queryOptions,
  }: {
    timeoutMs?: string;
    cancel?: jest.Mock;
    duringCreate?: () => void;
    queryOptions?: QueryOptionsReader;
  } = {}
) {
  const conn = new BigQueryConnection('hermetic', queryOptions);
  let i = 0;
  const getQueryResults = jest.fn((_options: QueryResultsOptions, cb: Cb) => {
    const step = steps[Math.min(i, steps.length - 1)];
    i++;
    step(cb);
  });
  const job = {getQueryResults, cancel};
  const createQueryJob = jest.fn(async (_options: unknown) => {
    duringCreate();
    return [job];
  });
  (conn as unknown as {bigQuery: unknown}).bigQuery = {createQueryJob};
  (conn as unknown as {config: {timeoutMs?: string}}).config = {timeoutMs};
  return {conn, getQueryResults, createQueryJob};
}

describe('BigQueryConnection.runSQL (hermetic, stubbed job)', () => {
  it('treats config.timeoutMs "0" as unset: uses the default jobTimeoutMs', async () => {
    // 0 falls back to the default (like blank or non-numeric); it means neither
    // "wait 0ms" nor "wait forever". (Poll-through is covered separately, so
    // this stays a single completed poll to avoid the real inter-poll wait.)
    const {conn, createQueryJob} = hermeticConnection([complete([{n: 5}])], {
      timeoutMs: '0',
    });
    const data = await conn.runSQL('SELECT 1');
    expect(data.rows).toEqual([{n: 5}]);
    expect(createQueryJob.mock.calls[0][0]).toMatchObject({
      jobTimeoutMs: 600000,
    });
  });

  it('passes a positive timeoutMs through to the job as jobTimeoutMs', async () => {
    const {conn, createQueryJob} = hermeticConnection([complete([{n: 7}])], {
      timeoutMs: '300000',
    });
    await conn.runSQL('SELECT 1');
    expect(createQueryJob.mock.calls[0][0]).toMatchObject({
      jobTimeoutMs: 300000,
    });
  });

  it('treats a whitespace-only timeoutMs as the default', async () => {
    // Number('   ') is 0, so a naive parse could go wrong here; it must fall
    // back to the default (TIMEOUT_MS, 600000ms) like any other blank value.
    const {conn, createQueryJob} = hermeticConnection([complete([{n: 1}])], {
      timeoutMs: '   ',
    });
    await conn.runSQL('SELECT 1');
    expect(createQueryJob.mock.calls[0][0]).toMatchObject({
      jobTimeoutMs: 600000,
    });
  });

  it('treats a negative timeoutMs as the default', async () => {
    // Number('-5') is -5, which is truthy, so a bare `|| TIMEOUT_MS` would let
    // it through as jobTimeoutMs: -5 and blow the deadline on the first poll.
    // A non-positive value must fall back to the default.
    const {conn, createQueryJob} = hermeticConnection([complete([{n: 1}])], {
      timeoutMs: '-5',
    });
    await conn.runSQL('SELECT 1');
    expect(createQueryJob.mock.calls[0][0]).toMatchObject({
      jobTimeoutMs: 600000,
    });
  });

  it('polls a still-running response rather than returning it as empty data', async () => {
    const {conn, getQueryResults} = hermeticConnection([
      stillRunning,
      complete([{n: 1}, {n: 2}]),
    ]);
    const data = await conn.runSQL('SELECT 1');
    expect(data.rows).toEqual([{n: 1}, {n: 2}]);
    expect(data.totalRows).toBe(2);
    expect(getQueryResults).toHaveBeenCalledTimes(2);
  });
});

describe('BigQueryConnection.runSQL result pages', () => {
  it('reads every page up to the row limit, asking each page only for the rows still wanted', async () => {
    const {conn, getQueryResults} = hermeticConnection(pages(5, 2, 2, 1));
    const data = await conn.runSQL('SELECT 1', {rowLimit: 100});
    expect(data.rows).toEqual(ns(1, 2, 3, 4, 5));
    expect(data.totalRows).toBe(5);
    const asked = getQueryResults.mock.calls.map(([o]) => [
      o.pageToken,
      o.maxResults,
    ]);
    expect(asked).toEqual([
      [undefined, 100],
      ['p2', 98],
      ['p3', 96],
    ]);
  });

  it('starts at rowIndex on the first page only', async () => {
    const {conn, getQueryResults} = hermeticConnection(pages(7, 2, 2));
    await conn.runSQL('SELECT 1', {rowLimit: 4}, 3);
    expect(getQueryResults.mock.calls.map(([o]) => o.startIndex)).toEqual([
      '3',
      undefined,
    ]);
  });

  it('stops at the row limit without fetching another page', async () => {
    const {conn, getQueryResults} = hermeticConnection(pages(6, 3, 3));
    const data = await conn.runSQL('SELECT 1', {rowLimit: 3});
    expect(data.rows).toEqual(ns(1, 2, 3));
    expect(data.totalRows).toBe(6);
    expect(getQueryResults).toHaveBeenCalledTimes(1);
  });

  it('reads every page when an options reader sets no row limit', async () => {
    const {conn, getQueryResults} = hermeticConnection(pages(4, 2, 2), {
      queryOptions: () => ({rowLimit: undefined}),
    });
    const data = await conn.runSQL('SELECT 1');
    expect(data.rows).toEqual(ns(1, 2, 3, 4));
    expect(getQueryResults.mock.calls[0][0].maxResults).toBeUndefined();
  });

  it('keeps the row limit of 10 when nothing sets one', async () => {
    const {conn, getQueryResults} = hermeticConnection(pages(25, 10, 10, 5));
    const data = await conn.runSQL('SELECT 1');
    expect(data.rows).toHaveLength(10);
    expect(getQueryResults).toHaveBeenCalledTimes(1);
  });

  it('fails rather than return fewer rows than BigQuery reported', async () => {
    const {conn} = hermeticConnection([complete(ns(1, 2), {totalRows: 5})]);
    await expect(conn.runSQL('SELECT 1', {rowLimit: 100})).rejects.toThrow(
      'BigQuery returned 2 of the 5 rows it reported.'
    );
  });

  it('reads every page for a SQL block, and returns its schema', async () => {
    const schemaPage: Step = cb =>
      cb(
        null,
        ns(1),
        {pageToken: 'p2'},
        {
          jobComplete: true,
          totalRows: '2',
          schema: {fields: [{name: 'n', type: 'INTEGER'}]},
        }
      );
    const {conn} = hermeticConnection([
      schemaPage,
      complete(ns(2), {totalRows: 2}),
    ]);
    const {data, schema} = await conn.runSQLBlockAndFetchResultSchema(
      {
        type: 'sql_select',
        name: 'block',
        connection: 'hermetic',
        dialect: 'standardsql',
        selectStr: 'SELECT 1',
        fields: [],
      },
      {rowLimit: 100}
    );
    expect(data.rows).toEqual(ns(1, 2));
    expect(schema.fields.map(f => f.name)).toEqual(['n']);
  });
});

describe('BigQueryConnection.runSQL abort', () => {
  // Aborting after this reaches runSQL through its abort listener, not through
  // the check for an abort that landed while the job was being created.
  const untilPolling = () => new Promise(r => setImmediate(r));

  it('does not leak a rejection when cancelling the job fails', async () => {
    const cancel = jest.fn(async () => {
      throw new Error('job already finished');
    });
    const {conn} = hermeticConnection([neverAnswers], {cancel});
    const ac = new AbortController();
    const run = conn.runSQL('SELECT 1', {abortSignal: ac.signal});
    await untilPolling();
    ac.abort();
    await expect(run).rejects.toThrow(/aborted/);
    // A leaked cancel rejection surfaces a tick later; let it land inside this
    // test so Jest fails the test instead of crashing the worker.
    await new Promise(r => setImmediate(r));
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('cancels a job when the signal aborts while the job is being created', async () => {
    const cancel = jest.fn(async () => [{}]);
    const ac = new AbortController();
    const {conn} = hermeticConnection([neverAnswers], {
      cancel,
      duringCreate: () => ac.abort(),
    });
    await expect(
      conn.runSQL('SELECT 1', {abortSignal: ac.signal})
    ).rejects.toThrow(/aborted/);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('creates no job when the signal is already aborted', async () => {
    const {conn, createQueryJob} = hermeticConnection([neverAnswers]);
    const ac = new AbortController();
    ac.abort();
    await expect(
      conn.runSQL('SELECT 1', {abortSignal: ac.signal})
    ).rejects.toThrow(/aborted/);
    expect(createQueryJob).not.toHaveBeenCalled();
  });
});

describe('BigQueryConnection authClient', () => {
  // A stand-in for a google-auth AuthClient. Nothing in Malloy inspects one —
  // that is what `opaque` means — so the double only has to be identifiable.
  const authClient = {
    getAccessToken: async () => ({token: 'from-the-host'}),
  } as unknown as BigQueryOptions['authClient'];

  it('hands a host-supplied auth client to the SDK', async () => {
    // The SDK wraps what it is given in a GoogleAuth rather than keeping it as
    // a field, so the claim worth pinning is behavioral: the auth this
    // connection will actually query with is the host's client, not ambient
    // credentials. `getClient()` returns the supplied one without any IO.
    const conn = new BigQueryConnection({
      name: 'bq',
      projectId: 'test-project',
      authClient,
    });
    const sdk = (
      conn as unknown as {
        bigQuery: {authClient: {getClient: () => Promise<unknown>}};
      }
    ).bigQuery;
    await expect(sdk.authClient.getClient()).resolves.toBe(authClient);
  });

  it('separates the digests of two identities on one project', () => {
    // Same project, same SQL, different impersonated service accounts. If the
    // digests matched, the BuildIDs would match, and one tenant would be
    // served rows persisted for the other.
    const forTenant = (tenant: string) =>
      new BigQueryConnection({
        name: 'bq',
        projectId: 'shared-project',
        authClient,
        rawConfigData: {is: 'bigquery', authClient: {tenantAuth: tenant}},
      }).getDigest();

    expect(forTenant('acme')).not.toBe(forTenant('globex'));
    expect(forTenant('acme')).toBe(forTenant('acme'));
  });

  it('leaves the digest alone when no auth client is named', () => {
    // Connections that don't use one keep the digests they have today, so
    // their persisted tables survive this change.
    const conn = new BigQueryConnection({
      name: 'bq',
      projectId: 'shared-project',
    });
    expect(conn.getDigest()).toBe(
      new BigQueryConnection({
        name: 'bq',
        projectId: 'shared-project',
        rawConfigData: {is: 'bigquery'},
      }).getDigest()
    );
  });
});

describe('BigQueryConnection dbmeta', () => {
  it('keeps the digest, so persisted tables are not rebuilt', () => {
    const digest = (dbmeta: boolean) =>
      new BigQueryConnection({
        name: 'bq',
        projectId: 'proj',
        dbmeta,
      }).getDigest();
    expect(digest(true)).toBe(digest(false));
  });
});

describe('BigQueryConnection.runSQLStream', () => {
  async function drain(
    iterator: AsyncIterableIterator<unknown>
  ): Promise<unknown[]> {
    const rows: unknown[] = [];
    for await (const row of iterator) rows.push(row);
    return rows;
  }

  it('streams every page by its token, and reports the bytes once, before the first row', async () => {
    const {conn, getQueryResults} = hermeticConnection([
      complete([{n: 1}], {pageToken: 'p2', bytes: '1234'}),
      complete([{n: 2}], {bytes: '1234'}),
    ]);
    const seen: unknown[] = [];
    for await (const row of conn.runSQLStream('SELECT 1', {
      onRunStats: stats => seen.push(stats),
    })) {
      seen.push(row);
    }
    expect(seen).toEqual([{queryCostBytes: 1234}, {n: 1}, {n: 2}]);
    const tokens = getQueryResults.mock.calls.map(
      ([options]) => options.pageToken
    );
    expect(tokens).toEqual([undefined, 'p2']);
  });

  it("runs as a job under the connection's billing cap and timeout, with labels", async () => {
    const {conn, createQueryJob} = hermeticConnection([complete([{n: 1}])]);
    await drain(conn.runSQLStream('SELECT 1', {queryMetadata: {team: 'core'}}));
    expect(createQueryJob.mock.calls[0][0]).toMatchObject({
      query: 'SELECT 1',
      labels: {team: 'core'},
      maximumBytesBilled: String(25 * 1024 * 1024 * 1024),
      jobTimeoutMs: 10 * 60 * 1000,
    });
  });

  it('stops at the row limit without fetching another page', async () => {
    const {conn, getQueryResults} = hermeticConnection([
      complete([{n: 1}, {n: 2}, {n: 3}], {pageToken: 'p2'}),
      complete([{n: 4}]),
    ]);
    expect(await drain(conn.runSQLStream('SELECT 1', {rowLimit: 2}))).toEqual([
      {n: 1},
      {n: 2},
    ]);
    expect(getQueryResults).toHaveBeenCalledTimes(1);
    expect(getQueryResults.mock.calls[0][0]).toMatchObject({maxResults: 2});
  });

  it('asks each later page only for the rows still wanted', async () => {
    const {conn, getQueryResults} = hermeticConnection(pages(5, 2, 2, 1));
    expect(await drain(conn.runSQLStream('SELECT 1', {rowLimit: 4}))).toEqual(
      ns(1, 2, 3, 4)
    );
    expect(getQueryResults.mock.calls.map(([o]) => o.maxResults)).toEqual([
      4, 2,
    ]);
  });

  it('yields no rows for a row limit of 0, and fetches one page', async () => {
    const {conn, getQueryResults} = hermeticConnection([
      complete([], {pageToken: 'more'}),
    ]);
    expect(await drain(conn.runSQLStream('SELECT 1', {rowLimit: 0}))).toEqual(
      []
    );
    expect(getQueryResults).toHaveBeenCalledTimes(1);
    expect(getQueryResults.mock.calls[0][0]).toMatchObject({maxResults: 0});
  });

  it('returns integers too big for a number as strings, as runSQL does', async () => {
    const {conn, getQueryResults} = hermeticConnection([complete([{n: 1}])]);
    await drain(conn.runSQLStream('SELECT 1'));
    const {wrapIntegers} = getQueryResults.mock.calls[0][0];
    if (typeof wrapIntegers !== 'object') {
      throw new Error('expected wrapIntegers options');
    }
    expect(wrapIntegers.integerTypeCastFunction('5')).toBe(5);
    expect(wrapIntegers.integerTypeCastFunction('9007199254740993')).toBe(
      '9007199254740993'
    );
  });

  it('throws, creating no job, when the signal is already aborted', async () => {
    const {conn, createQueryJob} = hermeticConnection([complete([{n: 1}])]);
    const ac = new AbortController();
    ac.abort();
    await expect(
      drain(conn.runSQLStream('SELECT 1', {abortSignal: ac.signal}))
    ).rejects.toThrow(/aborted/);
    expect(createQueryJob).not.toHaveBeenCalled();
  });

  it('ends without an error and cancels the job when aborted while waiting', async () => {
    const cancel = jest.fn(async () => [{}]);
    const {conn} = hermeticConnection([neverAnswers], {cancel});
    const ac = new AbortController();
    const rows = drain(conn.runSQLStream('SELECT 1', {abortSignal: ac.signal}));
    await new Promise(r => setImmediate(r));
    ac.abort();
    expect(await rows).toEqual([]);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('fails the stream on a page error', async () => {
    const failing: Step = cb =>
      cb(new Error('page failed'), null, null, {jobComplete: true});
    const {conn} = hermeticConnection([failing]);
    await expect(drain(conn.runSQLStream('SELECT 1'))).rejects.toThrow(
      'page failed'
    );
  });

  it('fails the stream when the stats callback throws', async () => {
    const {conn} = hermeticConnection([complete([{n: 1}], {bytes: '1'})]);
    await expect(
      drain(
        conn.runSQLStream('SELECT 1', {
          onRunStats: () => {
            throw new Error('callback failed');
          },
        })
      )
    ).rejects.toThrow('callback failed');
  });
});
