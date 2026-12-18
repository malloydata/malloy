/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {
  TestTranslator,
  errorMessage,
  getFieldDef,
  makeModelFunc,
  model,
  warningMessage,
} from './test-translator';
import './parse-expects';
import {Model} from '../../api/foundation/core';
import {hasExpression, isQuerySegment} from '../../model';

/*
 * `orders -> { aggregate: ... }` and `exists orders -> { where: ... }` on a
 * join_many: a query on the rows the join matches for the current row,
 * whose value is a value of that row. Experimental.
 */

// A source with a join_many; each test finishes its `extend {`.
const withOrders = makeModelFunc({
  prefix: `
  ##! experimental.array_queries
  #! suppress { join_query_cost }
  source: users is a extend {
    join_many: orders is ab on orders.astr = astr
`,
});

function compiledSQL(m: ReturnType<typeof withOrders>): string {
  expect(m).toTranslate();
  const modelDef = m.translator.translate().modelDef;
  if (modelDef === undefined) throw new Error('no model');
  return new Model(modelDef, [], []).getPreparedQuery().getPreparedResult().sql;
}

function dimension(m: ReturnType<typeof withOrders>, name: string) {
  const users = m.translator.getSourceDef('users');
  if (users === undefined) throw new Error('no source users');
  const f = getFieldDef(users, name);
  if (!hasExpression(f)) {
    throw new Error(`no dimension ${name}`);
  }
  return f;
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
    expect(segment).hasExpandedFieldUsage([['n'], ['astr']]);
  });

  test('experimental.row_queries turns it on too', () => {
    expect(
      makeModelFunc({
        prefix: `
        ##! experimental.row_queries
        #! suppress { join_query_cost }
        source: users is a extend {
          join_many: orders is ab on orders.astr = astr
      `,
      })`
          dimension: n is orders -> { aggregate: c is count() }
          dimension: e is exists orders -> { where: ai > 1 }
        }
      `
    ).toTranslate();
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

  test('a later stage reads the one before it, not the joined source', () => {
    expect(withOrders`
        dimension: n is orders -> { group_by: ai; aggregate: acount }
          -> { group_by: acount; aggregate: c is count() }
      }
    `).toTranslate();
  });

  test('one-value queries on a join share one keyed query', () => {
    const sql = compiledSQL(withOrders`
        dimension:
          n is orders -> { aggregate: acount }
          m is orders -> { aggregate: s is ai.sum() { where: ai > 1 } }
      }
      run: users -> { group_by: astr, n, m }
    `);
    // One keyed query, and its row over no rows.
    expect(sql).toContain('__jq0');
    expect(sql).toContain('__jqe0');
    expect(sql).not.toContain('__jq1');
  });

  test('an unnest before the join its key reads is refused', () => {
    expect(() =>
      compiledSQL(withOrders`
        }
        #! suppress { join_query_cost }
        source: by_self is a extend {
          join_one: self is a on self.astr = astr
          join_many: o is ab on o.astr = self.astr
          dimension: top is o -> { group_by: ai; aggregate: c is count() }
        }
        run: by_self -> { group_by: top.ai }
      `)
    ).toThrow(
      "Unnesting the rows of a query on 'o', keyed through 'self', is not supported; read them as an array instead"
    );
  });

  test("a measure of the query's own extend: is one value", () => {
    const m = withOrders`
        dimension: n is orders -> {
          extend: { measure: mm is count() }
          aggregate: mm
        }
      }
    `;
    expect(m).toTranslate();
    expect(dimension(m, 'n')).toMatchObject({type: 'number'});
  });

  test.each([
    ['only a nest:', '{ nest: by_ai is { group_by: ai } }'],
    [
      'aggregate: and calculate:',
      '{ aggregate: c is count(); calculate: r is rank() }',
    ],
    [
      'aggregate: and nest:',
      '{ aggregate: c is count(); nest: x is { group_by: ai } }',
    ],
    [
      'a later stage of aggregate: and nest:',
      '{ group_by: ai } -> { aggregate: c is count(); nest: x is { group_by: ai } }',
    ],
    [
      'a measure of its own extend:',
      '{ group_by: ai } -> { extend: { measure: m is count() } aggregate: m, m2 is count() }',
    ],
  ])('a last stage of %s is refused', (_name, query) => {
    expect(withOrders`
        dimension: n is ${`orders -> ${query}`}
      }
    `).toLog(
      errorMessage(
        "A query on 'orders' gives one value from one stage of `aggregate:` with one field, or rows from a last stage with `group_by:` or `select:`"
      )
    );
  });

  test.each([['{ }'], ['{ where: ai > 5 }'], ['{ limit: 5 }']])(
    'a query with no fields, %s, is refused',
    query => {
      expect(withOrders`
        dimension: n is ${`orders -> ${query}`}
      }
    `).toLog(
        errorMessage(
          "A query on 'orders' needs a `group_by:`, `aggregate:` or `select:`"
        )
      );
    }
  );

  test('an error in the query is reported once', () => {
    expect(withOrders`
        dimension: n is orders -> { aggregate: c is max(nope) }
      }
    `).toLog(errorMessage("'nope' is not defined"));
  });

  test("an error in the join's on: is reported once", () => {
    expect(withOrders`
        join_many: o2 is ab on o2.ats = ad
        dimension: n is o2 -> { aggregate: c is count() }
      }
    `).toLog(errorMessage('Cannot compare a timestamp to a date'));
  });

  test("an error in the join's on: is reported once in a query", () => {
    expect(withOrders`
        join_many: o2 is ab on o2.ats = ad
      }
      run: users -> { group_by: n is o2 -> { aggregate: c is count() } }
    `).toLog(errorMessage('Cannot compare a timestamp to a date'));
  });

  test('a query which reads a join declared inner is refused', () => {
    expect(model`
      ##! experimental.array_queries
      ##! experimental.join_types
      source: abi is ab extend { join_one: bb is b inner on bb.astr = astr }
      #! suppress { join_query_cost }
      source: u is a extend {
        join_many: o is abi on o.astr = astr
        dimension:
          n_all is o -> { aggregate: c is count() }
          n_b is o -> { aggregate: c is count() { where: bb.ai > 1 } }
          e_b is exists o -> { where: bb.ai > 1 }
      }
    `).toLog(
      errorMessage(
        "A query on 'o' which reads 'bb', declared as an inner join, is not supported"
      ),
      errorMessage(
        "A query on 'o' which reads 'bb', declared as an inner join, is not supported"
      )
    );
  });

  test('a stage which is not group_by:, aggregate: or select: is refused', () => {
    expect(withOrders`
        dimension: n is orders -> { group_by: astr } -> { index: * }
      }
    `).toLog(
      errorMessage(
        "A query on 'orders' takes stages of `group_by:`, `aggregate:` and `select:`, not `index:`"
      )
    );
  });

  test('the same query written twice is one keyed query', () => {
    const sql = compiledSQL(withOrders`
        dimension:
          e1 is exists orders -> { where: ai > 1 }
          e2 is exists orders -> { where: ai > 1 }
      }
      run: users -> { group_by: astr, e1, e2 }
    `);
    expect(sql.match(/LEFT JOIN/g)).toHaveLength(1);
  });

  test('an on: which is not boolean is reported once', () => {
    expect(withOrders`
        join_many: o2 is ab on o2.astr
        dimension: n is o2 -> { aggregate: c is count() }
      }
    `).toLog(errorMessage('join conditions must be boolean expressions'));
  });

  test("a query in a join's on:, keyed through that join, is refused", () => {
    expect(() =>
      compiledSQL(withOrders`
        }
        source: bw is b extend { where: ai > 0 }
        #! suppress { join_query_cost }
        source: s is a extend {
          join_one: lc is bw on lc.astr = astr and o -> { aggregate: c is count() } > 0
          join_many: o is ab on o.astr = lc.astr
        }
        run: s -> { group_by: lc.astr }
      `)
    ).toThrow(
      "A query on 'o' in the `on:` of 'lc', keyed through 'lc', is not supported"
    );
  });

  test("a query in a join's on:, keyed through a later join, is refused", () => {
    expect(() =>
      compiledSQL(withOrders`
        }
        source: bc is b extend { join_one: c is a on c.astr = astr }
        #! suppress { join_query_cost }
        source: s is a extend {
          join_one: top is bc on top.astr = astr and exists o -> { where: ai > 1 }
          join_many: o is ab on o.astr = top.c.astr
        }
        run: s -> { group_by: top.astr }
      `)
    ).toThrow(
      "A query on 'o' in the `on:` of 'top', keyed through 'c', which is joined after it, is not supported"
    );
  });

  test('a joined source whose where: reads a query on its own join is refused', () => {
    expect(() =>
      compiledSQL(withOrders`
        }
        #! suppress { join_query_cost }
        source: picky is users extend {
          where: exists orders -> { where: ai > 1 }
        }
        source: outer is b extend {
          join_one: picky on picky.astr = astr
        }
        run: outer -> { group_by: picky.astr }
      `)
    ).toThrow(
      "A query on 'orders' in the `where:` of a joined source, 'picky', is not supported; filter on a source of per-row facts instead"
    );
  });

  test('a join_many reached through a join is refused', () => {
    expect(withOrders`
        }
        source: outer is b extend {
          join_one: u is users on u.astr = astr
          dimension: n is u.orders -> { aggregate: c is count() }
        }
    `).toLog(
      errorMessage(
        "'u.orders' is reached through a join; only a join_many of the source itself can be queried with ->"
      )
    );
  });

  test("a given in a key is one of the query's givens", () => {
    const t = new TestTranslator(
      `
      given: X :: number is 1
      #! suppress { join_query_cost }
      source: u is a extend {
        join_many: o is ab on o.astr = astr and o.ai = $X
        dimension: n is o -> { aggregate: c is count() }
      }
      run: u -> { group_by: n }
    `,
      {compilerFlags: ['experimental.array_queries', 'experimental.givens']}
    );
    expect(t).toTranslate();
    expect(t.translate().modelDef?.queryList[0]?.givenUsage).toHaveLength(1);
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
          "'one' is a join_one; only a join_many can be tested with exists"
        )
      );
    });
  });

  describe('refused', () => {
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

    test('rows of more than one stage on a dialect which nests only one', () => {
      expect(
        makeModelFunc({
          prefix: `
          ##! experimental.array_queries
          source: users is _presto_.table('aTable') extend {
            join_many: orders is _presto_.table('aTable') on orders.astr = astr
        `,
        })`
            dimension: n is orders -> { group_by: ai } -> { select: ai }
          }
        `
      ).toLog(
        errorMessage(
          "'presto' does not support a multi-stage pipeline ('->') in the rows of a query on 'orders'"
        )
      );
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

  test('read through a join, a key which is an expression is refused', () => {
    expect(() =>
      compiledSQL(withOrders`
          dimension: k is coalesce(ai, 0)
          join_many: o2 is ab on o2.ai = k
          dimension: n is o2 -> { aggregate: c is count() }
        }
        source: outer is b extend {
          join_one: u is users on u.astr = astr
        }
        run: outer -> { group_by: u.n }
      `)
    ).toThrow(
      "A query on 'o2' is read through the join 'u', so 'o2.ai' in its on: must be compared with a column of 'u', not an expression"
    );
  });

  test("a row's key which reads the join through a field is refused", () => {
    expect(() =>
      compiledSQL(withOrders`
          join_many: o2 is ab on o2.ai = k
          dimension: k is o2.ai
          dimension: n is o2 -> { aggregate: c is count() }
        }
        run: users -> { group_by: n }
      `)
    ).toThrow(
      "A query on 'o2' cannot be keyed on 'k', which reads 'o2'; the other side of each equality in its on: must read only this source"
    );
  });

  test('a key which reads another join of the joined source joins it', () => {
    const sql = compiledSQL(withOrders`
        join_many: o2 is ab extend {
          join_one: b2 is b on ai = b2.ai
          dimension: k is b2.astr
        } on o2.k = astr
        dimension: n is o2 -> { aggregate: c is count() }
      }
      run: users -> { group_by: n }
    `);
    expect(sql).toMatch(/__stage0 AS \([\s\S]*JOIN[\s\S]*b2_0[\s\S]*GROUP BY/);
  });

  test('its own timezone: with a key which is an expression is refused', () => {
    expect(() =>
      compiledSQL(withOrders`
          join_many: o2 is ab extend {
            dimension: h is hour(ats)
          } on o2.h = ai
          dimension: n is o2 -> {
            timezone: 'Asia/Tokyo'
            aggregate: c is count()
          }
        }
        run: users -> { group_by: n }
      `)
    ).toThrow(
      "A query on 'o2' with its own timezone: needs each key in its on: to be a column of 'o2', and 'o2.h' is an expression"
    );
  });

  test('a key which reads no field of the row is refused', () => {
    expect(withOrders`
        join_many: o2 is ab on o2.ai = 1
        dimension: n is o2 -> { aggregate: c is count() }
      }
    `).toLog(
      errorMessage(
        "'o2' cannot be queried with ->: its on: must compare a field of 'o2' with a field of this source"
      )
    );
  });

  test('a joined source given a parameter of this source is refused', () => {
    expect(
      makeModelFunc({
        prefix: `
        ##! experimental { array_queries parameters }
        source: tagged(p::string) is ab extend { where: astr = p }
        source: users(q::string) is a extend {
          join_many: tagged(p is q) on tagged.ai = ai
      `,
      })`
          dimension: n is tagged -> { aggregate: c is count() }
        }
      `
    ).toLog(
      errorMessage(
        "'tagged' is given a parameter of this source, and cannot be queried with ->"
      )
    );
  });

  test('a broken on: is reported once, by the join', () => {
    expect(withOrders`
        join_many: o2 is ab on o2.astr = nope
        dimension: n is o2 -> { aggregate: c is count() }
      }
    `).toLog(errorMessage("'nope' is not defined"));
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

  test('a query on a join in its own on: is refused', () => {
    expect(model`
      ##! experimental.array_queries
      source: u is a extend {
        join_many: o is ab on o.ai = (o -> { aggregate: c is count() })
      }
    `).toLog(errorMessage("'o' cannot be queried with -> in its own on:"));
    expect(model`
      ##! experimental.array_queries
      source: u is a extend {
        join_many: o is ab on o.astr = astr and exists o -> { where: ai > 1 }
      }
    `).toLog(errorMessage("'o' cannot be tested with exists in its own on:"));
  });

  test('a having: in a query which gives one value is refused', () => {
    expect(withOrders`
        dimension: n is orders -> {
          aggregate: c is count()
          having: c > 10
        }
      }
    `).toLog(
      errorMessage(
        "A query on 'orders' which gives one value has no groups for a `having:` to filter; to count only some rows, put a `where:` on the aggregate (`count() { where: ... }`), and to test the rows, use `exists orders -> { having: ... }`"
      )
    );
  });

  test('a having: after exists reads a field only inside an aggregate', () => {
    expect(model`
      ##! experimental.array_queries
      #! suppress { join_query_cost }
      source: u is a extend {
        join_many: o is ab extend { measure: m is count() } on o.astr = astr
        dimension:
          bad is exists o -> { having: count() > ai }
          ok1 is exists o -> { having: count() > 2 }
          ok2 is exists o -> { having: m > 2 }
          ok3 is exists o -> { having: count() { where: ai > 1 } > 2 }
          ok4 is exists o -> { having: stddev(ai) > 2 }
          ok5 is exists o -> { having: round(avg(ai)) > 2 }
      }
    `).toLog(
      errorMessage(
        "'ai' is read outside an aggregate in the `having:` after `exists o ->`; put it inside an aggregate, or test each row with `where:`"
      )
    );
  });

  describe('exists on an array', () => {
    test('is a query on the elements of one value', () => {
      const sql = compiledSQL(
        model`
          ##! experimental.array_queries
          run: a -> {
            where: exists astruct -> { where: column > 1 }
            select: ai
          }
        `
      );
      expect(sql).not.toMatch(/__jq/);
    });

    test('having: on a dialect which computes it with array functions', () => {
      expect(
        makeModelFunc({
          prefix: `
          ##! experimental.array_queries
        `,
        })`
          run: _presto_.table('aTable') -> {
            where: exists astruct -> { having: count() > 1 }
            select: ai
          }
        `
      ).toLog(
        errorMessage(
          'The presto dialect cannot test an array with a `having:` after `exists`; test the value with a query on the array, such as `astruct -> { aggregate: n is count() } > 2`'
        )
      );
    });

    test('a field which is neither an array nor a join_many', () => {
      expect(model`
        ##! experimental.array_queries
        run: a -> { where: exists astr -> { where: ai > 1 }; select: ai }
      `).toLog(
        errorMessage(
          "'astr' is not an array or a join_many; exists takes an array or a join_many"
        )
      );
    });
  });

  describe('in a model', () => {
    const cost = (how: string) =>
      warningMessage(
        `\`${how}o -> { ... }\` in a source reads all of 'o' again in every query that uses it; to read it once, join a source of per-row facts with join_one, or add \`#! suppress { join_query_cost }\``
      );

    test('a query on a join declared in a source is warned', () => {
      expect(model`
        ##! experimental.array_queries
        source: u is a extend {
          join_many: o is ab on o.astr = astr
          dimension: n is o -> { aggregate: c is count() }
        }
      `).toLog(cost(''));
    });

    test('exists in a source, in its where: and in its views is warned', () => {
      expect(model`
        ##! experimental.array_queries
        source: u is a extend {
          join_many: o is ab on o.astr = astr
          where: exists o -> { where: ai > 1 }
          view: v is { where: exists o -> { where: ai > 2 }; group_by: astr }
        }
      `).toLog(cost('exists '), cost('exists '));
    });

    test('in a query it is not warned', () => {
      expect(model`
        ##! experimental.array_queries
        source: u is a extend {
          join_many: o is ab on o.astr = astr
        }
        run: u -> {
          where: exists o -> { where: ai > 1 }
          group_by: n is o -> { aggregate: c is count() }
        }
        run: u extend {
          dimension: m is o -> { aggregate: c is count() }
        } -> { group_by: m }
      `).toTranslate();
    });

    test('a source defined by a query is not warned', () => {
      expect(model`
        ##! experimental.array_queries
        source: u is a extend {
          join_many: o is ab on o.astr = astr
        }
        source: facts is u -> {
          group_by: astr, k is o -> { aggregate: c is count() }
        }
      `).toTranslate();
    });

    test('a source made by a query inside a join is not warned', () => {
      expect(model`
        ##! experimental.array_queries
        source: u is a extend {
          #! suppress { join_query_cost }
          join_many: o is ab on o.astr = astr
        }
        source: s is a extend {
          join_one: facts is u -> {
            group_by: astr, k is o -> { aggregate: c is count() }
          } on facts.astr = astr
        }
      `).toTranslate();
    });

    test('a query on an array in a source is not warned', () => {
      expect(model`
        ##! experimental.array_queries
        source: s is a extend {
          dimension: total is astruct -> { aggregate: n is column.sum() }
        }
      `).toTranslate();
    });

    test('#! suppress on the field silences it', () => {
      expect(model`
        ##! experimental.array_queries
        source: u is a extend {
          join_many: o is ab on o.astr = astr
          #! suppress { join_query_cost }
          dimension: n is o -> { aggregate: c is count() }
          dimension:
            #! suppress { \`join-query-cost\` }
            m is exists o -> { where: ai > 1 }
        }
      `).toTranslate();
    });

    test('#! suppress on the source silences it in that source', () => {
      expect(model`
        ##! experimental.array_queries
        #! suppress { join_query_cost }
        source: u is a extend {
          join_many: o is ab on o.astr = astr
          dimension: n is o -> { aggregate: c is count() }
        }
      `).toTranslate();
    });

    test('##! suppress silences it for the file', () => {
      expect(model`
        ##! experimental.array_queries
        ##! suppress { join_query_cost }
        source: u is a extend {
          join_many: o is ab on o.astr = astr
          dimension: n is o -> { aggregate: c is count() }
        }
      `).toTranslate();
    });

    test('a suppress of another code leaves the warning', () => {
      expect(model`
        ##! experimental.array_queries
        source: u is a extend {
          join_many: o is ab on o.astr = astr
          #! suppress { some_other_warning }
          dimension: n is o -> { aggregate: c is count() }
        }
      `).toLog(cost(''));
    });
  });
});
