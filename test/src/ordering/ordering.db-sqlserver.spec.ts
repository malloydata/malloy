/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import '@malloydata/malloy/test/matchers';
import {wrapTestModel} from '@malloydata/malloy/test';
import {testDatabase} from '../test_database';

/*
 * The dialect is built up here in the order a query grows: a literal, a
 * table, a filter, an ordering, a grouping, a join. Each block is what the
 * next one stands on, and what the cross-dialect suite in ../all assumes.
 */
describe('SQL Server', () => {
  // A test runtime enables experimental dialects; no compiler flag is needed
  const tm = wrapTestModel(testDatabase, '');

  afterAll(() => testDatabase.shutdown());

  describe('a table', () => {
    test('a limit of zero is no limit', async () => {
      // FETCH NEXT 0 ROWS is a parse error; the compiler writes no limit at all
      await expect(`
        run: db.table('malloytest.state_facts') -> {
          select: state
          limit: 0
        } -> { aggregate: n is count() }
      `).toEqualResult(tm, [{n: 51}]);
    });

    test('orders and limits', async () => {
      await expect(`
        run: db.table('malloytest.state_facts') -> {
          select: state
          order_by: state desc
          limit: 2
        }
      `).toEqualResult(tm, [{state: 'WY'}, {state: 'WV'}]);
    });

    test('limits a stage that feeds another', async () => {
      await expect(`
        run: db.table('malloytest.state_facts') -> {
          select: state
          order_by: state desc
          limit: 3
        } -> {
          select: state
          order_by: state asc
        }
      `).toEqualResult(tm, [{state: 'WI'}, {state: 'WV'}, {state: 'WY'}]);
    });
  });

  describe('aggregation', () => {
    test('orders and limits a grouped result', async () => {
      await expect(`
        run: db.table('malloytest.state_facts') -> {
          group_by: popular_name
          aggregate: state_count is count()
          order_by: state_count desc, popular_name
          limit: 2
        }
      `).toEqualResult(tm, [
        {popular_name: 'Isabella', state_count: 24},
        {popular_name: 'Sophia', state_count: 11},
      ]);
    });

    test('orders a query used as a source', async () => {
      await expect(`
        source: by_name is db.table('malloytest.state_facts') -> {
          group_by: popular_name
          aggregate: state_count is count()
          order_by: state_count desc
        }
        run: by_name -> {
          select: popular_name
          where: state_count > 10
          order_by: popular_name
        }
      `).toEqualResult(tm, [
        {popular_name: 'Isabella'},
        {popular_name: 'Sophia'},
      ]);
    });

    test('orders the last stage of a pipeline', async () => {
      await expect(`
        run: db.table('malloytest.state_facts') -> {
          group_by: popular_name
          aggregate: state_count is count()
        } -> {
          select: popular_name, state_count
          order_by: state_count asc, popular_name desc
          limit: 2
        }
      `).toEqualResult(tm, [
        {popular_name: 'Madison', state_count: 3},
        {popular_name: 'Ava', state_count: 3},
      ]);
    });
  });

  // SQL Server sorts NULL first in ascending order, and has no NULLS LAST
  describe('NULL sorts last', () => {
    const letters = `db.sql("""
      SELECT 'b' as l, 2 as n
      UNION ALL SELECT NULL, 1
      UNION ALL SELECT 'a', NULL
    """)`;

    test('a limit does not keep the NULL', async () => {
      await expect(`
        run: ${letters} -> { select: l; order_by: l; limit: 2 }
      `).toEqualResult(tm, [{l: 'a'}, {l: 'b'}]);
    });

    test('in a grouped stage, by a dimension or a measure', async () => {
      await expect(`
        run: ${letters} -> { group_by: up is upper(l); order_by: up }
      `).toEqualResult(tm, [{up: 'A'}, {up: 'B'}, {up: null}]);
      await expect(`
        run: ${letters} -> { group_by: l; aggregate: t is n.max(); order_by: t }
      `).toEqualResult(tm, [
        {l: null, t: 1},
        {l: 'b', t: 2},
        {l: 'a', t: null},
      ]);
    });

    test('with an ungrouped aggregate', async () => {
      await expect(`
        run: ${letters} -> {
          group_by: l
          aggregate: t is n.max(), all_t is all(n.max())
          order_by: l
        }
      `).toEqualResult(tm, [
        {l: 'a', t: null, all_t: 2},
        {l: 'b', t: 2, all_t: 2},
        {l: null, t: 1, all_t: 2},
      ]);
      await expect(`
        run: ${letters} -> {
          group_by: l
          aggregate: t is n.max(), all_t is all(n.max())
          order_by: t
        }
      `).toEqualResult(tm, [
        {l: null, t: 1, all_t: 2},
        {l: 'b', t: 2, all_t: 2},
        {l: 'a', t: null, all_t: 2},
      ]);
      await expect(`
        run: ${letters} -> {
          group_by: l
          aggregate: all_t is all(n.max())
          order_by: l
          limit: 2
        }
      `).toEqualResult(tm, [
        {l: 'a', all_t: 2},
        {l: 'b', all_t: 2},
      ]);
    });

    test('by a count', async () => {
      await expect(`
        run: db.sql("""
          SELECT 'a' as l UNION ALL SELECT 'b' UNION ALL SELECT 'b'
        """) -> {
          group_by: l
          aggregate: c is nullif(count(), 1)
          order_by: c
        }
      `).toEqualResult(tm, [
        {l: 'b', c: 2},
        {l: 'a', c: null},
      ]);
    });

    test('by the same column twice', async () => {
      await expect(`
        run: ${letters} -> { select: a is l, b is l; order_by: a, b }
      `).toEqualResult(tm, [
        {a: 'a', b: 'a'},
        {a: 'b', b: 'b'},
        {a: null, b: null},
      ]);
      // the term for l contains the expression of z
      await expect(`
        run: ${letters} -> {
          select: z is pick 1 when l is null else 0, l
          order_by: z, l
        }
      `).toEqualResult(tm, [
        {z: 0, l: 'a'},
        {z: 0, l: 'b'},
        {z: 1, l: null},
      ]);
    });

    test('next to a constant', async () => {
      await expect(`
        run: ${letters} -> { group_by: k is 'x', l; order_by: k, l }
      `).toEqualResult(tm, [
        {k: 'x', l: 'a'},
        {k: 'x', l: 'b'},
        {k: 'x', l: null},
      ]);
      await expect(`
        run: ${letters} extend { dimension: k is 'x', j is k } -> {
          select: j, l
          order_by: j, l
        }
      `).toEqualResult(tm, [
        {j: 'x', l: 'a'},
        {j: 'x', l: 'b'},
        {j: 'x', l: null},
      ]);
    });

    test('in a window which follows the order of the query', async () => {
      await expect(`
        run: ${letters} -> {
          group_by: l
          calculate: r is row_number()
          order_by: l
        }
      `).toEqualResult(tm, [
        {l: 'a', r: 1},
        {l: 'b', r: 2},
        {l: null, r: 3},
      ]);
    });
  });
});
