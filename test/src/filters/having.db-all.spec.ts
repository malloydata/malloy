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

// A having: keeps or drops result rows after grouping, reading output fields
// and aggregates, all() and exclude() included. Each test compares the query
// with the same condition applied in a second stage.
describe('having:', () => {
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
      having: count() / all(count()) < 0.01, c < 185
      order_by: c desc, state
      limit: 3
    }`).toEqualResult(emptyModel, expected);
  });

  it('reads exclude()', async () => {
    const expected = await rowsOf(`run: ${source} -> {
      where: state = 'CA' or state = 'TX' or state = 'RI'
      group_by: fac_type, state
      aggregate: c is count(), x is exclude(count(), state)
    } -> {
      where: c / x > 0.4
      select: fac_type, state, c
      order_by: fac_type, state
    }`);
    expect(expected.length).toBeGreaterThan(1);
    await expect(`run: ${source} -> {
      where: state = 'CA' or state = 'TX' or state = 'RI'
      group_by: fac_type, state
      aggregate: c is count()
      having: count() / exclude(count(), state) > 0.4
      order_by: fac_type, state
    }`).toEqualResult(emptyModel, expected);
  });

  test.when(testDatabase.dialect.supportsNesting)(
    'reads all() in a nest, with limit: counting only the rows it keeps',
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
        nest: by_state is {
          group_by: state
          aggregate: c is count()
          having: count() / all(count()) > 0.05
          order_by: c, state
          limit: 2
        }
        order_by: fac_type
      }`).toEqualResult(emptyModel, [
        {fac_type: 'SEAPLANE BASE', by_state: nested('SEAPLANE BASE')},
        {fac_type: 'STOLPORT', by_state: nested('STOLPORT')},
      ]);
    }
  );

  test.when(testDatabase.dialect.supportsNesting)(
    'reads all() in a result with a nest',
    async () => {
      const expected = await rowsOf(`run: ${source} -> {
        group_by: state
        aggregate: c is count(), a is all(count())
      } -> {
        where: c / a > 0.05
        select: state
      }`);
      expect(expected).toEqual([{state: 'TX'}]);
      await expect(`run: ${source} -> {
        group_by: state
        aggregate: c is count()
        having: count() / all(count()) > 0.05
        nest: n is { aggregate: d is count() }
      } -> {
        select: state
      }`).toEqualResult(emptyModel, expected);
    }
  );

  it('with no output field and no aggregate, drops the whole result', async () => {
    await expect(`run: ${source} -> {
      aggregate: c is count()
      having: 1 = 0
    }`).toEqualResult(emptyModel, []);
  });

  it('reads an output field defined below it', async () => {
    await expect(`run: ${source} -> {
      having: s = 'RI'
      group_by: s is state
      aggregate: c is count()
    }`).toMatchResult(emptyModel, {s: 'RI'});
  });

  it("reads the source inside an aggregate's where:", async () => {
    const expected = await rowsOf(`run: ${source} -> {
      where: state = 'RI'
      group_by: fac_type
    } -> {
      select: fac_type
      order_by: fac_type
    }`);
    await expect(`run: ${source} -> {
      group_by: state is fac_type
      having: count() { where: state = 'RI' } > 0
    } -> {
      select: fac_type is state
      order_by: fac_type
    }`).toEqualResult(emptyModel, expected);
  });
});
