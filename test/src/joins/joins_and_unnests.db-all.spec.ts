/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

// Databricks skips this file: it requires every LATERAL VIEW to follow all
// regular joins. See malloydata/malloy#3364.

import {testDatabase} from '../test_database';
import '@malloydata/malloy/test/matchers';
import {wrapTestModel, runQuery} from '@malloydata/malloy/test';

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

describe('an unnested array beside a right join', () => {
  const q = (name: string) => testDatabase.dialect.sqlQuoteIdentifier(name);
  const model = wrapTestModel(
    testDatabase,
    `
    ##! experimental.join_types
    source: left_row is db.sql("""SELECT 1 AS ${q('id')} """)
    source: right_row is db.sql("""SELECT 2 AS ${q('id')} """) -> {
      select: id, vals is [5, 6]
    }
    `
  );
  // The right join matches nothing, so its one row has no base row.
  const unmatched = [{tid: 2, e: null}];
  const fromRight = [
    {tid: 2, e: 5},
    {tid: 2, e: 6},
  ];
  it('a column array of the base row', async () => {
    await expect(`
      run: left_row -> { select: id, arr is [1, 2] } extend {
        join_one: t is right_row right on t.id = id
      } -> { select: tid is t.id, e is arr.each; order_by: tid, e }
    `).toEqualResult(model, unmatched);
  });
  it('a computed array of the base row', async () => {
    await expect(`
      run: left_row extend {
        dimension: arr is [1, 2]
        join_one: t is right_row right on t.id = id
      } -> { select: tid is t.id, e is arr.each; order_by: tid, e }
    `).toEqualResult(model, unmatched);
  });
  it('an array of the right join', async () => {
    await expect(`
      run: left_row extend {
        join_one: t is right_row right on t.id = id
      } -> { select: tid is t.id, e is t.vals.each; order_by: tid, e }
    `).toEqualResult(model, fromRight);
  });
  it('an array a dimension reads from the right join', async () => {
    await expect(`
      run: left_row extend {
        join_one: t is right_row right on t.id = id
        dimension: from_t is t.vals
      } -> { select: tid is t.id, e is from_t.each; order_by: tid, e }
    `).toEqualResult(model, fromRight);
  });
});

describe('a join reading beneath itself, beside an unnested array', () => {
  const q = (name: string) => testDatabase.dialect.sqlQuoteIdentifier(name);
  const model = wrapTestModel(
    testDatabase,
    `
    ##! experimental.join_types
    source: lk is db.sql("""
      SELECT 1 AS ${q('id')}, 'L1' AS ${q('nm')}
      UNION ALL SELECT 2, 'L2' UNION ALL SELECT 11, 'L11'
      UNION ALL SELECT 12, 'L12' UNION ALL SELECT 99, 'L99'
    """)
    source: rows3 is db.sql("""
      SELECT 1 AS ${q('id')}, 11 AS ${q('fk')}
      UNION ALL SELECT 2, 12 UNION ALL SELECT 3, 13
    """)
    source: base is rows3 -> { select: id, fk, arr is [id, fk] }
    source: with_rec is lk -> { select: id, nm, rec is {k is id} }
    source: filtered is lk extend {
      join_one: c is lk on c.id = id
      where: c.nm != 'L99'
    }
    source: filtered_flat is lk extend { where: nm != 'L99' }
    `
  );
  // Each question is checked against the same question asked of a join
  // which reads nothing beneath itself.
  async function sameAs(src: string, oracle: string) {
    const {data} = await runQuery(model.model, oracle);
    await expect(src).toEqualResult(model, data);
  }
  it('its own record, and an array', async () => {
    await sameAs(
      `run: base extend { join_one: t is with_rec on t.rec.k = arr.each }
        -> { select: tn is t.nm, e is arr.each, id; order_by: id, e }`,
      `run: base extend { join_one: t is lk on t.id = arr.each }
        -> { select: tn is t.nm, e is arr.each, id; order_by: id, e }`
    );
  });
  it('its own record, and an array through a dimension', async () => {
    await sameAs(
      `run: base extend {
        dimension: e is arr.each
        join_one: t is with_rec on t.rec.k = e
      } -> { select: tn is t.nm, e, id; order_by: id, e }`,
      `run: base extend { join_one: t is lk on t.id = arr.each }
        -> { select: tn is t.nm, e is arr.each, id; order_by: id, e }`
    );
  });
  it.when(testDatabase.dialect.supportsComplexFilteredSources)(
    'a filtered source reading its own join, and an array',
    async () => {
      await sameAs(
        `run: base extend { join_one: t is filtered on t.id = arr.each }
          -> { select: tn is t.nm, e is arr.each, id; order_by: id, e }`,
        `run: base extend { join_one: t is filtered_flat on t.id = arr.each }
          -> { select: tn is t.nm, e is arr.each, id; order_by: id, e }`
      );
    }
  );
  it('a right join reading its own record, beside a computed array', async () => {
    await sameAs(
      `run: rows3 extend {
        dimension: computed is [100, 200]
        join_one: r is with_rec right on r.rec.k = id
      } -> { select: rn is r.nm, e is computed.each; order_by: rn, e }`,
      `run: rows3 extend {
        dimension: computed is [100, 200]
        join_one: r is lk right on r.id = id
      } -> { select: rn is r.nm, e is computed.each; order_by: rn, e }`
    );
  });
  it.when(testDatabase.dialect.supportsFullJoin)(
    'a full join reading its own record, beside a computed array',
    async () => {
      await sameAs(
        `run: rows3 extend {
          dimension: computed is [100, 200]
          join_one: r is with_rec full on r.rec.k = id
        } -> { select: id, rn is r.nm, e is computed.each; order_by: id, rn, e }`,
        `run: rows3 extend {
          dimension: computed is [100, 200]
          join_one: r is lk full on r.id = id
        } -> { select: id, rn is r.nm, e is computed.each; order_by: id, rn, e }`
      );
    }
  );
});
