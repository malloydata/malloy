/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {testDatabase} from '../test_database';
import '@malloydata/malloy/test/matchers';
import {wrapTestModel, runQuery} from '@malloydata/malloy/test';
import '../util/db-jest-matchers';

afterAll(() => testDatabase.shutdown());

// A nest of more than one stage runs in place, or as a tail query where the
// dialect `supportsTailQueries`; elsewhere it is refused.
const multiStageNests =
  testDatabase.dialect.supportsNesting &&
  (testDatabase.dialect.supportsPipelinesInViews ||
    testDatabase.dialect.supportsTailQueries);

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

// simple turtle expressions
it('simple turtle', async () => {
  await expect(`
      // # test.debug
      run:  db.table('malloytest.state_facts') -> {
        group_by: popular_name
        aggregate: airport_count.sum()
        nest: by_state is {
          group_by: state
          aggregate: airport_count.sum()
          limit: 2
        }
        limit: 3
      }
    `).toMatchPaths(testModel, {
    'by_state.state': 'TX',
    'by_state.airport_count': 1845,
  });
});

it('double turtle', async () => {
  await expect(`
      run:  db.table('malloytest.state_facts') -> {
        aggregate: airport_count.sum()
        nest: o is {
          group_by: popular_name
          aggregate: airport_count.sum()
          nest: by_state is {
            group_by: state
            aggregate: airport_count.sum()
            limit: 2
          }
          limit: 3
          nest: inline is {
            aggregate: inline_sum is airport_count.sum()
          }
        }
      }
    `).toMatchPaths(testModel, {
    'o.by_state.state': 'TX',
    'o.by_state.airport_count': 1845,
    'o.airport_count': 11146,
    'o.inline.inline_sum': 11146,
    'airport_count': 19701,
  });
});

it('double turtle - pipeline', async () => {
  await expect(`
      run:  db.table('malloytest.state_facts') -> {
        aggregate: airport_count.sum()
        nest: o is {
          group_by: popular_name
          aggregate: airport_count.sum()
          nest: by_state is {
            group_by: state
            aggregate: airport_count.sum()
            limit: 2
          }
          limit: 3
        }
      } -> {
        aggregate: o.by_state.airport_count.sum()
      }
    `).toMatchResult(testModel, {
    'airport_count': 5023,
  });
});

test.when(testDatabase.dialect.supportsNesting)(
  'query with aliasname used twice',
  async () => {
    await expect(`
        run: aircraft->{
          group_by: first is substr(city,1,1)
          aggregate: aircraft_count is count()
          nest: aircraft is {
            group_by: first_two is substr(city,1,2)
            aggregate: aircraft_count is count()
            nest: aircraft is {
              group_by: first_three is substr(city,1,3)
              aggregate: aircraft_count is count()
            }
          }
        } -> {
          select:
            aircraft.aircraft.first_three
            aircraft_count
            order_by: 2 desc, 1
            limit: 3
        }
      `).toMatchResult(testModel, {first_three: 'SAB'});
  }
);

const havinglimitTestModel = testDatabase.runtime.loadModel('');

describe('limits', () => {
  test('limit nest one', async () => {
    const {data} = await runQuery(
      havinglimitTestModel,
      `
        run: db.table('malloytest.state_facts') -> {
          group_by: popular_name
          aggregate: c is count()
          limit: 3
          nest: one is {
            group_by: state
            limit: 2
          }
        }
        `
    );
    expect(data.length).toBe(3);
    expect(data[0]).toMatchObject({popular_name: 'Isabella'});
    expect(data[0]).toHaveProperty('one.length', 2);
    expect(data[0]).toHaveProperty('one.0.state', 'AZ');
  });

  test('limit nest with having', async () => {
    const {data} = await runQuery(
      havinglimitTestModel,
      `
        run: db.table('malloytest.state_facts') -> {
          group_by: popular_name
          aggregate: c is count()
          having: c % 2 = 1
          limit: 3
          nest: one is {
            group_by: state
            limit: 2
          }
        }
        `
    );
    expect(data.length).toBe(3);
    expect(data[0]).toMatchObject({popular_name: 'Sophia'});
    expect(data[0]).toHaveProperty('one.length', 2);
    expect(data[0]).toHaveProperty('one.0.state', 'AK');
  });

  test('limit two nests with having', async () => {
    const {data} = await runQuery(
      havinglimitTestModel,
      `
        run: db.table('malloytest.state_facts') -> {
          nest: name is {
            group_by: popular_name
            aggregate: c is count()
            having: c % 2 = 1
            limit: 3
          }
          nest: by_state is {
            group_by: state
            limit: 2
          }
        }
        `
    );
    expect(data.length).toBe(1);
    expect(data[0]).toHaveProperty('name.length', 3);
    expect(data[0]).toHaveProperty('name.0.popular_name', 'Sophia');
    expect(data[0]).toHaveProperty('by_state.length', 2);
    expect(data[0]).toHaveProperty('by_state.0.state', 'AK');
  });

  test('limit 2 stage second with nest with having', async () => {
    const {data} = await runQuery(
      havinglimitTestModel,
      `
        run: db.table('malloytest.state_facts') -> {
          select: *
        } -> {
          group_by: popular_name
          aggregate: c is count()
          having: c % 2 = 1
          limit: 3
          nest: one is {
            group_by: state
            limit: 2
          }
        }
        `
    );
    expect(data.length).toBe(3);
    expect(data[0]).toMatchObject({popular_name: 'Sophia'});
    expect(data[0]).toHaveProperty('one.length', 2);
    expect(data[0]).toHaveProperty('one.0.state', 'AK');
  });

  test('limit index 2 stage', async () => {
    const {data} = await runQuery(
      havinglimitTestModel,
      `
        run: db.table('malloytest.state_facts') -> {
          index: *
        } -> {
          group_by: fieldName
          aggregate: cardinality is count(fieldValue)
          limit: 2
          nest: values is {
            group_by: fieldValue
            aggregate: weight is weight.sum()
            limit: 3
          }
        }
        `
    );
    expect(data.length).toBe(2);
    expect(data[0]).toMatchObject({fieldName: 'state'});
    expect(data[0]).toHaveProperty('values.length', 3);
    expect(data[1]).toMatchObject({fieldName: 'popular_name'});
    expect(data[1]).toHaveProperty('values.length', 3);
    expect(data[1]).toHaveProperty('values.0.fieldValue', 'Isabella');
    expect(data[1]).toHaveProperty('values.0.weight', 24);
  });

  // Where the dialect cannot run a nest's later stages in place, a last
  // stage of `select:` with a `limit:` runs as a nested select: with a
  // limit, which needs supportsNestedProjectionLimit (not MySQL).
  test.when(
    multiStageNests &&
      (testDatabase.dialect.supportsPipelinesInViews ||
        testDatabase.dialect.supportsNestedProjectionLimit) &&
      testDatabase.name !== 'trino'
  )('limit select - nested pipeline', async () => {
    const {data} = await runQuery(
      havinglimitTestModel,
      `
        run: db.table('malloytest.state_facts') -> {
          group_by: popular_name
          aggregate: c is count()
          having: c % 2 = 1
          limit: 1
          nest: one is {
            group_by: state
            limit: 20
          } -> {
            select: state
            limit: 2
          }
        }
        `
    );
    expect(data.length).toBe(1);
    expect(data[0]).toHaveProperty('one.length', 2);
  });

  // Test for bug: multi-field order_by with limit should generate single ROW_NUMBER()
  // Previously generated duplicate __row_number__ columns causing BigQuery errors
  test.when(testDatabase.dialect.supportsNesting)(
    'limit nest with multi-field order_by',
    async () => {
      const {data} = await runQuery(
        havinglimitTestModel,
        `
          run: db.table('malloytest.state_facts') -> {
            group_by: popular_name
            aggregate: c is count()
            limit: 3
            nest: by_state is {
              group_by: state
              aggregate:
                state_count is count()
                total_births is births.sum()
              order_by: state_count desc, total_births desc
              limit: 2
            }
          }
          `
      );
      expect(data.length).toBe(3);
      expect(data[0]).toHaveProperty('by_state.length', 2);
    }
  );
});

// A nest is a column whose value is the result of a query. What that column
// contains, and in what order, is the subject here.
//
// The order is the order of the stage which produced it -- the order the user
// asked for, or the one Malloy picked. Reading the array back is the only way to
// see that, and the ordering is attached to the SQL which packs the array, which
// is a different expression for a one-stage nest than for a pipelined one.
//
// The ordering tests nest over the four 'N' states whose popular_name is
// Isabella, because their four candidate orderings are all distinct:
//   state desc    NY NV NM NJ
//   state asc     NJ NM NV NY
//   births desc   NY NJ NM NV
//   births asc    NV NM NJ NY
// A pipelined test orders its first stage the opposite way from its last, so an
// array carrying the wrong stage's order fails instead of coincidentally passing.

const model = wrapTestModel(
  testDatabase,
  `
    query: isabellaN is db.table('malloytest.state_facts') -> {
      where: popular_name = 'Isabella' and state ~ 'N%'
      group_by: popular_name
    }`
);

const stateDesc = [{st: 'NY'}, {st: 'NV'}, {st: 'NM'}, {st: 'NJ'}];
const birthsDesc = [{st: 'NY'}, {st: 'NJ'}, {st: 'NM'}, {st: 'NV'}];
const keywordStateDesc = [
  {'select': 'NY'},
  {'select': 'NV'},
  {'select': 'NM'},
  {'select': 'NJ'},
];

test.when(testDatabase.dialect.supportsNesting)(
  'one-stage nest is in the order it asked for',
  async () => {
    await expect(`
        run: isabellaN + {
          nest: n is {
            group_by: st is state
            aggregate: b is births.sum()
            order_by: st desc
          }
        }`).toMatchResult(model, {n: stateDesc});
  }
);

test.when(testDatabase.dialect.supportsNesting)(
  'one-stage nest orders by a name which needs quoting',
  async () => {
    await expect(`
        run: isabellaN + {
          nest: n is {
            group_by: \`select\` is state
            aggregate: b is births.sum()
            order_by: \`select\` desc
          }
        }`).toMatchResult(model, {n: keywordStateDesc});
  }
);

test.when(testDatabase.dialect.supportsNesting)(
  'one-stage nest with no order_by is largest first',
  async () => {
    await expect(`
        run: isabellaN + {
          nest: n is {
            group_by: st is state
            aggregate: b is births.sum()
          }
        }`).toMatchResult(model, {n: birthsDesc});
  }
);

test.when(multiStageNests)(
  'pipelined nest is in the order its last stage asked for',
  async () => {
    await expect(`
        run: isabellaN + {
          nest: n is {
            group_by: st is state
            aggregate: b is births.sum()
            order_by: st asc
          } -> {
            group_by: st, b
            order_by: st desc
          }
        }`).toMatchResult(model, {n: stateDesc});
  }
);

test.when(multiStageNests)(
  'pipelined nest orders by a name which needs quoting',
  async () => {
    await expect(`
        run: isabellaN + {
          nest: n is {
            group_by: \`select\` is state
            aggregate: b is births.sum()
            order_by: \`select\` asc
          } -> {
            group_by: \`select\`, b
            order_by: \`select\` desc
          }
        }`).toMatchResult(model, {n: keywordStateDesc});
  }
);

// An ordinal order_by names an output field by number, counting from one.
test.when(testDatabase.dialect.supportsNesting)(
  'one-stage nest orders by an output field number',
  async () => {
    await expect(`
        run: isabellaN + {
          nest: n is {
            group_by: st is state
            aggregate: b is births.sum()
            order_by: 1 desc
          }
        }`).toMatchResult(model, {n: stateDesc});
  }
);

test.when(multiStageNests)(
  'pipelined nest orders by an output field number',
  async () => {
    await expect(`
        run: isabellaN + {
          nest: n is {
            group_by: st is state
            aggregate: b is births.sum()
            order_by: st asc
          } -> {
            group_by: st, b
            order_by: 1 desc
          }
        }`).toMatchResult(model, {n: stateDesc});
  }
);

test.when(multiStageNests)(
  'pipelined nest ending in select orders by an output field number',
  async () => {
    await expect(`
        run: isabellaN + {
          nest: n is {
            group_by: st is state
            aggregate: b is births.sum()
            order_by: st asc
          } -> {
            select: st, b
            order_by: 2 desc
          }
        }`).toMatchResult(model, {n: birthsDesc});
  }
);

test.when(multiStageNests)(
  'pipelined nest with no order_by is largest first',
  async () => {
    await expect(`
        run: isabellaN + {
          nest: n is {
            group_by: st is state
            aggregate: b is births.sum()
          } -> {
            group_by: st
            aggregate: tot is b.sum()
          }
        }`).toMatchResult(model, {n: birthsDesc});
  }
);

test.when(testDatabase.dialect.supportsNesting)(
  'an aggregate which is null in a nest reads back as null',
  async () => {
    await expect(`
        run: db.table('malloytest.state_facts') -> {
          group_by: state
          nest: ugly is {
            group_by: popular_name
            aggregate: foo is NULLIF(sum(airport_count)*0,0)+1
          }
        }`).toMatchPaths(model, {'ugly.foo': null});
  }
);

// A null value in the grouping above a nest must not null out the nest.
test.when(testDatabase.dialect.supportsNesting)(
  'a nest under a null group is still a nest',
  async () => {
    const result = await testDatabase.runtime
      .loadQuery(
        `
        run: db.table('malloytest.airports') -> {
          where: faa_region is null
          group_by: faa_region
          aggregate: airport_count is count()
          nest: by_state is {
            where: state is not null
            group_by: state
            aggregate: airport_count is count()
          }
          nest: capped is {
            where: state is not null
            group_by: state
            aggregate: airport_count is count()
            limit: 1
          }
        }`
      )
      .run();
    const row = result.data.toObject()[0] as Record<string, unknown>;
    expect(row['by_state']).not.toBe(null);
    expect(row['capped']).not.toBe(null);
  }
);

// Alaska's three facility types: 474 airports, 104 seaplane bases and 30
// heliports.
const alaskaByFacType = (nest: string) => `
    run: db.table('malloytest.airports') -> {
      where: state = 'AK'
      group_by: state
      nest: by_fac_type is { ${nest} }
    }`;

// Counting a nest's elements reads each element's distinct key back out of
// the nest.
test.when(testDatabase.dialect.supportsNesting)(
  'the elements of a nest can be counted in the next stage',
  async () => {
    await expect(`
        ${alaskaByFacType('group_by: fac_type; aggregate: c is count()')} -> {
          aggregate:
            fac_types is by_fac_type.count()
            airports is by_fac_type.c.sum()
        }`).toMatchResult(model, {fac_types: 3, airports: 608});
  }
);

test.when(testDatabase.dialect.supportsNesting)(
  'a boolean read back out of a nest is a boolean',
  async () => {
    await expect(`
        ${alaskaByFacType("group_by: fac_type, is_airport is fac_type = 'AIRPORT'")} -> {
          where: by_fac_type.is_airport = true
          group_by: by_fac_type.fac_type
        }`).toEqualResult(model, [{fac_type: 'AIRPORT'}]);
  }
);

// A nested `select:` (projection nest) compiles to an array-aggregate. These
// exercise depth (the inner projection used to pin to group_set 0 and return
// []), `limit:` (used to reference a column swallowed into the aggregate),
// `where:`, and the multi-stage case. `limit:` on a projection nest is a
// dialect capability (`supportsNestedProjectionLimit`); a multi-stage nest
// whose first stage is a projection needs `supportsPipelinesInViews`, and
// one whose first stage is grouped also runs where the dialect
// `supportsTailQueries`. The matchers print the generated SQL on failure,
// which is how cross-dialect issues get diagnosed.
const tm = wrapTestModel(testDatabase, '');
const table = "db.table('malloytest.state_facts')";

describe('nested select', () => {
  test('depth-2 projection nest is populated', async () => {
    await expect(`
        run: ${table} -> {
          group_by: f1 is substr(popular_name, 1, 1)
          nest: by2 is {
            group_by: f2 is substr(popular_name, 1, 2)
            nest: names is { select: popular_name }
          }
        }
      `).toMatchResult(tm, {
      f1: 'A',
      by2: [
        {
          f2: 'Av',
          names: [
            {popular_name: 'Ava'},
            {popular_name: 'Ava'},
            {popular_name: 'Ava'},
          ],
        },
      ],
    });
  });

  test('single-group-set nest emits no group_set fan-out', async () => {
    // The point of the single-group-set path: a top-level group_by whose only
    // nests are projections needs no demux, so the SQL carries no `group_set`
    // column/FILTER/CASE and no cross-join. The result assertions here pass on
    // the general fan-out path too, so this pins the *shape* the change exists
    // to produce -- without it, a revert to the fan-out path goes unnoticed.
    const sql = await testDatabase.runtime
      .loadQuery(
        `run: ${table} -> {
            group_by: f is substr(popular_name, 1, 1)
            nest: names is { select: popular_name }
          }`
      )
      .getSQL();
    expect(sql).not.toMatch(/group_set/);
  });

  test('depth-3 projection nest is populated', async () => {
    await expect(`
        run: ${table} -> {
          group_by: f1 is substr(popular_name, 1, 1)
          nest: by2 is {
            group_by: f2 is substr(popular_name, 1, 2)
            nest: by3 is {
              group_by: f3 is substr(popular_name, 1, 3)
              nest: names is { select: popular_name }
            }
          }
        }
      `).toMatchPaths(tm, {'by2.by3.names.popular_name': 'Ava'});
  });

  test('all-group_by nesting (control) still works', async () => {
    await expect(`
        run: ${table} -> {
          group_by: f1 is substr(popular_name, 1, 1)
          nest: by2 is {
            group_by: f2 is substr(popular_name, 1, 2)
            nest: names is { group_by: popular_name }
          }
        }
      `).toMatchPaths(tm, {'by2.names.popular_name': 'Ava'});
  });

  const limitQuery = `
      run: ${table} -> {
        group_by: f1 is substr(popular_name, 1, 1)
        nest: names is { select: popular_name; limit: 3 }
      }
    `;

  test.when(testDatabase.dialect.supportsNestedProjectionLimit)(
    'limit on a projection nest caps the array',
    async () => {
      await expect(limitQuery).toMatchResult(tm, {
        f1: 'A',
        names: [
          {popular_name: 'Ava'},
          {popular_name: 'Ava'},
          {popular_name: 'Ava'},
        ],
      });
    }
  );

  test.when(!testDatabase.dialect.supportsNestedProjectionLimit)(
    'limit on a projection nest is rejected at compile time',
    async () => {
      await expect(runQuery(tm.model, limitQuery)).rejects.toThrow(
        /does not support 'limit:' on a nested 'select:'/
      );
    }
  );

  test('where on a projection nest filters elements', async () => {
    // Group 'A' is all "Ava", so filtering it out leaves an empty array.
    await expect(`
        run: ${table} -> {
          group_by: f1 is substr(popular_name, 1, 1)
          nest: names is { select: popular_name; where: popular_name != 'Ava' }
        }
      `).toMatchResult(tm, {f1: 'A', names: []});
  });

  test.when(testDatabase.dialect.supportsNestedProjectionLimit)(
    'order_by then limit keeps the ordered top-N',
    async () => {
      await expect(`
          run: ${table} -> {
            group_by: f1 is substr(popular_name, 1, 1)
            nest: names is {
              select: popular_name
              order_by: popular_name desc
              limit: 2
            }
          }
        `).toMatchResult(tm, {
        f1: 'A',
        names: [{popular_name: 'Ava'}, {popular_name: 'Ava'}],
      });
    }
  );

  // The top-level order_by must be re-emitted after a multi-stage nest's
  // carry-forward stage on non-REPLACE dialects (Trino). Otherwise the final
  // SELECT can return these rows in arbitrary order.
  const multiStageQuery = `
      run: ${table} -> {
        group_by: f1 is substr(popular_name, 1, 1)
        order_by: f1
        nest: m is {
          group_by: popular_name
        } -> {
          select: popular_name
        }
      }
    `;

  test.when(multiStageNests)('multi-stage nest works', async () => {
    await expect(multiStageQuery).toMatchRows(tm, [
      {f1: 'A'},
      {f1: 'E'},
      {f1: 'I'},
      {f1: 'M'},
      {f1: 'O'},
      {f1: 'S'},
    ]);
  });

  test.when(testDatabase.dialect.supportsNesting && !multiStageNests)(
    'multi-stage nest is rejected at compile time',
    async () => {
      await expect(runQuery(tm.model, multiStageQuery)).rejects.toThrow(
        /does not support a multi-stage pipeline/
      );
    }
  );

  // A projection-FIRST multi-stage nest (issue #2899): the stage that
  // re-pipes the nested array must carry the prior CTE's group-set-suffixed
  // columns forward, not the query's final names. Broke only on dialects
  // without SELECT * REPLACE (Trino); guarded here without a `limit:` so it
  // isolates the carry-forward from the array-agg slice the limit case adds.
  test.when(testDatabase.dialect.supportsPipelinesInViews)(
    'multi-stage: a projection first stage carries forward',
    async () => {
      await expect(`
          run: ${table} -> {
            group_by: f1 is substr(popular_name, 1, 1)
            nest: m is { select: popular_name } -> { select: popular_name }
          }
        `).toMatchResult(tm, {
        f1: 'A',
        m: [
          {popular_name: 'Ava'},
          {popular_name: 'Ava'},
          {popular_name: 'Ava'},
        ],
      });
    }
  );

  // The first stage of a multi-stage nest is still a projection: its `limit:`
  // folds into that stage's array-agg ("compile the first stage and stop").
  // This composes the projection-`limit:` fix here with the multi-stage
  // stage-combination fix from #2899 (the carry-forward stage now references
  // the group-set-suffixed names the prior CTE produced, e.g. `f1__0`/`m__0`,
  // not the final names) -- so it runs wherever pipelined nests are
  // supported, Trino included.
  test.when(testDatabase.dialect.supportsPipelinesInViews)(
    'multi-stage: a projection first-stage limit caps that stage',
    async () => {
      await expect(`
          run: ${table} -> {
            group_by: f1 is substr(popular_name, 1, 1)
            nest: m is { select: popular_name; limit: 3 } -> { select: popular_name }
          }
        `).toMatchResult(tm, {
        f1: 'A',
        m: [
          {popular_name: 'Ava'},
          {popular_name: 'Ava'},
          {popular_name: 'Ava'},
        ],
      });
    }
  );
});

const runsHere = ['bigquery', 'duckdb'].includes(testDatabase.name);

describe('Nested Source Table', () => {
  const testModel = wrapTestModel(testDatabase, '');

  test.when(runsHere)('autobin', async () => {
    await expect(`
        source: airports is db.table('malloytest.airports') extend {
          measure: airport_count is count()
          view: by_elevation is {
            aggregate: bin_size is NULLIF((max(elevation) - min(elevation))/30,0)
            nest: data is {
              group_by: elevation
              aggregate: row_count is count()
            }
          }
          -> {
            group_by: elevation is floor(data.elevation/bin_size)*bin_size + bin_size/2
            aggregate: airport_count is data.row_count.sum()
            order_by: elevation
          }
        }

        run: airports -> {
          group_by: state is state
          aggregate: airport_count
          nest: by_elevation_bar_chart is by_elevation
        }
      `).toMatchResult(testModel, {});
  });
});

// Trino runs a nest's later stages in place, as a correlated subquery, and
// refuses one which filters ("Given correlated subquery is not supported").
// These tests have a later stage with a where: or a limit:.
const laterStageCanFilter = multiStageNests && testDatabase.name !== 'trino';

// A select: stage with stages after it keeps a row per row before it, rows
// which are the same included, and its limit: is per row of the nest's
// parent: 5 for each name, not 5 in all.
test.when(laterStageCanFilter)(
  'a select: stage between stages keeps its rows and its limit per parent',
  async () => {
    await expect(`
      run: db.table('malloytest.state_facts') -> {
        where: popular_name = 'Isabella' or popular_name = 'Sophia'
        group_by: popular_name
        nest: n is {
          group_by: state
          aggregate: b is births.sum()
        } -> {
          select: big is b > 1000000
          order_by: big desc
          limit: 5
        } -> {
          group_by: big
          aggregate: k is count()
        }
        order_by: popular_name
      }
    `).toEqualResult(tm, [
      {popular_name: 'Isabella', n: [{big: true, k: 5}]},
      {popular_name: 'Sophia', n: [{big: true, k: 5}]},
    ]);
  }
);

// A nest which is an array is never null: with no rows it is [], whether it
// has one stage or several, and whichever stage keeps no rows.
// A one-stage nest with no rows is [] too, on every dialect with nesting
// (Trino and Presto gave null).
test.when(testDatabase.dialect.supportsNesting)(
  'a one-stage nest with no rows is an empty array',
  async () => {
    await expect(`
      run: db.table('malloytest.state_facts') -> {
        where: popular_name = 'Ava'
        group_by: popular_name
        nest: grouped is { where: state = 'XX'; group_by: state }
        nest: selected is { where: state = 'XX'; select: state }
      }
    `).toEqualResult(tm, [{popular_name: 'Ava', grouped: [], selected: []}]);
  }
);

test.when(laterStageCanFilter)(
  'a nest with no rows is an empty array',
  async () => {
    await expect(`
      run: db.table('malloytest.state_facts') -> {
        where: popular_name = 'Ava'
        group_by: popular_name
        nest: one_stage is { where: state = 'XX'; group_by: state }
        nest: one_select is { where: state = 'XX'; select: state }
        nest: empty_first is {
          where: state = 'XX'
          group_by: state
          aggregate: c is count()
        } -> {
          group_by: state, c
        }
        nest: empty_later is {
          group_by: state
          aggregate: c is count()
        } -> {
          where: c > 1000
          group_by: state, c
        }
      }
    `).toEqualResult(tm, [
      {
        popular_name: 'Ava',
        one_stage: [],
        one_select: [],
        empty_first: [],
        empty_later: [],
      },
    ]);
  }
);

// A nest whose last stage has no dimensions is a record, never null, even
// when a stage keeps no rows. What its aggregates are over no rows is not the
// same everywhere yet (0 in place, null in a one-stage nest), so this checks
// the shape, not the values a result matcher would need.
test.when(laterStageCanFilter)(
  'a record nest with no rows is a record',
  async () => {
    const {data} = await runQuery(
      tm.model,
      `
        run: db.table('malloytest.state_facts') -> {
          where: popular_name = 'Ava'
          group_by: popular_name
          nest: one_stage is { where: state = 'XX'; aggregate: k is count() }
          nest: empty_first is {
            where: state = 'XX'
            group_by: state
            aggregate: c is count()
          } -> {
            aggregate: k is count()
          }
          nest: empty_later is {
            group_by: state
            aggregate: c is count()
          } -> {
            where: c > 1000
            aggregate: k is count()
          }
        }
      `
    );
    for (const nest of ['one_stage', 'empty_first', 'empty_later']) {
      expect(data[0][nest]).toHaveProperty('k');
    }
  }
);

// A nest whose last stage has no dimensions is one record, however many
// stages it has.
test.when(multiStageNests)(
  'a last stage of only aggregates is a record after any number of stages',
  async () => {
    await expect(`
      run: db.table('malloytest.state_facts') -> {
        where: popular_name = 'Ava'
        group_by: popular_name
        nest: one is { aggregate: s is count() }
        nest: two is {
          group_by: state
          aggregate: c is count()
        } -> {
          aggregate: s is c.sum()
        }
        nest: three is {
          group_by: state, births
          aggregate: c is count()
        } -> {
          group_by: state
          aggregate: t is c.sum()
        } -> {
          aggregate: s is t.sum()
        }
      }
    `).toEqualResult(tm, [
      {popular_name: 'Ava', one: {s: 3}, two: {s: 3}, three: {s: 3}},
    ]);
  }
);

// The limit cuts through a tie (Ava and Madison both have 3). Where a
// multi-stage nest runs as a tail query, the stream is read twice; both
// reads have to see the same row for the nest to land on it, which holds
// where the dialect computes the stream once (`supportsTailQueries`).
// Either row may be kept, so the name isn't checked.
test.when(multiStageNests)(
  'a multi-stage nest under a limit which cuts a tie',
  async () => {
    await expect(`
      run: db.table('malloytest.state_facts') -> {
        nest: least is {
          group_by: popular_name
          aggregate: c is count()
          order_by: c
          limit: 1
          nest: n is {
            group_by: state
            aggregate: x is count()
          } -> {
            group_by: any is x > 0
            aggregate: states is x.sum()
          }
        }
      }
    `).toMatchRows(tm, [{least: [{c: 3, n: [{any: true, states: 3}]}]}]);
  }
);

// A select: between stages with a limit: and no field a dialect can sort
// still has an ordered window (Snowflake requires one). BigQuery can't
// group by a record.
test.when(laterStageCanFilter && testDatabase.name !== 'bigquery')(
  'a limited select: of only records between stages',
  async () => {
    await expect(`
    run: db.table('malloytest.state_facts') -> {
      where: popular_name = 'Isabella' or popular_name = 'Sophia'
      group_by: popular_name
      nest: n is {
        group_by: state
        aggregate: c is count()
      } -> {
        select: r is {s is state}
        limit: 1
      } -> {
        aggregate: k is count()
      }
      order_by: popular_name
    }
  `).toEqualResult(tm, [
      {popular_name: 'Isabella', n: {k: 1}},
      {popular_name: 'Sophia', n: {k: 1}},
    ]);
  }
);

// A stage's timezone: applies to its where: and to the stages after it,
// wherever its nest's later stages run.
test.when(laterStageCanFilter)('a later stage with a timezone:', async () => {
  await expect(`
      run: db.table('malloytest.flights') -> {
        where: origin = 'SFO'
        group_by: carrier
        nest: n is {
          group_by: dep_time
          aggregate: c is count()
        } -> {
          timezone: 'America/Los_Angeles'
          where: hour(dep_time) = 7
          aggregate: k is count()
        }
        order_by: carrier
        limit: 4
      }
    `).toEqualResult(tm, [
    {carrier: 'AA', n: {k: 53}},
    {carrier: 'AS', n: {k: 4}},
    {carrier: 'CO', n: {k: 1}},
    {carrier: 'DL', n: {k: 2}},
  ]);
  await expect(`
      run: db.table('malloytest.flights') -> {
        where: origin = 'SFO'
        group_by: carrier
        nest: n is {
          group_by: dep_time
          aggregate: c is count()
        } -> {
          timezone: 'America/Los_Angeles'
          select: dep_time, c
        } -> {
          group_by: h is hour(dep_time)
          aggregate: k is c.sum()
          order_by: h
          limit: 2
        }
        order_by: carrier
        limit: 2
      }
    `).toEqualResult(tm, [
    {
      carrier: 'AA',
      n: [
        {h: 0, k: 87},
        {h: 1, k: 67},
      ],
    },
    {
      carrier: 'AS',
      n: [
        {h: 0, k: 26},
        {h: 1, k: 20},
      ],
    },
  ]);
});

// A nest grouped only by a record has a row per record, as any grouped nest
// does. BigQuery can't group by a record.
test.when(
  testDatabase.dialect.supportsNesting && testDatabase.name !== 'bigquery'
)('a nest grouped only by a record is an array', async () => {
  await expect(`
    run: db.table('malloytest.state_facts') -> {
      where: popular_name = 'Isabella'
      group_by: popular_name
      nest: n is {
        group_by: r is {s is state}
        aggregate: b is births.sum()
        order_by: b desc
        limit: 2
      }
    }
  `).toEqualResult(tm, [
    {
      popular_name: 'Isabella',
      n: [
        {r: {s: 'CA'}, b: 28810563},
        {r: {s: 'NY'}, b: 23694136},
      ],
    },
  ]);
});

// The 500 routes with the fewest flights cut through a tie. A nest's tail
// query reads its source twice, and that reaches back through whatever
// feeds it: a source query, an earlier stage, a joined query. Both reads
// have to see the same routes for a row's count and its nest's total to
// agree.
test.when(multiStageNests)(
  'a nest over a query whose limit cuts a tie agrees with its row',
  async () => {
    const quiet = `
      db.table('malloytest.flights') -> {
        group_by: origin, destination
        aggregate: flights is count()
        order_by: flights
        limit: 500
      }
    `;
    const testModel = wrapTestModel(
      testDatabase,
      `
        query: quiet is ${quiet}
        source: flights_with_quiet is db.table('malloytest.flights') extend {
          join_one: q is quiet
            on q.origin = origin and q.destination = destination
          where: q.flights is not null
        }
      `
    );
    const byOrigin = `
      group_by: origin
      aggregate: routes is count()
      nest: n is {
        group_by: destination
        aggregate: c is count()
      } -> {
        aggregate: total is c.sum()
      }
      order_by: routes desc, origin
      limit: 6
    `;
    for (const query of [
      `run: quiet -> { ${byOrigin} }`,
      `run: ${quiet} -> { ${byOrigin} }`,
      `run: flights_with_quiet -> { ${byOrigin} }`,
    ]) {
      const {data} = await runQuery(testModel.model, query);
      for (const row of data) {
        expect(row['n']).toEqual({total: row['routes']});
      }
    }
  }
);

// The same for a nest's limit: in the source: the tail query reads the
// source twice, and both reads have to see the same rows of the nest for a
// row's total and its nest's to agree.
test.when(multiStageNests)(
  "a nest over a query whose nest's limit cuts a tie agrees with its row",
  async () => {
    const testModel = wrapTestModel(
      testDatabase,
      `
        query: fewest_routes is db.table('malloytest.flights') -> {
          group_by: carrier, origin
          nest: top is {
            group_by: tail_num, distance
            aggregate: c is count()
            order_by: c
            limit: 3
          }
        }
      `
    );
    const {data} = await runQuery(
      testModel.model,
      `
        run: fewest_routes -> {
          group_by: carrier, origin
          aggregate: total is top.distance.sum()
          nest: x is {
            group_by: top.tail_num, top.distance
          } -> {
            aggregate: t is distance.sum()
          }
        }
      `
    );
    for (const row of data) {
      expect(row['x']).toEqual({t: row['total']});
    }
  }
);

// The same where the source query's limit: cuts a tie between rows
// grouped by a record.
test.when(multiStageNests && testDatabase.name !== 'bigquery')(
  'a nest over a query grouped by a record agrees with its row',
  async () => {
    const {data} = await runQuery(
      tm.model,
      `
        query: quiet is db.table('malloytest.flights') -> {
          group_by: r is {o is origin, d is destination}
          aggregate: flights is count()
          order_by: flights
          limit: 500
        }
        run: quiet -> {
          group_by: origin is r.o
          aggregate: routes is count()
          nest: n is {
            group_by: destination is r.d
            aggregate: c is count()
          } -> {
            aggregate: total is c.sum()
          }
          order_by: routes desc, origin
          limit: 6
        }
      `
    );
    for (const row of data) {
      expect(row['n']).toEqual({total: row['routes']});
    }
  }
);

// The same where a nested select: in the source query has a limit: that
// cuts a tie.
test.when(
  multiStageNests && testDatabase.dialect.supportsNestedProjectionLimit
)(
  'a nest over a query with a limited nested select: agrees with its row',
  async () => {
    const {data} = await runQuery(
      tm.model,
      `
      query: few is db.table('malloytest.flights') -> {
        group_by: carrier
        nest: some is {
          select: destination, origin, distance
          order_by: destination
          limit: 40
        }
      }
      run: few -> {
        group_by: carrier
        aggregate: n is some.distance.sum()
        nest: x is {
          group_by: o is some.origin
          aggregate: c is some.distance.sum()
        } -> {
          aggregate: t is c.sum()
        }
        order_by: carrier
        limit: 8
      }
    `
    );
    for (const row of data) {
      expect(row['x']).toEqual({t: row['n']});
    }
  }
);

// A nest of only aggregates is a record, with more aggregates than a SQL
// function takes arguments.
test.when(testDatabase.dialect.supportsNesting)(
  'a nest of 51 aggregates',
  async () => {
    await expect(`
      run: db.table('malloytest.state_facts') -> {
        group_by: popular_name
        where: popular_name = 'Isabella'
        nest: r is {
          where: state = 'CA'
          aggregate: a1 is count(), a2 is count(), a3 is count(), a4 is count(), a5 is count(), a6 is count(), a7 is count(), a8 is count(), a9 is count(), a10 is count(), a11 is count(), a12 is count(), a13 is count(), a14 is count(), a15 is count(), a16 is count(), a17 is count(), a18 is count(), a19 is count(), a20 is count(), a21 is count(), a22 is count(), a23 is count(), a24 is count(), a25 is count(), a26 is count(), a27 is count(), a28 is count(), a29 is count(), a30 is count(), a31 is count(), a32 is count(), a33 is count(), a34 is count(), a35 is count(), a36 is count(), a37 is count(), a38 is count(), a39 is count(), a40 is count(), a41 is count(), a42 is count(), a43 is count(), a44 is count(), a45 is count(), a46 is count(), a47 is count(), a48 is count(), a49 is count(), a50 is count(), a51 is count()
        }
      }
    `).toMatchResult(tm, {r: {a1: 1, a51: 1}});
  }
);

test.when(testDatabase.dialect.supportsNesting)(
  'a query of an array keeps the rows whose array is empty',
  async () => {
    await expect(`
      run: db.table('malloytest.state_facts') -> {
        group_by: popular_name
        nest: ca is { where: state = 'CA'; group_by: state }
      } -> {
        group_by: popular_name
        aggregate: n is count(ca.state)
      } -> {
        aggregate: names is count(), with_ca is n.sum()
      }
    `).toEqualResult(tm, [{names: 6, with_ca: 1}]);
  }
);

it('nest/unnest -basic', async () => {
  // in a joined table when the joined is leafiest
  //  we need to make sure we don't count rows that
  //  don't match the join.
  const testModel = wrapTestModel(testDatabase, '');
  await expect(`
      run: db.table('malloytest.state_facts') -> {
        group_by: state
        aggregate: c is airport_count.sum()
        nest: p is {
          group_by: popular_name
          aggregate: d is airport_count.sum()
        }
      } -> {
        group_by: state, c
        aggregate: p.d.sum()
      }
      `).toMatchResult(testModel, {
    state: 'TX',
    c: 1845,
    d: 1845,
  });
});

test.when(multiStageNests)('single value to udf', async () => {
  const testModel = wrapTestModel(testDatabase, '');
  await expect(`
        run: db.table('malloytest.state_facts') extend {
          view: fun is {
            aggregate: t is count()
          } -> { select: t1 is t+1 }
        } -> { nest: fun }
      `).toMatchPaths(testModel, {'fun.t1': 52});
});

test.when(multiStageNests)(
  'Multi value to udf',

  async () => {
    const testModel = wrapTestModel(testDatabase, '');
    await expect(`
        run: db.table('malloytest.state_facts') extend {
          view: fun is {
            group_by: one is 1
            aggregate: t is count()
          } -> { select: t1 is t+1 }
        } -> {
          group_by: two is 2
          nest: fun
        }
      `).toMatchPaths(testModel, {'fun.t1': 52});
  }
);

test.when(multiStageNests)('Multi value to udf group by', async () => {
  const testModel = wrapTestModel(testDatabase, '');
  await expect(`
        run: db.table('malloytest.state_facts') extend {
          view: fun is {
            group_by: one is 1
            aggregate: t is count()
          } -> { group_by: t1 is t+1 }
        } -> {
          nest: fun
        }
      `).toMatchPaths(testModel, {'fun.t1': 52});
});

test.when(multiStageNests)('Nested pipelines sort properly', async () => {
  const doTrace = false; // Have to turn this on to debug this test
  const result = await testDatabase.runtime
    .loadQuery(
      `
        source: state_facts is db.table('malloytest.state_facts')
        extend {
            view: base_view is {
                group_by: state
                aggregate: airports is sum(airport_count)
                order_by: airports asc
            }
            ->
            {
                group_by: state
                aggregate: airports.sum()
                order_by: airports
            }
            view: base_view2 is {
                group_by: state
                aggregate: aircrafts is sum(aircraft_count)
                order_by: aircrafts asc
            }
            ->
            {
                group_by: state
                aggregate: aircrafts.sum()
                order_by: aircrafts
            }
            view: base_view3 is {
                group_by: state
                aggregate: aircrafts is sum(aircraft_count)
            }
            -> {
              group_by: state
              aggregate: aircrafts.sum()
            }
            view: sort_issue is {
                where: popular_name ~ r'I'
                group_by: popular_name
                nest: base_view
                nest: base_view2
                nest: base_view3
            }
        }
        run: state_facts -> sort_issue
      `
    )
    .run();
  if (doTrace) console.log(result.sql);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const d: any = result.data.toObject();
  const baseView: {state: string; airports: number}[] = d[0]['base_view'];
  if (doTrace) console.log(baseView);
  let baseMax = baseView[0];
  for (const b of baseView) {
    expect(b.airports).toBeGreaterThanOrEqual(baseMax.airports);
    baseMax = b;
  }

  const baseView2: {state: string; aircrafts: number}[] = d[0]['base_view2'];
  if (doTrace) console.log(baseView2);
  let baseMax2 = baseView2[0];
  for (const b of baseView2) {
    expect(b.aircrafts).toBeGreaterThanOrEqual(baseMax2.aircrafts);
    baseMax2 = b;
  }
  // implicit order by
  const baseView3: {state: string; aircrafts: number}[] = d[0]['base_view3'];
  if (doTrace) console.log(baseView3);
  let baseMax3 = baseView3[0];
  for (const b of baseView3) {
    expect(b.aircrafts).toBeLessThanOrEqual(baseMax3.aircrafts);
    baseMax3 = b;
  }
});
