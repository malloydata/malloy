/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {testDatabase} from '../test_database';
import '@malloydata/malloy/test/matchers';
import {wrapTestModel} from '@malloydata/malloy/test';

afterAll(() => testDatabase.shutdown());

/*
 * A join whose on names a field nested inside the joined source, such as
 * `join_many: a on fac_type = a.by_fac_type.fac_type`.
 */
describe('a join on a field nested in the joined source', () => {
  const model = `
    // One row per state, with its airports by facility type nested inside.
    // Only airports with a state: a sum over the nested records of a row
    // whose key, \`state\`, is NULL skips it (#3220), which isn't what
    // these tests are about.
    source: a is db.table('malloytest.airports') extend { where: state != null } -> {
      group_by: state
      aggregate: airport_count is count()
      nest: by_fac_type is {
        group_by: fac_type
        aggregate: airport_count is count()
      }
    }

    source: fac_types is a -> {
      group_by: by_fac_type.fac_type
      aggregate: by_fac_type.airport_count.sum()
    }

    // States as "movies", each with an array of genres: its most popular
    // name, and 'any'.
    source: movies is db.table('malloytest.state_facts') -> {
      select: state, genres is [popular_name, 'any']
    }

    source: genre_list is db.table('malloytest.state_facts') -> {
      group_by: genre is popular_name
    } extend {
      join_many: movies on genre = movies.genres.each
    }
  `;
  const tm = wrapTestModel(testDatabase, model);
  const unnestsInside = testDatabase.dialect.supportsUnnestInParenthesizedJoin;
  const supported =
    unnestsInside && testDatabase.dialect.supportsJoinOnItsOwnJoins;
  const parenthesized = async (query: string) => {
    const sql = await tm.model.loadQuery(query).getSQL();
    return /JOIN \(\n/.test(sql);
  };

  test.when(supported)('on a field of a repeated record', async () => {
    await expect(`
      run: fac_types -> {
        extend: {
          join_many: a on fac_type = a.by_fac_type.fac_type
        }
        where: fac_type = 'AIRPORT'
        group_by: a.by_fac_type.fac_type
        aggregate: a.by_fac_type.airport_count.sum()
      }
    `).toMatchResult(tm, {fac_type: 'AIRPORT', airport_count: 13902});
  });

  test.when(supported)(
    'distinct keys of the join and of its unnest',
    async () => {
      // 473 seaplane bases in 41 states, which have 15430 airports in all
      await expect(`
        run: fac_types -> {
          extend: {
            join_many: a on fac_type = a.by_fac_type.fac_type
          }
          where: fac_type = 'SEAPLANE BASE'
          aggregate:
            state_count is a.by_fac_type.count()
            seaplane_count is a.by_fac_type.airport_count.sum()
            state_airport_count is a.airport_count.sum()
        }
      `).toMatchResult(tm, {
        state_count: 41,
        seaplane_count: 473,
        state_airport_count: 15430,
      });
    }
  );

  test.when(supported)('select: through the join', async () => {
    await expect(`
      run: fac_types -> {
        extend: {
          join_many: a on fac_type = a.by_fac_type.fac_type
        }
        where: fac_type = 'SEAPLANE BASE'
        select: fac_type, a.state, seaplane_count is a.by_fac_type.airport_count
        order_by: state
        limit: 2
      }
    `).toEqualResult(tm, [
      {fac_type: 'SEAPLANE BASE', state: 'AK', seaplane_count: 104},
      {fac_type: 'SEAPLANE BASE', state: 'AL', seaplane_count: 3},
    ]);
  });

  test.when(supported)('through a dimension of the joined source', async () => {
    await expect(`
      source: a_fac is a extend {
        dimension: nested_fac_type is by_fac_type.fac_type
      }
      run: a_fac -> { group_by: nested_fac_type } extend {
        join_many: a_fac on nested_fac_type = a_fac.nested_fac_type
      } -> {
        where: nested_fac_type = 'AIRPORT'
        group_by: nested_fac_type
        aggregate: airport_count is a_fac.by_fac_type.airport_count.sum()
      }
    `).toMatchResult(tm, {nested_fac_type: 'AIRPORT', airport_count: 13902});
  });

  // Its on reads a plain column
  test.when(unnestsInside)('filtered join with a nested field', async () => {
    // 1486 airports in the states in state_facts whose names start with A
    await expect(`
      run: db.table('malloytest.state_facts') extend {
        join_many: a_states is a extend { where: state ~ 'A%' }
          on state = a_states.state
      } -> {
        aggregate: airport_count is a_states.by_fac_type.airport_count.sum()
      }
    `).toMatchResult(tm, {airport_count: 1486});
  });

  test.when(supported)('on an element of an array of scalars', async () => {
    // 24 states' most popular name is Isabella, each with one Isabella genre
    await expect(`
      run: genre_list -> {
        where: genre = 'Isabella'
        group_by: genre
        aggregate:
          movie_count is movies.count()
          genre_count is movies.genres.count()
      }
    `).toEqualResult(tm, [
      {genre: 'Isabella', movie_count: 24, genre_count: 24},
    ]);
  });

  test.when(supported)('select: an array of scalars', async () => {
    await expect(`
      run: genre_list -> {
        where: genre = 'Emma'
        select: genre, movies.state, movies.genres.each
        order_by: state
      }
    `).toEqualResult(tm, [
      {genre: 'Emma', state: 'AL', each: 'Emma'},
      {genre: 'Emma', state: 'AR', each: 'Emma'},
      {genre: 'Emma', state: 'IN', each: 'Emma'},
      {genre: 'Emma', state: 'ME', each: 'Emma'},
      {genre: 'Emma', state: 'MT', each: 'Emma'},
      {genre: 'Emma', state: 'NC', each: 'Emma'},
    ]);
  });

  test.when(supported)('on an element an array holds twice', async () => {
    const twice = `
      source: movie is db.table('malloytest.state_facts') -> {
        where: state = 'AL'
        select: state, genres is ['x', 'y', 'x']
      }
      run: movie -> { group_by: genre is genres.each } extend {
        join_many: movie on genre = movie.genres.each
      }`;
    await expect(`${twice} -> {
      select: genre, movie.state
      order_by: genre
    }`).toEqualResult(tm, [
      {genre: 'x', state: 'AL'},
      {genre: 'x', state: 'AL'},
      {genre: 'y', state: 'AL'},
    ]);
    await expect(`${twice} -> {
      group_by: genre
      aggregate: movies is movie.count(), genres is movie.genres.count()
      order_by: genre
    }`).toEqualResult(tm, [
      {genre: 'x', movies: 1, genres: 2},
      {genre: 'y', movies: 1, genres: 1},
    ]);
  });

  // On Databricks an array has to come after every join (#3364)
  test.when(unnestsInside)('on an array of the source joining it', async () => {
    const query = `
      run: movies extend {
        join_one: n is db.table('malloytest.state_facts') -> {
          group_by: popular_name
          aggregate: states is count()
        } on n.popular_name = genres.each
      } -> {
        where: state = 'AL'
        aggregate: elements is genres.count(), matched is n.states.sum()
      }`;
    expect(await parenthesized(query)).toBe(false);
    // Six states' most popular name is Emma, and none's is 'any'
    await expect(query).toEqualResult(tm, [{elements: 2, matched: 6}]);
  });

  test('on a plain column is not parenthesized', async () => {
    const query = `
      run: db.table('malloytest.state_facts') extend {
        join_many: a on state = a.state
      } -> {
        aggregate: airport_count is a.by_fac_type.airport_count.sum()
      }
    `;
    expect(await parenthesized(query)).toBe(false);
    await expect(query).toMatchResult(tm, {airport_count: 19701});
  });
});
