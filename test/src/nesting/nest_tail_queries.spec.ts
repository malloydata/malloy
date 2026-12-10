/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {testDatabase} from '../test_database';
import '@malloydata/malloy/test/matchers';
import {wrapTestModel, runQuery} from '@malloydata/malloy/test';
import '../util/db-jest-matchers';

afterAll(() => testDatabase.shutdown());

/*
 * A nest of more than one stage runs its later stages as a query of its first
 * stage's rows (`runsAsTailQuery`) on a dialect without
 * `supportsPipelinesInViews`. DuckDB runs them in place, and runs tail queries
 * with that flag off, so each query here runs both ways and the results must
 * be the same.
 */
const model = `
  source: flights is db.table('malloytest.flights') extend {
    measure: flight_count is count()
    view: busiest_routes is {
      group_by: carrier
      nest: routes is {
        group_by: origin, destination
        aggregate: flight_count
        order_by: flight_count desc, origin, destination
        limit: 5
      } -> {
        select: origin, destination, flight_count
        order_by: flight_count desc, origin, destination
        limit: 2
      }
      order_by: carrier
    }
  }
`;
const testModel = wrapTestModel(testDatabase, model);

function rows(data: unknown): string {
  return JSON.stringify(data, (_k, v) =>
    typeof v === 'bigint' ? Number(v) : v
  );
}

async function bothWays(query: string) {
  const inPlace = await runQuery(testModel.model, query);
  const dialect = testDatabase.dialect;
  const saved = dialect.supportsPipelinesInViews;
  dialect.supportsPipelinesInViews = false;
  try {
    const tailed = await runQuery(testModel.model, query);
    // It does run as a tail query.
    expect(tailed.sql).toContain('__tail');
    expect(rows(tailed.data)).toEqual(rows(inPlace.data));
  } finally {
    dialect.supportsPipelinesInViews = saved;
  }
}

describe('a tail query gives what in place gives', () => {
  describe('a nest run per row of its query', () => {
    test('rows, after the first stage', () =>
      bothWays(`
      run: flights -> {
        where: origin = 'SFO'
        group_by: carrier
        aggregate: flight_count
        nest: top is {
          group_by: destination
          aggregate: c is count()
        } -> {
          select: destination, c
          order_by: c desc
          limit: 3
        }
        order_by: carrier
        limit: 5
      }
    `));

    test('three stages', () =>
      bothWays(`
      run: flights -> {
        where: origin = 'SFO'
        group_by: carrier
        nest: by_size is {
          group_by: destination
          aggregate: c is count()
        } -> {
          group_by: big is c > 100
          aggregate: n is count(), total is c.sum()
        } -> {
          select: big, n, total
          order_by: big
        }
        order_by: carrier
      }
    `));

    test('a query with no dimensions', () =>
      bothWays(`
      run: flights -> {
        where: origin = 'SFO'
        aggregate: flight_count
        nest: carriers is {
          group_by: carrier
          aggregate: c is count()
        } -> {
          select: carrier, c
          order_by: c desc
          limit: 3
        }
      }
    `));

    test('a dimension which is null', () =>
      bothWays(`
      run: flights -> {
        where: origin = 'SFO'
        group_by: aa is pick carrier when carrier = 'AA' else null
        nest: top is {
          group_by: destination
          aggregate: c is count()
        } -> {
          select: destination, c
          order_by: c desc, destination
          limit: 2
        }
        order_by: aa
      }
    `));

    test('a row of the query which the nest has no rows for', () =>
      bothWays(`
      run: flights -> {
        where: origin = 'SFO'
        group_by: carrier
        nest: long is {
          where: distance > 2500
          group_by: destination
          aggregate: c is count()
        } -> {
          select: destination, c
          order_by: c desc, destination
          limit: 2
        }
        order_by: carrier
      }
    `));

    test('all() in the nest', () =>
      bothWays(`
      run: flights -> {
        where: origin = 'SFO'
        group_by: carrier
        nest: shares is {
          group_by: destination
          aggregate: pct is round(count() / all(count()), 4)
        } -> {
          select: destination, pct
          order_by: pct desc, destination
          limit: 2
        }
        order_by: carrier
      }
    `));

    test('next to other nests', () =>
      bothWays(`
      run: flights -> {
        where: origin = 'SFO'
        group_by: carrier
        aggregate: flight_count
        nest: by_dest is {
          group_by: destination
          aggregate: c is count()
          order_by: c desc, destination
        }
        nest: top_dest is {
          group_by: destination
          aggregate: c is count()
        } -> {
          select: destination, c
          order_by: c desc, destination
          limit: 1
        }
        nest: top_plane is {
          group_by: tail_num
          aggregate: c is count()
        } -> {
          select: tail_num, c
          order_by: c desc, tail_num
          limit: 1
        }
        order_by: carrier
        limit: 4
      }
    `));

    test('a view of the source', () =>
      bothWays(`
      run: flights -> busiest_routes
    `));
  });

  describe('a nest run per row of the nest it is in', () => {
    test('in a one-stage nest', () =>
      bothWays(`
      run: flights -> {
        where: origin = 'SFO' or origin = 'OAK'
        group_by: carrier
        nest: by_origin is {
          group_by: origin
          nest: top is {
            group_by: destination
            aggregate: c is count()
          } -> {
            select: destination, c
            order_by: c desc, destination
            limit: 2
          }
          order_by: origin
        }
        order_by: carrier
        limit: 5
      }
    `));

    test('three deep, with all()', () =>
      bothWays(`
      run: flights -> {
        where: origin = 'SFO' or origin = 'OAK'
        group_by: carrier
        nest: by_origin is {
          group_by: origin
          nest: by_dest is {
            group_by: destination
            nest: busiest is {
              group_by: tail_num
              aggregate: share is round(count() / all(count()), 4)
            } -> {
              select: tail_num, share
              order_by: share desc, tail_num
              limit: 1
            }
            order_by: destination
            limit: 3
          }
          order_by: origin
        }
        order_by: carrier
        limit: 3
      }
    `));

    test('next to a tail query in the query', () =>
      bothWays(`
      run: flights -> {
        where: origin = 'SFO'
        group_by: carrier
        nest: top is {
          group_by: destination
          aggregate: c is count()
        } -> {
          select: destination, c
          order_by: c desc, destination
          limit: 1
        }
        nest: by_dest is {
          group_by: destination
          nest: planes is {
            group_by: tail_num
            aggregate: c is count()
          } -> {
            group_by: busy is c > 10
            aggregate: n is count(), most is c.max()
            order_by: busy
          }
          order_by: destination
          limit: 2
        }
        order_by: carrier
        limit: 4
      }
    `));
  });

  describe('a nest whose first stage has a nest', () => {
    test('the histogram pattern', () =>
      bothWays(`
      run: flights -> {
        where: origin = 'SFO'
        group_by: carrier
        nest: hist is {
          aggregate: bin_size is (max(distance) - min(distance)) / 10
          nest: data is {
            group_by: v is distance
            aggregate: row_count is count()
          }
        } -> {
          group_by: bin is floor(data.v / nullif(bin_size, 0))
          aggregate: flight_count is data.row_count.sum()
          order_by: bin
        }
        order_by: carrier
      }
    `));

    test('a first stage row with no inner rows', () =>
      bothWays(`
      run: flights -> {
        where: origin = 'SFO'
        group_by: carrier
        nest: by_dest is {
          group_by: destination
          nest: late is {
            where: dep_delay > 300
            group_by: tail_num
            aggregate: p is count()
          }
        } -> {
          group_by: destination
          aggregate: late_planes is late.count(), late_flights is late.p.sum()
          order_by: destination
          limit: 4
        }
        order_by: carrier
        limit: 5
      }
    `));

    test('aggregates of the first stage, which repeat over its nest', () =>
      bothWays(`
      run: flights -> {
        where: origin = 'SFO'
        group_by: carrier
        nest: by_dest is {
          group_by: destination
          aggregate: c is count(), d is dep_delay.avg()
          nest: planes is { group_by: tail_num; aggregate: p is count() }
        } -> {
          group_by: busy is c > 50
          aggregate:
            dests is count()
            flights is c.sum()
            avg_c is c.avg()
            planes is count(planes.tail_num)
            plane_flights is planes.p.sum()
            delay is d.max()
          order_by: busy
        }
        order_by: carrier
        limit: 5
      }
    `));

    test('grouped by one nest, aggregating the other', () =>
      bothWays(`
      run: flights -> {
        where: origin = 'SFO' and carrier = 'UA'
        group_by: carrier
        nest: by_dest is {
          group_by: destination
          nest: by_hour is { group_by: h is hour(dep_time) }
          nest: planes is { group_by: tail_num }
        } -> {
          group_by: by_hour.h
          aggregate: dests is count(), planes is count(planes.tail_num)
          order_by: h
          limit: 5
        }
      }
    `));
  });

  describe('what a later stage can say', () => {
    test('a timezone: on a select: between stages', () =>
      bothWays(`
      run: flights -> {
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
          limit: 3
        }
        order_by: carrier
        limit: 3
      }
    `));

    test('a first stage grouped by a renamed record', () =>
      bothWays(`
      run: db.sql("""
        select {'a': state} as rec, popular_name, births
        from malloytest.state_facts
      """) extend { rename: renamed is rec } -> {
        group_by: popular_name
        nest: n is {
          group_by: renamed
          aggregate: b is births.sum()
        } -> {
          aggregate: k is count()
        }
        order_by: popular_name
        limit: 2
      }
    `));

    test('a select: of only records', () =>
      bothWays(`
      run: flights -> {
        where: origin = 'SFO'
        group_by: carrier
        nest: n is {
          group_by: destination
          aggregate: c is count()
          order_by: destination
          limit: 3
        } -> {
          select: r is {d is destination}
        }
        order_by: carrier
        limit: 4
      }
    `));

    test('a where: in a stage with a timezone:', () =>
      bothWays(`
      run: flights -> {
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
    `));

    test('a having: that reads all()', () =>
      bothWays(`
      run: flights -> {
        where: origin = 'SFO'
        group_by: carrier
        nest: n is {
          group_by: destination
          aggregate: c is count()
        } -> {
          group_by: big is c > 50
          aggregate: k is count(), t is c.sum()
          having: t > all(c.sum()) / 3
        }
        order_by: carrier
        limit: 4
      }
    `));

    test('a first stage having: that reads exclude()', () =>
      bothWays(`
      run: flights -> {
        where: origin = 'SFO'
        group_by: carrier
        nest: n is {
          group_by: destination, origin
          aggregate: c is count()
          having: c > exclude(count(), origin) / 20
        } -> {
          group_by: origin
          aggregate: k is count()
        }
        order_by: carrier
        limit: 4
      }
    `));

    test('a limit between stages', () =>
      bothWays(`
      run: flights -> {
        where: origin = 'SFO'
        group_by: carrier
        nest: top5 is {
          group_by: destination
          aggregate: c is count()
        } -> {
          group_by: destination, c
          order_by: c desc, destination
          limit: 5
        } -> {
          group_by: big is c > 100
          aggregate: flights is c.sum(), dests is count()
          order_by: big
        }
        order_by: carrier
        limit: 5
      }
    `));

    test('a select: stage, keeping rows which are the same, with a limit', () =>
      bothWays(`
      run: flights -> {
        where: origin = 'SFO'
        group_by: carrier
        nest: n is {
          group_by: destination
          aggregate: c is count()
        } -> {
          select: big is c > 100
          order_by: big desc
          limit: 6
        } -> {
          group_by: big
          aggregate: k is count()
          order_by: big
        }
        order_by: carrier
        limit: 5
      }
    `));

    test('select: stages in a row, with a where:', () =>
      bothWays(`
      run: flights -> {
        where: origin = 'SFO'
        group_by: carrier
        nest: n is {
          group_by: destination
          aggregate: c is count()
        } -> {
          where: c > 10
          select: destination, c
        } -> {
          select: c
        } -> {
          group_by: c
          aggregate: k is count()
          order_by: c desc
          limit: 3
        }
        order_by: carrier
        limit: 5
      }
    `));

    test('calculate in a later stage', () =>
      bothWays(`
      run: flights -> {
        where: origin = 'SFO'
        group_by: carrier
        nest: ranked is {
          group_by: destination
          aggregate: c is count()
        } -> {
          group_by: destination, c
          calculate: r is rank()
          order_by: c desc, destination
          limit: 3
        }
        order_by: carrier
        limit: 4
      }
    `));

    test('extend: in a later stage extends the stage before it', () =>
      bothWays(`
      run: flights -> {
        where: origin = 'SFO'
        group_by: carrier
        nest: n is {
          group_by: destination
          aggregate: c is count()
        } -> {
          extend: {
            dimension: big is c > 100
            join_one: dest is db.table('malloytest.airports') on destination = dest.code
          }
          group_by: big, dest.state
          aggregate: k is count()
          order_by: big, state
        }
        order_by: carrier
        limit: 4
      }
    `));

    // A later stage's where: filters the rows its all() and exclude() read,
    // as in place.
    test('where: with all() and exclude() in a later stage', () =>
      bothWays(`
      run: db.table('malloytest.airports') -> {
        where: state = 'AK' or state = 'CA'
        group_by: state
        nest: n is {
          group_by: county, fac_type
          aggregate: cc is count()
        } -> {
          where: fac_type != 'AIRPORT'
          group_by: fac_type
          aggregate: t is cc.sum(), a is all(cc.sum()), e is exclude(cc.sum(), fac_type)
          order_by: fac_type
        }
        order_by: state
      }
    `));

    // A having: on a dimension keeps or drops the stage's rows and changes
    // no aggregate, all() included.
    test('a having: on a dimension in a later stage', () =>
      bothWays(`
        run: db.table('malloytest.airports') -> {
          where: state = 'AK' or state = 'AL'
          group_by: state
          nest: n is {
            group_by: county, fac_type
            aggregate: cc is count()
          } -> {
            group_by: fac_type
            aggregate: t is cc.sum(), a is all(cc.sum())
            having: fac_type != 'AIRPORT'
            order_by: fac_type
          }
          order_by: state
        }
      `));

    // The tail query's internal names (its keys, the nest it adds, the row
    // number of a select: stage) are none of the names the stages define.
    test('a select: field named like the row number', () =>
      bothWays(`
      run: db.table('malloytest.airports') -> {
        where: state = 'AK' or state = 'AL'
        group_by: state
        nest: n is { group_by: county; aggregate: cc is count() } -> { select: __tail_row is cc, county; order_by: __tail_row desc, county; limit: 4 } -> { aggregate: s is __tail_row.sum() }
        order_by: state
      }
    `));

    test('a first stage nest and dimension named like the tail', () =>
      bothWays(`
      run: db.table('malloytest.airports') -> {
        where: state = 'AK' or state = 'AL'
        group_by: state
        nest: n is { group_by: __tail is county; aggregate: cc is count(); nest: _tail is { group_by: fac_type; aggregate: k is count() } } -> { aggregate: s is cc.sum(), d is count(__tail), t is _tail.k.sum() }
        order_by: state
      }
    `));

    test('a select: stage which defines a field named like a key', () =>
      bothWays(`
      run: db.table('malloytest.airports') -> {
        where: state = 'AK' or state = 'AL'
        group_by: state
        nest: n is { group_by: county; aggregate: cc is count() } -> { select: __k0 is cc, county } -> { aggregate: s is __k0.sum() }
        order_by: state
      }
    `));

    // DuckDB, like Databricks, resolves names without case.
    test('a first stage field with the name of a key in other letters', () =>
      bothWays(`
      run: flights -> {
        where: origin = 'SFO'
        group_by: carrier
        nest: n is {
          group_by: \`__K0\` is destination
          aggregate: c is count()
        } -> {
          select: \`__K0\`, c
          order_by: c desc, \`__K0\`
          limit: 2
        }
        order_by: carrier
        limit: 4
      }
    `));
  });

  describe('a last stage of only aggregates is one record', () => {
    test('after any number of stages', () =>
      bothWays(`
      run: flights -> {
        where: origin = 'SFO'
        group_by: carrier
        nest: n is {
          group_by: destination, tail_num
          aggregate: c is count()
        } -> {
          group_by: destination
          aggregate: t is c.sum()
        } -> {
          aggregate: t is t.sum(), d is count()
        }
        order_by: carrier
        limit: 3
      }
    `));
  });
});

// Run in a tail query, a limited select: between stages breaks ties on its
// other fields only where its rows are computed twice: here they aren't.
test('a limited select: between stages adds no order of its own', async () => {
  const dialect = testDatabase.dialect;
  const saved = dialect.supportsPipelinesInViews;
  dialect.supportsPipelinesInViews = false;
  try {
    const {sql} = await runQuery(
      testModel.model,
      `
      run: flights -> {
        group_by: carrier
        nest: n is {
          group_by: destination
          aggregate: c is count()
        } -> {
          select: big is c > 10, destination
          order_by: big desc
          limit: 2
        } -> {
          aggregate: k is count()
        }
      }
    `
    );
    expect(sql).toMatch(/ORDER BY "big" desc/i);
    expect(sql).not.toMatch(/"big" desc[^)]*"destination"/i);

    // Read twice by a tail query, the same select: breaks ties.
    const read = await runQuery(
      testModel.model,
      `
      query: q is flights -> {
        group_by: carrier
        nest: n is {
          group_by: destination
          aggregate: c is count()
        } -> {
          select: big is c > 10, destination
          order_by: big desc
          limit: 2
        } -> {
          aggregate: k is count()
        }
      }
      run: q -> {
        group_by: carrier
        nest: t is { group_by: carrier } -> { select: carrier }
      }
    `
    );
    expect(read.sql).toMatch(/"big" desc[^)]*"destination" asc/i);
  } finally {
    dialect.supportsPipelinesInViews = saved;
  }
});

// A query's limit: breaks ties only where a query that reads it runs a tail
// query, which computes it twice. A tie that two reads break differently
// can't be forced on a local engine, so these check the SQL.
test("a source's limit breaks ties only where a tail query reads it", async () => {
  const source = `
    db.table('malloytest.state_facts') -> {
      group_by: popular_name
      aggregate: c is count()
      order_by: c
      limit: 1
    }
  `;
  const tieBreak = /ORDER BY 2 asc[^,\n]*,1 asc/i;
  const plain = await runQuery(
    testModel.model,
    `run: ${source} -> { select: popular_name }`
  );
  expect(plain.sql).not.toMatch(tieBreak);
  const dialect = testDatabase.dialect;
  const saved = dialect.supportsPipelinesInViews;
  dialect.supportsPipelinesInViews = false;
  try {
    const tailed = await runQuery(
      testModel.model,
      `
      run: ${source} -> {
        group_by: popular_name
        nest: n is {
          group_by: c
          aggregate: k is count()
        } -> {
          aggregate: t is k.sum()
        }
      }
    `
    );
    expect(tailed.sql).toMatch(tieBreak);
  } finally {
    dialect.supportsPipelinesInViews = saved;
  }
});

// Where it breaks ties, a select: with no order_by: orders only by fields
// the dialect can sort (BigQuery can't sort JSON), not by the default
// order's first field.
test('a select: read twice orders only by sortable fields', async () => {
  const dialect = testDatabase.dialect;
  const saved = dialect.supportsPipelinesInViews;
  dialect.supportsPipelinesInViews = false;
  try {
    const {sql} = await runQuery(
      testModel.model,
      `
      run: db.sql("""
        select '{}'::JSON as j, state from malloytest.state_facts
      """) -> {
        select: j, state
        limit: 2
      } -> {
        group_by: state
        nest: n is {
          group_by: state
          aggregate: k is count()
        } -> {
          aggregate: t is k.sum()
        }
      }
    `
    );
    expect(sql).toMatch(/ORDER BY 2 asc[^\n]*\s+LIMIT 2/i);
    expect(sql).not.toMatch(/ORDER BY 1 [^\n]*\s+LIMIT 2/i);
  } finally {
    dialect.supportsPipelinesInViews = saved;
  }
});

// A first stage field is a column of the tail query's rows by its stored
// name, which a key's name has to avoid as well as its output name.
test('a key avoids the stored name of a renamed first stage field', async () => {
  const dialect = testDatabase.dialect;
  const saved = dialect.supportsPipelinesInViews;
  dialect.supportsPipelinesInViews = false;
  try {
    const {sql} = await runQuery(
      testModel.model,
      `
      run: db.sql("""
        select {'a': state} as __k0, popular_name, births
        from malloytest.state_facts
      """) extend { rename: renamed is __k0 } -> {
        group_by: popular_name
        nest: n is {
          group_by: renamed
          aggregate: b is births.sum()
        } -> {
          aggregate: k is count()
        }
      }
    `
    );
    expect(sql).not.toMatch(/as "__k0", [^\n]*as "__k0"/);
  } finally {
    dialect.supportsPipelinesInViews = saved;
  }
});

// A nest's limit: which holds a tail query breaks ties on the nest's
// dimensions, since the stream is read twice and both reads have to keep the
// same rows. A tie that two reads break differently can't be forced on a
// local engine, so this checks the SQL.
test('a limit breaks ties where it holds a tail query, and only there', async () => {
  const query = `
    run: flights -> {
      nest: least is {
        group_by: carrier
        aggregate: c is count()
        order_by: c
        limit: 1
        nest: n is {
          group_by: destination
          aggregate: x is count()
        } -> {
          aggregate: s is x.sum()
        }
      }
    }
  `;
  const tieBreak = /"c__\d+" asc, "carrier__\d+" asc/i;
  const inPlace = await runQuery(testModel.model, query);
  expect(inPlace.sql).not.toMatch(tieBreak);
  const dialect = testDatabase.dialect;
  const saved = dialect.supportsPipelinesInViews;
  dialect.supportsPipelinesInViews = false;
  try {
    const tailed = await runQuery(testModel.model, query);
    expect(tailed.sql).toMatch(tieBreak);
  } finally {
    dialect.supportsPipelinesInViews = saved;
  }
});
