/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {testDatabase} from '../test_database';
import '@malloydata/malloy/test/matchers';
import type {TestModel} from '@malloydata/malloy/test';
import {wrapTestModel, mkTestModel, runQuery} from '@malloydata/malloy/test';
import '../util/db-jest-matchers';

afterAll(() => testDatabase.shutdown());

const q = (name: string) => testDatabase.dialect.sqlQuoteIdentifier(name);

// Databricks can't unnest an array inside a parenthesized join
const unnestsInside = testDatabase.dialect.supportsUnnestInParenthesizedJoin;

/**
 * The one problem compiling `query`, and whether it is reported at the line
 * of the query, or of `modelText`, which holds `mark`.
 */
async function problemAt(
  model: TestModel,
  query: string,
  mark: string,
  modelText?: string
) {
  const problems = await model.model.loadQuery(query).validate();
  expect(problems).toHaveLength(1);
  const [{code, message, at}] = problems;
  const lines = (modelText ?? query).split('\n');
  const markLine = lines.findIndex(line => line.includes(mark));
  return {code, message, atMark: at?.range.start.line === markLine};
}

const modelText = `
source: aircraft_models is db.table('malloytest.aircraft_models') extend {
  primary_key: aircraft_model_code
  measure:
    aircraft_model_count is count(),
    total_seats is sum(seats),
    boeing_seats is sum(seats) { where: manufacturer ? 'BOEING'},
    percent_boeing is boeing_seats / total_seats * 100,
    percent_boeing_floor is floor(boeing_seats / total_seats * 100),
  dimension: seats_bucketed is floor(seats/20)*20.0
}

source: aircraft is db.table('malloytest.aircraft') extend {
  primary_key: tail_num
  join_one: aircraft_models with aircraft_model_code
  measure: aircraft_count is count()
  view: by_manufacturer is {
    top: 5
    group_by: aircraft_models.manufacturer
    aggregate: aircraft_count
  }
}
`;
const testModel = wrapTestModel(testDatabase, modelText);

it('join dependencies tracked from annotated references', async () => {
  await expect(`
       run: aircraft -> {
          # ThisShouldNotAffectTheQuery
          group_by: aircraft_models.seats
        }
    `).toMatchResult(testModel, {
    seats: 0,
  });
});

it('joined filtered sources', async () => {
  await expect(`
      source: a_models is db.table('malloytest.aircraft_models') extend {
        where: manufacturer ? ~'B%'
        primary_key: aircraft_model_code
        measure:model_count is count()
      }

      source: aircraft2 is db.table('malloytest.aircraft') extend {
        join_one: model is a_models with aircraft_model_code
        measure: aircraft_count is count()
      }

      run: aircraft2->{
        aggregate:
          model.model_count
          aircraft_count
      }
    `).toMatchResult(testModel, {
    model_count: 244,
    aircraft_count: 3599,
  });
});

test('joined filtered explores with dependencies', async () => {
  await expect(`
      source: bo_models is
        db.table('malloytest.aircraft_models') extend { where: manufacturer ? ~ 'BO%' }
        -> { select: aircraft_model_code, manufacturer, seats }
        extend {
          primary_key: aircraft_model_code
          measure: bo_count is count()
        }
      source: b_models is
        db.table('malloytest.aircraft_models') extend { where: manufacturer ? ~ 'B%' }
        -> { select: aircraft_model_code, manufacturer, seats }
        extend {
          where: bo_models.seats > 200
          primary_key: aircraft_model_code
          measure: b_count is count()
          join_one: bo_models with aircraft_model_code
        }

      source: models is db.table('malloytest.aircraft_models') extend {
        join_one: b_models with aircraft_model_code
        measure: model_count is count()
      }

      run: models -> {
        aggregate: model_count
        aggregate: b_models.b_count
        -- aggregate: b_models.bo_models.bo_count
      }
    `).toMatchResult(testModel, {model_count: 60461, b_count: 355});
});

// The joins of a filtered join, at every depth, read by the query.
describe('joins below a filtered join', () => {
  const chain = (filterTwo: string) => `
      source: sf is db.table('malloytest.state_facts')

      source: three is sf
      source: two is sf extend {
        ${filterTwo}
        join_one: three on three.state = state
      }
      source: one is sf extend {
        where: state ~ 'A%'
        join_one: two on two.state = state
      }
      source: zero is sf extend { join_one: one on one.state = state }
    `;

  test('two levels below', async () => {
    await expect(`
          ${chain('')}
          run: zero -> {
            aggregate:
              child is one.two.count()
              grandchild is one.two.three.count()
          }
        `).toMatchResult(testModel, {child: 4, grandchild: 4});

    await expect(`
          ${chain('')}
          run: zero -> {
            // MySQL sorts NULL first: keep the rows which reach three
            where: state ~ 'A%'
            group_by: grandchild_state is one.two.three.state
            order_by: grandchild_state
            limit: 1
          }
        `).toMatchResult(testModel, {grandchild_state: 'AK'});
  });

  test('having on an output field, with a filtered join', async () => {
    await expect(`
          ${chain('')}
          run: zero -> {
            where: state ~ 'A%'
            group_by: grandchild_state is one.two.three.state
            aggregate: rows_here is count()
            having: rows_here > 0
            order_by: grandchild_state
            limit: 1
          }
        `).toMatchResult(testModel, {grandchild_state: 'AK', rows_here: 1});
  });

  // The filter reaches joins at any depth.
  test('a join two below whose on does not read the joins above', async () => {
    await expect(`
          source: c is db.sql("""SELECT 9 as ${q('v')} """)
          source: two is db.sql("""SELECT 1 as ${q('k')} """) extend {
            join_one: c on true
          }
          source: one is db.sql("""SELECT 1 as ${q('k')} """) extend {
            where: k > 1
            join_one: two on two.k = k
          }
          source: zero is db.sql("""SELECT 1 as ${q('k')} """) extend {
            join_one: one on one.k = k
          }
          run: zero -> { select: k, v is one.two.c.v }
        `).toMatchResult(testModel, {k: 1, v: null});
  });

  // The base rows whose filtered joins didn't match are kept, at every depth.
  test('rows whose filtered joins did not match', async () => {
    // Of 51 states, 47 aren't A states; with AK filtered out of two, 48
    await expect(`
          ${chain('')}
          run: zero -> { where: one.two.three.state = null; aggregate: n is count() }
        `).toMatchResult(testModel, {n: 47});
    await expect(`
          ${chain("where: state != 'AK'")}
          run: zero -> { where: one.two.three.state = null; aggregate: n is count() }
        `).toMatchResult(testModel, {n: 48});
  });

  describe('a join whose on reads a join or array below it', () => {
    const rows = `
          source: zero is db.sql("""SELECT 1 AS ${q('k')} UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 """)
          source: a_rows is db.sql("""SELECT 1 AS ${q('k')}, 1 AS ${q('ck')}, 100 AS ${q('amt')} UNION ALL SELECT 2, 2, 200 UNION ALL SELECT 3, 9, 300 """)
          source: c is db.sql("""SELECT 1 AS ${q('k')}, 'c1' AS ${q('nm')} UNION ALL SELECT 2, 'c2' """) extend {
            primary_key: k
            dimension: arr is [k, k + 10]
          }`;
    const matched = [
      {zk: 1, ak: 1},
      {zk: 2, ak: 2},
      {zk: 3, ak: null},
      {zk: 4, ak: null},
    ];
    const supported = testDatabase.dialect.supportsJoinOnItsOwnJoins;
    const joinsOn = async (where: string, read: string) => {
      await expect(`
          ${rows}
          source: a is a_rows extend { join_one: c on c.k = ck; ${where} }
          run: zero extend { join_one: a on ${read} = k } -> {
            select: zk is k, ak is a.k
            order_by: zk
          }
        `).toEqualResult(testModel, matched);
    };
    test.when(supported)('filtered', () => joinsOn('where: amt > 0', 'a.c.k'));
    test.when(supported)('unfiltered', () => joinsOn('', 'a.c.k'));
    test.when(supported && unnestsInside)(
      'filtered, an array under a join below',
      () => joinsOn('where: amt > 0', 'a.c.arr.each')
    );
    test.when(!supported)('is an error where the dialect cannot', async () => {
      expect(
        await problemAt(
          testModel,
          `${rows}
          source: a is a_rows extend { join_one: c on c.k = ck }
          run: zero extend {
            join_one: a on a.c.k = k
          } -> { select: zk is k, ak is a.k }`,
          'join_one: a on'
        )
      ).toEqual({
        code: 'compiler-join-on-its-own-joins',
        message: `${testDatabase.dialect.name} cannot join 'a' with an on that reads the joins or arrays of 'a'; join it on fields of 'a' itself`,
        atMark: true,
      });
    });
  });

  // A filter can read a join below through a computed record.
  test('a filter reading a join below through a computed record', async () => {
    await expect(`
          source: two is db.sql("""SELECT 1 as ${q('k')}, 5 as ${q('x')} """)
          source: one is db.sql("""SELECT 1 as ${q('k')} """) extend {
            join_one: two on two.k = k
            dimension: r is {x is two.x}
            where: r.x > 0
          }
          source: zero is db.sql("""SELECT 1 as ${q('k')} """) extend {
            join_one: one on one.k = k
          }
          run: zero -> { select: k, x is one.two.x }
        `).toMatchResult(testModel, {k: 1, x: 5});
    // and the filter rejects what it should
    await expect(`
          source: two is db.sql("""SELECT 1 as ${q('k')}, -5 as ${q('x')} """)
          source: one is db.sql("""SELECT 1 as ${q('k')} """) extend {
            join_one: two on two.k = k
            dimension: r is {x is two.x}
            where: r.x > 0
          }
          source: zero is db.sql("""SELECT 1 as ${q('k')} """) extend {
            join_one: one on one.k = k
          }
          run: zero -> { select: k, x is one.two.x }
        `).toMatchResult(testModel, {k: 1, x: null});
  });

  // A column of a join below a filtered join, read from outside it, whose
  // name needs quoting.
  test('a column name which needs quoting, below a filtered join', async () => {
    await expect(`
          source: two is db.sql("""SELECT 1 as ${q('order')}, 1 as ${q('k')} """)
          source: one is db.sql("""SELECT 1 as ${q('k')}, 2 as ${q('j')} """) extend {
            where: j > 0
            join_one: two on two.k = k
          }
          source: zero is db.sql("""SELECT 1 as ${q('k')} """) extend {
            join_one: one on one.k = k
          }

          run: zero -> { group_by: g is one.two.\`order\` }
        `).toMatchResult(testModel, {g: 1});
  });

  // A distinct key is read without any expression in the query naming it,
  // and when the key is computed what the query reads is the columns its
  // expression reads, not the key's name.
  test('two levels below, reached by a computed primary key', async () => {
    await expect(`
          source: sf is db.table('malloytest.state_facts')

          source: three is sf extend {
            dimension: pk is births
            primary_key: pk
          }
          source: two is sf extend { join_one: three on three.state = state }
          source: one is sf extend {
            where: state ~ 'A%'
            join_one: two on two.state = state
          }
          source: zero is sf extend { join_one: one on one.state = state }

          run: zero -> {
            aggregate:
              child is one.two.count()
              grandchild is one.two.three.count()
          }
        `).toMatchResult(testModel, {child: 4, grandchild: 4});
  });

  // `two` is filtered as well, and the query reads `three` through both
  // filtered joins.
  test('two levels below, both filtered', async () => {
    await expect(`
          ${chain("where: state != 'AK'")}
          run: zero -> {
            aggregate:
              child is one.two.count()
              grandchild is one.two.three.count()
          }
        `).toMatchResult(testModel, {child: 3, grandchild: 3});

    await expect(`
          ${chain("where: state != 'AK'")}
          run: zero -> {
            where: state ~ 'A%' and state != 'AK'
            group_by: grandchild_state is one.two.three.state
            order_by: grandchild_state
            limit: 1
          }
        `).toMatchResult(testModel, {grandchild_state: 'AL'});
  });

  test('two levels below, beneath a join without a filter', async () => {
    await expect(`
          source: c is db.sql("""SELECT 9 as ${q('v')} """)
          source: two is db.sql("""SELECT 1 as ${q('k')} UNION ALL SELECT 2 """) extend {
            where: k > 1
            join_one: c on true
          }
          source: one is db.sql("""SELECT 1 as ${q('k')} UNION ALL SELECT 2 """) extend {
            join_one: two on two.k = k
          }
          source: zero is db.sql("""SELECT 1 as ${q('k')} UNION ALL SELECT 2 """) extend {
            join_one: one on one.k = k
          }
          run: zero -> {
            select: k, one_k is one.k, v is one.two.c.v
            order_by: k
          }
        `).toEqualResult(testModel, [
      {k: 1, one_k: 1, v: null},
      {k: 2, one_k: 2, v: 9},
    ]);
  });

  // An array is a column of the join above it.
  describe('an array two levels below', () => {
    const arrayChain = (filterTwo: string) => `
        source: sf is db.table('malloytest.state_facts')
        source: three is db.table('malloytest.airports') -> {
          group_by: state
          nest: types is { group_by: fac_type; aggregate: c is count() }
        }
        source: two is sf extend {
          ${filterTwo}
          join_one: three on three.state = state
        }
        source: one is sf extend {
          where: state ~ 'A%'
          join_one: two on two.state = state
        }
        source: zero is sf extend { join_one: one on one.state = state }
      `;

    test.when(unnestsInside)('read and aggregated', async () => {
      await expect(`
            ${arrayChain('')}
            run: zero -> {
              where: state ~ 'A%'
              group_by: s is one.two.three.state
              aggregate: n is one.two.three.types.count()
              order_by: s
              limit: 2
            }
          `).toMatchResult(testModel, {s: 'AK', n: 3}, {s: 'AL', n: 5});

      await expect(`
            ${arrayChain('')}
            run: zero -> {
              where: one.two.three.state = 'AK'
              group_by: fac_type is one.two.three.types.fac_type
              order_by: fac_type
              limit: 1
            }
          `).toMatchResult(testModel, {fac_type: 'AIRPORT'});
    });

    // An array the filtered join reads itself, in its `where:` or in an
    // `on` inside it.
    test.when(unnestsInside)('read by the filtered join itself', async () => {
      const twoArrays = `
            source: sf is db.table('malloytest.state_facts')
            source: three is db.table('malloytest.airports') -> {
              group_by: state
              nest: types is { group_by: fac_type; aggregate: c is count() }
            }
            source: two is sf extend {
              join_one: three on three.state = state
              join_one: sf2 is sf on sf2.births = three.types.c
            }`;
      // Of Alabama's facility types, only airports number over 100
      await expect(`
            ${twoArrays}
            source: one is two extend { where: three.types.c > 100 }
            source: zero is sf extend { join_one: one on one.state = state }
            run: zero -> {
              where: state = 'AL'
              select: state, x is one.three.state
            }
          `).toMatchResult(testModel, {state: 'AL', x: 'AL'});
      // No facility type's count is a state's births
      await expect(`
            ${twoArrays}
            source: one is two extend { where: state ~ 'A%' }
            source: zero is sf extend { join_one: one on one.state = state }
            run: zero -> {
              where: state = 'AL'
              aggregate: n is count(one.sf2.state)
            }
          `).toMatchResult(testModel, {n: 0});
    });

    test.when(unnestsInside)('below two filtered joins', async () => {
      await expect(`
            ${arrayChain("where: state != 'AK'")}
            run: zero -> {
              where: state ~ 'A%' and state != 'AK'
              group_by: s is one.two.three.state
              aggregate: n is one.two.three.types.count()
              order_by: s
              limit: 1
            }
          `).toMatchResult(testModel, {s: 'AL', n: 5});
    });
  });

  // An array the filtered join's `where:` reads, read from outside, answers
  // as the filtered source does on its own.
  describe('an array the filtered join reads, read outside it', () => {
    // Ten values, as the result matchers read at most ten rows
    const countdown = [9, 8, 7, 6, 5, 4, 3, 2, 1, 0];
    const readArrays = `
        source: sf is db.table('malloytest.state_facts')
        source: by_state is db.table('malloytest.airports') -> {
          group_by: state
          nest: types is { group_by: fac_type; aggregate: c is count() }
        }
        source: big is by_state extend { where: types.c > 100 }
        source: nums is sf -> { select: state, top is [1, 2, 3] }
        source: big_nums is nums extend { where: top.each > 1 }
        source: long is sf -> { select: state, la is [${countdown.join(', ')}] }
        source: long_f is long extend { where: la.each > 0 }
        source: zero is sf extend {
          join_one: b is big on b.state = state
          join_one: bn is big_nums on bn.state = state
          join_one: lf is long_f on lf.state = state
        }
      `;

    test.when(
      unnestsInside && testDatabase.dialect.requiresExplicitUnnestOrdering
    )('array of values keeps its order', async () => {
      await expect(`
          ${readArrays}
          run: zero -> {
            where: state = 'AL'
            select: state, e is lf.la.each
            order_by: state
          }
        `).toEqualResult(
        testModel,
        countdown.filter(n => n > 0).map(e => ({state: 'AL', e}))
      );
    });

    test.when(!unnestsInside)(
      'is an error where the dialect cannot unnest inside a join',
      async () => {
        const name = testDatabase.dialect.name;
        const from = `
          source: one is db.sql("""SELECT 1 AS ${q('k')} """) extend {
            WHERE
            dimension: l is [10, 11]
          }
          run: db.sql("""SELECT 1 AS ${q('k')} """) extend {`;
        const to = '} -> { select: k, e is one.l.each }';
        expect(
          await problemAt(
            testModel,
            `${from.replace('WHERE', 'where: k > 0')}
            join_one: one on one.k = k
            ${to}`,
            'join_one: one on'
          )
        ).toEqual({
          code: 'compiler-unnest-in-parenthesized-join',
          message: `${name} cannot read array 'l' inside 'one', because 'one' has a where:; read the array outside a filtered or nested-data join, or remove the where:`,
          atMark: true,
        });
        expect(
          await problemAt(
            testModel,
            `${from.replace('WHERE', '')}
            join_one: one on one.l.each = k
            ${to}`,
            'join_one: one on'
          )
        ).toEqual({
          code: 'compiler-unnest-in-parenthesized-join',
          message: `${name} cannot read array 'l' inside 'one', because the on of 'one' reads its own joins or arrays; read the array outside a filtered or nested-data join, or remove that on`,
          atMark: true,
        });
      }
    );

    test.when(unnestsInside)('array of records aggregated', async () => {
      await expect(`
            ${readArrays}
            run: zero -> {
              where: state ~ 'A%'
              group_by: state
              aggregate:
                rows is b.count()
                n is b.types.count()
                total is b.types.c.sum()
              order_by: state
              limit: 2
            }
          `).toMatchResult(
        testModel,
        {state: 'AK', rows: 1, n: 2, total: 578},
        {state: 'AL', rows: 1, n: 1, total: 180}
      );
    });

    test.when(unnestsInside)('array of records selected', async () => {
      await expect(`
            ${readArrays}
            run: zero -> {
              where: state = 'AK'
              select: state, fac_type is b.types.fac_type, c is b.types.c
              order_by: fac_type
            }
          `).toEqualResult(testModel, [
        {state: 'AK', fac_type: 'AIRPORT', c: 474},
        {state: 'AK', fac_type: 'SEAPLANE BASE', c: 104},
      ]);
    });

    test.when(unnestsInside)('array of values aggregated', async () => {
      await expect(`
            ${readArrays}
            run: zero -> {
              where: state = 'AL'
              aggregate:
                rows is bn.count()
                n is bn.top.count()
                total is bn.top.each.sum()
            }
          `).toMatchResult(testModel, {rows: 1, n: 2, total: 5});
    });

    test.when(unnestsInside)('array of values selected', async () => {
      await expect(`
            ${readArrays}
            run: zero -> {
              where: state = 'AL'
              select: state, e is bn.top.each
              order_by: e
            }
          `).toEqualResult(testModel, [
        {state: 'AL', e: 2},
        {state: 'AL', e: 3},
      ]);
    });
  });
});

test('joined filtered explores with NO dependencies', async () => {
  await expect(`
      source: sf is db.table('malloytest.state_facts') extend {
        measure: state_count is count()
        primary_key: state
      }

      source: al is sf extend {where: state = 'AL'}

      source: a is sf extend {
        where: state ~ 'A%'
        join_one: al with state
      }

      source: allx is sf extend {
        join_one: a with state
      }
      // # test.debug
      run: allx -> {
        aggregate:
          allx is state_count
          a is a.state_count
          al is a.al.state_count
      }
    `).toMatchResult(testModel, {allx: 51, a: 4, al: 1});
});

test('a condition of a join is a single term beside the others', async () => {
  // Flags are numbers so that the same rows mean the same on every dialect
  const tm = mkTestModel(testDatabase, {
    rws: [
      {k: 1, ai: 1, bi: 9, fa: 0, fb: 0},
      {k: 2, ai: 2, bi: 9, fa: 1, fb: 0},
    ],
  });
  await expect(`
      source: only_a is rws extend { where: fa = 1 }
      source: two_filters is rws extend { where: (fa = 1 or fb = 1), k > 5 }
      run: rws extend {
        join_one: by_or is only_a on (by_or.k = ai or by_or.k = bi)
        join_one: filtered is two_filters on filtered.k = ai
      } -> {
        aggregate:
          or_matched is by_or.count()
          filter_matched is filtered.count()
      }
    `).toMatchResult(tm, {or_matched: 1, filter_matched: 0});
});

const joinModelText = `
  source: aircraft_models is db.table('malloytest.aircraft_models') extend {
    primary_key: aircraft_model_code
    measure: model_count is count()
    view: manufacturer_models is {
      group_by: manufacturer
      aggregate: num_models is count()
    }
    view: manufacturer_seats is {
      group_by: manufacturer
      aggregate: total_seats is seats.sum()
    }
  }

  source: aircraft is db.table('malloytest.aircraft') extend {
    primary_key: tail_num
    measure: aircraft_count is count()
  }

  source: funnel is aircraft_models->manufacturer_models extend {
    join_one: seats is aircraft_models->manufacturer_seats
        with manufacturer
  }
`;

const joinModel = wrapTestModel(testDatabase, joinModelText);
const joinTestModel = wrapTestModel(testDatabase, '');

it('model source refine join', async () => {
  await expect(`
      source: a2 is aircraft extend {
        join_one: aircraft_models with aircraft_model_code
      }
      run: a2 -> {
        aggregate:
          aircraft_count
          aircraft_models.model_count
      }
    `).toMatchResult(joinModel, {model_count: 1416});
});

it('model source refine in query join', async () => {
  await expect(`
      run: aircraft extend {
        join_one: aircraft_models with aircraft_model_code
      } -> {
        aggregate:
          aircraft_count
          aircraft_models.model_count
      }
    `).toMatchResult(joinModel, {model_count: 1416});
});

it('model: join fact table query', async () => {
  await expect(`
      run: aircraft_models extend {
        join_one: am_facts is
          aircraft_models->{
            group_by: m is manufacturer
            aggregate: num_models is count()
          } with manufacturer
      } -> {
        select:
          manufacturer
          am_facts.num_models
        order_by: 2 desc
        limit: 1
      }
    `).toMatchResult(joinModel, {num_models: 1147});
});

it('model: funnel - merge two queries', async () => {
  await expect(`
      run: aircraft_models->{
        group_by: m is manufacturer
        aggregate: num_models is count()
        } extend {
          join_one: seats_join is
            aircraft_models->{
              group_by: m is manufacturer
              aggregate: total_seats is seats.sum()
            } with m
        } -> {
          select:
            m
            num_models
            seats_join.total_seats
          order_by: 2 desc
          limit: 1
        }
    `).toMatchResult(joinModel, {
    num_models: 1147,
    total_seats: 252771,
  });
});

it('model: modeled funnel', async () => {
  await expect(`
      run: aircraft_models-> manufacturer_models extend {
        join_one: seats is aircraft_models->manufacturer_seats with manufacturer
      } -> {
        select:
          manufacturer,
          num_models,
          seats.total_seats
        order_by: 2 desc
        limit: 1
      }
    `).toMatchResult(joinModel, {
    num_models: 1147,
    total_seats: 252771,
  });
});

it('model: modeled funnel2', async () => {
  await expect(`
      run: funnel->{
        select:
        manufacturer
          num_models
          seats.total_seats
        order_by: 2 desc
        limit: 1
      }
    `).toMatchResult(joinModel, {
    num_models: 1147,
    total_seats: 252771,
  });
});

it('activates parent join when fields in leaf join are referenced', async () => {
  await expect(`
      source: flights is db.table('malloytest.flights') extend {
        join_one: aircraft is db.table('malloytest.aircraft')
          on tail_num = aircraft.tail_num
        join_one: aircraft_models is db.table('malloytest.aircraft_models')
          on aircraft.aircraft_model_code = aircraft_models.aircraft_model_code
      }

      run: flights -> {
        group_by: aircraft_models.seats
        aggregate: flight_count is count()
        limit: 5
      }
    `).toMatchRows(joinTestModel, [{}, {}, {}, {}, {}]);
});

// I don't know what join issue 440 was, there was a change of repos and that
// is no longer recorded anywhere. I suspect it was the indirect reference to
// the leaf join field. In a world where the join tree is built from fieldUsage
// that automatically works, but what is a problem is inferring the join tree
// from the ordering of usages. Inverting the "on" comparison in this test
// caused it to fail when the previous one passed.
it('join issue440', async () => {
  await expect(`
      source: aircraft is db.table('malloytest.aircraft')
      source: aircraft_models is db.table('malloytest.aircraft_models')

      source: flights is db.table('malloytest.flights') extend {
        join_one: aircraft on aircraft.tail_num = tail_num
        join_one: aircraft_models on aircraft_models.aircraft_model_code = aircraft.aircraft_model_code
      }

      run: flights-> {
        group_by: testtwo is aircraft_models.seats
        limit: 1
      }
    `).toMatchResult(joinTestModel, {});
});

describe('a join whose on reads another join', () => {
  const model = wrapTestModel(
    testDatabase,
    `
    source: per_carrier is db.table('malloytest.flights') -> {
      group_by: carrier
      aggregate: flight_count is count()
    }
    source: carriers is db.table('malloytest.carriers') extend {
      join_one: f is per_carrier on f.carrier = code
      dimension: flight_count is f.flight_count
      dimension: is_busy is flight_count > 30000
    }
    source: with_aa is db.table('malloytest.carriers') extend {
      join_one: aa is db.table('malloytest.carriers') on aa.code = 'AA'
    }
    `
  );
  it('reading it directly', async () => {
    await expect(`
      run: carriers extend {
        join_one: busy is db.table('malloytest.carriers')
          on busy.code = code and f.flight_count > 30000
      } -> { aggregate: busy_count is count() { where: busy.code is not null } }
    `).toMatchResult(model, {busy_count: 6});
  });
  it('reading it through a dimension', async () => {
    await expect(`
      run: carriers extend {
        join_one: busy is db.table('malloytest.carriers')
          on busy.code = code and flight_count > 30000
      } -> { aggregate: busy_count is count() { where: busy.code is not null } }
    `).toMatchResult(model, {busy_count: 6});
  });
  it('reading it through a dimension which reads a dimension', async () => {
    await expect(`
      run: carriers extend {
        join_one: busy is db.table('malloytest.carriers')
          on busy.code = code and is_busy
      } -> { aggregate: busy_count is count() { where: busy.code is not null } }
    `).toMatchResult(model, {busy_count: 6});
  });
  it('reading a join inside another join directly', async () => {
    await expect(`
      run: carriers extend {
        join_one: prior is carriers on prior.code = code
        join_one: middle is with_aa on middle.code = prior.code
        join_one: last is carriers on last.code = middle.aa.code
      } -> { aggregate: last_count is last.count() }
    `).toMatchResult(model, {last_count: 1});
  });
  it('reading a join inside another join through a dimension', async () => {
    await expect(`
      run: carriers extend {
        join_one: prior is carriers on prior.code = code
        join_one: middle is with_aa on middle.code = prior.code
        dimension: middle_aa is middle.aa.code
        join_one: last is carriers on last.code = middle_aa
      } -> { aggregate: last_count is last.count() }
    `).toMatchResult(model, {last_count: 1});
  });
});

describe('unnesting an array from a joined source', () => {
  const model = wrapTestModel(
    testDatabase,
    `
    source: per_carrier is db.table('malloytest.flights') -> {
      group_by: carrier
      nest: origins is { group_by: origin; aggregate: flight_count is count() }
    }
    source: carriers is db.table('malloytest.carriers') extend {
      join_one: f is per_carrier on f.carrier = code
      dimension: origins is f.origins
      dimension: origins_too is origins
      dimension: in_record is {origins is f.origins}
    }
    `
  );
  const nests = testDatabase.dialect.supportsNesting;
  it.when(nests)('named on the join', async () => {
    await expect(`
      run: carriers -> {
        where: code = 'AA'
        aggregate: flight_count is f.origins.flight_count.sum()
      }
    `).toMatchResult(model, {flight_count: 34577});
  });
  it.when(nests)('through a dimension', async () => {
    await expect(`
      run: carriers -> {
        where: code = 'AA'
        aggregate: flight_count is origins.flight_count.sum()
      }
    `).toMatchResult(model, {flight_count: 34577});
  });
  it.when(nests)('through a dimension which reads a dimension', async () => {
    await expect(`
      run: carriers -> {
        where: code = 'AA'
        aggregate: flight_count is origins_too.flight_count.sum()
      }
    `).toMatchResult(model, {flight_count: 34577});
  });
  it.when(nests)('inside a record a dimension computes', async () => {
    await expect(`
      run: carriers -> {
        where: code = 'AA'
        aggregate: flight_count is in_record.origins.flight_count.sum()
      }
    `).toMatchResult(model, {flight_count: 34577});
  });
});

/**
 * Small tables for questions about which joins read what. `sameAs` checks a
 * question against the same question asked another way.
 */
function lookupModel() {
  const model = wrapTestModel(
    testDatabase,
    `
    ##! experimental.join_types
    source: lk is db.sql("""
      SELECT 1 AS ${q('id')}, 'L1' AS ${q('nm')}
      UNION ALL SELECT 2, 'L2' UNION ALL SELECT 11, 'L11'
      UNION ALL SELECT 12, 'L12' UNION ALL SELECT 99, 'L99'
    """)
    source: rows3 is db.sql("""
      SELECT 1 AS ${q('id')}, 11 AS ${q('fk')}
      UNION ALL SELECT 2, 12 UNION ALL SELECT 3, 13
    """)
    source: base is rows3 -> { select: id, fk, arr is [id, fk] }
    source: with_rec is lk -> { select: id, nm, rec is {k is id} }
    source: with_nested_rec is lk -> {
      select: id, nm, outer_rec is {inner_rec is {k is id}}
    }
    source: with_recs is rows3 -> {
      select: id, fk, recs is [{r is {k is id}}, {r is {k is fk}}]
    }
    source: filtered is lk extend {
      join_one: c is lk on c.id = id
      where: c.nm != 'L99'
    }
    source: filtered_flat is lk extend { where: nm != 'L99' }
    `
  );
  async function sameAs(src: string, oracle: string) {
    const {data} = await runQuery(model.model, oracle);
    await expect(src).toEqualResult(model, data);
  }
  return {sameAs};
}

describe('a join reading beneath itself', () => {
  const {sameAs} = lookupModel();
  it('its own record, and another join through a dimension', async () => {
    await sameAs(
      `run: rows3 extend {
        join_one: u is lk on u.id = id
        dimension: k is u.id + 10
        join_one: p is with_rec on p.rec.k = k
      } -> { select: pn is p.nm, id; order_by: id }`,
      `run: rows3 extend {
        join_one: u is lk on u.id = id
        dimension: k is u.id + 10
        join_one: p is lk on p.id = k
      } -> { select: pn is p.nm, id; order_by: id }`
    );
  });
  it('a filtered source reading its own join, and another join through a dimension', async () => {
    await sameAs(
      `run: rows3 extend {
          join_one: u is lk on u.id = id
          dimension: k is u.id + 10
          join_one: f is filtered on f.id = k
        } -> { select: fn is f.nm, id; order_by: id }`,
      `run: rows3 extend {
          join_one: u is lk on u.id = id
          dimension: k is u.id + 10
          join_one: f is filtered_flat on f.id = k
        } -> { select: fn is f.nm, id; order_by: id }`
    );
  });
});

describe("a join reading another join's record", () => {
  const {sameAs} = lookupModel();
  const reading = (joined: string, extend = '') => `
    run: rows3 extend {
      join_one: a is ${joined} on a.id = id
      ${extend}
    } -> { select: bn is b.nm, id; order_by: id }`;
  const direct = reading('lk', 'join_one: b is lk on b.id = a.id + 10');
  it('in its on', async () => {
    await sameAs(
      reading('with_rec', 'join_one: b is lk on b.id = a.rec.k + 10'),
      direct
    );
  });
  it('in a record of a record', async () => {
    await sameAs(
      reading(
        'with_nested_rec',
        'join_one: b is lk on b.id = a.outer_rec.inner_rec.k + 10'
      ),
      direct
    );
  });
  it('through a dimension', async () => {
    await sameAs(
      reading(
        'with_rec',
        `dimension: ak is a.rec.k + 10
        join_one: b is lk on b.id = ak`
      ),
      direct
    );
  });
  it('through a computed record', async () => {
    await sameAs(
      reading(
        'lk',
        `dimension: outer_rec is {inner_rec is {k is a.id + 10}}
        join_one: b is lk on b.id = outer_rec.inner_rec.k`
      ),
      direct
    );
  });
  it('in an array it computes', async () => {
    const unnesting = (joined: string, k: string) => `
      run: rows3 extend {
        join_one: a is ${joined} on a.id = id
        dimension: computed is [${k}, 500]
      } -> { select: id, e is computed.each; order_by: id, e }`;
    await sameAs(unnesting('with_rec', 'a.rec.k'), unnesting('lk', 'a.id'));
  });
});

describe('a composite source as a join', () => {
  const model = wrapTestModel(
    testDatabase,
    `
    ##! experimental { join_types composite_sources }
    source: lk is db.sql("""
      SELECT 1 AS ${q('id')}, 'L1' AS ${q('nm')}
      UNION ALL SELECT 2, 'L2' UNION ALL SELECT 11, 'L11'
      UNION ALL SELECT 12, 'L12' UNION ALL SELECT 99, 'L99'
    """)
    source: rows3 is db.sql("""
      SELECT 1 AS ${q('id')}, 11 AS ${q('fk')}
      UNION ALL SELECT 2, 12 UNION ALL SELECT 3, 13
    """)
    source: with_extra is lk extend { dimension: extra is 1 }
    source: comp is compose(lk, with_extra)
    `
  );
  // Each question is checked against the same question asked of the slice
  // the composite resolves to.
  async function sameAs(src: string, oracle: string) {
    const {data} = await runQuery(model.model, oracle);
    await expect(src).toEqualResult(model, data);
  }
  const joinedOn = (b: string, on: string) => `
    run: rows3 extend {
      join_one: a is lk on a.id = id
      dimension: k is a.id + 10
      join_one: b is ${b} on ${on}
    } -> { select: bn is b.nm, id, x is b.extra; order_by: id }`;
  it('an on which reads another join', async () => {
    await sameAs(
      joinedOn('comp', 'b.id = a.id + 10'),
      joinedOn('with_extra', 'b.id = a.id + 10')
    );
  });
  it('an on which reads another join through a dimension', async () => {
    await sameAs(
      joinedOn('comp', 'b.id = k'),
      joinedOn('with_extra', 'b.id = k')
    );
  });
  it('a right join', async () => {
    const rightJoined = (b: string) => `
      run: rows3 extend { join_one: b is ${b} right on b.id = id }
        -> { select: bn is b.nm, id, x is b.extra; order_by: bn }`;
    await sameAs(rightJoined('comp'), rightJoined('with_extra'));
  });
});

describe('a join beside an unnested array', () => {
  const model = wrapTestModel(
    testDatabase,
    `
    source: one is db.sql("""SELECT 1 AS ${q('id')}, 'one' AS ${q('nm')} """)
    source: base is db.sql("""SELECT 1 AS ${q('id')} """) -> {
      select: id, arr is [1, 2]
    }
    source: on_id is base extend { join_one: t is one on t.id = id }
    `
  );
  it('selecting from both', async () => {
    await expect(`
      run: on_id -> { select: t.nm, e is arr.each; order_by: e }
    `).toEqualResult(model, [
      {nm: 'one', e: 1},
      {nm: 'one', e: 2},
    ]);
  });
  it('aggregating over both', async () => {
    await expect(`
      run: on_id -> { aggregate: n is t.count(), c is arr.count() }
    `).toEqualResult(model, [{n: 1, c: 2}]);
  });
  it('a join with a column named v', async () => {
    const vSource = (name: string) =>
      `db.sql("""SELECT 1 AS ${q('id')}, 777 AS ${q(name)} """)`;
    const {data} = await runQuery(
      model.model,
      `run: base extend { join_one: t is ${vSource('w')} on t.id = id }
        -> { select: tv is t.w, e is arr.each; order_by: e }`
    );
    await expect(`
      run: base extend { join_one: t is ${vSource('v')} on t.id = id }
        -> { select: tv is t.v, e is arr.each; order_by: e }
    `).toEqualResult(model, data);
  });
  it('an index over both', async () => {
    await expect(`
      run: on_id -> { index: t.nm, arr.each }
    `).toMatchResult(model, {});
  });
});

it('join issue1092', async () => {
  await expect(`
      run: db.table('malloytest.state_facts') -> {
        extend: {join_one: sf is db.table('malloytest.state_facts') on sf.state = state}
        aggregate: x is sf.births.sum() { where:  state = 'CA' }
      }
    `).toMatchResult(joinTestModel, {});
});

it('always join in query', async () => {
  await expect(`
      run: db.table('malloytest.state_facts') -> {
        join_cross: x is db.table('malloytest.state_facts') on true
        select: x is 1
      } -> {
        aggregate: c is count()
      }
    `).toMatchResult(joinModel, {c: 51 * 51});
});

it('not always join in extend', async () => {
  await expect(`
      run: db.table('malloytest.state_facts') -> {
        extend: {
          join_cross: x is db.table('malloytest.state_facts') on true
        }
        select: x is 1
      } -> {
        aggregate: c is count()
      }
    `).toMatchResult(joinModel, {c: 51});
});

it('always inner join has side effects (in group_by)', async () => {
  await expect(`
      ##! experimental.join_types
      run: db.table('malloytest.state_facts') -> {
        join_cross: x is db.table('malloytest.state_facts') inner on false
        group_by: x is 1
      } -> {
        aggregate: c is count()
      }
    `).toMatchResult(joinModel, {c: 0});
});

const matrixModel = `
      ##! experimental.join_types
      source: am_states is db.table('malloytest.state_facts') -> {
        select: *
        where: state ~ r'^(A|M)'
      } extend {
        measure:
          am_count is count()
          am_sum is airport_count.sum()
      }

      query: ac_states_base is db.table('malloytest.state_facts') -> {
        select: *
        where: state ~ r'^(A|C)'
      }

      // mulitply the number of rows in ac_states so we have a many to one join
      source: ac_states is ac_states_base -> {
        extend: {
          join_cross: b is ac_states_base
        }
        select:
          b.state
          b.airport_count
      } extend {
        measure:
          ac_count is count()
          ac_sum is airport_count.sum()
      }
  `;

it('join_many', async () => {
  const testModel = wrapTestModel(testDatabase, '');
  await expect(`
      source: m is db.table('malloytest.aircraft_models') extend {
        join_many:
          a is db.table('malloytest.aircraft') extend {
            measure: avg_year is floor(avg(year_built))
          } on a.aircraft_model_code=aircraft_model_code
        measure: avg_seats is floor(avg(seats))
      }
      run: m->{aggregate: avg_seats, a.avg_year}
      `).toMatchResult(testModel, {avg_year: 1969, avg_seats: 7});
});

it('join_many condition no primary key', async () => {
  const testModel = wrapTestModel(testDatabase, '');
  await expect(`
      source: a is db.table('malloytest.airports')
      source: b is db.table('malloytest.state_facts') extend {
        join_many: a on state=a.state
      }
      run: b->{aggregate: c is airport_count.sum()}
    `).toMatchResult(testModel, {c: 19701});
});

it('join_many filter multiple values', async () => {
  const testModel = wrapTestModel(testDatabase, '');
  await expect(`
      source: a is db.table('malloytest.airports') extend {
        where: state = 'NH' | 'CA'
      }
      run: db.table('malloytest.state_facts') extend {
        join_many: a on state=a.state
      } -> {
        aggregate: c is airport_count.sum()
        group_by: a.state
      }
    `).toMatchRows(testModel, [
    {state: null, c: 18605},
    {state: 'CA', c: 984},
    {state: 'NH', c: 112},
  ]);
});

it('join_one condition no primary key', async () => {
  const testModel = wrapTestModel(testDatabase, '');
  await expect(`
      source: a is db.table('malloytest.state_facts')
      source: b is db.table('malloytest.airports') extend {
        join_one: a on state=a.state
      }
      run: b -> {
        aggregate: c is a.airport_count.sum()
      }
    `).toMatchResult(testModel, {c: 19701});
});

it('join_one filter multiple values', async () => {
  const testModel = wrapTestModel(testDatabase, '');
  await expect(`
      source: a is db.table('malloytest.state_facts') extend {
        where: state = 'TX' | 'LA'
      }
      source: b is db.table('malloytest.airports') extend {
        join_one: a on state=a.state
      }
      run: b-> {
        aggregate: c is a.airport_count.sum()
        group_by: a.state
      }
    `).toMatchRows(testModel, [
    {state: 'TX', c: 1845},
    {state: 'LA', c: 500},
    {state: null, c: 0},
  ]);
});

it('join_many cross from', async () => {
  // a cross join produces a Many to Many result.
  // symmetric aggregate are needed on both sides of the join
  // Check the row count and that sums on each side work properly.
  const testModel = wrapTestModel(testDatabase, '');
  await expect(`
      source: a is db.table('malloytest.state_facts') extend {
        dimension: x is airport_count/10000
      }
      source: f is a extend {
        join_cross: a
      }
      run: f->{
        aggregate:
          row_count is count(concat(state,a.state))
          left_count is count()
          right_count is a.count()
          left_sum is airport_count.sum()
          right_sum is a.airport_count.sum()
          left_small_sum is round(x.sum() * 10000)
          right_small_sum is round(x.sum() * 10000)
      }
    `).toMatchResult(testModel, {
    row_count: 51 * 51,
    left_sum: 19701,
    right_sum: 19701,
    left_small_sum: 19701,
    right_small_sum: 19701,
  });
});

it('join_one only', async () => {
  // a cross join produces a Many to Many result.
  // symmetric aggregate are needed on both sides of the join
  // Check the row count and that sums on each side work properly.
  const testModel = wrapTestModel(testDatabase, '');
  await expect(`
      query: q is db.table('malloytest.state_facts')->{
        aggregate: r is airport_count.sum()
      }
      source: f is db.table('malloytest.state_facts') extend {
        join_one: a is q
      }
      run: f->{
        aggregate:
          row_count is count(concat(state,a.r::string))
          left_sum is airport_count.sum()
          right_sum is a.r.sum()
          sum_sum is sum(airport_count + a.r)
      }
    `).toMatchResult(testModel, {
    row_count: 51,
    left_sum: 19701,
    right_sum: 19701,
    sum_sum: 19701 + 51 * 19701,
  });
});

it('join_many cross ON', async () => {
  // a cross join produces a Many to Many result.
  // symmetric aggregate are needed on both sides of the join
  // Check the row count and that sums on each side work properly.
  const testModel = wrapTestModel(testDatabase, '');
  await expect(`
      source: a is db.table('malloytest.state_facts')
      source: f is a extend {
        join_cross: a on a.state = 'CA' | 'NY'
      }
      run: f->{
        aggregate:
          row_count is count(concat(state,a.state))
          left_sum is airport_count.sum()
          right_sum is a.airport_count.sum()
      }
    `).toMatchResult(testModel, {
    row_count: 51 * 2,
    left_sum: 19701,
    right_sum: 1560,
  });
});

it('join inner', async () => {
  // a cross join produces a Many to Many result.
  // symmetric aggregate are needed on both sides of the join
  // Check the row count and that sums on each side work properly.
  const testModel = wrapTestModel(testDatabase, '');
  await expect(`
      ${matrixModel}
      run: ac_states -> {
        extend: {
          join_one: am_states inner on state = am_states.state
        }
        aggregate:
          ac_count
          ac_sum
          am_states.am_sum
          am_states.am_count

      }
      `).toMatchResult(testModel, {
    ac_count: 28,
    ac_sum: 10402,
    am_count: 4,
    am_sum: 1486,
    //show_sql_fail: 1,
  });
});

it('join left', async () => {
  // a cross join produces a Many to Many result.
  // symmetric aggregate are needed on both sides of the join
  // Check the row count and that sums on each side work properly.
  const testModel = wrapTestModel(testDatabase, '');
  await expect(`
      ${matrixModel}
      run: ac_states -> {
        extend: {
          join_one: am_states left on state = am_states.state
        }
        aggregate:
          ac_count
          ac_sum
          am_states.am_sum
          am_states.am_count

      }
      `).toMatchResult(testModel, {
    ac_count: 49,
    ac_sum: 21336,
    am_count: 4,
    am_sum: 1486,
    //show_sql_fail: 1,
  });
});

it('join right', async () => {
  // a cross join produces a Many to Many result.
  // symmetric aggregate are needed on both sides of the join
  // Check the row count and that sums on each side work properly.
  const testModel = wrapTestModel(testDatabase, '');
  await expect(`
      ${matrixModel}
      run: ac_states -> {
        extend: {
          join_one: am_states right on state = am_states.state
        }
        aggregate:
          ac_count
          ac_sum
          am_states.am_sum
          am_states.am_count

      }
      `).toMatchResult(testModel, {
    ac_count: 28,
    ac_sum: 10402,
    am_count: 12,
    am_sum: 4139,
    //show_sql_fail: 1,
  });
});

it.when(testDatabase.dialect.supportsFullJoin)('join full', async () => {
  // a cross join produces a Many to Many result.
  // symmetric aggregate are needed on both sides of the join
  // Check the row count and that sums on each side work properly.
  const testModel = wrapTestModel(testDatabase, '');
  await expect(`
      ${matrixModel}
      run: ac_states -> {
        extend: {
          join_one: am_states full on state = am_states.state
        }
        aggregate:
          ac_count
          ac_sum
          am_states.am_sum
          am_states.am_count

      }
      `).toMatchResult(testModel, {
    ac_count: 49,
    ac_sum: 21336,
    am_count: 12,
    am_sum: 4139,
  });
});

const orderByModel = wrapTestModel(
  testDatabase,
  `
    source: models is db.table('malloytest.aircraft_models') extend {
      measure: model_count is count()
    }`
);

it('turtle references joined element', async () => {
  await expect(`
      source: a is db.table('malloytest.aircraft') extend {
        primary_key: tail_num
        measure: aircraft_count is count()
      }

      run: db.table('malloytest.flights') extend {
        primary_key: id2
        join_one: a with tail_num

        measure: flight_count is count()
        view: foo is {
          group_by: carrier
          aggregate: flight_count
          aggregate: a.aircraft_count
        }
      } -> foo
    `).toMatchResult(orderByModel, {});
});

// Written flat, a join that can match on its own matches rows where the join
// above it didn't. A filtered source goes in parentheses with its joins, so
// none of them matches where it doesn't.
describe('a join of a join that can match on its own', () => {
  const model = wrapTestModel(
    testDatabase,
    `
    ##! experimental.join_types
    source: c is db.sql("""SELECT 9 AS ${q('v')} """)
    source: c2 is db.sql("""SELECT 9 AS ${q('v')} UNION ALL SELECT 10 """)
    source: zero is db.sql("""SELECT 1 AS ${q('k')} UNION ALL SELECT 2 """)
    source: one_rows is db.sql("""SELECT 1 AS ${q('k')}, 1 AS ${q('ck')} """)
    `
  );
  // `one` matches zero's k = 1 and not k = 2. Its where:, when it has one,
  // accepts its only row.
  const query = (join: string, filtered: boolean) => `
    source: one is one_rows extend { ${filtered ? 'where: ck = 1' : ''} ${join} }
    run: zero extend { join_one: one on one.k = k } -> {
      select: k, one_k is one.k, v is one.c.v
      order_by: k, v
    }`;
  const matchedAnyway = [
    {k: 1, one_k: 1, v: 9},
    {k: 2, one_k: null, v: 9},
  ];
  const unmatchedC = [
    {k: 1, one_k: 1, v: 9},
    {k: 2, one_k: null, v: null},
  ];

  test.each([
    ['an on which reads nothing of the join above', 'join_one: c on true'],
    ['a join_cross', 'join_cross: c'],
    ['an on which matches a NULL', 'join_one: c on c.v = 9 or ck = null'],
  ])('%s', async (_name, join) => {
    await expect(query(join, false)).toEqualResult(model, matchedAnyway);
    await expect(query(join, true)).toEqualResult(model, unmatchedC);
  });

  // Malloy's != matches a NULL
  test('a join_many whose on matches a NULL', async () => {
    const join = 'join_many: c is c2 on c.v != ck';
    await expect(query(join, false)).toEqualResult(model, [
      {k: 1, one_k: 1, v: 9},
      {k: 1, one_k: 1, v: 10},
      {k: 2, one_k: null, v: 9},
      {k: 2, one_k: null, v: 10},
    ]);
    await expect(query(join, true)).toEqualResult(model, [
      {k: 1, one_k: 1, v: 9},
      {k: 1, one_k: 1, v: 10},
      {k: 2, one_k: null, v: null},
    ]);
  });

  test('an inner join', async () => {
    // flat, it narrows the whole query
    await expect(
      query('join_one: c inner on c.v = ck + 8', false)
    ).toEqualResult(model, [{k: 1, one_k: 1, v: 9}]);
    // under a filter, only the source
    await expect(
      query('join_one: c inner on c.v = ck + 8', true)
    ).toEqualResult(model, unmatchedC);
    await expect(
      query('join_one: c inner on c.v = ck + 100', true)
    ).toEqualResult(model, [
      {k: 1, one_k: null, v: null},
      {k: 2, one_k: null, v: null},
    ]);
  });
});

describe('which joins are parenthesized', () => {
  const model = wrapTestModel(
    testDatabase,
    `
    source: zero is db.sql("""SELECT 1 AS ${q('k')} UNION ALL SELECT 2 """)
    source: one_rows is db.sql("""SELECT 1 AS ${q('k')}, 1 AS ${q('ck')} """)
    source: c is db.sql("""SELECT 1 AS ${q('k')}, 9 AS ${q('v')} UNION ALL SELECT 0, 8 """) extend { primary_key: k }
    `
  );
  const parenthesized = async (malloy: string) => {
    const sql = await model.model.loadQuery(malloy).getSQL();
    return (sql.match(/JOIN \(\n/g) ?? []).length;
  };

  // These joins match nothing where `one` doesn't, so the parentheses change
  // no rows; the rule is still only that `one` has a where:.
  test.each(['join_one: c on c.k = ck', 'join_one: c with ck'])(
    'a filtered source with %s has the rows of flat joins',
    async join => {
      const query = (where: string) => `
        source: one is one_rows extend { ${where} ${join} }
        run: zero extend { join_one: one on one.k = k } -> {
          select: k, one_k is one.k, v is one.c.v
          order_by: k
        }`;
      const rows = [
        {k: 1, one_k: 1, v: 9},
        {k: 2, one_k: null, v: null},
      ];
      expect(await parenthesized(query(''))).toBe(0);
      await expect(query('')).toEqualResult(model, rows);
      expect(await parenthesized(query('where: ck = 1'))).toBe(1);
      await expect(query('where: ck = 1')).toEqualResult(model, rows);
    }
  );

  test("the query's own source never is", async () => {
    const query = `
      run: one_rows extend { where: ck = 1 join_one: c on true } -> {
        select: k, v is c.v
        order_by: v
      }`;
    expect(await parenthesized(query)).toBe(0);
    await expect(query).toEqualResult(model, [
      {k: 1, v: 8},
      {k: 1, v: 9},
    ]);
  });
});

// A query of any shape reads the joins inside the parentheses.
describe('queries over a filtered joined source', () => {
  const model = wrapTestModel(
    testDatabase,
    `
    source: zero is db.sql("""SELECT 1 AS ${q('k')} UNION ALL SELECT 2 """)
    source: items is db.sql("""
      SELECT 1 AS ${q('ok')}, 10 AS ${q('amt')} UNION ALL SELECT 1, 20
      UNION ALL SELECT 2, 40 UNION ALL SELECT 3, 80
    """)
    // Order 3 is filtered out
    source: orders is db.sql("""
      SELECT 1 AS ${q('id')}, 1 AS ${q('k')}, 100 AS ${q('fee')}, 'a' AS ${q('nm')}
      UNION ALL SELECT 2, 1, 200, 'b' UNION ALL SELECT 3, 1, 400, 'c'
    """) extend {
      where: items.amt < 80
      join_many: items on items.ok = id
    }
    source: joined is zero extend { join_many: orders on orders.k = k }
    `
  );

  test('symmetric aggregates at each level of a join_many in a join_many', async () => {
    await expect(`
      run: joined -> {
        group_by: k
        aggregate:
          order_count is orders.count()
          fees is orders.fee.sum()
          item_count is orders.items.count()
          amt is orders.items.amt.sum()
        order_by: k
      }`).toEqualResult(model, [
      {k: 1, order_count: 2, fees: 300, item_count: 3, amt: 70},
      {k: 2, order_count: 0, fees: 0, item_count: 0, amt: 0},
    ]);
  });

  test.when(testDatabase.dialect.supportsNesting)('a nest', async () => {
    await expect(`
      run: joined -> {
        group_by: k
        nest: by_order is {
          group_by: orders.nm
          aggregate: amt is orders.items.amt.sum()
          order_by: nm
        }
        order_by: k
        limit: 1
      }`).toMatchResult(model, {
      k: 1,
      by_order: [
        {nm: 'a', amt: 30},
        {nm: 'b', amt: 40},
      ],
    });
  });

  test('two stages', async () => {
    await expect(`
      run: joined -> {
        group_by: orders.nm
        aggregate: amt is orders.items.amt.sum()
      } -> {
        where: nm != null
        aggregate: names is count(), most is amt.max()
      }`).toEqualResult(model, [{names: 2, most: 40}]);
  });

  test('an index', async () => {
    await expect(`
      run: joined -> { index: orders.nm } -> {
        where: fieldName = 'orders.nm' and fieldValue != null
        select: fieldValue
        order_by: fieldValue
      }`).toEqualResult(model, [{fieldValue: 'a'}, {fieldValue: 'b'}]);
  });
});

describe('right and full joins with a filtered source', () => {
  const rightModel = `
    ##! experimental.join_types
    source: two is db.sql("""SELECT 1 AS ${q('k')}, 'x' AS ${q('name')} """)
    source: one_rows is db.sql("""
      SELECT 1 AS ${q('k')}, 0 AS ${q('flag')} UNION ALL SELECT 2, 1
    """)
    source: filtered is one_rows extend { where: flag = 1 }
    source: right_below is one_rows extend {
      join_one: two right on two.k = k
    }
    source: zero is db.sql("""SELECT 1 AS ${q('k')} UNION ALL SELECT 3 """)
    `;
  const model = wrapTestModel(testDatabase, rightModel);

  test.each(['right', 'full'])('a filtered source joined %s', async op => {
    expect(
      await problemAt(
        model,
        `run: zero extend {
          join_one: one is filtered ${op} on one.k = k
        } -> { select: k, one_k is one.k }`,
        'join_one: one is'
      )
    ).toEqual({
      code: 'compiler-filtered-right-or-full-join',
      message: `'one' cannot be joined ${op}, because it has a where:; remove the ${op}, or the where:`,
      atMark: true,
    });
  });

  // `two` is two below the parentheses, which `one` or its `on` causes.
  const inside = (one: string, on: string) => `
    source: mid is one_rows extend { join_one: r is right_below on r.k = k }
    run: zero extend {
      join_one: one is mid extend { ${one} } on ${on}
    } -> { select: k, n is one.r.two.name }`;
  const rightInside = (reason: string, remove: string) => ({
    code: 'compiler-right-or-full-join-in-parenthesized-join',
    message: `'two' cannot be joined right inside 'one', because ${reason}; remove the right, or ${remove}`,
    atMark: true,
  });
  const problemInside = (query: string) =>
    problemAt(model, query, 'join_one: two right', rightModel);

  test('a right join inside a filtered source', async () => {
    expect(await problemInside(inside('where: flag = 1', 'one.k = k'))).toEqual(
      rightInside("'one' has a where:", 'the where:')
    );
  });

  test.when(testDatabase.dialect.supportsJoinOnItsOwnJoins)(
    'a right join inside a source whose on reads its own joins',
    async () => {
      const readsOwn = 'reads its own joins or arrays';
      expect(await problemInside(inside('', 'one.r.k = k'))).toEqual(
        rightInside(`the on of 'one' ${readsOwn}`, 'that on')
      );
      expect(
        await problemInside(inside('where: flag = 1', 'one.r.k = k'))
      ).toEqual(
        rightInside(
          `'one' has a where: and an on that ${readsOwn}`,
          'both the where: and that on'
        )
      );
    }
  );

  test('a right join of a source without a where: is not an error', async () => {
    await expect(`
      run: zero extend { join_one: one is one_rows right on one.k = k } -> {
        select: one_k is one.k
        order_by: one_k
      }`).toEqualResult(model, [{one_k: 1}, {one_k: 2}]);
  });
});
