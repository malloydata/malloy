/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {testDatabase} from '../test_database';
import '@malloydata/malloy/test/matchers';
import {wrapTestModel, runQuery} from '@malloydata/malloy/test';
import '../util/db-jest-matchers';

afterAll(() => testDatabase.shutdown());

/*
 * all() and exclude() read their level of a query that computes several
 * grouping levels at once, through a window over every level in the
 * partition. A built-in aggregate is blanked on the other levels; an aggregate
 * written as a function (string_agg_distinct here) must be too, or the window
 * reads the other levels' values. A NULL group key shares its partition with
 * the grand total, so it showed the grand total.
 *
 * string_agg_distinct's order isn't defined, so values are compared as sets.
 */
const model = wrapTestModel(
  testDatabase,
  `
  source: t is db.sql("""
    SELECT * FROM (VALUES ('A','x'), ('A','y'), ('B','z'), (NULL,'w')) AS v(platform, campaign)
  """)
`
);

type Row = Record<string, unknown>;

async function rowsOf(query: string): Promise<Row[]> {
  const result = await runQuery(model.model, query);
  return result.data as Row[];
}

function asSet(value: unknown): string {
  return String(value).split(',').sort().join(',');
}

describe('all() and exclude() over an aggregate function', () => {
  test('all() is the whole-table value on every row', async () => {
    const rows = await rowsOf(`run: t -> {
      group_by: platform
      aggregate:
        c is all(string_agg_distinct(campaign, ','))
        n is all(count())
      order_by: platform
    }`);

    expect(rows.map(r => [r['platform'], asSet(r['c']), r['n']])).toEqual([
      ['A', 'w,x,y,z', 4],
      ['B', 'w,x,y,z', 4],
      [null, 'w,x,y,z', 4],
    ]);
  });

  test('exclude() is the value of the remaining grouping, NULL key included', async () => {
    const rows = await rowsOf(`run: t -> {
      group_by: platform, campaign
      aggregate: c is exclude(string_agg_distinct(campaign, ','), campaign)
      order_by: platform, campaign
    }`);

    expect(
      rows.map(r => [r['platform'], r['campaign'], asSet(r['c'])])
    ).toEqual([
      ['A', 'x', 'x,y'],
      ['A', 'y', 'x,y'],
      ['B', 'z', 'z'],
      [null, 'w', 'w'],
    ]);
  });
});
