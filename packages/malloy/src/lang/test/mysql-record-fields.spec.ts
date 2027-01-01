/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {QueryModel} from '../../model';
import {answerSQLSchemaRequests, makeModelFunc} from './test-translator';

const model = makeModelFunc({});

describe('reading fields out of a MySQL record (#3401)', () => {
  function mysqlSQL(select: string): string {
    const m0 = model`
source: t is _db_.sql("""SELECT 1 AS ai""") extend {
  dimension: r is {num is ai, d is @2024-01-02, ts is @2024-01-02 10:00:00, b is ai > 0}
}
run: t -> { select: ${select} }
`;
    answerSQLSchemaRequests(m0.translator);
    const tr = m0.translator.translate();
    expect(tr.problems ?? []).toEqual([]);
    const m = JSON.parse(
      JSON.stringify(tr.modelDef).split('"duckdb"').join('"mysql"')
    );
    return new QueryModel(m).compileQuery(m.queryList[0]).sql;
  }

  test('a date field is read with a JSON function and cast to DATE', () => {
    const sql = mysqlSQL('x is r.d');
    expect(sql).not.toMatch(/\)\.`d`/);
    expect(sql).toContain("'$.d')) as DATE)");
  });

  test('a timestamp field is read with a JSON function and cast to DATETIME', () => {
    const sql = mysqlSQL('x is r.ts');
    expect(sql).not.toMatch(/\)\.`ts`/);
    expect(sql).toContain("'$.ts')) as DATETIME)");
  });

  test('a boolean field is read with a JSON function', () => {
    const sql = mysqlSQL('x is r.b');
    expect(sql).not.toMatch(/\)\.`b`/);
    expect(sql).toContain("WHEN 'true' THEN 1 WHEN 'false' THEN 0");
  });

  test('a number field is still cast to double', () => {
    expect(mysqlSQL('x is r.num')).toContain("'$.num')) as double)");
  });
});
