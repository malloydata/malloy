/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {BigQueryOptions} from '@google-cloud/bigquery';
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
const complete =
  (rows: unknown[] = [{n: 1}]): Step =>
  cb =>
    cb(null, rows, null, {jobComplete: true, totalRows: String(rows.length)});

// A BigQueryConnection with its BigQuery SDK and config stubbed, so runSQL
// drives the real createBigQueryJob -> getQueryResultsUntilComplete seam
// without a live warehouse.
function hermeticConnection(
  steps: Step[],
  {
    timeoutMs,
    cancel = jest.fn(),
    duringCreate = () => {},
  }: {timeoutMs?: string; cancel?: jest.Mock; duringCreate?: () => void} = {}
) {
  const conn = new BigQueryConnection('hermetic');
  let i = 0;
  const getQueryResults = jest.fn((_options: unknown, cb: Cb) => {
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
  // A poll that never answers, so only the abort can end runSQL.
  const neverAnswers: Step = () => {};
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
  // The SDK's page callback: (err, rows, nextQuery, apiResponse).
  type PageCb = (
    err: Error | null,
    rows: object[] | null,
    nextQuery: object | null,
    response?: object
  ) => void;
  interface Page {
    rows: object[];
    response?: object;
    error?: Error;
  }

  // A connection whose SDK serves `pages` in order: the first from query(),
  // the rest from the job's getQueryResults, as the SDK pages a query.
  function pagedConnection(pages: Page[]) {
    const conn = new BigQueryConnection('hermetic');
    let next = 0;
    const serve = (cb: PageCb) => {
      const page = pages[next++];
      if (page.error) {
        cb(page.error, null, null);
        return;
      }
      const more = next < pages.length;
      cb(null, page.rows, more ? {job, pageToken: `p${next}`} : null, {
        ...page.response,
      });
    };
    const job = {
      getQueryResults: jest.fn((_q: unknown, cb: PageCb) => serve(cb)),
    };
    const query = jest.fn((_q: unknown, _o: unknown, cb: PageCb) => serve(cb));
    (conn as unknown as {bigQuery: unknown}).bigQuery = {query};
    (conn as unknown as {config: object}).config = {};
    return {conn, query, job};
  }

  async function drain(
    iterator: AsyncIterableIterator<unknown>
  ): Promise<unknown[]> {
    const rows: unknown[] = [];
    for await (const row of iterator) rows.push(row);
    return rows;
  }

  it('streams every page and reports the bytes the last response names', async () => {
    const {conn, query} = pagedConnection([
      {rows: [{n: 1}], response: {totalBytesProcessed: '1234'}},
      {rows: [{n: 2}], response: {totalBytesProcessed: '1234'}},
    ]);
    const onRunStats = jest.fn();
    const rows = await drain(conn.runSQLStream('SELECT 1', {onRunStats}));
    expect(rows).toEqual([{n: 1}, {n: 2}]);
    expect(onRunStats.mock.calls).toEqual([[{queryCostBytes: 1234}]]);
    expect(query.mock.calls[0][0]).toEqual({query: 'SELECT 1'});
    expect(query.mock.calls[0][1]).toEqual({autoPaginate: false});
  });

  it('keeps polling a page that is still running, and takes the bytes once it completes', async () => {
    const {conn} = pagedConnection([
      {rows: [], response: {jobComplete: false}},
      {rows: [{n: 1}], response: {jobComplete: true, totalBytesProcessed: 7}},
    ]);
    const onRunStats = jest.fn();
    expect(await drain(conn.runSQLStream('SELECT 1', {onRunStats}))).toEqual([
      {n: 1},
    ]);
    expect(onRunStats.mock.calls).toEqual([[{queryCostBytes: 7}]]);
  });

  it('passes the query metadata as labels', async () => {
    const {conn, query} = pagedConnection([{rows: [{n: 1}]}]);
    await drain(conn.runSQLStream('SELECT 1', {queryMetadata: {team: 'core'}}));
    expect(query.mock.calls[0][0]).toMatchObject({
      query: 'SELECT 1',
      labels: {team: 'core'},
    });
  });

  it('stops paging at the row limit', async () => {
    const {conn, job} = pagedConnection([
      {rows: [{n: 1}, {n: 2}]},
      {rows: [{n: 3}]},
    ]);
    expect(await drain(conn.runSQLStream('SELECT 1', {rowLimit: 2}))).toEqual([
      {n: 1},
      {n: 2},
    ]);
    expect(job.getQueryResults).not.toHaveBeenCalled();
  });

  it('streams as before, and reports nothing, when no caller asks for stats', async () => {
    const {conn} = pagedConnection([
      {rows: [{n: 1}], response: {totalBytesProcessed: '1234'}},
    ]);
    expect(await drain(conn.runSQLStream('SELECT 1'))).toEqual([{n: 1}]);
  });

  it('reports nothing when no response names the bytes', async () => {
    const {conn} = pagedConnection([{rows: [{n: 1}]}]);
    const onRunStats = jest.fn();
    await drain(conn.runSQLStream('SELECT 1', {onRunStats}));
    expect(onRunStats).not.toHaveBeenCalled();
  });

  it('fails the stream with the error a page answers', async () => {
    const {conn} = pagedConnection([
      {rows: [{n: 1}]},
      {rows: [], error: new Error('page failed')},
    ]);
    await expect(drain(conn.runSQLStream('SELECT 1'))).rejects.toThrow(
      'page failed'
    );
  });

  it('fails the stream, rather than hanging, when the stats callback throws', async () => {
    const {conn} = pagedConnection([
      {rows: [{n: 1}], response: {totalBytesProcessed: '1'}},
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

  it('reports nothing after an abort', async () => {
    const {conn} = pagedConnection([
      {rows: [{n: 1}], response: {totalBytesProcessed: '1'}},
    ]);
    const abort = new AbortController();
    abort.abort();
    const onRunStats = jest.fn();
    await drain(
      conn.runSQLStream('SELECT 1', {abortSignal: abort.signal, onRunStats})
    );
    expect(onRunStats).not.toHaveBeenCalled();
  });
});
