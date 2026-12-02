/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {TestTranslator} from '../../lang/test/test-translator';
import '../../lang/test/parse-expects';
import {makeQueryModel} from '../query_model';

// all() and exclude() compile to window functions, which SQL does not allow
// in HAVING. The results are checked in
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

const leaf = `
  group_by: astr
  aggregate: c is count()
  having: count() / all(count()) > 0.05`;

describe('a having: that reads all() or exclude()', () => {
  test('is a QUALIFY where the dialect has one', () => {
    const sql = sqlFor('_db_', leaf);
    // QUALIFY ends stage 0's SELECT, which a line starting with ) closes
    const qualify = sql.split(/\n\s*QUALIFY /)[1]?.split(/\n\s*\)/)[0];
    expect(qualify).toMatch(/OVER \(/);
    expect(sql).not.toMatch(/HAVING/);
    expect(sql).not.toMatch(/__delete__/);
  });

  test('is applied in a later CTE on Presto, which has no QUALIFY', () => {
    const sql = sqlFor('_presto_', leaf);
    expect(sql).not.toMatch(/QUALIFY/);
    expect(sql).not.toMatch(/HAVING/);
    expect(sql).toMatch(/__delete__\d+ = 1/);
  });

  test('a having: which reads neither stays in HAVING', () => {
    const sql = sqlFor(
      '_db_',
      `group_by: astr
      aggregate: c is count(), a is all(count())
      having: c > 1`
    );
    expect(sql).toMatch(/^\s*HAVING /m);
    expect(sql).not.toMatch(/QUALIFY/);
  });
});
