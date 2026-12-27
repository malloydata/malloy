/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {flatActiveJoins, model} from './test-translator';
import './parse-expects';
import {isIndexSegment, isQuerySegment} from '../../model';

const sources = `
  ##! experimental.join_types
  source: s is a extend {
    dimension:
      od is o.ad
      picked is pick o.ad when ai > 1 else @2000-01-01
      big is o.ai > 10
    join_one: o is a extend {
      dimension:
        inner_date is ad
        computed_rec is {x is ai ?? 0, y is 1}
    } on o.ai = ai
    join_one: p is a on p.ai = o.ai
    join_one: q is a on q.ai = ai
    join_one: r is a right on r.ai = o.ai
  }
`;

/**
 * The joins the query's first segment marks `inner`.
 */
function innerJoins(query: string): string[] {
  const m = model`${sources} ${query}`;
  expect(m).toTranslate();
  const segment = m.translator.getQuery(0)?.pipeline[0];
  if (
    segment === undefined ||
    !(isQuerySegment(segment) || isIndexSegment(segment))
  ) {
    throw new Error('expected a query segment');
  }
  return flatActiveJoins(segment.activeJoins)
    .filter(j => j.inner)
    .map(j => j.path.join('.'));
}

function whereJoins(where: string): string[] {
  return innerJoins(`run: s -> { where: ${where}; select: ai }`);
}

describe('joins a where: requires are inner', () => {
  test('comparison with a join column', () => {
    expect(whereJoins('o.ad > @2001')).toEqual(['o']);
  });
  test('or with a side which does not read the join', () => {
    expect(whereJoins('o.ad > @2001 or ai > 1')).toEqual([]);
  });
  test('or with both sides reading the join', () => {
    expect(whereJoins('o.ad > @2001 or o.ai > 1')).toEqual(['o']);
  });
  test('and with one side reading the join', () => {
    expect(whereJoins('o.ad > @2001 and ai > 1')).toEqual(['o']);
  });
  test('two where: clauses', () => {
    expect(
      innerJoins('run: s -> { where: ai > 1; where: q.ai > 1; select: ai }')
    ).toEqual(['q']);
  });
  test('arithmetic and casts pass NULL through', () => {
    expect(whereJoins('(o.ai + 1) * 2 > 3')).toEqual(['o']);
    expect(whereJoins('o.astr::number > 3')).toEqual(['o']);
    expect(whereJoins('o.ats.year = @2001')).toEqual(['o']);
    expect(whereJoins('o.ats + 1 day > @2001')).toEqual(['o']);
  });
  test('like and in', () => {
    expect(whereJoins("o.astr ~ 'a%'")).toEqual(['o']);
    expect(whereJoins('o.ai = (1 | 2)')).toEqual(['o']);
  });
  test('is not null', () => {
    expect(whereJoins('o.ai is not null')).toEqual(['o']);
    expect(whereJoins('o.ai is null')).toEqual([]);
  });
  test('Malloy != and not are true for NULL', () => {
    expect(whereJoins("o.astr != 'x'")).toEqual([]);
    expect(whereJoins("o.astr !~ 'a%'")).toEqual([]);
    expect(whereJoins('not o.abool')).toEqual([]);
  });
  test('coalesce and function calls prove nothing', () => {
    expect(whereJoins('(o.ai ?? 0) > 1')).toEqual([]);
    expect(whereJoins("lower(o.astr) = 'x'")).toEqual([]);
  });
  test('a boolean column', () => {
    expect(whereJoins('o.abool')).toEqual(['o']);
  });
  test('a dimension is read through its definition', () => {
    expect(whereJoins('od > @2001')).toEqual(['o']);
    expect(whereJoins('big')).toEqual(['o']);
    expect(whereJoins('o.inner_date > @2001')).toEqual(['o']);
  });
  test('a pick in a dimension proves nothing', () => {
    expect(whereJoins('picked > @2001')).toEqual([]);
  });
  test('a record in the join is a column of it', () => {
    expect(whereJoins('o.aninline.column > 1')).toEqual(['o']);
  });
  test('a computed record in the join is not', () => {
    expect(whereJoins('o.computed_rec.x = 0')).toEqual([]);
    expect(whereJoins('o.computed_rec.y = 1')).toEqual([]);
  });
  test('a join whose on needs another join makes it required', () => {
    expect(whereJoins('p.ai > 1')).toEqual(['o', 'p']);
    expect(whereJoins('q.ai > 1')).toEqual(['q']);
  });
  test('the on of a right join proves nothing', () => {
    expect(whereJoins('r.ai > 1')).toEqual([]);
  });
  test("a source's where: counts", () => {
    expect(
      innerJoins('run: s extend { where: o.ai > 1 } -> { select: ai }')
    ).toEqual(['o']);
  });
  test("a nest's where: does not", () => {
    expect(
      innerJoins(`
        run: s -> {
          group_by: ai
          nest: n is { where: o.ai > 1; group_by: astr }
        }
      `)
    ).toEqual([]);
  });
  test('a having: on an output column does not', () => {
    expect(
      innerJoins('run: s -> { group_by: x is o.ai; having: x > 1 }')
    ).toEqual([]);
  });
  test('a having: on an aggregate does not', () => {
    expect(
      innerJoins(`
        run: s -> {
          group_by: ai
          aggregate: c is o.count()
          having: c > 1
        }
      `)
    ).toEqual([]);
  });
  describe('filter expressions', () => {
    test.each([
      ["o.astr ~ f'abc%'", ['o']],
      ["o.astr ~ f'a, b'", ['o']],
      ["o.astr ~ f'a, null'", []],
      ["o.astr ~ f'-abc'", []],
      ["o.astr ~ f'null'", []],
      ["o.astr ~ f'-null'", ['o']],
      ["o.astr ~ f'empty'", []],
      ["o.astr ~ f'-empty'", ['o']],
      ["o.ai ~ f'> 5'", ['o']],
      ["o.ai ~ f'5 or null'", []],
      ["o.ai ~ f'!= 5'", []],
      ["o.ad ~ f'2001'", ['o']],
      ["o.ad ~ f'not 2001'", []],
      ["o.abool ~ f'true'", ['o']],
      ["o.abool ~ f'false'", []],
      ["o.astr ~ f''", []],
    ])('%s', (where, inner) => {
      expect(whereJoins(where)).toEqual(inner);
    });
  });
});

/**
 * The joins the query's first segment marks as unmatched wherever the join
 * above them is. `joins` are declared in `p`, which the query joins.
 */
function unmatchedWithParent(joins: string, select = 'p.c.astr'): string[] {
  const m = model`
    ##! experimental {join_types composite_sources parameters}
    source: p_src is a extend {
      dimension:
        plus is ai + 1
        never_null is ai ?? 0
        constant is 1
        picked is pick ai when abool else 1
        rec is {n is ai}
      ${joins}
    }
    run: a extend { join_one: p is p_src on p.ai = ai } -> { select: ${select} }
  `;
  expect(m).toTranslate();
  const segment = m.translator.getQuery(0)?.pipeline[0];
  if (segment === undefined || !isQuerySegment(segment)) {
    throw new Error('expected a query segment');
  }
  return flatActiveJoins(segment.activeJoins)
    .filter(j => j.unmatchedWithParent)
    .map(j => j.path.join('.'));
}

describe('joins which are unmatched wherever the join above them is', () => {
  test.each([
    ['a key', 'join_one: c is a on c.ai = ai'],
    ['with', 'join_one: c is a extend {primary_key: ai} with ai'],
    ['a key and more', 'join_one: c is a on c.ai = ai and c.af > 0'],
    ['a key and a function', 'join_one: c is a on c.ai = ai and abs(af) = 1'],
    [
      'or, each side reading the parent',
      'join_one: c is a on c.ai = ai or c.af = af',
    ],
    ['a dimension NULL passes through', 'join_one: c is a on c.ai = plus'],
    ['a join_cross with a key', 'join_cross: c is a on c.ai = ai'],
    [
      'a filtered child',
      'join_one: c is a extend {where: af > 0} on c.ai = ai',
    ],
  ])('proved: %s', (_name, joins) => {
    expect(unmatchedWithParent(joins)).toEqual(['p.c']);
  });
  test.each([
    ['on true', 'join_one: c is a on true'],
    ['a join_cross', 'join_cross: c is a'],
    ['the parent not read', 'join_one: c is a on c.ai = 1'],
    ['!=', 'join_one: c is a on c.ai != ai'],
    ['??', 'join_one: c is a on c.ai = (ai ?? 0)'],
    [
      'a dimension which is never NULL',
      'join_one: c is a on c.ai = never_null',
    ],
    ['a constant dimension', 'join_one: c is a on c.ai = constant'],
    ['a pick in a dimension', 'join_one: c is a on c.ai = picked'],
    ['a computed record', 'join_one: c is a on c.ai = rec.n'],
    ['or is null', 'join_one: c is a on c.ai = ai or ai is null'],
    ['a function call', 'join_one: c is a on c.ai = abs(ai)'],
    ['a declared inner', 'join_one: c is a inner on c.ai = ai'],
    ['a declared right', 'join_one: c is a right on c.ai = ai'],
  ])('not proved: %s', (_name, joins) => {
    expect(unmatchedWithParent(joins)).toEqual([]);
  });
  test('each level is decided on its own', () => {
    const c = (on: string, dOn: string) =>
      unmatchedWithParent(
        `join_one: c is a extend { join_one: d is a on ${dOn} } on ${on}`,
        'p.c.d.astr'
      );
    expect(c('c.ai = ai', 'd.ai = ai')).toEqual(['p.c', 'p.c.d']);
    expect(c('c.ai = ai', 'true')).toEqual(['p.c']);
    expect(c('true', 'd.ai = ai')).toEqual(['p.c.d']);
  });
  test('through a sibling', () => {
    const c = (siblingOn: string, on: string) =>
      unmatchedWithParent(
        `join_one: s is a on ${siblingOn} join_one: c is a on ${on}`
      );
    expect(c('s.ai = ai', 'c.ai = s.ai')).toEqual(['p.s', 'p.c']);
    expect(c('true', 'c.ai = s.ai')).toEqual([]);
    expect(c('s.ai = ai', 'c.ai = s.ai or s.ai is null')).toEqual(['p.s']);
  });
  test("a composite source's key, as the query resolves it", () => {
    const select = (field: string) => {
      const m = model`
        ##! experimental.composite_sources
        source: stored is a extend { dimension: x is 1 }
        source: computed is a extend { except: ai } extend {
          dimension: ai is af ?? 0, y is 1
        }
        source: p_src is compose(stored, computed) extend {
          join_one: c is a on c.ai = ai
        }
        run: a extend { join_one: p is p_src on p.af = af } -> {
          select: p.c.astr, p.${field}
        }
      `;
      expect(m).toTranslate();
      const segment = m.translator.getQuery(0)?.pipeline[0];
      return segment && isQuerySegment(segment)
        ? flatActiveJoins(segment.activeJoins)
        : [];
    };
    expect(select('x')).toEqual([
      {path: ['p']},
      {path: ['p', 'c'], unmatchedWithParent: true},
    ]);
    expect(select('y')).toEqual([{path: ['p']}, {path: ['p', 'c']}]);
  });
});
