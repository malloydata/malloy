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
 * A nest of more than one stage can run its later stages on its first
 * stage's rows, before they are aggregated (`TurtleDef.streamedNest`), which
 * is how it runs on a dialect that cannot run a nest's later stages in
 * place. DuckDB runs both ways, so each query here is run both ways and the
 * results must be the same. `##! experimental.streamed_nests` forces the
 * streamed way.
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
  const streamed = await runQuery(
    testModel.model,
    `##! experimental.streamed_nests\n${query}`
  );
  // It does run streamed.
  expect(streamed.sql).toContain('UNION ALL');
  // A nest with no rows is NULL in place, and [] streamed, as a one-stage
  // nest's is.
  expect(rows(streamed.data).replace(/:\[\]/g, ':null')).toEqual(
    rows(inPlace.data)
  );
}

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

  test('next to a streamed nest in the query', () =>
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

  test('a value of the first stage, as a dimension', () =>
    bothWays(`
      run: flights -> {
        where: origin = 'SFO'
        group_by: carrier
        nest: by_dest is {
          group_by: destination
          aggregate: c is count()
          nest: planes is {
            group_by: tail_num
            aggregate: p is count()
          }
        } -> {
          group_by: destination, c
          aggregate: planes is count(planes.tail_num), most is planes.p.max()
          order_by: c desc, destination
          limit: 3
        }
        order_by: carrier
        limit: 5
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
});

test('a nest whose last stage has only aggregates is one record', async () => {
  // Run only streamed: in place, this shape does not yet run.
  const streamed = await runQuery(
    testModel.model,
    `##! experimental.streamed_nests
    run: flights -> {
      where: origin = 'SFO'
      group_by: carrier
      aggregate: flight_count
      nest: n is {
        group_by: destination
        aggregate: c is count()
      } -> {
        aggregate: t is c.sum()
      }
      order_by: carrier
      limit: 3
    }`
  );
  const data = JSON.parse(rows(streamed.data));
  for (const row of data) {
    expect(row.n.t).toEqual(row.flight_count);
  }
});
