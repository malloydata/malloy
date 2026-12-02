/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {TestTranslator} from '../../lang/test/test-translator';
import '../../lang/test/parse-expects';
import {makeQueryModel} from '../query_model';

// Where a `qualify:` goes in the SQL. The results are checked in
// test/src/aggregates/aggregates.db-all.spec.ts.

function sqlFor(connection: string, stage: string): string {
  const translator = new TestTranslator(
    `run: ${connection}.table('aTable') -> { ${stage} }`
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
    expect(sql).toMatch(/__delete__\d+ = 1/);
  });

  test('which reads no window function is applied in a later CTE', () => {
    const sql = sqlFor(
      '_db_',
      `group_by: astr
      aggregate: c is count()
      qualify: c > 3`
    );
    expect(sql).not.toMatch(/QUALIFY/);
    expect(sql).toMatch(/__delete__\d+ = 1/);
  });
});
