/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {testDatabase} from '../test_database';
import '@malloydata/malloy/test/matchers';
import {runQuery, wrapTestModel} from '@malloydata/malloy/test';
import '../util/db-jest-matchers';

afterAll(() => testDatabase.shutdown());

/*
 * `join -> { aggregate: ... }` and `exists join -> { where: ... }`: a query
 * on the rows a join matches for one row, whose value is a value of that
 * row. Each compiles to a hidden join_one, grouped by the join's key, so it
 * runs on every database.
 */
const model = `
  ##! experimental.array_queries
  source: flights is db.table('malloytest.flights') extend {
    measure: flight_count is count()
  }

  source: carriers is db.table('malloytest.carriers') extend {
    primary_key: code
    join_many: flights on flights.carrier = code
    dimension:
      n_flights is flights -> { aggregate: n is count() }
      n_long is flights -> { aggregate: n is count() { where: distance > 2000 } }
      n_measure is flights -> { aggregate: flight_count }
      farthest is flights -> { aggregate: n is max(distance) }
      plus_one is flights -> { aggregate: n is count() + 1 }
      has_long is exists flights -> { where: distance > 2000 }
    view: by_n_flights is {
      group_by: n_flights
      aggregate: carrier_count is count()
      order_by: n_flights desc
      limit: 1
    }
  }

  source: flights_with_carrier is flights extend {
    join_one: carrier_info is carriers with carrier
  }
`;
const testModel = wrapTestModel(testDatabase, model);

it('a query on a join matches the same aggregate across the join', async () => {
  await expect(`
    run: carriers -> {
      group_by: code, n_flights, n_long, n_measure, farthest
      aggregate:
        fc is flights.count()
        fl is flights.count() { where: flights.distance > 2000 }
        fd is flights.distance.max()
    } -> {
      aggregate:
        carrier_count is count()
        wrong is count() {
          where: n_flights != fc or n_long != fl or n_measure != fc
            or (farthest ?? -1) != (fd ?? -1)
        }
    }
  `).toMatchResult(testModel, {carrier_count: 21, wrong: 0});
});

it('a row which matches nothing gets the query on no rows', async () => {
  await expect(`
    run: carriers -> {
      where: code = 'AQ'
      select: code, n_flights, n_long, plus_one, farthest, has_long
    }
  `).toMatchResult(testModel, {
    code: 'AQ',
    n_flights: 0,
    n_long: 0,
    plus_one: 1,
    farthest: null,
    has_long: false,
  });
});

it('the row is not fanned out to the join', async () => {
  await expect(`
    run: carriers -> {
      aggregate: total is n_flights.sum(), carrier_count is count()
    }
  `).toMatchResult(testModel, {total: 344827, carrier_count: 21});
});

it('exists and not exists', async () => {
  await expect(`
    run: carriers -> {
      group_by: code, has_long
      aggregate: fl is flights.count() { where: flights.distance > 2000 }
    } -> {
      aggregate:
        with_long is count() { where: has_long }
        wrong is count() { where: has_long != (fl > 0) }
    }
  `).toMatchResult(testModel, {with_long: 10, wrong: 0});
  await expect(`
    run: carriers -> {
      where: not exists flights -> { where: distance > 2000 }
      aggregate: carrier_count is count()
    }
  `).toMatchResult(testModel, {carrier_count: 11});
});

it('written in a query', async () => {
  await expect(`
    run: carriers -> {
      where: code = 'AA'
      group_by: n is flights -> { aggregate: n is count() { where: origin = 'JFK' } }
      aggregate: fc is flights.count() { where: flights.origin = 'JFK' }
    }
  `).toMatchResult(testModel, {n: 943, fc: 943});
});

it('in a view of the source', async () => {
  await expect(`
    run: carriers -> by_n_flights
  `).toMatchResult(testModel, {n_flights: 88751, carrier_count: 1});
});

it('in a source which extends the one with the join', async () => {
  await expect(`
    source: more is carriers extend {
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

it('a join_cross', async () => {
  await expect(`
    source: c is carriers extend {
      join_cross: all_flights is flights
      dimension: every_flight is all_flights -> { aggregate: n is count() }
    }
    run: c -> {
      group_by: every_flight
      aggregate: carrier_count is count()
    }
  `).toMatchResult(testModel, {every_flight: 344827, carrier_count: 21});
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
    run: carriers -> {
      where: code = 'AA'
      group_by: code
      nest: by_n is { group_by: n_flights }
    }
  `).toMatchResult(testModel, {code: 'AA', by_n: [{n_flights: 34577}]});
});

it('in a source which narrows its fields', async () => {
  await expect(`
    ##! experimental.access_modifiers
    source: narrow is carriers include { code, n_flights }
    run: narrow -> { where: code = 'AA'; group_by: n_flights }
  `).toMatchResult(testModel, {n_flights: 34577});
});

/*
 * A query on a join which is not one value runs as written, once per key
 * (`keyedPipeline`): its rows are an array of records, which needs a
 * dialect with nesting.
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
      busiest is flights -> {
        group_by: destination
        aggregate: c is count()
      } -> {
        aggregate: m is max(c)
      }
      shares is flights -> {
        group_by: origin
        aggregate: pct is count() / all(count())
      }
      ranked is flights -> {
        group_by: origin
        aggregate: c is count()
        calculate: r is rank()
        order_by: c desc
        limit: 2
      }
      everything is flights -> { aggregate: n is all(count()) }
      top3_total is flights -> {
        group_by: destination
        aggregate: c is count()
        order_by: c desc
        limit: 3
      } -> {
        aggregate: total is c.sum()
      }
  }
`;
const rowsTestModel = wrapTestModel(testDatabase, rowsModel);
const nests = testDatabase.dialect.supportsNesting;

test.when(nests)('rows, per row of the source', async () => {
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

test.when(nests)('more than one stage', async () => {
  await expect(`
    run: carriers -> {
      where: code = 'AA'
      select: code, busiest
    }
  `).toMatchResult(rowsTestModel, {code: 'AA', busiest: [{m: 8745}]});
});

test.when(nests)('all() is per row of the source', async () => {
  await expect(`
    run: carriers -> {
      where: code = 'AA' or code = 'DL'
      group_by: code
      aggregate: total is round(shares.pct.sum(), 6)
      order_by: code
    }
  `).toMatchResult(
    rowsTestModel,
    {code: 'AA', total: 1},
    {code: 'DL', total: 1}
  );
});

it('a value which needs the query run as written', async () => {
  await expect(`
    run: carriers -> {
      group_by: code, everything
      aggregate: fc is flights.count()
    } -> {
      aggregate: wrong is count() { where: fc > 0 and everything != fc }
    }
  `).toMatchResult(rowsTestModel, {wrong: 0});
});

test.when(nests)('a row which matches nothing has no rows', async () => {
  await expect(`
    run: carriers -> {
      where: code = 'AQ'
      aggregate: n is top_dest.count()
    }
  `).toMatchResult(rowsTestModel, {n: 0});
});

test.when(nests)('a limit on a stage before the last is per row', async () => {
  // The same query on AA's flights alone.
  await expect(`
    run: flights -> {
      where: carrier = 'AA'
      group_by: destination
      aggregate: c is count()
      order_by: c desc
      limit: 3
    } -> {
      aggregate: total is c.sum()
    }
  `).toMatchResult(rowsTestModel, {total: 15840});
  await expect(`
    run: carriers -> {
      where: code = 'AA'
      select: code, top3_total
    }
  `).toMatchResult(rowsTestModel, {code: 'AA', top3_total: [{total: 15840}]});
});

test.when(nests)('more than one stage, streamed', async () => {
  // How a dialect which cannot run a nest's later stages in place runs it:
  // the flag is in the model, where the arrows are translated.
  const streamedModel = wrapTestModel(
    testDatabase,
    `##! experimental.streamed_nests\n${rowsModel}`
  );
  const query = `
    run: carriers -> {
      where: code = 'AA'
      select: code, busiest, top3_total
    }
  `;
  const {sql} = await runQuery(streamedModel.model, query);
  expect(sql).toContain('UNION ALL');
  await expect(query).toMatchResult(streamedModel, {
    code: 'AA',
    busiest: [{m: 8745}],
    top3_total: [{total: 15840}],
  });
});
