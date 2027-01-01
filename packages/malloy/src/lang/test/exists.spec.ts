/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {TestTranslator} from './test-translator';
import {
  errorMessage,
  makeModelFunc,
  model,
  warningMessage,
} from './test-translator';
import './parse-expects';
import {Model} from '../../api/foundation/core';

/*
 * `exists rows -> { where: ...; having: ... }`, on a join_many or an array.
 * What it computes is tested in test/src/joins/exists.db-all.spec.ts.
 */

// A source with a join_many; each test finishes its `extend {`.
const users = makeModelFunc({
  prefix: `
  ##! experimental { row_queries givens parameters composite_sources }
  ##! suppress { join_query_cost }
  source: users is a extend {
    join_many: orders is ab on orders.astr = astr
`,
});

function sqlOf(m: {translator: TestTranslator}): string {
  expect(m).toTranslate();
  const modelDef = m.translator.translate().modelDef;
  if (modelDef === undefined) throw new Error('no model');
  return new Model(modelDef, [], []).getPreparedQuery().getPreparedResult().sql;
}

const count = (sql: string, what: RegExp) => (sql.match(what) ?? []).length;

describe('exists on a join_many', () => {
  test('joins the keys which pass, and not the join', () => {
    const sql = sqlOf(users`
        dimension: e is exists orders -> { where: ai > 1; having: count() > 2 }
      }
      run: users -> { group_by: e }
    `);
    expect(sql).toMatch(/WHERE base."ai">1\s+GROUP BY 1\s+HAVING COUNT\(1\)>2/);
    expect(count(sql, /JOIN/g)).toBe(1);
  });

  test('required by a where:, it is an inner join', () => {
    const sql = sqlOf(users`
      }
      run: users -> { where: exists orders -> { where: ai > 1 }; group_by: ai }
    `);
    expect(sql).toMatch(/INNER JOIN __stage0/);
  });

  test('read twice, it is one join', () => {
    const sql = sqlOf(users`
        dimension: e is exists orders -> { where: ai > 1 }
      }
      run: users -> { where: e; group_by: e; aggregate: n is count() { where: e } }
    `);
    expect(count(sql, /JOIN/g)).toBe(1);
  });

  test('adds nothing to the source', () => {
    const m = users`
        dimension: e is exists orders -> { where: ai > 1 }
      }
      run: users -> { where: e; select: * }
    `;
    expect(m).toTranslate();
    const names = m.translator.getSourceDef('users')?.fields.map(f => f.name);
    expect(names).not.toContainEqual(expect.stringMatching(/__exists/));
    expect(count(sqlOf(m), /__exists_\w+."\w+" as /g)).toBe(0);
  });

  test('is in the parentheses of a source which it filters', () => {
    const sql = sqlOf(users`
        where: exists orders -> { where: ai > 1 }
      }
      source: outer is b extend { join_one: users on users.astr = astr }
      run: outer -> { group_by: users.ai }
    `);
    expect(sql).toMatch(/\(\s*aTable AS users_0\s+LEFT JOIN __stage0[^)]*\)/);
  });

  // The key has a value where there is no user, so the test is only made
  // where there is one.
  test.each(["'x'", "astr ?? 'x'"])(
    'on a key of %s, is in the parentheses of its source',
    key => {
      const sql = sqlOf(
        makeModelFunc({
          prefix: `
          ##! experimental.row_queries
          ##! suppress { join_query_cost }
          source: users is a extend {
            dimension: k is ${key}
            join_many: orders is ab on orders.astr = k
            dimension: e is exists orders -> { where: ai > 1 }
          }
          source: outer is b extend { join_one: users on users.astr = astr }
        `,
        })`run: outer -> { group_by: users.e }`
      );
      expect(sql).toMatch(/\(\s*aTable AS users_0\s+LEFT JOIN __stage0/);
    }
  );

  test.each([
    ['in an expression', 'aggregate: x is sum(pick 1 when e else 0)'],
    ['through a dimension', 'aggregate: x is q.sum()'],
    ['through a joined source', 'aggregate: x is me.q.avg()'],
  ])('is aggregated %s', (_name, aggregate) => {
    expect(
      makeModelFunc({
        prefix: `
        ##! experimental.row_queries
        ##! suppress { join_query_cost }
        source: users is a extend {
          join_many: orders is ab on orders.astr = astr
          dimension:
            e is exists orders -> { where: ai > 1 }
            q is pick ai when e else 0
        }
        source: outer is users extend { join_one: me is users on me.ai = ai }
        run: outer -> { ${aggregate} }
      `,
      })``
    ).toTranslate();
  });

  test('is indexed through a join', () => {
    expect(
      sqlOf(users`
          dimension: e is exists orders -> { where: ai > 1 }
        }
        source: outer is b extend { join_one: users on users.astr = astr }
        run: outer -> { index: users.e }
      `)
    ).toMatch(/ON __exists_\w+."__k0"=users_0."astr"/);
  });

  // The names are in the SQL, which names the table a source is built into.
  test('its SQL is the same wherever it is written', () => {
    const sql = (before: string) =>
      sqlOf(
        makeModelFunc({
          prefix: `##! experimental.row_queries
          ${before}
          run: a extend { join_many: o is ab on o.astr = astr } -> {
            where: exists o -> { where: ai > 1 }
            group_by: ai
          }`,
        })``
      );
    expect(sql('// a comment\n\n')).toBe(sql(''));
  });

  test('tests the join which the source has by that name', () => {
    expect(
      sqlOf(users`
          dimension: e is exists orders -> { where: ai > 1 }
        }
        source: others is users extend {
          except: orders
        } extend {
          join_many: orders is _db_.table('malloytest.carriers') extend {
            dimension: astr is code, ai is 1
          } on orders.astr = astr
        }
        run: others -> { group_by: e }
      `)
    ).toMatch(/FROM malloytest.carriers as base/);
  });

  test('reads a join_many of a joined source', () => {
    expect(
      sqlOf(users`
        }
        source: outer is b extend {
          join_one: users on users.astr = astr
          dimension: e is exists users.orders -> { where: ai > 1 }
        }
        run: outer -> { group_by: e }
      `)
    ).toMatch(/ON __exists_\w+."__k0"=users_0."astr"/);
  });

  test('reads a join written in the query', () => {
    expect(
      sqlOf(model`
        ##! experimental.row_queries
        run: a -> {
          extend: { join_many: orders is ab on orders.astr = k
            dimension: k is astr }
          group_by: e is exists orders -> { where: ai > 1 }
        }
      `)
    ).toMatch(/LEFT JOIN __stage0 AS \w+\s+ON \w+."__k0"=\(base."astr"\)/);
  });

  test('passes on the givens of its test and its keys', () => {
    const m = model`
      ##! experimental { row_queries givens }
      given: KEY :: number is 1
      given: LEAST :: number is 1
      run: a -> {
        extend: { join_many: o is ab on o.astr = astr and o.ai = $KEY }
        group_by: e is exists o -> { where: ai > $LEAST }
      }
    `;
    expect(m).toTranslate();
    expect(m.translator.getQuery(0)?.givenUsage).toHaveLength(2);
  });

  test('works in a source given to compose()', () => {
    expect(users`
        dimension: e is exists orders -> { where: ai > 1 }
      }
      ##! suppress { composite_source_atomic_fields_only }
      source: c is compose(users, users extend { dimension: z is 1 })
      source: outer is b extend { join_one: c on c.astr = astr }
      source: over is compose(b, b extend { dimension: z is 1 }) extend {
        join_one: users on users.astr = astr
      }
      run: c -> { group_by: e, z }
      run: outer -> { group_by: c.e, c.z }
      run: over -> { group_by: users.e, z }
    `).toTranslate();
  });
});

test('exists needs its flag', () => {
  expect(model`
    run: a -> { where: exists astruct -> { where: column > 1 }; select: ai }
  `).toLog(
    errorMessage(
      'Experimental flag `row_queries` is not set, feature not available'
    )
  );
});

test('a test may name what a definition in the source may', () => {
  const m = (use: string) =>
    makeModelFunc({
      prefix: `
      ##! experimental { row_queries access_modifiers }
      ##! suppress { join_query_cost }
      source: hides is ab include { public: *; internal: ai }
      source: users is a extend { join_many: o is hides on o.astr = astr }
      ${use}
    `,
    })``;
  const test = 'exists o -> { where: ai > 1 }';
  expect(
    m(`source: more is users extend { dimension: e is ${test} }`)
  ).toTranslate();
  expect(m(`run: users -> { where: ${test}; group_by: astr }`)).toLog(
    errorMessage("'ai' is internal")
  );
});

describe('what exists refuses', () => {
  test.each([
    [
      'a join_one',
      'join_one: o is ab on o.astr = astr',
      "'o' cannot be tested with exists, because it is a join_one, not a join_many",
    ],
    [
      'an on: which is not equalities',
      'join_many: o is ab on o.astr = astr and o.ai > ai',
      "'o' cannot be tested with exists, because its on: must be equalities joined by `and`, each comparing a field of the join with something else",
    ],
    [
      'a composite source',
      'join_many: o is compose(b, b extend { dimension: z is 1 }) on o.astr = astr',
      "'o' cannot be tested with exists, because it is, or joins, a composite source",
    ],
    [
      'an array or join which is neither',
      'dimension: o is 1',
      "'o' is not an array or a join_many; exists takes an array or a join_many",
    ],
  ])('%s', (_name, declaration, message) => {
    expect(
      makeModelFunc({
        prefix: `
        ##! experimental { row_queries composite_sources }
        ##! suppress { join_query_cost composite_source_atomic_fields_only }
        source: users is a extend { ${declaration} }
      `,
      })`run: users -> { where: exists o -> { where: ai > 1 }; group_by: ai }`
    ).toLog(errorMessage(message));
  });

  test('a join given a parameter of the source', () => {
    expect(users`
      }
      source: over(least::number) is ab extend { where: ai > least }
      source: u(m::number) is a extend {
        join_many: o is over(least is m) on o.astr = astr
        dimension: e is exists o -> { where: ai > 1 }
      }
    `).toLog(errorMessage(/because it is given a parameter of this source/));
  });

  test('the join in its own on:', () => {
    expect(users`
        join_many: o is ab on o.astr = astr and exists o -> { where: ai > 1 }
      }
    `).toLog(errorMessage("'o' cannot be tested with exists in its own on:"));
  });

  // Reading such a join would repeat the row, with a test for each.
  test.each([
    ['the join, through a dimension', 'dimension: k is o.astr'],
    [
      'the join, through another',
      'join_one: j is b on j.ai = o.ai\n dimension: k is j.astr',
    ],
    [
      'another join_many',
      'join_many: o2 is b on o2.ai = ai\n dimension: k is o2.astr',
      'o2',
    ],
    ['an array', "dimension: tags is ['a', 'b'], k is tags.each", 'tags'],
  ])('a key which reads %s', (_name, declaration, reads = 'o') => {
    expect(
      makeModelFunc({
        prefix: `
        ##! experimental.row_queries
        source: users is a extend {
          join_many: o is ab on o.astr = k
          ${declaration}
        }
      `,
      })`run: users -> { where: ${'exists o -> { where: ai > 1 }'}; group_by: ai }`
    ).toLog(
      errorMessage(
        `'o' cannot be tested with exists, because its on: reads '${reads}', which can have many rows for one row; compare it with fields which have one`
      )
    );
  });

  test('a test in the on: of a join its key needs', () => {
    expect(users`
        join_one: j is b on j.astr = astr and exists o -> { where: ai > 1 }
        join_many: o is ab on o.astr = j.astr
      }
      run: users -> { group_by: j.ai }
    `).toLog(
      errorMessage(
        "The on: of 'o' reads a join whose own on: tests 'o' with exists; write that test in the query instead"
      )
    );
  });

  test.each([
    [
      'anything but where: and having:',
      'group_by: ai',
      'The query after `exists` takes only `where:` and `having:`',
    ],
    [
      'a field in a having:, outside an aggregate',
      'having: count() > ai',
      "'ai' is read outside an aggregate in the `having:` after `exists orders ->`; put it inside an aggregate, or test each row with `where:`",
    ],
    [
      'another exists in a having:',
      'having: exists b2 -> { where: ai > 1 }',
      "'exists' is read outside an aggregate in the `having:` after `exists orders ->`; put it inside an aggregate, or test each row with `where:`",
    ],
    [
      'all()',
      'having: count() > all(count())',
      'all() and exclude() have nothing to ungroup after `exists orders ->`; use the aggregate itself',
    ],
  ])('in the test, %s', (_name, test, message) => {
    expect(
      makeModelFunc({
        prefix: `
        ##! experimental.row_queries
        source: some is ab extend { join_many: b2 is b on b2.astr = astr }
        source: users is a extend { join_many: orders is some on orders.astr = astr }
        run: users -> { group_by: ai; where: exists orders -> { ${test} } }
      `,
      })``
    ).toLog(errorMessage(message));
  });

  // A nest reads the joins of its query, which run in the query's timezone.
  describe('a test in a nest with another timezone:', () => {
    const passes = 'exists orders -> { where: ai > 1 }';
    const nested = (outer: string, timezone: string, where: string) =>
      makeModelFunc({
        prefix: `
        ##! experimental.row_queries
        run: a -> {
          extend: { join_many: orders is ab on orders.astr = astr }
          ${outer}
          group_by: ai
          nest: n is {
            nest: deep is {
              timezone: '${timezone}'
              where: ${where}
              group_by: astr
            }
          }
        }
      `,
      })``;
    const refused = errorMessage(/The nest 'deep' has its own timezone:/);

    test('is refused', () => {
      expect(nested('', 'Asia/Tokyo', passes)).toLog(refused);
      expect(nested("timezone: 'Asia/Tokyo'", 'UTC', passes)).toLog(refused);
    });

    test('is refused in a later stage which does not say its timezone', () => {
      const later = (timezone: string) =>
        makeModelFunc({
          prefix: `
          ##! experimental.row_queries
          run: a -> { timezone: 'Asia/Tokyo'; select: astr } -> {
            extend: { join_many: orders is ab on orders.astr = astr }
            ${timezone}
            nest: deep is {
              timezone: 'UTC'
              where: ${passes}
              group_by: astr
            }
          }
        `,
        })``;
      expect(later('')).toLog(refused);
      expect(later("timezone: 'UTC'")).toTranslate();
    });

    test('is not, where the timezone is the same or it has no test', () => {
      expect(nested('', 'UTC', passes)).toTranslate();
      expect(
        nested("timezone: 'Asia/Tokyo'", 'Asia/Tokyo', passes)
      ).toTranslate();
      expect(nested(`where: ${passes}`, 'Asia/Tokyo', 'ai > 1')).toTranslate();
    });
  });

  // A test is of whatever join the source it is read from has by that name.
  test.each([
    ['is not there', '', /tests 'orders', which this source does not have/],
    [
      'is not a join_many',
      'extend { join_one: orders is ab on orders.astr = astr }',
      /because it is a join_one, not a join_many/,
    ],
  ])('a join redefined where it %s', (_name, redefined, message) => {
    expect(
      makeModelFunc({
        prefix: `
        ##! experimental { row_queries composite_sources }
        ##! suppress { join_query_cost composite_source_atomic_fields_only }
        source: users is a extend {
          join_many: orders is ab on orders.astr = astr
          dimension: e is exists orders -> { where: ai > 1 }
        }
        source: others is users extend { except: orders } ${redefined}
        run: others -> { group_by: e }
      `,
      })``
    ).toLog(errorMessage(message));
  });

  test('a later stage of a nest which cannot make the test', () => {
    expect(users`
      }
      run: users -> {
        group_by: ai
        nest: n is { group_by: astr } -> {
          extend: {
            join_many: o is ab on o.astr = k
            dimension: k is o.astr
          }
          where: exists o -> { where: ai > 1 }
          select: astr
        }
      }
    `).toLog(errorMessage(/reads 'o', which can have many rows/));
  });

  test('a field of the row in the test', () => {
    expect(users`
        dimension: rowField is 1
        dimension: e is exists orders -> { where: rowField > 1 }
      }
    `).toLog(
      errorMessage(
        "'rowField' is a field of the row; the query after 'orders ->' sees only the fields of 'orders'"
      )
    );
  });

  test.each([
    ['is missing', '', 'join_many: requires ON expression'],
    ['has an error', 'on o.nope = astr', "'nope' is not defined"],
    [
      'is not a test',
      'on o.astr',
      'join conditions must be boolean expressions',
    ],
  ])('nothing more, where the on: %s', (_name, on, message) => {
    expect(
      makeModelFunc({
        prefix: `
        ##! experimental.row_queries
        ##! suppress { join_query_cost }
        source: users is a extend {
          join_many: o is ab ${on}
          dimension: e is exists o -> { where: ai > 1 }
        }
      `,
      })``
    ).toLog(errorMessage(message));
  });
});

test('aggregates which exists takes in a having:', () => {
  expect(users`
      join_many: o is ab extend { measure: m is count() } on o.astr = astr
      dimension:
        e1 is exists o -> { having: m > 2 }
        e2 is exists o -> { having: count() { where: ai > 1 } > 2 }
        e3 is exists o -> { having: round(stddev(ai)) > 2 }
    }
  `).toTranslate();
});

describe('exists on an array', () => {
  test('a having:, on a dialect which computes it with array functions', () => {
    expect(model`
      ##! experimental.row_queries
      run: _presto_.table('aTable') -> {
        where: exists astruct -> { having: count() > 1 }
        select: ai
      }
    `).toLog(
      errorMessage(
        'The presto dialect cannot test an array with a `having:` after `exists`; test a value of the array, such as `astruct -> { aggregate: n is count() } > 2`'
      )
    );
  });
});

describe('the cost warning', () => {
  const cost = warningMessage(
    "`exists o -> { ... }` in a source reads all of 'o' again in every query that uses it; to read it once, join a source of per-row facts with join_one, or add `#! suppress { join_query_cost }`"
  );
  const u = makeModelFunc({
    prefix: `
    ##! experimental.row_queries
    source: u is a extend { join_many: o is ab on o.astr = astr }
  `,
  });

  test('in a source: a dimension, its where: and a view', () => {
    expect(u`
      source: s is u extend {
        dimension: e is exists o -> { where: ai > 1 }
        where: exists o -> { where: ai > 2 }
        view: v is { where: exists o -> { where: ai > 3 }; group_by: ai }
      }
    `).toLog(cost, cost, cost);
  });

  test('not in a query, or a source which is one', () => {
    expect(u`
      run: u -> { where: exists o -> { where: ai > 1 }; group_by: ai }
      run: u extend { where: exists o -> { where: ai > 1 } } -> { group_by: ai }
      source: facts is u -> { group_by: ai, e is exists o -> { where: ai > 1 } }
      source: s is a extend {
        join_one: f is u -> { group_by: ai, e is exists o -> { where: ai > 1 } }
          on f.ai = ai
      }
    `).toTranslate();
  });

  test('not for an array, or where it is suppressed', () => {
    expect(u`
      source: s is u extend {
        dimension: e1 is exists astruct -> { where: column > 1 }
        #! suppress { join_query_cost }
        dimension: e2 is exists o -> { where: ai > 1 }
      }
    `).toTranslate();
  });
});
