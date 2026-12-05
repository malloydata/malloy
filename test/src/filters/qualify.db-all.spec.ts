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

  // exclude() keeps fac_type, so it differs from all()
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

  // `elevation` is also a column of the source
  it('reads a calculate: field, not a source column of its name', async () => {
    const expected = await rowsOf(`run: ${source} -> {
      group_by: state
      aggregate: c is count()
      calculate: elevation is rank()
      order_by: c desc, state
    } -> {
      where: elevation <= 3
      select: state, c, elevation
      order_by: c desc, state
    }`);
    expect(expected.length).toBe(3);
    await expect(`run: ${source} -> {
      group_by: state
      aggregate: c is count()
      calculate: elevation is rank()
      qualify: elevation <= 3
      order_by: c desc, state
    }`).toEqualResult(emptyModel, expected);
  });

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

// A having: reading all() or exclude() keeps the rows its condition holds for,
// and calculate: then sees only those rows. Each test compares the query with
// the same question asked as a pipeline: filter first, then calculate.
describe('having: reading all()', () => {
  const source = "db.table('malloytest.airports')";
  type Row = Record<string, unknown>;
  const rowsOf = async (query: string) =>
    (await runQuery(emptyModel.model, query)).data as Row[];

  it('keeps the rows its condition holds for', async () => {
    const expected = await rowsOf(`run: ${source} -> {
      group_by: state
      aggregate: c is count(), a is all(count())
    } -> {
      where: c / a > 0.03 and c < 1000
      select: state, c
      order_by: c desc
    }`);
    expect(expected.length).toBeGreaterThan(1);
    await expect(`run: ${source} -> {
      group_by: state
      aggregate: c is count()
      having: count() / all(count()) > 0.03 and count() < 1000
      order_by: c desc
    }`).toEqualResult(emptyModel, expected);
  });

  it('leaves calculate: reading only the rows it keeps', async () => {
    const expected = await rowsOf(`run: ${source} -> {
      group_by: state
      aggregate: c is count(), a is all(count())
    } -> {
      where: c / a > 0.03
      group_by: state, c
      calculate: r is rank(), p is lag(c)
      order_by: c, state
    }`);
    expect(expected.length).toBeGreaterThan(2);
    await expect(`run: ${source} -> {
      group_by: state
      aggregate: c is count()
      calculate: r is rank(), p is lag(count())
      having: count() / all(count()) > 0.03
      order_by: c, state
    }`).toEqualResult(emptyModel, expected);
  });

  it('comes before qualify:', async () => {
    const expected = await rowsOf(`run: ${source} -> {
      group_by: state
      aggregate: c is count(), a is all(count())
    } -> {
      where: c / a > 0.03
      group_by: state, c
      calculate: r is rank()
      order_by: c, state
    } -> {
      where: r > 1 and r <= 3
      select: state, c, r
      order_by: c, state
    }`);
    expect(expected.length).toBe(2);
    await expect(`run: ${source} -> {
      group_by: state
      aggregate: c is count()
      calculate: r is rank()
      having: count() / all(count()) > 0.03
      qualify: r > 1 and r <= 3
      order_by: c, state
    }`).toEqualResult(emptyModel, expected);
  });

  it('reads all() and exclude() of a name in the result', async () => {
    const stolports = "where: fac_type = 'STOLPORT'";
    const expected = await rowsOf(`run: ${source} -> {
      ${stolports}
      group_by: state
      aggregate: c is count(), a is all(count()), x is exclude(count(), state)
    } -> {
      where: c / a > 0.1 and c / x > 0.1
      select: state, c
      order_by: state
    }`);
    expect(expected.length).toBeGreaterThan(0);
    expect(expected.length).toBeLessThan(5);
    await expect(`run: ${source} -> {
      ${stolports}
      group_by: state
      aggregate: c is count()
      having: c / all(c) > 0.1
      qualify: c / exclude(c, state) > 0.1
      order_by: state
    }`).toEqualResult(emptyModel, expected);
  });

  // A nested select: shares its parent's group_set
  test.when(testDatabase.dialect.supportsNesting)(
    'drops whole rows of a result with a nested select:',
    async () => {
      const query = (having: string) => `run: ${source} -> {
        where: state = 'AK' or state = 'CA' or state = 'RI' or state = 'TX'
        group_by: state
        aggregate: c is count()
        ${having}
        nest: x is { select: code; order_by: code; limit: 2 }
        nest: y is { group_by: fac_type; limit: 1 }
        order_by: state
      }`;
      const all = await rowsOf(query(''));
      const expected = all.filter(r => (r['c'] as number) > 500);
      expect(expected.length).toBeGreaterThan(1);
      expect(expected.length).toBeLessThan(all.length);
      await expect(query('having: c > 500')).toEqualResult(
        emptyModel,
        expected
      );
    }
  );

  it('can drop the only row of a query without group_by:', async () => {
    const dropped = async (query: string) =>
      expect(await rowsOf(query)).toEqual([]);
    await dropped(`run: ${source} -> {
      aggregate: c is count()
      having: c < all(c)
    }`);
    await dropped(`run: ${source} -> {
      aggregate: c is count()
      qualify: c < 5
      nest: by_state is { group_by: state; limit: 2 }
    }`);
    // A having: which reads no output field filters the grouped rows too
    await dropped(`run: ${source} -> {
      aggregate: c is count()
      having: 1 = 0
    }`);
  });

  it('comes before a window written in qualify:', async () => {
    const expected = await rowsOf(`run: ${source} -> {
      group_by: state
      aggregate: c is count(), a is all(count())
    } -> {
      where: c / a < 0.03
      group_by: state, c
      calculate: r is rank()
      order_by: c desc
    } -> {
      where: r <= 3
      select: state, c
      order_by: c desc
    }`);
    expect(expected.length).toBe(3);
    await expect(`run: ${source} -> {
      group_by: state
      aggregate: c is count()
      having: count() / all(count()) < 0.03
      qualify: rank() <= 3
      order_by: c desc
    }`).toEqualResult(emptyModel, expected);
  });

  test.when(testDatabase.dialect.supportsNesting)(
    'in a result with a nest, comes before a window written in qualify:',
    async () => {
      const expected = await rowsOf(`run: ${source} -> {
        group_by: state
        aggregate: c is count()
      } -> {
        where: c < 400
        group_by: state, c
        calculate: r is rank()
        order_by: c desc
      } -> {
        where: r <= 3
        select: state
        order_by: state
      }`);
      expect(expected.length).toBe(3);
      await expect(`run: ${source} -> {
        group_by: state
        aggregate: c is count()
        having: count() < 400
        qualify: rank() <= 3
        nest: n is { group_by: fac_type; limit: 1 }
        order_by: c desc
      } -> {
        select: state
        order_by: state
      }`).toMatchRows(emptyModel, expected);
    }
  );

  test.when(testDatabase.dialect.supportsNesting)(
    'and qualify: both drop rows of a result with a nest',
    async () => {
      const kept = await rowsOf(`run: ${source} -> {
        group_by: fac_type
        aggregate: c is count(), a is all(count())
      } -> {
        where: c > 50 and c / a > 0.01
        select: fac_type
        order_by: fac_type
      }`);
      const all = await rowsOf(`run: ${source} -> {
        group_by: fac_type
        order_by: fac_type
      }`);
      expect(kept.length).toBeGreaterThan(0);
      expect(kept.length).toBeLessThan(all.length - 1);
      await expect(`run: ${source} -> {
        group_by: fac_type
        having: count() > 50
        qualify: count() / all(count()) > 0.01
        nest: n is { group_by: state; limit: 1 }
        order_by: fac_type
      }`).toMatchRows(emptyModel, kept);
    }
  );

  test.when(testDatabase.dialect.supportsNesting)(
    'in a nest, leaves calculate: reading only the rows it keeps',
    async () => {
      const rows = await rowsOf(`run: ${source} -> {
        where: fac_type = 'SEAPLANE BASE' or fac_type = 'STOLPORT'
        group_by: fac_type, state
        aggregate: c is count(), a is all(count(), fac_type)
      } -> {
        where: c / a > 0.05
        group_by: fac_type, state, c
        calculate: r is rank() { partition_by: fac_type }
        order_by: fac_type, c, state
      }`);
      const nested = (fac_type: string) =>
        rows
          .filter(r => r['fac_type'] === fac_type)
          .map(({fac_type: _, ...rest}) => rest);
      expect(nested('SEAPLANE BASE').length).toBeGreaterThan(1);
      await expect(`run: ${source} -> {
        where: fac_type = 'SEAPLANE BASE' or fac_type = 'STOLPORT'
        group_by: fac_type
        nest: n is {
          group_by: state
          aggregate: c is count()
          calculate: r is rank()
          having: count() / exclude(count(), state) > 0.05
          order_by: c, state
        }
        order_by: fac_type
      }`).toEqualResult(emptyModel, [
        {fac_type: 'SEAPLANE BASE', n: nested('SEAPLANE BASE')},
        {fac_type: 'STOLPORT', n: nested('STOLPORT')},
      ]);
    }
  );
});

// Names in a grouped query's having:, and all() of an output field
describe('names in the result', () => {
  const source = "db.table('malloytest.airports')";
  type Row = Record<string, unknown>;
  const rowsOf = async (query: string) =>
    (await runQuery(emptyModel.model, query)).data as Row[];

  // `county` is also a column of the source, which is never 'CA'
  it('reads an output field first, then a grouped source field', async () => {
    await expect(`run: ${source} -> {
      group_by: county is state
      having: county = 'CA'
    }`).toEqualResult(emptyModel, [{county: 'CA'}]);
    // A source field the query groups by reads its output field
    await expect(`run: ${source} -> {
      group_by: s is state
      having: state = 'CA'
    }`).toEqualResult(emptyModel, [{s: 'CA'}]);
  });

  it('all() of an output field in calculate: reads the grand total', async () => {
    const rows = await rowsOf(`run: ${source} -> {
      where: state = 'AK' or state = 'CA' or state = 'RI' or state = 'TX'
      group_by: state
      aggregate: c is count()
      calculate: p is lag(c) / all(c)
      order_by: state
    }`);
    const counts = rows.map(r => r['c'] as number);
    const total = counts.reduce((a, b) => a + b, 0);
    expect(rows[0]['p']).toBeNull();
    for (let i = 1; i < rows.length; i++) {
      // Snowflake rounds a quotient to six places
      expect(rows[i]['p']).toBeCloseTo(counts[i - 1] / total, 5);
    }
  });
});

describe('qualify: in a select:', () => {
  const source = "db.table('malloytest.airports')";
  type Row = Record<string, unknown>;
  const rowsOf = async (query: string) =>
    (await runQuery(emptyModel.model, query)).data as Row[];

  test.when(testDatabase.dialect.supportsArraysInData)(
    'keeps the order of an array',
    async () => {
      const query = (filter: string) => `run: db.sql("SELECT 0 as z") -> {
        extend: { dimension: a is [5, 3, 9, 1, 7] }
        select: v is a.each
        ${filter}
        limit: 2
      }`;
      const expected = await rowsOf(query('where: a.each > 2'));
      expect(expected.length).toBe(2);
      await expect(query('qualify: v > 2')).toEqualResult(emptyModel, expected);
    }
  );

  it('keeps the highest airport in each state', async () => {
    const select = `
      where: state = 'CA' or state = 'NV' or state = 'OR'
      select: state, code, elevation
      calculate: m is max_window(elevation) { partition_by: state }`;
    const expected = await rowsOf(`run: ${source} -> {
      ${select}
    } -> {
      where: elevation = m
      select: state, code, elevation, m
      order_by: state, code
    }`);
    expect(expected.length).toBeGreaterThanOrEqual(3);
    await expect(`run: ${source} -> {
      ${select}
      qualify: elevation = m
      order_by: state, code
    }`).toEqualResult(emptyModel, expected);
  });

  it('can read no window function', async () => {
    const expected = await rowsOf(`run: ${source} -> {
      where: state = 'NV'
      select: code, elevation
    } -> {
      where: elevation > 5000
      select: code, elevation
      order_by: code
    }`);
    expect(expected.length).toBeGreaterThan(1);
    await expect(`run: ${source} -> {
      where: state = 'NV'
      select: code, elevation
      qualify: elevation > 5000
      order_by: code
    }`).toEqualResult(emptyModel, expected);
  });
});
