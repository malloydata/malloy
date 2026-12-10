/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {errorMessage, makeModelFunc} from './test-translator';
import './parse-expects';
import type {Expr, FieldDef} from '../../model';
import {isQuerySegment} from '../../model';

/*
 * `orders -> { aggregate: ... }` and `exists orders -> { where: ... }` on a
 * join_many: a query on the rows the join matches for the current row,
 * whose value is a value of that row. Experimental.
 */

// A source with a join_many; each test finishes its `extend {`.
const withOrders = makeModelFunc({
  prefix: `
  ##! experimental.array_queries
  source: users is a extend {
    join_many: orders is ab on orders.astr = astr
`,
});

function dimension(m: ReturnType<typeof withOrders>, name: string) {
  const users = m.translator.getSourceDef('users');
  const f = users?.fields.find(f => (f.as ?? f.name) === name);
  if (f === undefined || !('e' in f)) {
    throw new Error(`no dimension ${name}`);
  }
  return f as FieldDef & {e: Expr; refSummary?: unknown};
}

describe('queries on a join_many', () => {
  test('one value: the join, its keys and the query', () => {
    const m = withOrders`
        dimension: n is orders -> { aggregate: c is count() }
      }
    `;
    expect(m).toTranslate();
    const n = dimension(m, 'n');
    expect(n).toMatchObject({
      type: 'number',
      e: {
        node: 'joinQuery',
        path: ['orders'],
        joinedKeys: [['astr']],
        kids: {rowKeys: [{node: 'field', path: ['astr']}]},
      },
    });
  });

  test('the row reads only its side of the keys, never the join', () => {
    const m = withOrders`
        dimension: n is orders -> { aggregate: c is count() { where: ai > 1 } }
      }
      run: users -> { group_by: n }
    `;
    expect(m).toTranslate();
    const segment = m.translator.getQuery(0)?.pipeline[0];
    if (segment === undefined || !isQuerySegment(segment)) {
      throw new Error('expected a query segment');
    }
    expect(segment.activeJoins ?? []).toEqual([]);
    expect(
      (segment.expandedFieldUsage ?? []).some(u => u.path[0] === 'orders')
    ).toBe(false);
  });

  test('a measure named alone is one value', () => {
    expect(withOrders`
        dimension: n is orders -> { aggregate: acount }
      }
    `).toTranslate();
  });

  test('a key of two equalities, in either order', () => {
    const m = withOrders`
        join_many: o2 is ab on astr = o2.astr and o2.ai = ai + 1
        dimension: n is o2 -> { aggregate: c is count() }
      }
    `;
    expect(m).toTranslate();
    expect(dimension(m, 'n').e).toMatchObject({
      joinedKeys: [['astr'], ['ai']],
      kids: {
        rowKeys: [{node: 'field', path: ['astr']}, {node: '+'}],
      },
    });
  });

  test('on a join reached through a join_one, the row keys are on its path', () => {
    const m = withOrders`
      }
      source: wrapped is b extend {
        join_one: u is users on u.astr = astr
        dimension: n is u.orders -> { aggregate: c is count() }
      }
    `;
    expect(m).toTranslate();
    const wrapped = m.translator.getSourceDef('wrapped');
    const n = wrapped?.fields.find(f => f.name === 'n');
    expect(n).toMatchObject({
      e: {
        path: ['u', 'orders'],
        kids: {rowKeys: [{node: 'field', path: ['u', 'astr']}]},
      },
    });
  });

  test('rows: any other query is an array of records', () => {
    const m = withOrders`
        dimension: top is orders -> {
          group_by: ai
          aggregate: c is count()
          order_by: c desc
          limit: 2
        }
      }
    `;
    expect(m).toTranslate();
    expect(dimension(m, 'top')).toMatchObject({
      type: 'array',
      elementTypeDef: {type: 'record_element'},
      fields: [{name: 'ai'}, {name: 'c'}],
      e: {node: 'joinQuery', path: ['orders']},
    });
  });

  describe('exists', () => {
    test('is a boolean test of the join, with where: and having:', () => {
      const m = withOrders`
          dimension: e is exists orders -> {
            where: ai > 1
            having: count() > 2
          }
        }
      `;
      expect(m).toTranslate();
      const e = dimension(m, 'e');
      expect(e).toMatchObject({
        type: 'boolean',
        e: {node: 'joinQuery', exists: true, path: ['orders']},
      });
      if (e.e.node !== 'joinQuery') throw new Error('not a join query');
      const [stage] = e.e.pipeline;
      if (!isQuerySegment(stage)) throw new Error('not a query segment');
      expect(stage.queryFields).toEqual([]);
      expect(stage.filterList?.map(f => f.expressionType)).toEqual([
        'scalar',
        'aggregate',
      ]);
    });

    test('not exists, in a where:', () => {
      expect(withOrders`
        }
        run: users -> {
          where: not exists orders -> { where: ai > 1 }
          group_by: astr
        }
      `).toTranslate();
    });

    test('takes only where: and having:', () => {
      expect(withOrders`
          dimension: e is exists orders -> { group_by: ai }
        }
      `).toLog(
        errorMessage(
          'The query after `exists` takes only `where:` and `having:`'
        )
      );
    });

    test('a having: tests aggregates', () => {
      expect(withOrders`
          dimension: e is exists orders -> { having: ai > 1 }
        }
      `).toLog(errorMessage(/tests the aggregates of the rows of 'orders'/));
    });

    test('takes a join_many', () => {
      expect(withOrders`
          join_one: one is b on one.astr = astr
          dimension: e is exists one -> { where: ai > 1 }
        }
      `).toLog(
        errorMessage(
          "'one' is a join_one; only a join_many can be queried with ->"
        )
      );
    });
  });

  describe('refused for now', () => {
    test('an on: which is not equalities', () => {
      expect(withOrders`
          join_many: o2 is ab on o2.ai > ai
          dimension: n is o2 -> { aggregate: c is count() }
        }
      `).toLog(
        errorMessage(
          "'o2' cannot be queried with ->: its on: must be equalities joined by and"
        )
      );
    });

    test('a joined side which is not a field', () => {
      expect(withOrders`
          join_many: o2 is ab on o2.ai + 1 = ai
          dimension: n is o2 -> { aggregate: c is count() }
        }
      `).toLog(errorMessage(/a field of 'o2' on one side/));
    });

    test('a last stage of only aggregate:, which would be a record', () => {
      expect(withOrders`
          dimension: n is orders -> { group_by: ai } -> { aggregate: c is count() }
        }
      `).toLog(errorMessage(/gives one value from one stage of `aggregate:`/));
    });

    test('all() in a query which gives one value', () => {
      expect(withOrders`
          dimension: n is orders -> { aggregate: c is all(count()) }
        }
      `).toLog(errorMessage(/have nothing to ungroup in a query on 'orders'/));
    });

    test('rows on a dialect without nesting', () => {
      expect(
        makeModelFunc({
          prefix: `
          ##! experimental { array_queries dialect.sqlserver }
          source: users is _mssql_.table('aTable') extend {
            join_many: orders is _mssql_.table('aTable') on orders.astr = astr
        `,
        })`
            dimension: n is orders -> { group_by: ai }
          }
        `
      ).toLog(errorMessage(/cannot return the rows of a query on 'orders'/));
    });
  });

  test('a field of the row inside the query is named as such', () => {
    expect(withOrders`
        dimension: row_only is 1
        dimension: n is orders -> {
          aggregate: c is count() { where: ai > row_only }
        }
      }
    `).toLog(
      errorMessage(
        "'row_only' is a field of the row; the query after 'orders ->' sees only the fields of 'orders'"
      )
    );
  });
});
