/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {testDatabase} from '../test_database';
import '@malloydata/malloy/test/matchers';
import {runQuery, wrapTestModel} from '@malloydata/malloy/test';
import '../util/db-jest-matchers';

afterAll(() => testDatabase.shutdown());

const emptyModel = wrapTestModel(testDatabase, '');

// A qualify: keeps or drops result rows after window functions, all() and
// exclude() included, have read every row. Each test compares the query with
// the same condition applied after the fact.
describe('qualify:', () => {
  const source = "db.table('malloytest.airports')";
  type Row = Record<string, unknown>;
  const rowsOf = async (query: string) =>
    (await runQuery(emptyModel.model, query)).data as Row[];

  it('reads all(), and comes before limit:', async () => {
    const expected = await rowsOf(`run: ${source} -> {
      group_by: state
      aggregate: c is count(), a is all(count())
    } -> {
      where: c / a < 0.01 and c < 185
      select: state, c
      order_by: c desc, state
      limit: 3
    }`);
    expect(expected.length).toBe(3);
    await expect(`run: ${source} -> {
      group_by: state
      aggregate: c is count()
      qualify: count() / all(count()) < 0.01, c < 185
      order_by: c desc, state
      limit: 3
    }`).toEqualResult(emptyModel, expected);
  });

  it('reads exclude()', async () => {
    const expected = await rowsOf(`run: ${source} -> {
      group_by: fac_type, state
      aggregate: c is count(), x is exclude(count(), state)
    } -> {
      where: c / x > 0.1
      select: fac_type, state, c
      order_by: fac_type, state
    }`);
    expect(expected.length).toBeGreaterThan(1);
    await expect(`run: ${source} -> {
      group_by: fac_type, state
      aggregate: c is count()
      qualify: count() / exclude(count(), state) > 0.1
      order_by: fac_type, state
    }`).toEqualResult(emptyModel, expected);
  });

  test.when(testDatabase.dialect.supportsNesting)(
    'in a nest, with limit: counting only the rows it keeps',
    async () => {
      const rows = await rowsOf(`run: ${source} -> {
        where: fac_type = 'SEAPLANE BASE' or fac_type = 'STOLPORT'
        group_by: fac_type, state
        aggregate: c is count(), a is all(count(), fac_type)
      } -> {
        where: c / a > 0.05
        select: fac_type, state, c
        order_by: fac_type, c, state
      }`);
      const nested = (fac_type: string) =>
        rows
          .filter(r => r['fac_type'] === fac_type)
          .slice(0, 2)
          .map(({fac_type: _, ...rest}) => rest);
      await expect(`run: ${source} -> {
        where: fac_type = 'SEAPLANE BASE' or fac_type = 'STOLPORT'
        group_by: fac_type
        nest: n is {
          group_by: state
          aggregate: c is count()
          qualify: count() / exclude(count(), state) > 0.05
          order_by: c, state
          limit: 2
        }
        order_by: fac_type
      }`).toEqualResult(emptyModel, [
        {fac_type: 'SEAPLANE BASE', n: nested('SEAPLANE BASE')},
        {fac_type: 'STOLPORT', n: nested('STOLPORT')},
      ]);
    }
  );

  test.when(testDatabase.dialect.supportsNesting)(
    'on a query with a nest',
    async () => {
      const kept = await rowsOf(`run: ${source} -> {
        group_by: fac_type
        aggregate: c is count(), a is all(count())
      } -> {
        where: c / a > 0.01
        select: fac_type
        order_by: fac_type
      }`);
      expect(kept.length).toBeGreaterThan(1);
      await expect(`run: ${source} -> {
        group_by: fac_type
        qualify: count() / all(count()) > 0.01
        nest: n is { aggregate: c is count() }
        order_by: fac_type
      }`).toMatchRows(emptyModel, kept);
    }
  );

  it('leaves calculate: reading every row', async () => {
    const expected = await rowsOf(`run: ${source} -> {
      group_by: state
      aggregate: c is count()
      calculate: r is rank()
      order_by: c desc, state
    } -> {
      where: c < 185
      select: state, c, r
      order_by: c desc, state
    }`);
    expect(expected[0]['r']).toBeGreaterThan(1);
    await expect(`run: ${source} -> {
      group_by: state
      aggregate: c is count()
      calculate: r is rank()
      qualify: c < 185
      order_by: c desc, state
    }`).toEqualResult(emptyModel, expected);
  });

  test.when(testDatabase.dialect.supportsNesting)(
    'keeps the top rows of each nest',
    async () => {
      const query = (qualify: string) => `run: ${source} -> {
        where: fac_type = 'SEAPLANE BASE' or fac_type = 'STOLPORT'
        group_by: fac_type
        nest: n is {
          group_by: state
          aggregate: c is count()
          calculate: r is rank()
          ${qualify}
          order_by: c desc, state
        }
        order_by: fac_type
      }`;
      const expected = (await rowsOf(query(''))).map(row => ({
        ...row,
        n: (row['n'] as Row[]).filter(r => (r['r'] as number) <= 2),
      }));
      await expect(query('qualify: r <= 2')).toEqualResult(
        emptyModel,
        expected
      );
    }
  );
});
