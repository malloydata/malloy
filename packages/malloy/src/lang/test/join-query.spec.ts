/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {errorMessage, makeModelFunc, model} from './test-translator';
import './parse-expects';
import type {JoinFieldDef, SourceDef} from '../../model';
import {activeName, isQuerySegment, isJoined} from '../../model';

/*
 * `join -> { aggregate: ... }` and `exists join -> { where: ... }`: a query
 * on the rows a join matches for the current row, whose value is a value of
 * that row. Each is translated into a hidden `join_one` of the source.
 * Experimental.
 */

// A source with a join_many; each test finishes its `extend {`.
const withUsers = makeModelFunc({
  prefix: `
  ##! experimental.array_queries
  source: users is a extend {
    join_many: orders is ab on orders.astr = astr
`,
});

function hiddenJoins(sd: SourceDef): JoinFieldDef[] {
  return sd.fields.filter(
    (f): f is JoinFieldDef => isJoined(f) && activeName(f).startsWith('__')
  );
}

describe('queries on joins', () => {
  test('a query on a join_many is a hidden join_one, grouped by the key', () => {
    const m = withUsers`
        dimension: n is orders -> { aggregate: c is count() }
      }
    `;
    expect(m).toTranslate();
    const users_ = m.translator.getSourceDef('users');
    if (users_ === undefined) throw new Error('no users');
    const [hidden] = hiddenJoins(users_);
    expect(hidden).toMatchObject({
      as: '__orders_query',
      type: 'query_source',
      join: 'one',
      accessModifier: 'internal',
      onExpression: {
        node: '=',
        kids: {
          left: {node: 'field', path: ['__orders_query', '__k0']},
          right: {node: 'field', path: ['astr']},
        },
      },
    });
    if (hidden.type !== 'query_source') throw new Error('not a query');
    const [segment] = hidden.query.pipeline;
    if (!isQuerySegment(segment)) throw new Error('not a query segment');
    expect(
      segment.queryFields.map(f => (f.type === 'fieldref' ? f.path : f.name))
    ).toEqual(['__k0', '__v0']);
    const n = users_.fields.find(f => activeName(f) === 'n');
    expect(n).toMatchObject({
      type: 'number',
      e: {
        node: 'case',
        kids: {
          caseThen: [{node: 'field', path: ['__orders_query', '__v0']}],
          caseElse: {node: 'numberLiteral', literal: '0'},
        },
      },
    });
  });

  test('every query on the same join shares one hidden join', () => {
    const m = withUsers`
        dimension:
          n is orders -> { aggregate: c is count() }
          big is orders -> { aggregate: c is count() { where: ai > 1 } }
          has_big is exists orders -> { where: ai > 2 }
      }
    `;
    expect(m).toTranslate();
    const users_ = m.translator.getSourceDef('users');
    if (users_ === undefined) throw new Error('no users');
    const hidden = hiddenJoins(users_);
    expect(hidden.length).toBe(1);
    const [segment] =
      hidden[0].type === 'query_source' ? hidden[0].query.pipeline : [];
    if (segment === undefined || !isQuerySegment(segment)) {
      throw new Error('not a query segment');
    }
    // The key, then one column per query; each `where:` filters its own
    // aggregate, not the hidden query.
    expect(segment.queryFields.length).toBe(4);
    expect(segment.filterList ?? []).toEqual([]);
    expect(segment.queryFields[2]).toMatchObject({
      e: {node: 'filteredExpr'},
    });
  });

  test('the row is not fanned out to the join', () => {
    const m = withUsers`
        dimension: n is orders -> { aggregate: c is count() }
      }
      run: users -> { group_by: n }
    `;
    expect(m).toTranslate();
    const segment = m.translator.getQuery(0)?.pipeline[0];
    if (segment === undefined || !isQuerySegment(segment)) {
      throw new Error('expected a query segment');
    }
    expect(segment.activeJoins?.map(j => j.path)).toEqual([['__orders_query']]);
  });

  test('a query on a join written in a query', () => {
    const m = withUsers`
      }
      run: users -> {
        group_by: n is orders -> { aggregate: c is count() }
      }
    `;
    expect(m).toTranslate();
    const segment = m.translator.getQuery(0)?.pipeline[0];
    if (segment === undefined || !isQuerySegment(segment)) {
      throw new Error('expected a query segment');
    }
    expect(segment.extendSource?.map(f => activeName(f))).toEqual([
      '__orders_query',
    ]);
  });

  test('a measure of the joined source', () => {
    expect(withUsers`
        dimension: n is orders -> { aggregate: acount }
      }
    `).toTranslate();
  });

  test('a join_cross has no key', () => {
    const m = model`
      ##! experimental.array_queries
      source: s is a extend {
        join_cross: everything is b
        dimension: n is everything -> { aggregate: c is count() }
      }
    `;
    expect(m).toTranslate();
    const s = m.translator.getSourceDef('s');
    if (s === undefined) throw new Error('no s');
    const [hidden] = hiddenJoins(s);
    expect(hidden.onExpression).toEqual({node: 'true'});
    const n = s.fields.find(f => activeName(f) === 'n');
    expect(n).toMatchObject({
      e: {node: 'field', path: ['__everything_query', '__v0']},
    });
  });

  test('a join of a source this one extends', () => {
    expect(withUsers`
      }
      source: more is users extend {
        dimension: n is orders -> { aggregate: c is count() }
      }
    `).toTranslate();
  });

  test('a key of two columns', () => {
    const m = model`
      ##! experimental.array_queries
      source: s is a extend {
        join_many: orders is b on orders.astr = astr and ai = orders.ai
        dimension: n is orders -> { aggregate: c is count() }
      }
    `;
    expect(m).toTranslate();
    const s = m.translator.getSourceDef('s');
    if (s === undefined) throw new Error('no s');
    const [hidden] = hiddenJoins(s);
    expect(hidden.onExpression).toMatchObject({node: 'and'});
  });

  test('exists is never null', () => {
    const m = withUsers`
        dimension: has_big is exists orders -> { where: ai > 2 }
      }
      run: users -> {
        where: not exists orders -> { where: ai > 3 }
        group_by: has_big
      }
    `;
    expect(m).toTranslate();
    const s = m.translator.getSourceDef('users');
    const hasBig = s?.fields.find(f => activeName(f) === 'has_big');
    expect(hasBig).toMatchObject({
      type: 'boolean',
      e: {node: '>', kids: {left: {node: 'coalesce'}}},
    });
  });
});

describe('queries on joins with rows', () => {
  // The query, as written, nested in a stage grouped by the key.
  function perKeyNest(sd: SourceDef) {
    const [perKey] = hiddenJoins(sd);
    if (perKey.type !== 'query_source') throw new Error('not a query');
    const [stage] = perKey.query.pipeline;
    if (!isQuerySegment(stage)) throw new Error('not a query segment');
    return stage;
  }

  test('rows are an array of records, the query nested per key', () => {
    const m = withUsers`
        dimension: by_ai is orders -> { group_by: ai; aggregate: c is count() }
      }
    `;
    expect(m).toTranslate();
    const users_ = m.translator.getSourceDef('users');
    if (users_ === undefined) throw new Error('no users');
    // A row which matches nothing gets the query on no rows: no rows.
    expect(hiddenJoins(users_).map(j => activeName(j))).toEqual([
      '__orders_query',
      '__orders_empty',
    ]);
    const byAi = users_.fields.find(f => activeName(f) === 'by_ai');
    expect(byAi).toMatchObject({
      type: 'array',
      elementTypeDef: {type: 'record_element'},
      e: {
        node: 'case',
        kids: {
          caseThen: [{node: 'field', path: ['__orders_query', '__v']}],
          caseElse: {node: 'field', path: ['__orders_empty', '__v']},
        },
      },
    });
    const stage = perKeyNest(users_);
    expect(stage.queryFields.map(f => f.type)).toEqual(['string', 'turtle']);
  });

  test('a value which needs the query as written is a record nest', () => {
    const m = withUsers`
        dimension: n is orders -> { aggregate: c is all(count()) }
      }
    `;
    expect(m).toTranslate();
    const users_ = m.translator.getSourceDef('users');
    if (users_ === undefined) throw new Error('no users');
    expect(hiddenJoins(users_).map(j => activeName(j))).toEqual([
      '__orders_query',
      '__orders_empty',
    ]);
    const n = users_.fields.find(f => activeName(f) === 'n');
    expect(n).toMatchObject({
      e: {
        node: 'case',
        kids: {
          caseThen: [{node: 'field', path: ['__orders_query', '__v', 'c']}],
          caseElse: {node: 'field', path: ['__orders_empty', 'c']},
        },
      },
    });
    // all() is as written; the nest makes it per key.
    const nest = perKeyNest(users_).queryFields[1];
    if (nest.type !== 'turtle') throw new Error('not a nest');
    const [inner] = nest.pipeline;
    if (!isQuerySegment(inner)) throw new Error('not a query segment');
    expect(inner.queryFields[0]).toMatchObject({e: {node: 'all'}});
  });

  test('more than one stage, ending in aggregates, is still rows', () => {
    const m = withUsers`
        dimension: n is orders -> { group_by: ai; aggregate: c is count() } -> {
          aggregate: m is max(c)
        }
      }
    `;
    expect(m).toTranslate();
    const users_ = m.translator.getSourceDef('users');
    if (users_ === undefined) throw new Error('no users');
    const nest = perKeyNest(users_).queryFields[1];
    if (nest.type !== 'turtle') throw new Error('not a nest');
    // A select: of the last stage's fields makes its one row an array.
    expect(nest.pipeline.map(s => s.type)).toEqual([
      'reduce',
      'reduce',
      'project',
    ]);
  });
});

test('a multi-stage query on a join streams where a dialect needs it', () => {
  const m = model`
    ##! experimental.array_queries
    source: p is _presto_.table('aTable') extend {
      join_many: orders is _presto_.table('aTable') on orders.astr = astr
      dimension: n is orders -> { group_by: ai; aggregate: c is count() } -> {
        select: ai, c
      }
    }
  `;
  expect(m).toTranslate();
  const p = m.translator.getSourceDef('p');
  if (p === undefined) throw new Error('no p');
  const [perKey] = hiddenJoins(p);
  if (perKey.type !== 'query_source') throw new Error('not a query');
  const [stage] = perKey.query.pipeline;
  if (!isQuerySegment(stage)) throw new Error('not a query segment');
  expect(stage.queryFields[1]).toMatchObject({
    type: 'turtle',
    streamedNest: true,
  });
});

describe('queries on joins: errors', () => {
  test('a join_one', () => {
    expect(model`
      ##! experimental.array_queries
      run: ab -> { group_by: n is b -> { aggregate: c is count() } }
    `).toLog(errorMessage(/'b' is a join_one, which has at most one row/));
  });

  test('exists on a join_cross', () => {
    expect(model`
      ##! experimental.array_queries
      source: s is a extend {
        join_cross: everything is b
        dimension: n is exists everything -> { where: ai > 1 }
      }
    `).toLog(
      errorMessage(
        /`exists` must be followed by a join_many; 'everything' is a join_cross/
      )
    );
  });

  test('exists on something which is not a join', () => {
    expect(model`
      ##! experimental.array_queries
      run: a -> { group_by: n is exists astr -> { where: ai > 1 } }
    `).toLog(errorMessage(/`exists` must be followed by a join_many/));
  });

  test('an on: which is not equalities', () => {
    expect(model`
      ##! experimental.array_queries
      source: s is a extend {
        join_many: orders is b on orders.ai > ai
        dimension: n is orders -> { aggregate: c is count() }
      }
    `).toLog(errorMessage(/needs its `on:` to be equalities joined by `and`/));
  });

  test('a field of the row inside the query', () => {
    expect(withUsers`
        dimension:
          only_row is ai * 2
          n is orders -> { aggregate: c is count() { where: ai > only_row } }
      }
    `).toLog(
      errorMessage(
        "'only_row' is a field of the row; the query after 'orders ->' sees only the fields of 'orders'"
      )
    );
  });

  test('one stage of aggregate: with several fields', () => {
    expect(withUsers`
        dimension: n is orders -> { aggregate: a is count(), b is max(ai) }
      }
    `).toLog(errorMessage(/with only `aggregate:` must have one field/));
  });

  test('having', () => {
    expect(withUsers`
        dimension: n is orders -> { aggregate: c is count(); having: c > 1 }
      }
    `).toLog(errorMessage(/cannot have a `having:`/));
  });

  test('exists with something besides where:', () => {
    expect(withUsers`
        dimension: n is exists orders -> { group_by: ai }
      }
    `).toLog(errorMessage(/can only have `where:`/));
  });

  test('a join of a join', () => {
    expect(withUsers`
      }
      source: t is a extend {
        join_one: u is users with astr
        dimension: n is u.orders -> { aggregate: c is count() }
      }
    `).toLog(errorMessage(/must name a join of this source, not 'u.orders'/));
  });

  test('written in a nest', () => {
    expect(withUsers`
      }
      run: users -> {
        nest: x is {
          group_by: n is ${'orders -> { aggregate: c is count() }'}
        }
      }
    `).toLog(errorMessage(/cannot be written in a nest yet/));
  });

  test('a join whose source failed reports nothing more', () => {
    expect(model`
      ##! experimental.array_queries
      source: s is a extend {
        join_many: orders is ${'nosuch'} on orders.astr = astr
        dimension: n is orders -> { aggregate: c is count() }
      }
    `).toLog(errorMessage("Reference to undefined object 'nosuch'"));
  });
});
