/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

// Databricks skips this file: it requires every LATERAL VIEW to follow all
// regular joins. See malloydata/malloy#3364.

import {testDatabase} from '../test_database';
import '@malloydata/malloy/test/matchers';
import {wrapTestModel} from '@malloydata/malloy/test';

afterAll(() => testDatabase.shutdown());

describe('a join and an unnested array in one query', () => {
  const q = (name: string) => testDatabase.dialect.sqlQuoteIdentifier(name);
  const justId = `db.sql("""SELECT 1 AS ${q('id')} """)`;
  const model = wrapTestModel(
    testDatabase,
    `
    source: one is db.sql("""SELECT 1 AS ${q('id')}, 'one' AS ${q('nm')} """)
    source: base is ${justId} -> { select: id, arr is [1, 2] }
    source: on_id is base extend { join_one: t is one on t.id = id }
    source: on_each is base extend { join_one: t is one on t.id = arr.each }
    `
  );
  const eachMatched = [
    {nm: 'one', e: 1},
    {nm: null, e: 2},
  ];
  it('an on which reads the elements', async () => {
    await expect(`
      run: on_each -> { select: t.nm, e is arr.each; order_by: e }
    `).toEqualResult(model, eachMatched);
  });
  it('an on which reads the elements through a dimension', async () => {
    await expect(`
      run: base extend {
        dimension: e is arr.each
        join_one: t is one on t.id = e
      } -> { select: t.nm, e; order_by: e }
    `).toEqualResult(model, eachMatched);
  });
  it('an on which reads the elements of a computed array', async () => {
    await expect(`
      run: ${justId} extend {
        dimension: computed is [1, 2]
        join_one: t is one on t.id = computed.each
      } -> { select: t.nm, e is computed.each; order_by: e }
    `).toEqualResult(model, eachMatched);
  });
  it('an on which reads the elements of a computed array through a dimension', async () => {
    await expect(`
      run: ${justId} extend {
        dimension: computed is [1, 2]
        dimension: e is computed.each
        join_one: t is one on t.id = e
      } -> { select: t.nm, e; order_by: e }
    `).toEqualResult(model, eachMatched);
  });
  it('an array unnested only for the on', async () => {
    await expect(`
      run: on_each -> { where: t.nm is not null; group_by: t.nm }
    `).toEqualResult(model, [{nm: 'one'}]);
  });
  it('aggregates over a join whose on reads the elements', async () => {
    await expect(`
      run: on_each -> { aggregate: n is t.count(), c is arr.count() }
    `).toEqualResult(model, [{n: 1, c: 2}]);
  });
  it('a where: on the elements, selecting from the join', async () => {
    await expect(`
      run: on_id -> { where: arr.each = 2; select: t.nm }
    `).toEqualResult(model, [{nm: 'one'}]);
  });
  it.when(testDatabase.dialect.supportsNesting)(
    'a nest reading a join whose on reads the elements',
    async () => {
      await expect(`
        run: on_each -> {
          group_by: id
          nest: x is { group_by: t.nm, e is arr.each; order_by: e }
        }
      `).toMatchResult(model, {
        id: 1,
        x: eachMatched,
      });
    }
  );
});
