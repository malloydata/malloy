/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import '@malloydata/malloy/test/matchers';
import {wrapTestModel} from '@malloydata/malloy/test';
import {testDatabase} from '../test_database';

/*
 * An ungrouped aggregate runs through the group-set fan-out, which is plain
 * SQL on SQL Server even though the dialect has no nesting. The numbers are
 * the airports table's, the same every dialect returns.
 */
describe('SQL Server ungrouped aggregates', () => {
  const tm = wrapTestModel(
    testDatabase,
    `source: airports is db.table('malloytest.airports') extend {
      measure: airport_count is count()
    }
  `
  );

  afterAll(() => testDatabase.shutdown());

  test('all() in an aggregate is the total over every group', async () => {
    await expect(`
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
    await expect(`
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

  test('having: reads all()', async () => {
    await expect(`
      run: airports -> {
        group_by: state
        aggregate: airport_count
        having: count() / all(count()) > 0.04
        order_by: airport_count desc
      }
    `).toEqualResult(tm, [
      {state: 'TX', airport_count: 1845},
      {state: 'CA', airport_count: 984},
      {state: 'IL', airport_count: 890},
      {state: 'FL', airport_count: 856},
      {state: 'PA', airport_count: 804},
    ]);
  });
});
