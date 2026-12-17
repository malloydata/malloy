/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {coreDatabase, testFileSpace} from '../test_database';
import {wrapTestModel} from '@malloydata/malloy/test';
import type {RelationBinding, RelationBindingKey} from '@malloydata/malloy';
import {SingleConnectionRuntime, buildBindingKey} from '@malloydata/malloy';
import type {DuckDBConnection} from '@malloydata/db-duckdb';

// The Runtime looks up `build:` keys and a refusing `onMissingBuild` with no
// buildManifest: it computes connection digests and applies the persistence
// flag gate for them, as it does for a manifest.

const tstDatabase = coreDatabase();
let tstConnection: DuckDBConnection;
beforeAll(async () => {
  tstConnection = (await tstDatabase.connection()) as DuckDBConnection;
});
afterAll(() => tstDatabase.shutdown());

const MODEL = `
  source: flights is db.table('malloytest.flights')
  #@ persist
  source: carrier_stats is flights -> {
    group_by: carrier
    aggregate: flight_count is count()
  }
  run: carrier_stats -> { group_by: carrier }
`;

function runtime() {
  return new SingleConnectionRuntime({
    connection: tstConnection,
    urlReader: testFileSpace,
  });
}

async function carrierStatsBuildId(): Promise<string> {
  const testModel = wrapTestModel(
    tstDatabase,
    `##! experimental.persistence\n${MODEL}`
  );
  const plan = (await testModel.model.getModel()).getBuildPlan();
  const source = Object.values(plan.sources).find(
    s => s.name === 'carrier_stats'
  )!;
  const conn = await tstDatabase.runtime.connections.lookupConnection('db');
  return source.makeBuildId(await conn.getDigest(), source.getSQL());
}

const bindings = (
  entries: [RelationBindingKey, RelationBinding][]
): Map<RelationBindingKey, RelationBinding> => new Map(entries);

describe('Runtime and the relation map without a buildManifest', () => {
  const persisted = `##! experimental.persistence\n${MODEL}`;

  it('reads a build: entry', async () => {
    const buildId = await carrierStatsBuildId();
    const sql = await runtime()
      .loadQuery(persisted)
      .getSQL({
        relationBindings: bindings([
          [
            buildBindingKey(buildId),
            {kind: 'table', tablePath: 'my_schema.carrier_stats'},
          ],
        ]),
      });
    expect(sql).toContain('my_schema.carrier_stats');
    expect(sql).not.toContain('COUNT(');
  });

  it("refuses a persisted source with no entry under onMissingBuild: 'refuse'", async () => {
    await expect(
      runtime().loadQuery(persisted).getSQL({onMissingBuild: 'refuse'})
    ).rejects.toThrow(
      /has no build: entry \(buildId: [0-9a-f]+\); onMissingBuild: 'refuse' forbids fallback/
    );
  });

  it('computes it live with neither', async () => {
    const sql = await runtime().loadQuery(persisted).getSQL();
    expect(sql).toContain('COUNT(');
  });

  it('needs the persistence flag for build: keys', async () => {
    await expect(
      runtime()
        .loadQuery(MODEL)
        .getSQL({
          relationBindings: bindings([
            [buildBindingKey('abc'), {kind: 'table', tablePath: 'x.y'}],
          ]),
        })
    ).rejects.toThrow(
      /`build:` keys, or `onMissingBuild` is 'refuse', but the model is missing/
    );
  });
});
