/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {QueryRecord, QueryRunStats} from '@malloydata/malloy';
import {describeIfDatabaseAvailable} from '@malloydata/malloy/test';
import {AthenaConnection} from '.';

const [describe] = describeIfDatabaseAvailable(['athena']);

// The test workgroup and the malloytest tables: see test/athena/README.md.
describe('db:Athena', () => {
  const connection = new AthenaConnection('athena', {
    region: process.env['ATHENA_REGION'],
    workGroup: process.env['ATHENA_WORKGROUP'],
    database: 'malloytest',
    profile: process.env['ATHENA_PROFILE'],
  });

  afterAll(async () => {
    await connection.close();
  });

  it('passes its own test on a DuckDB-engine workgroup', async () => {
    await expect(connection.test()).resolves.toBeUndefined();
  });

  it('reads a nested result as objects and arrays', async () => {
    const res = await connection.runSQL(
      "SELECT {'a': 1, 'b': [TIMESTAMP '2024-01-02 03:04:05']} AS rec"
    );
    expect(res.rows).toEqual([{rec: {a: 1, b: ['2024-01-02 03:04:05']}}]);
  });

  it('reports the bytes a query scanned', async () => {
    const res = await connection.runSQL(
      'SELECT max(state) AS s FROM malloytest.state_facts'
    );
    expect(res.rows).toEqual([{s: 'WY'}]);
    expect(res.runStats?.queryCostBytes).toBeGreaterThan(0);
  });

  it('streams a result and reports its run stats', async () => {
    const stats: QueryRunStats[] = [];
    const rows: QueryRecord[] = [];
    for await (const row of connection.runSQLStream(
      'SELECT state FROM malloytest.state_facts ORDER BY state',
      {rowLimit: 3, onRunStats: s => stats.push(s)}
    )) {
      rows.push(row);
    }
    expect(rows).toEqual([{state: 'AK'}, {state: 'AL'}, {state: 'AR'}]);
    expect(stats.length).toBe(1);
  });

  it('reads a table schema, nested columns included', async () => {
    const res = await connection.fetchSchemaForTables(
      {'malloytest.ga_sample': 'malloytest.ga_sample'},
      {}
    );
    expect(res.errors).toEqual({});
    const fields = res.schemas['malloytest.ga_sample'].fields;
    expect(fields.find(f => f.name === 'totals')?.type).toBe('record');
    expect(fields.find(f => f.name === 'hits')?.type).toBe('array');
  });

  it('reads the schema of a SQL block', async () => {
    const res = await connection.fetchSchemaForSQLStruct(
      {
        selectStr:
          'SELECT state, count(*) AS c, list(state) AS s FROM malloytest.state_facts GROUP BY 1',
        connection: 'athena',
      },
      {}
    );
    expect(res.error).toBeUndefined();
    expect(
      res.structDef?.fields.map(f => ({name: f.name, type: f.type}))
    ).toEqual([
      {name: 'state', type: 'string'},
      {name: 'c', type: 'number'},
      {name: 's', type: 'array'},
    ]);
  });

  it('reports a missing table as a schema error', async () => {
    const res = await connection.fetchSchemaForTables(
      {'malloytest.no_such_table': 'malloytest.no_such_table'},
      {}
    );
    expect(res.errors['malloytest.no_such_table']).toMatch(/does not exist/);
  });

  it('fails a query with the engine message', async () => {
    await expect(connection.runSQL('SELEC 1')).rejects.toThrow(
      /syntax error at or near "SELEC"/
    );
  });

  it('refuses a statement after the first', async () => {
    await expect(
      connection.runSQL("SET TimeZone = 'UTC'; SELECT 1")
    ).rejects.toThrow(/Only one sql statement is allowed/);
  });
});
