/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {testDatabase} from '../test_database';
import '@malloydata/malloy/test/matchers';
import {wrapTestModel} from '@malloydata/malloy/test';

describe('turducken', () => {
  test('malloy source code is wrapped in parens', async () => {
    const sql = 'SELECT 1 as one';
    const q = testDatabase.runtime.loadQuery(`
      source: hasone is db.sql("${sql}");
      run: db.sql("""SELECT one as num FROM %{hasone->{select:*}}""")
    `);
    const qsql = await q.getSQL();
    expect(qsql).toContain(`FROM (${sql}) as base`);
  });
  test('malloy source code not double-wrapped in parens', async () => {
    const sql = 'SELECT 1 as one';
    const q = testDatabase.runtime.loadQuery(`
      source: hasone is db.sql("${sql}");
      run: db.sql("""SELECT one as num FROM (%{hasone->{select:*}})""")
    `);
    const qsql = await q.getSQL();
    expect(qsql).toContain(`FROM (${sql}) as base`);
  });
});

describe('source interpolation', () => {
  test('sql source in interpolation', async () => {
    const q = testDatabase.runtime.loadQuery(`
      source: sql_src is db.sql("SELECT 1 as one")
      run: db.sql("""SELECT one FROM %{ sql_src }""") -> { select: * }
    `);
    const result = await q.run();
    expect(result.data.value[0]['one']).toBe(1);
  });

  test('query source in interpolation', async () => {
    const q = testDatabase.runtime.loadQuery(`
      source: query_src is db.sql("SELECT 1 as one") -> { select: * }
      run: db.sql("""SELECT one FROM %{ query_src }""") -> { select: * }
    `);
    const result = await q.run();
    expect(result.data.value[0]['one']).toBe(1);
  });
});

// A dialect with a final stage indents the whole query, so this holds only
// for one without, such as DuckDB.
test('sql source keeps a newline in a string inside a parenthesized join', async () => {
  const model = wrapTestModel(
    testDatabase,
    `
    source: c is db.sql("""SELECT 1 AS k""")
    source: one is db.sql("""SELECT 1 AS k, 'a\nb' AS s""") extend {
      where: k = 1
      join_one: c on c.k = k
    }`
  );
  await expect(`
    run: c extend { join_one: one on one.k = k } -> {
      select: n is length(one.s), ck is one.c.k
    }`).toEqualResult(model, [{n: 3, ck: 1}]);
});

afterAll(() => testDatabase.shutdown());
