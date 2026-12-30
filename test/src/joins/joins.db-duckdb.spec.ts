/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {testDatabase} from '../test_database';
import '@malloydata/malloy/test/matchers';
import {wrapTestModel} from '@malloydata/malloy/test';

afterAll(() => testDatabase.shutdown());

// Only on DuckDB: BigQuery has no newline in a quoted string, and a dialect
// with a final stage indents the whole query.
test('a string literal holding a newline, in a parenthesized join', async () => {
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
