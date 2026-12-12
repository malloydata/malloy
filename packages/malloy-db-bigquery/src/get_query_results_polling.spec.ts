/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {Job, QueryResultsOptions} from '@google-cloud/bigquery';
import type {QueryOptionsReader} from '@malloydata/malloy';
import {
  BigQueryConnection,
  getQueryResultsUntilComplete,
} from './bigquery_connection';

// The BigQuery client's callback overload yields (err, rows, nextQuery,
// apiResponse). Helpers build the three outcomes the client can produce.
type Cb = (
  err: unknown,
  rows: unknown,
  nextQuery: unknown,
  resp: unknown
) => void;
type Step = (cb: Cb, options: QueryResultsOptions) => void;

// Still running: the client passes a synthetic "did not complete" error AND an
// apiResponse with jobComplete === false. Our code keys off the boolean.
const stillRunning: Step = cb =>
  cb(new Error('The query did not complete before 120000ms'), null, null, {
    jobComplete: false,
  });
const complete =
  (
    rows: unknown[] = [{n: 1}],
    response: {
      totalRows?: string;
      totalBytesProcessed?: string;
      pageToken?: string;
      schema?: {fields: {name: string; type: string}[]};
    } = {}
  ): Step =>
  (cb, {startIndex: _startIndex, ...options}) =>
    cb(
      null,
      rows,
      response.pageToken ? {...options, pageToken: response.pageToken} : null,
      {jobComplete: true, ...response}
    );
const transient =
  (message: string): Step =>
  cb =>
    cb(new Error(message), null, null, undefined);
// A poll that never calls back — simulates the in-flight server-side wait.
const pending: Step = () => {};

// Build a fake job whose getQueryResults plays a scripted sequence of steps
// (the last step repeats if called again).
function scriptedJob(steps: Step[]): {
  job: Pick<Job, 'getQueryResults' | 'cancel'>;
  getQueryResults: jest.Mock;
  cancel: jest.Mock;
} {
  let i = 0;
  const getQueryResults = jest.fn((options: QueryResultsOptions, cb: Cb) => {
    const step = steps[Math.min(i, steps.length - 1)];
    i++;
    step(cb, options);
  });
  const cancel = jest.fn(async () => [{}]);
  return {
    job: {getQueryResults, cancel} as unknown as Pick<
      Job,
      'getQueryResults' | 'cancel'
    >,
    getQueryResults,
    cancel,
  };
}

// The loop spaces still-running polls by a minimum interval via wait(); tests
// inject a no-op so they don't sleep real time.
const noWait = async () => {};

describe('getQueryResultsUntilComplete', () => {
  it('returns immediately when the job is already complete', async () => {
    const {job, getQueryResults, cancel} = scriptedJob([complete()]);
    const out = await getQueryResultsUntilComplete(job, {}, 600_000, {
      now: () => 0,
    });
    expect(out[0]).toEqual([{n: 1}]);
    expect(getQueryResults).toHaveBeenCalledTimes(1);
    // No cancel on the happy path.
    expect(cancel).not.toHaveBeenCalled();
  });

  it('polls past "still running" responses until the job completes', async () => {
    const {job, getQueryResults} = scriptedJob([
      stillRunning,
      stillRunning,
      complete(),
    ]);
    const out = await getQueryResultsUntilComplete(job, {}, 600_000, {
      now: () => 0,
      wait: noWait,
    });
    expect(out[0]).toEqual([{n: 1}]);
    expect(getQueryResults).toHaveBeenCalledTimes(3);
  });

  it('waits a minimum interval before re-polling when a poll returns early', async () => {
    // now is constant, so the poll "returned" with no elapsed time; the loop
    // waits the full floor before the next poll.
    const wait = jest.fn(async (_ms: number) => {});
    const {job} = scriptedJob([stillRunning, complete()]);
    await getQueryResultsUntilComplete(job, {}, 600_000, {now: () => 0, wait});
    expect(wait).toHaveBeenCalledTimes(1);
    expect(wait.mock.calls[0][0]).toBe(1000);
  });

  it('does not wait when a poll already blocked at least the interval', async () => {
    // The poll advances the clock past the floor, so there is no shortfall.
    let t = 0;
    const wait = jest.fn(async (_ms: number) => {});
    const {job} = scriptedJob([
      (cb, options) => {
        t += 2000; // poll blocked 2s, longer than the 1s floor
        stillRunning(cb, options);
      },
      complete(),
    ]);
    await getQueryResultsUntilComplete(job, {}, 600_000, {now: () => t, wait});
    expect(wait).not.toHaveBeenCalled();
  });

  it('stops promptly when the signal aborts around the inter-poll wait', async () => {
    // Abort before the loop reaches the (real) inter-poll wait: the wait must
    // resolve immediately instead of sleeping the floor, and the loop must then
    // exit rather than issue another poll.
    const ac = new AbortController();
    const {job, getQueryResults} = scriptedJob([stillRunning, complete()]);
    const promise = getQueryResultsUntilComplete(job, {}, 600_000, {
      abortSignal: ac.signal,
      now: () => 0,
    });
    ac.abort();
    const start = Date.now();
    await expect(promise).rejects.toThrow(/aborted/);
    expect(Date.now() - start).toBeLessThan(500);
    expect(getQueryResults).toHaveBeenCalledTimes(1);
  });

  it('clamps the per-poll timeout to the remaining deadline', async () => {
    const {job, getQueryResults} = scriptedJob([complete()]);
    // Deadline shorter than one poll interval -> first poll asks for the
    // remaining deadline, not the full GET_QUERY_RESULTS_POLL_MS.
    await getQueryResultsUntilComplete(job, {}, 30_000, {now: () => 0});
    expect(getQueryResults.mock.calls[0][0]).toMatchObject({timeoutMs: 30_000});
  });

  it('gives up with an actionable error once the deadline passes, cancelling the job', async () => {
    let t = 0;
    const now = () => t;
    const {job, getQueryResults, cancel} = scriptedJob([
      (cb, options) => {
        t += 100_000; // each poll advances the clock 100s
        stillRunning(cb, options);
      },
    ]);
    await expect(
      getQueryResultsUntilComplete(job, {}, 150_000, {now})
    ).rejects.toThrow(
      /did not complete within the configured timeout of 150000ms.*timeoutMs/s
    );
    // startedAt=0; polls at t=100s (within 150s) and t=200s (over) -> 2 polls.
    expect(getQueryResults).toHaveBeenCalledTimes(2);
    // On its own deadline the loop cancels the job rather than leaving it running.
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('retries a bounded number of times on a transient error, then rethrows', async () => {
    const {job, getQueryResults} = scriptedJob([transient('access denied')]);
    await expect(
      getQueryResultsUntilComplete(job, {}, 600_000, {now: () => 0})
    ).rejects.toThrow('access denied');
    // initial attempt + 3 bounded retries
    expect(getQueryResults).toHaveBeenCalledTimes(4);
  });

  it('does not reset the transient-retry budget across still-running polls', async () => {
    // A still-running poll between each transient error must not refill the
    // 3-retry budget: 4 transient errors total should still exhaust it.
    const {job, getQueryResults} = scriptedJob([
      transient('boom-1'),
      stillRunning,
      transient('boom-2'),
      stillRunning,
      transient('boom-3'),
      stillRunning,
      transient('boom-4'),
    ]);
    await expect(
      getQueryResultsUntilComplete(job, {}, 600_000, {
        now: () => 0,
        wait: noWait,
      })
    ).rejects.toThrow('boom-4');
    expect(getQueryResults).toHaveBeenCalledTimes(7);
  });

  it('exits promptly when the abort signal fires mid-poll', async () => {
    const ac = new AbortController();
    const {job, getQueryResults} = scriptedJob([pending]); // poll never returns
    const promise = getQueryResultsUntilComplete(job, {}, 600_000, {
      abortSignal: ac.signal,
      now: () => 0,
    });
    ac.abort();
    await expect(promise).rejects.toThrow(/aborted/);
    expect(getQueryResults).toHaveBeenCalledTimes(1);
  });

  it('throws without polling when the signal is already aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    const {job, getQueryResults} = scriptedJob([complete()]);
    await expect(
      getQueryResultsUntilComplete(job, {}, 600_000, {
        abortSignal: ac.signal,
        now: () => 0,
      })
    ).rejects.toThrow(/aborted/);
    expect(getQueryResults).not.toHaveBeenCalled();
  });
});

function connectionWithJob(
  steps: Step[],
  timeoutMs?: string,
  queryOptions?: QueryOptionsReader
) {
  const {job, getQueryResults, cancel} = scriptedJob(steps);
  const conn = new BigQueryConnection('bq', queryOptions, {timeoutMs});
  (conn as unknown as {bigQuery: unknown}).bigQuery = {
    createQueryJob: async () => [job],
  };
  return {conn, getQueryResults, cancel};
}

describe('buffered BigQuery results', () => {
  it('reads both pages and keeps the first completed response metadata', async () => {
    const {conn, getQueryResults} = connectionWithJob([
      complete([{n: 1}, {n: 2}], {
        pageToken: 'p2',
        totalRows: '4',
        totalBytesProcessed: '42',
        schema: {fields: [{name: 'n', type: 'INTEGER'}]},
      }),
      complete([{n: 3}, {n: 4}]),
    ]);
    const {data, schema} = await conn.runSQLBlockAndFetchResultSchema({
      type: 'sql_select',
      name: 'numbers',
      connection: 'bq',
      dialect: 'standardsql',
      selectStr: 'SELECT n',
      fields: [],
    });
    expect(data).toEqual({
      rows: [{n: 1}, {n: 2}, {n: 3}, {n: 4}],
      totalRows: 4,
      runStats: {queryCostBytes: 42},
    });
    expect(schema.fields).toEqual([
      {name: 'n', type: 'number', numberType: 'bigint'},
    ]);
    expect(getQueryResults).toHaveBeenCalledTimes(2);
  });

  it('shares the row limit across pages and uses the offset only on the first request', async () => {
    const {conn, getQueryResults} = connectionWithJob([
      complete([{n: 3}, {n: 4}], {pageToken: 'p2', totalRows: '8'}),
      complete([{n: 5}], {pageToken: 'p3'}),
    ]);
    const result = await conn.runSQL('SELECT n', {rowLimit: 3}, 2);
    expect(result.rows).toEqual([{n: 3}, {n: 4}, {n: 5}]);
    expect(result.totalRows).toBe(8);
    expect(getQueryResults).toHaveBeenCalledTimes(2);
    const [[first], [second]] = getQueryResults.mock.calls;
    expect(first).toMatchObject({startIndex: '2', maxResults: 3});
    expect(second).toMatchObject({
      autoPaginate: false,
      pageToken: 'p2',
      maxResults: 1,
    });
    expect(second).not.toHaveProperty('startIndex');
    expect(second.wrapIntegers).toBe(first.wrapIntegers);
  });

  it('uses the default row limit when the reader sets rowLimit to undefined', async () => {
    const rows = Array.from({length: 12}, (_, i) => ({n: i + 1}));
    const {conn, getQueryResults} = connectionWithJob(
      [
        complete(rows.slice(0, 4), {pageToken: 'p2', totalRows: '12'}),
        complete(rows.slice(4, 8), {pageToken: 'p3'}),
        complete(rows.slice(8, 10), {pageToken: 'p4'}),
        complete(rows.slice(10)),
      ],
      undefined,
      {rowLimit: undefined}
    );
    const result = await conn.runSQL('SELECT n');
    expect(result.rows).toEqual(rows.slice(0, 10));
    expect(result.totalRows).toBe(12);
    expect(
      getQueryResults.mock.calls.map(([options]) => options.maxResults)
    ).toEqual([10, 6, 2]);
  });

  it.each([
    {rowIndex: 4, rows: [{n: 5}]},
    {rowIndex: 5, rows: []},
  ])(
    'accepts the available rows from offset $rowIndex',
    async ({rowIndex, rows}) => {
      const {conn} = connectionWithJob([complete(rows, {totalRows: '5'})]);
      await expect(
        conn.runSQL('SELECT n', {rowLimit: 3}, rowIndex)
      ).resolves.toMatchObject({
        rows,
        totalRows: 5,
      });
    }
  );

  it('keeps the total with a zero row limit without fetching a continuation', async () => {
    const {conn, getQueryResults} = connectionWithJob([
      complete([{n: 1}], {pageToken: 'p2', totalRows: '4'}),
    ]);
    const result = await conn.runSQL('SELECT n', {rowLimit: 0});
    expect(result.rows).toEqual([]);
    expect(result.totalRows).toBe(4);
    expect(getQueryResults).toHaveBeenCalledTimes(1);
    expect(getQueryResults.mock.calls[0][0]).toMatchObject({maxResults: 0});
  });

  it('subtracts the offset before rounding a large BigQuery total', async () => {
    const {conn, getQueryResults} = connectionWithJob([
      complete([{n: 1}], {pageToken: 'p2', totalRows: '9007199254740993'}),
      complete([{n: 2}]),
    ]);
    const result = await conn.runSQL(
      'SELECT n',
      {rowLimit: 2},
      Number.MAX_SAFE_INTEGER
    );
    expect(result.rows).toEqual([{n: 1}, {n: 2}]);
    expect(getQueryResults.mock.calls[1][0]).toMatchObject({maxResults: 1});
  });

  it('throws when the final page leaves the result short of the requested rows', async () => {
    const {conn, getQueryResults} = connectionWithJob([
      complete([{n: 1}, {n: 2}], {pageToken: 'p2', totalRows: '4'}),
      complete([{n: 3}]),
    ]);
    await expect(conn.runSQL('SELECT n')).rejects.toThrow(
      /expected 4 rows.*received 3/i
    );
    expect(getQueryResults).toHaveBeenCalledTimes(2);
  });

  it.each([
    {page: 'a page with rows', rows: [{n: 3}]},
    {page: 'an empty page', rows: []},
  ])('rejects a repeated token from $page', async ({rows}) => {
    const {conn, getQueryResults} = connectionWithJob([
      complete([{n: 1}, {n: 2}], {pageToken: 'p2', totalRows: '4'}),
      complete(rows, {pageToken: 'p2'}),
      complete([{n: 3}, {n: 4}]),
    ]);
    await expect(conn.runSQL('SELECT n', {rowLimit: 4})).rejects.toThrow(
      /repeated page token/i
    );
    expect(getQueryResults).toHaveBeenCalledTimes(2);
  });

  it('rejects a token that points to an earlier page even at the row limit', async () => {
    const {conn, getQueryResults} = connectionWithJob([
      complete([{n: 1}], {pageToken: 'p2', totalRows: '3'}),
      complete([{n: 2}], {pageToken: 'p3'}),
      complete([{n: 3}], {pageToken: 'p2'}),
    ]);
    await expect(conn.runSQL('SELECT n', {rowLimit: 3})).rejects.toThrow(
      /repeated page token/i
    );
    expect(getQueryResults).toHaveBeenCalledTimes(3);
  });

  it('continues through an empty page with a new token', async () => {
    const {conn, getQueryResults} = connectionWithJob([
      complete([{n: 1}], {pageToken: 'p2', totalRows: '2'}),
      complete([], {pageToken: 'p3'}),
      complete([{n: 2}]),
    ]);
    await expect(conn.runSQL('SELECT n')).resolves.toMatchObject({
      rows: [{n: 1}, {n: 2}],
      totalRows: 2,
    });
    expect(getQueryResults).toHaveBeenCalledTimes(3);
    expect(getQueryResults.mock.calls[2][0]).toMatchObject({
      pageToken: 'p3',
      maxResults: 1,
    });
  });

  it('reports a total first supplied on a later page and applies it at an offset', async () => {
    const {conn, getQueryResults} = connectionWithJob([
      complete([{n: 3}], {pageToken: 'p2'}),
      complete([{n: 4}, {n: 5}], {pageToken: 'p3', totalRows: '4'}),
    ]);
    await expect(
      conn.runSQL('SELECT n', {rowLimit: 5}, 2)
    ).resolves.toMatchObject({
      rows: [{n: 3}, {n: 4}],
      totalRows: 4,
    });
    expect(getQueryResults).toHaveBeenCalledTimes(2);
  });

  it('throws on a short read when the final page is the first to give a total', async () => {
    const {conn, getQueryResults} = connectionWithJob([
      complete([{n: 1}], {pageToken: 'p2'}),
      complete([{n: 2}], {totalRows: '4'}),
    ]);
    await expect(conn.runSQL('SELECT n', {rowLimit: 4})).rejects.toThrow(
      /expected 4 rows.*received 2/i
    );
    expect(getQueryResults).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['2', '4'],
    ['4', '2'],
  ])('rejects conflicting totals of %s and %s', async (first, second) => {
    const {conn} = connectionWithJob([
      complete([{n: 1}], {totalRows: first, pageToken: 'p2'}),
      complete([{n: 2}], {totalRows: second}),
    ]);
    await expect(conn.runSQL('SELECT n')).rejects.toThrow(
      /inconsistent totalRows/i
    );
  });

  it('infers a missing total from the offset and the exhausted pages', async () => {
    const {conn} = connectionWithJob([
      complete([{n: 3}], {pageToken: 'p2'}),
      complete([{n: 4}]),
    ]);
    await expect(
      conn.runSQL('SELECT n', {rowLimit: 5}, 2)
    ).resolves.toMatchObject({
      rows: [{n: 3}, {n: 4}],
      totalRows: 4,
    });
  });

  it('rejects a missing total when the row limit leaves pages unread', async () => {
    const {conn, getQueryResults} = connectionWithJob([
      complete([{n: 1}], {pageToken: 'p2'}),
      complete([{n: 2}], {pageToken: 'p3'}),
    ]);
    await expect(conn.runSQL('SELECT n', {rowLimit: 2})).rejects.toThrow(
      /missing totalRows/i
    );
    expect(getQueryResults).toHaveBeenCalledTimes(2);
  });

  it('rejects a missing total for an empty read at a positive offset', async () => {
    const {conn} = connectionWithJob([complete([])]);
    await expect(conn.runSQL('SELECT n', {rowLimit: 3}, 5)).rejects.toThrow(
      /missing totalRows/i
    );
  });

  it('cancels the job on an abort between pages', async () => {
    const controller = new AbortController();
    const firstPage = complete([{n: 1}], {pageToken: 'p2', totalRows: '2'});
    const {conn, getQueryResults, cancel} = connectionWithJob([
      (cb, options) => {
        firstPage(cb, options);
        controller.abort();
      },
    ]);
    await expect(
      conn.runSQL('SELECT n', {abortSignal: controller.signal})
    ).rejects.toThrow(/aborted/);
    expect(getQueryResults).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('cancels the job while a continuation is in flight', async () => {
    const controller = new AbortController();
    const {conn, getQueryResults, cancel} = connectionWithJob([
      complete([{n: 1}], {pageToken: 'p2', totalRows: '2'}),
      () => controller.abort(),
    ]);
    await expect(
      conn.runSQL('SELECT n', {abortSignal: controller.signal})
    ).rejects.toThrow(/aborted/);
    expect(getQueryResults).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('times out a pending continuation using the budget left after the first page', async () => {
    jest.useFakeTimers();
    try {
      const firstPage = complete([{n: 1}], {pageToken: 'p2', totalRows: '2'});
      const {conn, getQueryResults, cancel} = connectionWithJob(
        [
          (cb, options) => setTimeout(() => firstPage(cb, options), 40),
          pending,
        ],
        '100'
      );
      let error: unknown;
      void conn.runSQL('SELECT n').catch(reason => {
        error = reason;
      });
      await jest.advanceTimersByTimeAsync(100);
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toMatch(/configured timeout of 100ms/);
      expect(getQueryResults).toHaveBeenCalledTimes(2);
      expect(getQueryResults.mock.calls[0][0]).toMatchObject({timeoutMs: 100});
      expect(getQueryResults.mock.calls[1][0]).toMatchObject({timeoutMs: 60});
      expect(cancel).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('honors a pending request deadline beyond the maximum timer delay', async () => {
    jest.useFakeTimers();
    try {
      const timeoutMs = 2_147_483_648;
      const {conn, getQueryResults, cancel} = connectionWithJob(
        [pending],
        String(timeoutMs)
      );
      let error: unknown;
      void conn.runSQL('SELECT n').catch(reason => {
        error = reason;
      });
      await jest.advanceTimersByTimeAsync(timeoutMs - 1);
      expect(error).toBeUndefined();
      expect(getQueryResults).toHaveBeenCalledTimes(1);
      expect(cancel).not.toHaveBeenCalled();

      await jest.advanceTimersByTimeAsync(1);
      expect(String(error)).toContain(`configured timeout of ${timeoutMs}ms`);
      expect(getQueryResults).toHaveBeenCalledTimes(1);
      expect(cancel).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('cancels once when the caller aborts as a continuation times out', async () => {
    jest.useFakeTimers();
    try {
      const controller = new AbortController();
      const {conn, cancel} = connectionWithJob(
        [complete([{n: 1}], {pageToken: 'p2', totalRows: '2'}), pending],
        '50'
      );
      cancel.mockImplementationOnce(async () => {
        await Promise.resolve();
        controller.abort();
        throw new Error('cancel failed');
      });
      const result = expect(
        conn.runSQL('SELECT n', {abortSignal: controller.signal})
      ).rejects.toThrow(/configured timeout of 50ms/);
      await jest.advanceTimersByTimeAsync(50);
      await result;
      expect(cancel).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
