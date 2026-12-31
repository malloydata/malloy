/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {TestTranslator} from '../../lang/test/test-translator';
import {QueryModel} from '../../model';

function averageSQL(connection: string, query: string): string {
  const flag =
    connection === '_mssql_' ? '##! experimental.dialect.sqlserver\n' : '';
  const m = new TestTranslator(`${flag}
    run: ${connection}.table('aTable') -> {
      ${query}
    }
  `);
  m.compile();
  const modelDef = m.translate().modelDef;
  if (modelDef === undefined) {
    throw new Error(m.prettyErrors());
  }
  return new QueryModel(modelDef).compileQuery(modelDef.queryList[0]).sql;
}

const numeric = `
  group_by: astr
  aggregate: c is count()
  calculate: m is avg_moving(c, 1)
  order_by: astr
`;

const numericFollowing = `
  group_by: astr
  aggregate: c is count()
  calculate: m is avg_moving(c, 1, 2)
  order_by: astr
`;

function nonNumeric(value: string): string {
  return `
    group_by: v is ${value}
    calculate: m is avg_moving(v, 1)
    order_by: v
  `;
}

describe('sqlserver avg_moving', () => {
  test('casts a numeric value to FLOAT(53) so the average is fractional', () => {
    const sql = averageSQL('_mssql_', numeric);
    expect(sql).toMatch(/AVG\(CAST\(.* AS FLOAT\(53\)\)\) OVER\(/);
    expect(sql).toContain('ORDER BY');
    expect(sql).toContain('ROWS BETWEEN 1 PRECEDING AND 0 FOLLOWING');
  });

  test('keeps the following window frame and casts the numeric value', () => {
    const sql = averageSQL('_mssql_', numericFollowing);
    expect(sql).toMatch(/AVG\(CAST\(.* AS FLOAT\(53\)\)\) OVER\(/);
    expect(sql).toContain('ORDER BY');
    expect(sql).toContain('ROWS BETWEEN 1 PRECEDING AND 2 FOLLOWING');
  });

  test.each(['astr', 'ad', 'ats'])(
    'leaves the non-numeric %s value uncast in AVG',
    value => {
      const sql = averageSQL('_mssql_', nonNumeric(value));
      expect(sql).toContain('AVG(');
      expect(sql).not.toContain('CAST(');
    }
  );

  test('duckdb keeps its plain AVG', () => {
    const sql = averageSQL('_db_', numeric);
    expect(sql).toMatch(/AVG\(.*\) OVER\(/);
    expect(sql).not.toContain('CAST(');
  });
});
