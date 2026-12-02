/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {TestTranslator} from '../../lang/test/test-translator';
import '../../lang/test/parse-expects';
import {makeQueryModel} from '../query_model';

// all() and exclude() are window functions, which SQL does not allow in
// HAVING. A having: which reads one goes in QUALIFY where the dialect has
// one, and is otherwise computed as a column and applied in a later stage.
// The results are checked in test/src/aggregates/aggregates.db-all.spec.ts.

function sqlFor(table: string, stage: string): string {
  const translator = new TestTranslator(
    `run: ${table}.table('aTable') -> { ${stage} }`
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

const nested = `
  group_by: astr
  nest: n is {
    group_by: ai
    aggregate: c is count()
    having: count() / exclude(count(), ai) > 0.05
  }`;

describe('a having: that reads all() or exclude()', () => {
  const shapes = [
    ['at the top level', leaf],
    ['in a nest', nested],
  ];
  const withQualify = ['_db_', '_bq_'].flatMap(c => shapes.map(s => [c, ...s]));
  const withoutQualify = ['_pg_', '_presto_'].flatMap(c =>
    shapes.map(s => [c, ...s])
  );

  test.each(withQualify)('%s: %s is a QUALIFY', (connection, _name, stage) => {
    const sql = sqlFor(connection, stage);
    expect(sql).toMatch(/^\s*QUALIFY /m);
    expect(sql).not.toMatch(/HAVING/);
    expect(sql).not.toMatch(/__delete__/);
  });

  test.each(withoutQualify)(
    '%s: %s is applied in a later stage',
    (connection, _name, stage) => {
      const sql = sqlFor(connection, stage);
      expect(sql).not.toMatch(/QUALIFY/);
      expect(sql).not.toMatch(/HAVING/);
      expect(sql).toMatch(/__delete__\d+ = 1/);
    }
  );

  test('a having: which reads no window function stays in HAVING', () => {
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
