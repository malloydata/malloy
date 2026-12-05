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
      qualify: rank() <= 3`
    );
    expect(sql).not.toMatch(/WITH/);
    expect(qualifyClause(sql)).toMatch(/RANK\(\) OVER/);
  });

  // In QUALIFY, some dialects read a name as a source column before an alias
  test('which reads a calculate: field reads its column, in the next CTE', () => {
    const sql = sqlFor(
      '_db_',
      `group_by: astr
      aggregate: c is count()
      calculate: r is rank()
      qualify: r <= 3`
    );
    expect(sql).not.toMatch(/QUALIFY/);
    expect(sql).toMatch(
      /CASE WHEN \("r"\)<=3 THEN 0 ELSE 1 END as __qualify__/
    );
    expect(sql).toMatch(/WHERE __qualify__ = 0/);
  });

  test('with a nest, reads a calculate: field and computes its own window, after the windows', () => {
    const sql = sqlFor(
      '_db_',
      `group_by: astr
      aggregate: c is count()
      calculate: r is rank()
      qualify: r <= 3 and rank() { order_by: c } < 5
      nest: n is { group_by: ai }`
    );
    expect(sql).toMatch(/\("r__0"\)<=3/);
    expect(sql).toMatch(
      /RANK\(\) OVER\(PARTITION BY group_set ORDER BY \("c__0"\)/
    );
    expect(sql).toMatch(/__qualify_dropped__0 > 0/);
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
      qualify: ai = max_window(ai)`
    );
    expect(sql).not.toMatch(/WITH/);
    expect(sql).toMatch(/WHERE TRUE\s+QUALIFY/);
  });

  test('in a select: on Postgres, is a column dropped by the next CTE', () => {
    const sql = sqlFor(
      '_pg_',
      `select: astr, ai
      calculate: m is max_window(ai)
      qualify: ai = m`
    );
    expect(sql).not.toMatch(/QUALIFY/);
    expect(sql).toMatch(/\("ai"\)=\("m"\) THEN 0 ELSE 1 END as __qualify__/);
    expect(sql).toMatch(/WHERE __qualify__ = 0/);
  });

  test('reads a boolean field as a value on SQL Server, which has no booleans', () => {
    const translator = new TestTranslator(`##! experimental.dialect.sqlserver
      source: m is _mssql_.table('aTable') extend { dimension: big is ai > 3 }
      run: m -> {
        select: astr, ai
        calculate: r is rank() { order_by: ai }
        qualify: big and r < 3
      }`);
    expect(translator).toTranslate();
    const query = translator.getQuery(0)!;
    const sql = makeQueryModel(translator.translate().modelDef!).compileQuery(
      query,
      undefined,
      false
    ).sql;
    expect(sql).toMatch(/THEN 1 WHEN NOT [^\n]* THEN 0 END as "__lifted_0"/);
    expect(sql).toMatch(/\("__lifted_0" = 1\)/);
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
      '`qualify:` is not supported in a nested `select:`'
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
    const dropped = sql.search(/__delete__\d+ = 1/);

    test('computes the windows after the rows are dropped', () => {
      expect(dropped).toBeGreaterThan(0);
      expect(sql.search(/RANK\(\) OVER/)).toBeGreaterThan(dropped);
      // An aggregate in a window is a column of stage 0
      expect(sql).toMatch(/COUNT\(1\)\s+END as "__lifted_0"/);
      expect(sql).toMatch(/LAG\(\(?"__lifted_0"/);
    });

    test('computes qualify: with the windows, after the rows are dropped', () => {
      expect(sql.search(/as __qualify__1/)).toBeGreaterThan(dropped);
      expect(sql).toMatch(/__qualify__1 = 1/);
    });
  });

  test('computes a window written in qualify: after the rows are dropped', () => {
    const sql = sqlFor(
      '_db_',
      `group_by: astr
      aggregate: c is count()
      having: count() / all(count()) < 0.03
      qualify: rank() <= 3`
    );
    expect(sql).not.toMatch(/QUALIFY/);
    const dropped = sql.search(/__delete__\d+ = 1/);
    expect(dropped).toBeGreaterThan(0);
    expect(sql.search(/RANK\(\) OVER/)).toBeGreaterThan(dropped);
  });

  test('keeps the windows through a nested pipeline, on Trino', () => {
    const sql = sqlFor(
      '_trino_',
      `group_by: astr
      aggregate: c is count()
      having: c > 3
      calculate: r is rank()
      nest: q is { group_by: ad; nest: p is { select: ai } -> { group_by: ai } }`
    );
    // The stage which runs the pipeline names every column it keeps
    expect(sql).toMatch(/SELECT group_set, [^\n]*"r__0", \(SELECT/);
  });

  test('reads an output field in a window from its column', () => {
    const sql = sqlFor(
      '_db_',
      `group_by: astr
      aggregate: c is count()
      calculate: s is sum_window(pick 1 when c > 3 else 0)
      having: count() / all(count()) > 0.05`
    );
    expect(sql).toMatch(/SUM\(\(CASE WHEN \(\("c__1"\)>3/);
    expect(sql).not.toMatch(/__lifted/);
  });
});
