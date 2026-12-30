/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {model} from './test-translator';
import './parse-expects';
import {isQuerySegment} from '../../model';

/**
 * The marks of each join and array of a query which joins `p`, by path.
 * `inP` extends `p`'s source, and `inBase` the query's own.
 */
function marks(
  inP: string,
  select: string,
  {on = 'p.ai = ai', inBase = '', flags = ''} = {}
): Record<string, string[]> {
  const m = model`
    ${flags}
    source: p_src is a extend { ${inP} }
    run: a extend { ${inBase} join_one: p is p_src on ${on} } -> {
      select: ${select}
    }`;
  expect(m).toTranslate();
  const segment = m.translator.getQuery(0)?.pipeline[0];
  if (segment === undefined || !isQuerySegment(segment)) {
    throw new Error('expected a query segment');
  }
  return Object.fromEntries(
    (segment.activeJoins ?? []).map(j => [
      j.path.join('.'),
      [
        ...(j.unit ? ['unit'] : []),
        ...(j.onReadsItsJoins ? ['onReadsItsJoins'] : []),
      ],
    ])
  );
}

describe('which joins are units', () => {
  const joinC = 'join_one: c is a on c.ai = ai';
  const filtered = 'where: ai > 0';

  test('a filtered source with a join', () => {
    expect(marks(`${filtered} ${joinC}`, 'p.c.astr')).toEqual({
      'p': ['unit'],
      'p.c': [],
    });
  });

  test('not a filtered source whose joins the query does not read', () => {
    expect(marks(`${filtered} ${joinC}`, 'p.astr')).toEqual({p: []});
  });

  test('a filtered source with an array', () => {
    expect(marks(`${filtered} dimension: l is [ai]`, 'e is p.l.each')).toEqual({
      'p': ['unit'],
      'p.l': [],
    });
  });

  test('not a filtered source with only a record', () => {
    expect(
      marks(`${filtered} dimension: r is {x is ai}`, 'x is p.r.x')
    ).toEqual({'p': [], 'p.r': []});
  });

  test('a filtered source beneath an unfiltered one', () => {
    expect(
      marks(
        `join_one: q is a extend { ${filtered} ${joinC} } on q.ai = ai`,
        'p.q.c.astr'
      )
    ).toEqual({'p': [], 'p.q': ['unit'], 'p.q.c': []});
  });

  test('a filtered source beneath a filtered one', () => {
    expect(
      marks(
        `${filtered}
         join_one: q is a extend { ${filtered} ${joinC} } on q.ai = ai`,
        'p.q.c.astr'
      )
    ).toEqual({'p': ['unit'], 'p.q': ['unit'], 'p.q.c': []});
  });

  test('a composite source whose resolved input is filtered', () => {
    const composed = `
      join_one: s is compose(
        a extend { except: af },
        a extend { ${filtered} ${joinC} }
      ) on s.ai = ai`;
    const flags = '##! experimental.composite_sources';
    expect(marks(composed, 'p.s.c.astr', {flags})).toEqual({
      'p': [],
      'p.s': ['unit'],
      'p.s.c': [],
    });
  });
});

describe('an on which reads into the joined source', () => {
  const reads = ['unit', 'onReadsItsJoins'];
  const joinC = 'join_one: c is a on c.ai = ai';
  const list = 'dimension: l is [ai, ai]';

  test.each([
    ['a field of one of its joins', joinC, 'p.c.ai = ai', 'p.c'],
    ['an element of one of its arrays', list, 'p.l.each = ai', 'p.l'],
    [
      'a field of an array of records',
      'dimension: l is [{x is ai}]',
      'p.l.x = ai',
      'p.l',
    ],
    [
      'a join, through a dimension of the joined source',
      `${joinC} dimension: d is c.ai`,
      'p.d = ai',
      'p.c',
    ],
    [
      'a join, through a computed record',
      `${joinC} dimension: r is {x is c.ai}`,
      'p.r.x = ai',
      'p.c',
    ],
  ])('%s', (_name, inP, on, read) => {
    expect(marks(inP, 'p.astr', {on})).toMatchObject({p: reads, [read]: []});
  });

  test('is recorded beside a where:', () => {
    expect(
      marks(`where: ai > 0 ${joinC}`, 'p.astr', {on: 'p.c.ai = ai'})
    ).toMatchObject({p: reads});
  });

  test('not one which reads a plain column, beside a join', () => {
    expect(marks(joinC, 'p.c.astr')).toEqual({'p': [], 'p.c': []});
  });

  test('not one which reads an array of the source joining it', () => {
    expect(
      marks(joinC, 'p.c.astr', {inBase: list, on: 'p.ai = l.each'})
    ).toEqual({'l': [], 'p': [], 'p.c': []});
  });

  test('not one which reads an array as a whole', () => {
    expect(marks(list, 'e is p.l.each', {on: 'len!number(p.l) = ai'})).toEqual({
      'p': [],
      'p.l': [],
    });
  });
});
