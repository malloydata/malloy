/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {testDatabase} from '../test_database';
import '@malloydata/malloy/test/matchers';
import {wrapTestModel} from '@malloydata/malloy/test';

afterAll(() => testDatabase.shutdown());

const model = wrapTestModel(
  testDatabase,
  `
  source: zero is db.sql("""SELECT 1 AS k UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 """)
  source: c is db.sql("""SELECT 1 AS k, 'c1' AS nm UNION ALL SELECT 2, 'c2' """)
  source: a_rows is db.sql("""SELECT 1 AS k, 1 AS ck UNION ALL SELECT 2, 2 UNION ALL SELECT 3, 9 """)
  `
);

// MySQL plans a join tree whose ON rejects NULLs from a table inside it as a
// cross join of the tables inside, so a filtered join's filter is written as
// COALESCE(filter, FALSE), which means the same in an ON.
test("a join tree's filter is written so the joins inside keep their conditions", async () => {
  const query = `
    source: a is a_rows extend {
      join_one: c on c.k = ck
      where: c.k > 0
    }
    run: zero extend { join_one: a on a.k = k } -> {
      select: zk is k, ak is a.k
      order_by: zk
    }`;
  const sql = await model.model.loadQuery(query).getSQL();
  expect(sql).toMatch(/AND COALESCE\(\(c_0\.`k`\s*>\s*0\)\s*,\s*FALSE\)/);
  await expect(query).toEqualResult(model, [
    {zk: 1, ak: 1},
    {zk: 2, ak: 2},
    {zk: 3, ak: null},
    {zk: 4, ak: null},
  ]);
});

// MySQL can't join a source on a join or array below it, but an on which
// reads an array whole, as a value, reads no element of it and needs no
// join tree, even where the query unnests the same array.
test('an on which reads an array whole is not an on which reads below', async () => {
  await expect(`
    ##! experimental.sql_functions
    source: a is a_rows extend { dimension: arr is [k, k + 1] }
    run: zero extend {
      where: k < 4
      join_one: a on sql_number("JSON_LENGTH(\${a.arr}) - 2 + \${a.k}") = k
    } -> {
      select: zk is k, ak is a.k, e is a.arr.each
      order_by: zk, e
    }`).toEqualResult(model, [
    {zk: 1, ak: 1, e: 1},
    {zk: 1, ak: 1, e: 2},
    {zk: 2, ak: 2, e: 2},
    {zk: 2, ak: 2, e: 3},
    {zk: 3, ak: 3, e: 3},
    {zk: 3, ak: 3, e: 4},
  ]);
});
