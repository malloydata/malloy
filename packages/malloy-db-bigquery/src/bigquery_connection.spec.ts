/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {
  BigQueryOptions,
  QueryResultsOptions,
} from '@google-cloud/bigquery';
import type bigquery from '@google-cloud/bigquery/build/src/types';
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
// The SDK returns the next page token in its continuation options.
const complete =
  (
    rows: unknown[] = [{n: 1}],
    response: bigquery.IGetQueryResultsResponse = {}
  ): Step =>
  cb => {
    const {pageToken} = response;
    cb(null, rows, pageToken ? {pageToken} : null, {
      jobComplete: true,
      totalRows: String(rows.length),
      ...response,
    });
  };
// A poll that never answers, so only an abort can end the query.
const neverAnswers: Step = () => {};

// A BigQueryConnection with its BigQuery SDK and config stubbed, so runSQL
// and runSQLStream drive the real createBigQueryJob ->
// getQueryResultsUntilComplete seam without a live warehouse. Each
// getQueryResults call plays the next step; the last step repeats.
function hermeticConnection(
  steps: Step[],
  {
    timeoutMs,
    queryOptions,
    cancel = jest.fn(),
    duringCreate = () => {},
  }: {
    timeoutMs?: string;
    queryOptions?: QueryOptionsReader;
    cancel?: jest.Mock;
    duringCreate?: () => void;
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

describe('BigQueryConnection.runSQL abort', () => {
  // Aborting after this reaches runSQL through its abort listener, not through
  // the check for an abort that landed while the job was being created.
  const untilPolling = () => new Promise(r => setImmediate(r));

  class SignalOptions {
    readonly controller = new AbortController();

    get abortSignal() {
      return this.controller.signal;
    }
  }

  it('creates no job for an already aborted signal supplied by a getter', async () => {
    const {conn, createQueryJob} = hermeticConnection([complete()]);
    const options = new SignalOptions();
    options.controller.abort();
    await expect(conn.runSQL('SELECT 1', options)).rejects.toThrow(/aborted/);
    expect(createQueryJob).not.toHaveBeenCalled();
  });

  it('keeps the original abort signal when the default options callback switches controllers', async () => {
    let active = new AbortController();
    active.abort();
    const options = {
      get abortSignal() {
        return active.signal;
      },
    };
    const {conn, createQueryJob} = hermeticConnection([complete()], {
      queryOptions: () => {
        active = new AbortController();
        return {};
      },
    });

    await expect(conn.runSQL('SELECT 1', options)).rejects.toThrow(/aborted/);
    expect(active.signal.aborted).toBe(false);
    expect(createQueryJob).not.toHaveBeenCalled();
  });

  it('cancels a pending job when a signal supplied by a getter aborts', async () => {
    const cancel = jest.fn(async () => [{}]);
    const {conn} = hermeticConnection([neverAnswers], {cancel});
    const options = new SignalOptions();
    const run = conn.runSQL('SELECT 1', options);
    await untilPolling();
    options.controller.abort();
    await expect(run).rejects.toThrow(/aborted/);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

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

async function drain(iterator: AsyncIterableIterator<unknown>) {
  const rows: unknown[] = [];
  for await (const row of iterator) rows.push(row);
  return rows;
}

function pages(totalRows: number, ...parts: number[][]): Step[] {
  return parts.map((part, i) =>
    complete(
      part.map(n => ({n})),
      {
        totalRows: String(totalRows),
        pageToken: i + 1 < parts.length ? `p${i + 2}` : undefined,
      }
    )
  );
}

describe.each(['runSQL', 'runSQLStream'])(
  'BigQueryConnection.%s result pages',
  method => {
    async function read(conn: BigQueryConnection, rowLimit: number) {
      return method === 'runSQL'
        ? (await conn.runSQL('SELECT n', {rowLimit})).rows
        : drain(conn.runSQLStream('SELECT n', {rowLimit}));
    }

    const result = [[1, 2], [3, 4], [5]];
    it.each([
      {limit: 8, parts: result, requested: [8, 6, 4]},
      {limit: 4, parts: result, requested: [4, 2]},
      {limit: 3, parts: result, requested: [3, 1]},
      {limit: 5, parts: [[1, 2], [], [3, 4, 5]], requested: [5, 3, 3]},
      {limit: 1, parts: [[], [1], [2, 3, 4, 5]], requested: [1, 1]},
    ])(
      'requests the remaining rows for limit $limit across pages $parts',
      async ({limit, parts, requested}) => {
        const {conn, getQueryResults, createQueryJob} = hermeticConnection(
          pages(5, ...parts)
        );
        expect(await read(conn, limit)).toEqual(
          [{n: 1}, {n: 2}, {n: 3}, {n: 4}, {n: 5}].slice(0, limit)
        );
        expect(createQueryJob).toHaveBeenCalledTimes(1);
        const calls = getQueryResults.mock.calls.map(([options]) => options);
        expect(calls.map(o => o.maxResults)).toEqual(requested);
        expect(calls.map(o => o.pageToken)).toEqual(
          [undefined, 'p2', 'p3'].slice(0, requested.length)
        );
      }
    );

    it('can retry a slow page after the job timeout has elapsed', async () => {
      jest.useFakeTimers();
      try {
        const [first, last] = pages(2, [1], [2]);
        const slowAttempt: Step = cb => {
          jest.advanceTimersByTime(200);
          cb(new Error('transient page error'), null, null, undefined);
        };
        const {conn} = hermeticConnection([first, slowAttempt, last], {
          timeoutMs: '100',
        });
        expect(await read(conn, 2)).toEqual([{n: 1}, {n: 2}]);
      } finally {
        jest.useRealTimers();
      }
    });

    it('surfaces a failed continuation even after a successful first page', async () => {
      const {conn} = hermeticConnection([
        complete([{n: 1}], {pageToken: 'p2', totalRows: '2'}),
        cb => cb(new Error('page two failed'), null, null, undefined),
      ]);
      await expect(read(conn, 2)).rejects.toThrow('page two failed');
    });
  }
);

describe('BigQueryConnection buffered result pages', () => {
  it('passes query metadata supplied by a getter as job labels', async () => {
    class MetadataOptions {
      get queryMetadata() {
        return {team: 'core'};
      }
    }
    const {conn, createQueryJob} = hermeticConnection([complete()]);
    await conn.runSQL('SELECT 1', new MetadataOptions());
    expect(createQueryJob.mock.calls[0][0]).toMatchObject({
      labels: {team: 'core'},
    });
  });

  it('applies the offset only on the first page and reports the full total', async () => {
    const {conn, getQueryResults} = hermeticConnection(
      pages(8, [3, 4], [5], [6, 7, 8])
    );
    const data = await conn.runSQL('SELECT n', {rowLimit: 3}, 2);
    expect(data.rows).toEqual([{n: 3}, {n: 4}, {n: 5}]);
    expect(data.totalRows).toBe(8);
    const [[first], [second]] = getQueryResults.mock.calls;
    expect(first).toMatchObject({startIndex: '2', maxResults: 3});
    expect(second).not.toHaveProperty('startIndex');
    expect(second).toMatchObject({
      autoPaginate: false,
      pageToken: 'p2',
      maxResults: 1,
      wrapIntegers: {integerTypeCastFunction: expect.any(Function)},
    });
  });

  it.each([
    {rowIndex: 4, rows: [5]},
    {rowIndex: 5, rows: []},
    {rowIndex: 6, rows: []},
  ])(
    'accepts the available rows from offset $rowIndex',
    async ({rowIndex, rows}) => {
      const {conn} = hermeticConnection(pages(5, rows));
      const data = await conn.runSQL('SELECT n', {rowLimit: 3}, rowIndex);
      expect(data.rows).toEqual(rows.map(n => ({n})));
      expect(data.totalRows).toBe(5);
    }
  );

  it('reads the total but no further pages for a zero row limit', async () => {
    const {conn, getQueryResults} = hermeticConnection(pages(2, [1], [2]));
    const data = await conn.runSQL('SELECT n', {rowLimit: 0});
    expect(data.rows).toEqual([]);
    expect(data.totalRows).toBe(2);
    expect(getQueryResults).toHaveBeenCalledTimes(1);
    expect(getQueryResults.mock.calls[0][0].maxResults).toBe(0);
  });

  it.each([
    {rowIndex: 0, rowLimit: 10, parts: [[1, 2], [3]], expected: 5},
    {rowIndex: 0, rowLimit: 3, parts: [[1, 2]], expected: 3},
    {rowIndex: 3, rowLimit: 10, parts: [[4]], expected: 2},
  ])(
    'rejects a short read with limit $rowLimit and offset $rowIndex',
    async ({rowIndex, rowLimit, parts, expected}) => {
      const {conn} = hermeticConnection(pages(5, ...parts));
      await expect(
        conn.runSQL('SELECT n', {rowLimit}, rowIndex)
      ).rejects.toThrow(
        `expected ${expected} rows but received ${parts.flat().length}`
      );
    }
  );

  it('reads every SQL block page and keeps the schema and cost from the first', async () => {
    const {conn} = hermeticConnection([
      complete([{n: 1}], {
        pageToken: 'p2',
        totalRows: '2',
        totalBytesProcessed: '42',
        schema: {fields: [{name: 'n', type: 'INTEGER'}]},
      }),
      complete([{n: 2}], {totalRows: '2'}),
    ]);
    const {data, schema} = await conn.runSQLBlockAndFetchResultSchema({
      type: 'sql_select',
      name: 'numbers',
      connection: 'hermetic',
      dialect: 'standardsql',
      selectStr: 'SELECT n',
      fields: [],
    });
    expect(data).toEqual({
      rows: [{n: 1}, {n: 2}],
      totalRows: 2,
      runStats: {queryCostBytes: 42},
    });
    expect(schema.fields).toEqual([
      {name: 'n', type: 'number', numberType: 'bigint'},
    ]);
  });
});

describe('BigQueryConnection.runSQLStream', () => {
  it('captures the row limit, metadata and stats callback at call time', async () => {
    const {conn, createQueryJob} = hermeticConnection([
      complete([{n: 1}, {n: 2}], {totalBytesProcessed: '42'}),
    ]);
    const onRunStats = jest.fn();
    const options = {rowLimit: 1, queryMetadata: {team: 'core'}, onRunStats};
    const rows = conn.runSQLStream('SELECT n', options);
    options.rowLimit = 2;
    options.queryMetadata = {team: 'other'};
    options.onRunStats = jest.fn();

    expect(await drain(rows)).toEqual([{n: 1}]);
    expect(createQueryJob.mock.calls[0][0]).toMatchObject({
      labels: {team: 'core'},
    });
    expect(onRunStats).toHaveBeenCalledWith({queryCostBytes: 42});
  });

  it('keeps the original abort signal when replaced before iteration', async () => {
    const {conn, createQueryJob} = hermeticConnection([complete()]);
    const ac = new AbortController();
    const options = {abortSignal: ac.signal};
    const rows = conn.runSQLStream('SELECT 1', options);
    options.abortSignal = new AbortController().signal;
    ac.abort();

    await expect(drain(rows)).rejects.toThrow(/aborted/);
    expect(createQueryJob).not.toHaveBeenCalled();
  });

  it('fetches no further pages when the consumer stops reading', async () => {
    const {conn, getQueryResults} = hermeticConnection(pages(2, [1], [2]));
    for await (const row of conn.runSQLStream('SELECT n')) {
      expect(row).toEqual({n: 1});
      break;
    }
    expect(getQueryResults).toHaveBeenCalledTimes(1);
  });

  it('streams every page by its token, and reports the bytes once, before the first row', async () => {
    const {conn, getQueryResults} = hermeticConnection([
      complete([{n: 1}], {pageToken: 'p2', totalBytesProcessed: '1234'}),
      complete([{n: 2}], {totalBytesProcessed: '1234'}),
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
    const {conn} = hermeticConnection([
      complete([{n: 1}], {totalBytesProcessed: '1'}),
    ]);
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
