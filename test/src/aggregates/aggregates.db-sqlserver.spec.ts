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

  describe('aggregation', () => {
    test('counts without a group', async () => {
      await expect(`
        run: db.table('malloytest.state_facts') -> {
          aggregate: state_count is count()
        }
      `).toMatchResult(tm, {state_count: 51});
    });

    // AVG answers in its operand's type, so these would truncate to integers
    test('averages an integer column', async () => {
      await expect(`
        run: db.table('malloytest.airports') -> {
          aggregate:
            a is round(elevation.avg(), 4)
            b is round(avg(elevation), 4)
        }
      `).toMatchResult(tm, {a: 1143.2904, b: 1143.2904});
    });

    test('averages an integer column across a join', async () => {
      await expect(`
        run: db.table('malloytest.state_facts') extend {
          join_many: a is db.table('malloytest.airports') on a.state = state
        } -> {
          where: state = 'CA' | 'NY' | 'IL'
          aggregate:
            one_side is round(airport_count.avg(), 4)
            many_side is round(a.elevation.avg(), 4)
        }
      `).toMatchResult(tm, {one_side: 816.6667, many_side: 856.0922});
    });
  });

  describe('joins', () => {
    test('sums each side of a fan-out once', async () => {
      await expect(`
        source: facts is db.table('malloytest.state_facts')
        run: facts extend { join_cross: other is facts on other.state = 'CA' | 'NY' } -> {
          aggregate:
            row_count is count(concat(state, other.state))
            left_sum is airport_count.sum()
            right_sum is other.airport_count.sum()
        }
      `).toMatchResult(tm, {row_count: 102, left_sum: 19701, right_sum: 1560});
    });

    test('joins and aggregates symmetrically', async () => {
      await expect(`
        source: carriers is db.table('malloytest.carriers') extend {
          primary_key: code
        }
        source: flights is db.table('malloytest.flights') extend {
          join_one: carriers with carrier
        }
        run: flights -> {
          group_by: carriers.nickname
          aggregate: flight_count is count(), carrier_count is carriers.count()
          order_by: flight_count desc
        }
      `).toMatchResult(tm, {nickname: 'Southwest', carrier_count: 1});
    });
  });

  // An ungrouped aggregate runs through the group-set fan-out, which is plain
  // SQL here even though the dialect has no nesting.
  describe('ungrouped aggregates', () => {
    const airports = `
      source: airports is db.table('malloytest.airports') extend {
        measure: airport_count is count()
      }
    `;

    test('all() in an aggregate is the total over every group', async () => {
      await expect(`${airports}
        run: airports -> {
          group_by: state
          aggregate:
            airport_count
            share is round(airport_count / all(airport_count), 4)
          order_by: airport_count desc
          limit: 3
        }
      `).toEqualResult(tm, [
        {state: 'TX', airport_count: 1845, share: 0.0932},
        {state: 'CA', airport_count: 984, share: 0.0497},
        {state: 'IL', airport_count: 890, share: 0.045},
      ]);
    });

    test('exclude() and all() with a field read every group', async () => {
      await expect(`${airports}
        run: airports -> {
          group_by: state, fac_type
          aggregate:
            airport_count
            of_state is exclude(airport_count, fac_type)
            of_type is all(airport_count, fac_type)
          having: state = 'AK'
          order_by: fac_type
        }
      `).toEqualResult(tm, [
        {
          state: 'AK',
          fac_type: 'AIRPORT',
          airport_count: 474,
          of_state: 608,
          of_type: 13925,
        },
        {
          state: 'AK',
          fac_type: 'HELIPORT',
          airport_count: 30,
          of_state: 608,
          of_type: 5135,
        },
        {
          state: 'AK',
          fac_type: 'SEAPLANE BASE',
          airport_count: 104,
          of_state: 608,
          of_type: 473,
        },
      ]);
    });
  });
});
