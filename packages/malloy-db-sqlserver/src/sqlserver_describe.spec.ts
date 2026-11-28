/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {SQLServerConnection} from './sqlserver_connection';

type Batch = (
  sql: string,
  parameters?: Record<string, string>
) => Promise<{rows: Record<string, unknown>[]}>;

// The schema read against a server without sys.dm_exec_describe_first_result_set,
// as a Microsoft Fabric SQL endpoint is. The batches are stubbed, so no server
// is involved.
describe('SQL Server schema read without the describe DMV', () => {
  const fabricRefusal = new Error(
    "DMV (Dynamic Management View) 'dm_exec_describe_first_result_set' is not supported."
  );

  function connectionWith(batch: Batch) {
    const connection = new SQLServerConnection('fabric', {server: 'h'});
    const runBatch = jest.fn(batch);
    (connection as unknown as {runBatch: Batch}).runBatch = runBatch;
    return {connection, runBatch};
  }

  it('describes a table through sp_describe_first_result_set', async () => {
    const {connection, runBatch} = connectionWith(async sql => {
      if (sql.includes('dm_exec_describe_first_result_set')) {
        throw fabricRefusal;
      }
      return {
        rows: [
          {name: 'order_id', system_type_name: 'int'},
          {name: 'region', system_type_name: 'varchar(8000)'},
        ],
      };
    });
    const schema = await connection.fetchSchemaForTables(
      {'dbo.orders': 'dbo.orders'},
      {}
    );
    expect(schema.errors).toEqual({});
    expect(
      schema.schemas['dbo.orders'].fields.map(f => [f.name, f.type])
    ).toEqual([
      ['order_id', 'number'],
      ['region', 'string'],
    ]);
    expect(runBatch.mock.calls[1][0]).toContain('sp_describe_first_result_set');
    expect(runBatch.mock.calls[1][1]).toEqual({
      sql: 'SELECT * FROM [dbo].[orders]',
    });
  });

  it('goes straight to the procedure once the DMV has been refused', async () => {
    const {connection, runBatch} = connectionWith(async sql => {
      if (sql.includes('dm_exec_describe_first_result_set')) {
        throw fabricRefusal;
      }
      return {rows: [{name: 'n', system_type_name: 'int'}]};
    });
    await connection.fetchSchemaForTables({'dbo.a': 'dbo.a'}, {});
    await connection.fetchSchemaForTables({'dbo.b': 'dbo.b'}, {});
    const dmvCalls = runBatch.mock.calls.filter(([sql]) =>
      sql.includes('dm_exec_describe_first_result_set')
    );
    expect(dmvCalls).toHaveLength(1);
  });

  it('reports a missing table from the procedure error number', async () => {
    const {connection} = connectionWith(async sql => {
      if (sql.includes('dm_exec_describe_first_result_set')) {
        throw fabricRefusal;
      }
      // The shape Fabric raises: the procedure's own 11529, with the cause
      // ahead of it.
      throw Object.assign(
        new Error(
          'The metadata could not be determined because every code path results in an error; see previous errors for some of these.'
        ),
        {
          number: 11529,
          precedingErrors: [
            Object.assign(new Error("Invalid object name 'dbo.nope'."), {
              number: 208,
            }),
          ],
        }
      );
    });
    const schema = await connection.fetchSchemaForTables(
      {'dbo.nope': 'dbo.nope'},
      {}
    );
    expect(schema.errors['dbo.nope']).toBe('Table dbo.nope not found');
  });

  it('keeps any other DMV failure as the error', async () => {
    const {connection, runBatch} = connectionWith(async () => {
      throw new Error('Login failed');
    });
    const schema = await connection.fetchSchemaForTables(
      {'dbo.orders': 'dbo.orders'},
      {}
    );
    expect(schema.errors['dbo.orders']).toContain('Login failed');
    expect(runBatch).toHaveBeenCalledTimes(1);
  });
});
