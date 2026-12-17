/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import * as path from 'path';
import {testDatabase} from '../test_database';
import type {RelationBinding, RelationBindingKey} from '@malloydata/malloy';
import {sourceBindingKey, tableBindingKey} from '@malloydata/malloy';

const tstDB = testDatabase.connectionName;

afterAll(() => testDatabase.shutdown());

// One of the parquet files the flights table was loaded from: the same
// columns as malloytest.flights, and fewer rows.
const PART = `'${path.resolve(
  __dirname,
  '../../data/duckdb/flights/part.0.parquet'
)}'`;

const MODEL = `
  source: flights is ${tstDB}.table('malloytest.flights') extend {
    measure: flight_count is count()
  }
  source: recent is flights extend {
    dimension: carrier_lower is lower(carrier)
  }
  source: part is ${tstDB}.table(${JSON.stringify(PART)}) extend {
    measure: flight_count is count()
  }
`;

describe('relationBindings', () => {
  const model = testDatabase.runtime.loadModel(MODEL);

  async function count(
    sourceName: string,
    bindings: [RelationBindingKey, RelationBinding][]
  ): Promise<number> {
    const result = await model
      .loadQuery(`run: ${sourceName} -> { aggregate: flight_count }`)
      .run({relationBindings: new Map(bindings)});
    return Number(result.data.value[0]['flight_count']);
  }

  async function sourceKey(name: string): Promise<RelationBindingKey> {
    const sourceID = (await model.getModel()).getExploreByName(name).sourceID;
    if (sourceID === undefined) throw new Error(`${name} has no sourceID`);
    return sourceBindingKey(sourceID);
  }

  it('reads the bound table instead of the declared one', async () => {
    const all = await count('flights', []);
    const partOnly = await count('part', []);
    expect(partOnly).toBeLessThan(all);
    expect(
      await count('flights', [
        [await sourceKey('flights'), {kind: 'table', tablePath: PART}],
      ])
    ).toBe(partOnly);
  });

  it('binds an extension through the source it extends', async () => {
    const partOnly = await count('part', []);
    expect(
      await count('recent', [
        [await sourceKey('flights'), {kind: 'table', tablePath: PART}],
      ])
    ).toBe(partOnly);
  });

  it('binds every source that reads a table by its table key', async () => {
    const partOnly = await count('part', []);
    expect(
      await count('recent', [
        [
          tableBindingKey(tstDB, 'malloytest.flights'),
          {kind: 'table', tablePath: PART},
        ],
      ])
    ).toBe(partOnly);
  });

  it('refuses a refused relation with the host message', async () => {
    await expect(
      count('flights', [
        [
          await sourceKey('flights'),
          {kind: 'refused', message: 'flights is being rebuilt'},
        ],
      ])
    ).rejects.toThrow('flights is being rebuilt');
  });
});
