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
 * `exists flights -> { where: ...; having: ... }` on a join_many. On an
 * array it is tested with the other array queries, in
 * datatypes/compound_atomic.db-all.spec.ts.
 */
const testModel = wrapTestModel(
  testDatabase,
  `
  ##! experimental.row_queries
  ##! suppress { join_query_cost }
  source: flights is db.table('malloytest.flights')
  source: carriers is db.table('malloytest.carriers') extend {
    primary_key: code
    join_many: flights on flights.carrier = code
    measure: carrier_count is count()
    dimension:
      has_long is exists flights -> { where: distance > 2000 }
      mostly_late is exists flights -> {
        having: count() { where: dep_delay > 15 } / count() > 0.2
      }
      at_midnight is exists flights -> {
        where: hour(dep_time) = 0
        having: count() > 1000
      }
  }
  source: long_haul is carriers extend {
    where: exists flights -> { where: distance > 2500 }
  }
`
);

// A dialect without boolean columns writes a test as text.
const yes = (test: string) => `pick 'yes' when ${test} else 'no'`;

it('a where: tests each row of the join', async () => {
  await expect(`
    run: carriers -> {
      group_by: code, t is ${yes('has_long')}
      aggregate: long is flights.count() { where: flights.distance > 2000 }
    } -> {
      aggregate:
        with_long is count() { where: t = 'yes' }
        wrong is count() { where: (t = 'yes') != (long > 0) }
    }
  `).toMatchResult(testModel, {with_long: 10, wrong: 0});
});

it('a having: tests the rows of the join together', async () => {
  await expect(`
    run: carriers -> {
      group_by: code, t is ${yes('mostly_late')}
      aggregate:
        late is flights.count() { where: flights.dep_delay > 15 }
        n is flights.count()
    } -> {
      aggregate:
        late_carriers is count() { where: t = 'yes' }
        wrong is count() { where: (t = 'yes') != (late > 0.2 * n) }
    }
  `).toMatchResult(testModel, {late_carriers: 2, wrong: 0});
});

it('with both, the having: is of the rows which pass the where:', async () => {
  await expect(`
    run: carriers -> {
      where: exists flights -> { where: origin = 'JFK'; having: count() > 400 }
      group_by: code
      order_by: code
    }
  `).toMatchRows(testModel, [{code: 'AA'}, {code: 'B6'}, {code: 'MQ'}]);
});

it('is false where the join has no rows', async () => {
  await expect(`
    run: carriers -> {
      where: code = 'AQ', not has_long, not mostly_late
      group_by: code
    }
  `).toMatchRows(testModel, [{code: 'AQ'}]);
});

test.when(testDatabase.dialect.booleanType !== 'none')(
  'is false, and not null, where there is no row to test',
  async () => {
    await expect(`
      source: trips is db.table('malloytest.carriers') extend {
        join_one: carriers on carriers.code = code and code != 'WN'
      }
      run: trips -> {
        where: code = 'AQ' | 'WN'
        group_by:
          code
          t is carriers.has_long
          h is carriers.mostly_late
        order_by: code
      }
    `).toMatchRows(testModel, [
      {code: 'AQ', t: false, h: false},
      {code: 'WN', t: false, h: false},
    ]);
  }
);

it('does not fan the row out', async () => {
  await expect(`
    run: carriers -> {
      where: has_long
      aggregate: carrier_count, n is flights.count()
    } -> {
      select: carrier_count, all_flights is ${yes('n > 100000')}
    }
  `).toMatchResult(testModel, {carrier_count: 10, all_flights: 'yes'});
  // select: has no aggregate to hide a repeated row
  await expect(`
    run: carriers -> { where: has_long; select: code; limit: 100 }
      -> { aggregate: n is count(), codes is count(code) }
  `).toMatchResult(testModel, {n: 10, codes: 10});
});

it('in the value of an aggregate', async () => {
  await expect(`
    source: scored is carriers extend {
      dimension: score is pick 1 when has_long else 0
    }
    source: trips is flights extend { join_one: scored on scored.code = carrier }
    run: trips -> {
      aggregate:
        n is scored.score.sum()
        flights_n is sum(pick 1 when scored.has_long else 0)
        same is count() { where: scored.has_long }
    } -> { select: n, equal is ${yes('flights_n = same')} }
  `).toMatchResult(testModel, {n: 10, equal: 'yes'});
});

describe('read through a join, is false where there is no row', () => {
  // Every carrier but WN is joined to itself.
  const others = (joined: string) => `
    source: others is db.table('malloytest.carriers') extend {
      join_one: ${joined} on ${joined}.code = code and code != 'WN'
    }
    run: others -> {
      where: code = 'WN' | 'AA'
      group_by: code, t is ${yes(`${joined}.has_long`)}
      order_by: code
    }`;

  it('with a key which is a column', async () => {
    await expect(others('carriers')).toMatchRows(testModel, [
      {code: 'AA', t: 'yes'},
      {code: 'WN', t: 'no'},
    ]);
  });

  it('with a key which is a constant', async () => {
    await expect(`
      source: any_wn is db.table('malloytest.carriers') extend {
        join_many: flights on flights.carrier = 'WN'
        dimension: has_long is exists flights -> { where: distance > 2000 }
      }
      ${others('any_wn')}
    `).toMatchRows(testModel, [
      {code: 'AA', t: 'yes'},
      {code: 'WN', t: 'no'},
    ]);
  });
});

it('in the where: of a joined source', async () => {
  await expect(`
    source: with_carrier is flights extend {
      join_one: long_haul on long_haul.code = carrier
    }
    run: with_carrier -> {
      group_by: carrier
      aggregate:
        n is count()
        matched is count() { where: long_haul.code is not null }
    } -> {
      aggregate:
        long_haul_carriers is count() { where: matched = n }
        others is count() { where: matched = 0 }
    }
  `).toMatchResult(testModel, {long_haul_carriers: 8, others: 7});
});

describe('in the on: of a join', () => {
  it('of the row', async () => {
    await expect(`
      source: some is carriers extend {
        join_one: other is db.table('malloytest.carriers')
          on other.code = code and has_long
      }
      run: some -> {
        aggregate: matched is count() { where: other.code is not null }
      }
    `).toMatchResult(testModel, {matched: 10});
  });

  test.when(testDatabase.dialect.supportsJoinOnItsOwnJoins)(
    'of the joined source',
    async () => {
      await expect(`
        source: codes is db.table('malloytest.carriers') extend {
          join_one: carriers on carriers.code = code and carriers.has_long
        }
        run: codes -> {
          aggregate: matched is count() { where: carriers.code is not null }
        }
      `).toMatchResult(testModel, {matched: 10});
    }
  );
});

it('a key of two columns, one an expression which reads a join', async () => {
  await expect(`
    source: routes is flights -> {
      group_by: origin, carrier
      where: origin = 'JFK'
    } extend {
      join_one: carriers on carriers.code = carrier
      dimension: code is carriers.code
      join_many: flights on flights.origin = origin and flights.carrier = code
    }
    run: routes -> {
      where: exists flights -> { having: count() > 400 }
      group_by: carrier
      order_by: carrier
    }
  `).toMatchRows(testModel, [
    {carrier: 'AA'},
    {carrier: 'B6'},
    {carrier: 'MQ'},
  ]);
});

it('inside another exists', async () => {
  // 9 carriers fly from an airport which has under 20 flights in all
  await expect(`
    source: from_airports is flights extend {
      join_many: same_origin is flights on same_origin.origin = origin
    }
    source: nested is db.table('malloytest.carriers') extend {
      join_many: f is from_airports on f.carrier = code
    }
    run: nested -> {
      where: exists f -> { where: exists same_origin -> { having: count() < 20 } }
      aggregate: n is count()
    }
  `).toMatchResult(testModel, {n: 9});
});

test.when(testDatabase.dialect.supportsNesting)('in a nest', async () => {
  await expect(`
    run: carriers -> {
      group_by: t is ${yes('mostly_late')}
      order_by: t desc
      nest: long_ones is {
        where: has_long
        group_by: code
      }
    } -> { aggregate: n is long_ones.count() }
  `).toMatchResult(testModel, {n: 10});
});

describe('the timezone', () => {
  // Carriers with 1000 flights in the hour after midnight: 1 in UTC, 8 in
  // Tokyo, 6 in New York
  const midnight = (timezone: string) => `
    run: carriers_tz -> {
      ${timezone}
      aggregate: n is carrier_count { where: at_midnight }
    }`;

  it('is that of the query, and not that of the joined source', async () => {
    await expect(`
      source: flights_ny is flights extend { timezone: 'America/New_York' }
      source: carriers_tz is db.table('malloytest.carriers') extend {
        measure: carrier_count is count()
        join_many: flights is flights_ny on flights.carrier = code
        dimension: at_midnight is exists flights -> {
          where: hour(dep_time) = 0
          having: count() > 1000
        }
      }
      ${midnight('')}
    `).toMatchResult(testModel, {n: 1});
  });

  it("is that of the row's source", async () => {
    await expect(`
      source: carriers_tz is carriers extend { timezone: 'Asia/Tokyo' }
      ${midnight('')}
    `).toMatchResult(testModel, {n: 8});
  });
});
