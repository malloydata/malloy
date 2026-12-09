/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {readFileSync} from 'fs';
import {join} from 'path';
import type {QueryExecution} from '@aws-sdk/client-athena';
import {
  GetQueryExecutionCommand,
  GetQueryResultStreamCommand,
  StartQueryExecutionCommand,
  StopQueryExecutionCommand,
} from '@aws-sdk/client-athena';
import type {AthenaCommandSender} from './athena_runner';
import {AthenaRunner} from './athena_runner';
import {AthenaConnection} from './athena_connection';

const nested = readFileSync(join(__dirname, 'fixtures', 'nested.arrow'));

const succeeded: QueryExecution = {
  QueryExecutionId: 'q1',
  Status: {State: 'SUCCEEDED'},
  EngineVersion: {EffectiveEngineVersion: 'DuckDB'},
  Statistics: {DataScannedInBytes: 1234},
};

// Answers the runner's commands in order of type, and records what it sent.
function fakeAthena(executions: QueryExecution[]) {
  const sent: unknown[] = [];
  const client: AthenaCommandSender = {
    send: (async (command: unknown) => {
      sent.push(command);
      if (command instanceof StartQueryExecutionCommand) {
        return {QueryExecutionId: 'q1'};
      }
      if (command instanceof GetQueryExecutionCommand) {
        return {QueryExecution: executions.shift()};
      }
      if (command instanceof GetQueryResultStreamCommand) {
        return {
          ContentType: 'application/vnd.apache.arrow.stream',
          Body: {transformToByteArray: async () => new Uint8Array(nested)},
        };
      }
      if (command instanceof StopQueryExecutionCommand) {
        return {};
      }
      throw new Error(`unexpected command ${String(command)}`);
    }) as AthenaCommandSender['send'],
  };
  return {client, sent};
}

describe('the Athena runner', () => {
  it('polls until the query is done, then reads the result stream', async () => {
    const {client, sent} = fakeAthena([
      {Status: {State: 'QUEUED'}},
      {Status: {State: 'RUNNING'}},
      succeeded,
    ]);
    const connection = new AthenaConnection(
      'athena',
      {workGroup: 'wg', catalog: 'AwsDataCatalog', database: 'db'},
      client
    );
    const res = await connection.runSQL('SELECT 1');
    expect(res.rows[0]['bools']).toEqual([true, false]);
    expect(res.runStats).toEqual({queryCostBytes: 1234});
    const start = sent[0] as StartQueryExecutionCommand;
    expect(start.input).toMatchObject({
      WorkGroup: 'wg',
      QueryExecutionContext: {Catalog: 'AwsDataCatalog', Database: 'db'},
    });
    expect(sent.filter(c => c instanceof GetQueryExecutionCommand).length).toBe(
      3
    );
  });

  // Athena rejects a QueryExecutionContext that names neither.
  it('sends no execution context when neither catalog nor database is set', async () => {
    const {client, sent} = fakeAthena([succeeded]);
    await new AthenaRunner({workGroup: 'wg'}, client).run('SELECT 1');
    const start = sent[0] as StartQueryExecutionCommand;
    expect(start.input.QueryExecutionContext).toBeUndefined();
  });

  it("fails with the engine's message", async () => {
    const {client} = fakeAthena([
      {
        Status: {
          State: 'FAILED',
          StateChangeReason: 'FAILED: something general',
          AthenaError: {ErrorMessage: 'syntax error at or near "SELEC"'},
        },
      },
    ]);
    await expect(new AthenaRunner({}, client).run('SELEC 1')).rejects.toThrow(
      'syntax error at or near "SELEC"'
    );
  });

  it('stops the query when the caller aborts', async () => {
    const {client, sent} = fakeAthena([]);
    const abort = new AbortController();
    abort.abort();
    await expect(
      new AthenaRunner({}, client).run('SELECT 1', abort.signal)
    ).rejects.toThrow('Query cancelled by the caller');
    expect(sent.some(c => c instanceof StopQueryExecutionCommand)).toBe(true);
  });

  it('refuses a workgroup on another engine', async () => {
    const {client} = fakeAthena([
      {
        ...succeeded,
        EngineVersion: {EffectiveEngineVersion: 'Athena engine version 3'},
      },
    ]);
    await expect(
      new AthenaConnection('athena', {workGroup: 'v3'}, client).test()
    ).rejects.toThrow(
      'Athena workgroup v3 runs Athena engine version 3; this connection needs a workgroup on the DuckDB engine'
    );
  });
});
