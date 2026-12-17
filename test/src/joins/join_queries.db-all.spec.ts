/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {testDatabase} from '../test_database';
import '@malloydata/malloy/test/matchers';
import {wrapTestModel} from '@malloydata/malloy/test';
import '../util/db-jest-matchers';

afterAll(() => testDatabase.shutdown());

/*
 * `join -> { aggregate: ... }` on a join_many: a query on the rows the join
 * matches for one row, whose value is a value of that row. It runs as a
 * query on the joined source grouped by the join's keys, joined back to the
 * row on them, so the row is never fanned out to the join.
 */
const model = `
  ##! experimental.array_queries
  source: carriers is db.table('malloytest.carriers') extend {
    primary_key: code
  }

  source: flights is db.table('malloytest.flights') extend {
    measure: flight_count is count()
    join_one: aa is carriers extend { where: code = 'AA' }
      on carrier = aa.code
  }

  source: carriers_with_flights is carriers extend {
    join_many: flights on flights.carrier = code
    dimension:
      n_flights is flights -> { aggregate: flight_count }
      n_long is flights -> {
        aggregate: n is flight_count { where: distance > 2000 }
      }
      farthest is flights -> { aggregate: n is max(distance) }
      plus_one is flights -> { aggregate: n is count() + 1 }
      long_aa is flights -> {
        where: aa.code is not null
        aggregate: n is count()
      }
      n_extended is flights -> {
        extend: { dimension: d2 is distance * 2 }
        aggregate: n is d2.max()
      }
      has_long is exists flights -> { where: distance > 2000 }
      mostly_late is exists flights -> {
        having: count() { where: dep_delay > 15 } / count() > 0.2
      }
  }


  source: flights_with_carrier is flights extend {
    join_one: carrier_info is carriers_with_flights on carrier = carrier_info.code
  }
`;
const testModel = wrapTestModel(testDatabase, model);

it('matches the same aggregate across the join', async () => {
  await expect(`
    run: carriers_with_flights -> {
      group_by: code, n_flights, n_long, farthest, n_extended
      aggregate:
        fc is flights.count()
        fl is flights.count() { where: flights.distance > 2000 }
        fd is flights.distance.max()
    } -> {
      aggregate:
        carrier_count is count()
        wrong is count() {
          where: n_flights != fc or n_long != fl
            or (farthest ?? -1) != (fd ?? -1)
            or (n_extended ?? -1) != 2 * (fd ?? -0.5)
        }
    }
  `).toMatchResult(testModel, {carrier_count: 21, wrong: 0});
});

it('a row which matches nothing gets the query over no rows', async () => {
  await expect(`
    run: carriers_with_flights -> {
      where: code = 'AQ'
      select: code, n_flights, n_long, plus_one, farthest
    }
  `).toMatchResult(testModel, {
    code: 'AQ',
    n_flights: 0,
    n_long: 0,
    plus_one: 1,
    farthest: null,
  });
});

it('the row is not fanned out to the join', async () => {
  await expect(`
    run: carriers_with_flights -> {
      aggregate: total is n_flights.sum(), carrier_count is count()
    }
  `).toMatchResult(testModel, {total: 344827, carrier_count: 21});
});

it('in a where:', async () => {
  await expect(`
    run: carriers_with_flights -> {
      where: n_flights > 50000
      aggregate: carrier_count is count()
    }
  `).toMatchResult(testModel, {carrier_count: 1});
});

it("each value's where: filters only its own rows", async () => {
  // long_aa's where: needs a match in a filtered join; n_flights, in the
  // same query, still counts every flight.
  await expect(`
    run: carriers_with_flights -> {
      where: code = 'AA' or code = 'DL'
      group_by: code, n_flights, long_aa
      order_by: code
    }
  `).toMatchResult(
    testModel,
    {code: 'AA', n_flights: 34577, long_aa: 34577},
    {code: 'DL', n_flights: 32130, long_aa: 0}
  );
});

it('written in a query', async () => {
  await expect(`
    run: carriers_with_flights -> {
      where: code = 'AA'
      group_by: n is flights -> { aggregate: n is count() { where: origin = 'JFK' } }
      aggregate: fc is flights.count() { where: flights.origin = 'JFK' }
    }
  `).toMatchResult(testModel, {n: 943, fc: 943});
});

it('in a source which extends the one with the join', async () => {
  await expect(`
    source: more is carriers_with_flights extend {
      dimension: nearest is flights -> { aggregate: n is min(distance) }
    }
    run: more -> {
      where: code = 'AA'
      group_by: nearest, n_flights
    }
  `).toMatchResult(testModel, {nearest: 75, n_flights: 34577});
});

it('read through a join_one', async () => {
  await expect(`
    run: flights_with_carrier -> {
      where: carrier = 'AA'
      group_by: carrier_info.n_flights
      aggregate: flight_count
    }
  `).toMatchResult(testModel, {n_flights: 34577, flight_count: 34577});
});

it('a key of two columns, and a row whose key is null', async () => {
  await expect(`
    source: routes is flights -> {
      group_by: carrier
      group_by: origin is pick origin when carrier = 'AA' else null
      aggregate: flight_count
    } extend {
      join_many: same is flights on same.carrier = carrier and same.origin = origin
      dimension: n is same -> { aggregate: n is count() }
    }
    run: routes -> {
      aggregate:
        row_count is count()
        wrong is count() { where: n != flight_count and origin is not null }
        null_origin_rows is count() { where: origin is null }
        null_origin_zero is count() { where: origin is null and n = 0 }
    }
  `).toMatchResult(testModel, {
    row_count: 103,
    wrong: 0,
    null_origin_rows: 14,
    null_origin_zero: 14,
  });
});

it('in a nest, as a dimension of the source', async () => {
  await expect(`
    run: carriers_with_flights -> {
      where: code = 'AA'
      group_by: code
      nest: by_n is { group_by: n_flights }
    }
  `).toMatchResult(testModel, {code: 'AA', by_n: [{n_flights: 34577}]});
});

it('in a source which narrows its fields', async () => {
  await expect(`
    ##! experimental.access_modifiers
    source: narrow is carriers_with_flights include { code, n_flights }
    run: narrow -> { where: code = 'AA'; group_by: n_flights }
  `).toMatchResult(testModel, {n_flights: 34577});
});

describe('where a keyed join goes in FROM', () => {
  const selfJoined = `
    source: by_self is db.table('malloytest.carriers') extend {
      primary_key: code
      join_one: self is db.table('malloytest.carriers') on self.code = code
      dimension: self_code is self.code, key is self_code
      join_many: flights is db.table('malloytest.flights')
        on flights.carrier = key
    }
  `;

  it('after a join its key reads through a dimension', async () => {
    await expect(`
      ${selfJoined}
      run: by_self -> {
        where: code = 'AA'
        group_by: n is flights -> { aggregate: n is count() }
      }
    `).toMatchResult(testModel, {n: 34577});
  });

  it('before a join whose on: reads it', async () => {
    await expect(`
      source: big is carriers_with_flights extend {
        join_one: busy is db.table('malloytest.carriers')
          on busy.code = code and n_flights > 30000
      }
      run: big -> {
        aggregate:
          matched is count() { where: busy.code is not null }
          wrong is count() { where: (busy.code is not null) != (n_flights > 30000) }
      }
    `).toMatchResult(testModel, {matched: 6, wrong: 0});
  });
});

describe('timezones', () => {
  it("a query on a join's own timezone: is its own", async () => {
    await expect(`
      run: carriers_with_flights -> {
        where: code = 'AA'
        select:
          utc is flights -> { aggregate: n is count() { where: hour(dep_time) = 0 } }
          tokyo is flights -> {
            timezone: 'Asia/Tokyo'
            aggregate: n is count() { where: hour(dep_time) = 0 }
          }
      }
    `).toMatchResult(testModel, {utc: 158, tokyo: 2167});
  });

  it("the joined source's own timezone: does not apply", async () => {
    await expect(`
      source: in_new_york is db.table('malloytest.carriers') extend {
        primary_key: code
        join_many: flights is db.table('malloytest.flights') extend {
          timezone: 'America/New_York'
        } on flights.carrier = code
      }
      run: in_new_york -> {
        where: code = 'AA'
        select: n is flights -> {
          aggregate: n is count() { where: hour(dep_time) = 0 }
        }
      }
    `).toMatchResult(testModel, {n: 158});
  });

  it("the row query's timezone: reaches a query on a join", async () => {
    await expect(`
      run: carriers_with_flights -> {
        timezone: 'Asia/Tokyo'
        where: code = 'AA'
        select: n is flights -> {
          aggregate: n is count() { where: hour(dep_time) = 0 }
        }
      }
    `).toMatchResult(testModel, {n: 2167});
  });
});

describe('exists', () => {
  it('is true where the join has a row passing the where:', async () => {
    await expect(`
      run: carriers_with_flights -> {
        group_by: code, has_long
        aggregate: fl is flights.count() { where: flights.distance > 2000 }
      } -> {
        aggregate:
          with_long is count() { where: has_long }
          wrong is count() { where: has_long != (fl > 0) }
      }
    `).toMatchResult(testModel, {with_long: 10, wrong: 0});
  });

  it('not exists', async () => {
    await expect(`
      run: carriers_with_flights -> {
        where: not exists flights -> { where: distance > 2000 }
        aggregate: carrier_count is count()
      }
    `).toMatchResult(testModel, {carrier_count: 11});
  });

  it("a having: tests the aggregates of the row's rows", async () => {
    await expect(`
      run: carriers_with_flights -> {
        group_by: code, mostly_late
        aggregate:
          late is flights.count() { where: flights.dep_delay > 15 }
          fc is flights.count()
      } -> {
        aggregate:
          late_carriers is count() { where: mostly_late }
          wrong is count() {
            where: mostly_late != (late > 0.2 * fc)
          }
      }
    `).toMatchResult(testModel, {late_carriers: 2, wrong: 0});
  });

  it('a where: and a having: together, written in a query', async () => {
    await expect(`
      run: carriers_with_flights -> {
        where: exists flights -> {
          where: origin = 'JFK'
          having: count() > 400
        }
        group_by: code
        order_by: code
      }
    `).toMatchRows(testModel, [{code: 'AA'}, {code: 'B6'}, {code: 'MQ'}]);
  });

  it('is false for a row the join matches nothing for', async () => {
    await expect(`
      run: carriers_with_flights -> {
        where: code = 'AQ'
        select: code, has_long, mostly_late
      }
    `).toMatchResult(testModel, {
      code: 'AQ',
      has_long: false,
      mostly_late: false,
    });
  });
});

/*
 * A query on a join which gives rows: an array of records, the query run on
 * each row's rows of the join, as a nest of a query grouped by the join's
 * key. Needs a dialect with nesting.
 */
const rowsModel = `
  ##! experimental.array_queries
  source: flights is db.table('malloytest.flights') extend {
    measure: flight_count is count()
  }
  source: carriers is db.table('malloytest.carriers') extend {
    primary_key: code
    join_many: flights on flights.carrier = code
    dimension:
      top_dest is flights -> {
        group_by: destination
        aggregate: c is count()
        order_by: c desc
        limit: 2
      }
      ranked is flights -> {
        group_by: origin
        aggregate: c is count()
        calculate: r is rank()
        order_by: c desc
        limit: 2
      }
      shares is flights -> {
        group_by: origin
        aggregate: pct is count() / all(count())
      }
      long_routes is flights -> {
        where: distance > 2500
        group_by: origin, destination
        order_by: origin, destination
        limit: 1
      }
  }
`;
const rowsTestModel = wrapTestModel(testDatabase, rowsModel);
const nests = testDatabase.dialect.supportsNesting;
// A rows query of more than one stage is a multi-stage nest.
const stages =
  nests &&
  (testDatabase.dialect.supportsPipelinesInViews ||
    testDatabase.dialect.supportsTailQueries);

describe('rows', () => {
  test.when(nests)('per row of the source, ordered and limited', async () => {
    await expect(`
      run: carriers -> {
        where: code = 'AA'
        select: code, top_dest, ranked
      }
    `).toMatchResult(rowsTestModel, {
      code: 'AA',
      top_dest: [
        {destination: 'DFW', c: 8745},
        {destination: 'ORD', c: 5147},
      ],
      ranked: [
        {origin: 'DFW', c: 8742, r: 1},
        {origin: 'ORD', c: 5143, r: 2},
      ],
    });
  });

  test.when(nests)('all() is per row of the source', async () => {
    await expect(`
      run: carriers -> {
        where: code = 'AA' or code = 'DL'
        group_by: code
        aggregate: total is round(shares.pct.sum(), 3)
        order_by: code
      }
    `).toMatchResult(
      rowsTestModel,
      {code: 'AA', total: 1},
      {code: 'DL', total: 1}
    );
  });

  test.when(stages)('more than one stage', async () => {
    await expect(`
      run: carriers extend {
        dimension: by_count is flights -> {
          where: destination = 'DFW' or destination = 'ORD'
          group_by: destination
          aggregate: c is count()
        } -> {
          group_by: c, destination
          order_by: c desc
        }
      } -> {
        where: code = 'AA'
        select: code, by_count
      }
    `).toMatchResult(rowsTestModel, {
      code: 'AA',
      by_count: [
        {c: 8745, destination: 'DFW'},
        {c: 5147, destination: 'ORD'},
      ],
    });
  });

  test.when(nests)('a where: in the query keeps its rows', async () => {
    await expect(`
      run: flights -> {
        where: carrier = 'AA' and distance > 2500
        group_by: origin, destination
        order_by: origin, destination
        limit: 1
      }
    `).toMatchResult(rowsTestModel, {origin: 'BOS', destination: 'LAX'});
    await expect(`
      run: carriers -> {
        where: code = 'AA'
        select: code, long_routes
      }
    `).toMatchResult(rowsTestModel, {
      code: 'AA',
      long_routes: [{origin: 'BOS', destination: 'LAX'}],
    });
  });

  test.when(nests)(
    'a row the join matches nothing for has no rows',
    async () => {
      await expect(`
      run: carriers -> {
        where: code = 'AQ'
        select: code, top_dest, long_routes
      }
    `).toMatchResult(rowsTestModel, {
        code: 'AQ',
        top_dest: [],
        long_routes: [],
      });
      // Inside the query too, where a database can tell null from [].
      await expect(`
      run: carriers -> {
        where: code = 'AQ' and top_dest is not null
        select: code
      }
    `).toMatchResult(rowsTestModel, {code: 'AQ'});
    }
  );
});
