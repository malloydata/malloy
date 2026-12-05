/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {TestTranslator} from '../../lang/test/test-translator';
import '../../lang/test/parse-expects';
import {makeQueryModel} from '../query_model';

// Where a `having:` or `qualify:` goes in the SQL. The results are checked in
// test/src/filters/qualify.db-all.spec.ts.

function sqlFor(connection: string, stage: string): string {
  const translator = new TestTranslator(
    `##! experimental.dialect.sqlserver
    run: ${connection}.table('aTable') -> { ${stage} }`
  );
  expect(translator).toTranslate();
  const modelDef = translator.translate().modelDef!;
  const query = translator.getQuery(0)!;
  return makeQueryModel(modelDef).compileQuery(query, undefined, false).sql;
}

// The condition of the QUALIFY clause, which ends its SELECT
function qualifyClause(sql: string): string | undefined {
  return sql.split(/\n\s*QUALIFY /)[1]?.split(/\n\s*(\)|ORDER BY)/)[0];
}

const readsAll = `
  group_by: astr
  aggregate: c is count()
  qualify: count() / all(count()) > 0.05`;

describe('qualify:', () => {
  test('is a QUALIFY clause where the dialect has one', () => {
    const sql = sqlFor('_db_', readsAll);
    expect(qualifyClause(sql)).toMatch(/OVER \(/);
    expect(sql).not.toMatch(/__delete__/);
  });

  test('with no nest, is a QUALIFY on the one SELECT', () => {
    const sql = sqlFor(
      '_db_',
      `group_by: astr
      aggregate: c is count()
      calculate: r is rank()
      qualify: r <= 3`
    );
    expect(sql).not.toMatch(/WITH/);
    expect(qualifyClause(sql)).toMatch(/RANK\(\) OVER/);
  });

  test('is applied in a later CTE on Presto, which has no QUALIFY', () => {
    const sql = sqlFor('_presto_', readsAll);
    expect(sql).not.toMatch(/QUALIFY/);
    expect(sql).toMatch(/__qualify__\d+ = 1/);
  });

  test('which reads no window function is applied in a later CTE', () => {
    const sql = sqlFor(
      '_db_',
      `group_by: astr
      aggregate: c is count()
      qualify: c > 3`
    );
    expect(sql).not.toMatch(/QUALIFY/);
    expect(sql).toMatch(/WHERE __qualify__ = 0/);
  });

  test('in a select: is a QUALIFY clause, after a WHERE', () => {
    const sql = sqlFor(
      '_bq_',
      `select: astr, ai
      calculate: m is max_window(ai)
      qualify: ai = m`
    );
    expect(sql).not.toMatch(/WITH/);
    expect(sql).toMatch(/WHERE TRUE\s+QUALIFY/);
  });

  test('in a select: on Postgres, is applied to the columns of a CTE', () => {
    const sql = sqlFor(
      '_pg_',
      `select: astr, ai
      calculate: m is max_window(ai)
      qualify: ai = m`
    );
    expect(sql).not.toMatch(/QUALIFY/);
    expect(sql).toMatch(/\("ai"\)=\("m"\)/);
    expect(sql).toMatch(/WHERE __qualify__ = 0/);
  });

  test('is refused in a view nested as a select:', () => {
    const translator = new TestTranslator(`
      source: s is _db_.table('aTable') extend {
        view: v is { select: ai; qualify: ai > 3 }
      }
      run: s -> { group_by: astr; nest: v }`);
    expect(translator).toTranslate();
    const query = translator.getQuery(0)!;
    const model = makeQueryModel(translator.translate().modelDef!);
    expect(() => model.compileQuery(query, undefined, false)).toThrow(
      "'qualify:' is not supported in a nested 'select:'"
    );
  });

  test('partitions a window it reads as a calculate: does, on BigQuery', () => {
    const sql = sqlFor(
      '_bq_',
      `group_by: x is upper(astr), ai
      aggregate: c is count()
      qualify: rank() { partition_by: x; order_by: c desc } <= 2`
    );
    expect(qualifyClause(sql)).toMatch(
      /PARTITION BY group_set, \(__lateral_join_bag/
    );
  });

  test('on SQL Server, tests a boolean column as a number', () => {
    const sql = sqlFor(
      '_mssql_',
      `select: astr, ai
      calculate: m is max_window(ai)
      qualify: ai = m, starts_with(astr, 'x')`
    );
    expect(sql).toMatch(/THEN 1 ELSE 0 END as "__window_arg_0"/);
    expect(sql).toMatch(/\("__window_arg_0" = 1\)/);
  });
});

describe('having: reading all()', () => {
  test('with no calculate:, is a QUALIFY clause where the dialect has one', () => {
    const sql = sqlFor(
      '_db_',
      `group_by: astr
      aggregate: c is count()
      having: count() / all(count()) > 0.05`
    );
    expect(qualifyClause(sql)).toMatch(/OVER \(/);
    expect(sql).not.toMatch(/__delete__/);
  });

  // calculate: sees only the rows having: keeps
  describe('with calculate:', () => {
    const sql = sqlFor(
      '_db_',
      `group_by: astr
      aggregate: c is count()
      calculate: r is rank(), p is lag(count()) / count()
      having: count() / all(count()) > 0.05
      qualify: r <= 3`
    );
    // Each part of a window which reads no window is a column of stage 0
    const windowArg = /COUNT\(1\)(\s+END)+ as "__window_arg_\d+"/;

    test('computes the windows after the rows are dropped', () => {
      const dropped = sql.search(/__delete__\d+ = 1/);
      expect(dropped).toBeGreaterThan(0);
      expect(sql.search(/RANK\(\) OVER/)).toBeGreaterThan(dropped);
      expect(sql).toMatch(windowArg);
      expect(sql).toMatch(/LAG\(\(?"__window_arg_\d+"/);
    });

    test('applies qualify: to the window columns', () => {
      expect(sql).toMatch(/\("r__1"\)<=3/);
      expect(sql.match(/RANK\(\) OVER/g)).toHaveLength(1);
    });
  });

  test('moves a value, not a condition, into a column', () => {
    const sql = sqlFor(
      '_db_',
      `group_by: astr
      aggregate: c is count()
      calculate: s is sum_window(pick 1 when c > 3 else 0)
      having: count() / all(count()) > 0.05`
    );
    expect(sql).toMatch(/END\s+as "__window_arg_0"/);
    expect(sql).not.toMatch(/>3 as "__window_arg/);
  });
});
