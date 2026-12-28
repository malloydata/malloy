/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {model} from './test-translator';
import './parse-expects';
import type {ActiveJoin} from '../../model';
import {isQuerySegment} from '../../model';

/**
 * How the query writes each join of `p`, which it joins, keyed by path:
 * `unit`, `onReadsItsJoins`, `afterUnit`, or `readBy <path>`.
 */
function written(inP: string, select: string, onP = 'p.ai = ai') {
  const m = model`
    ##! experimental.join_types
    source: p_src is a extend {
      ${inP}
    }
    run: a extend { join_one: p is p_src on ${onP} } -> { select: ${select} }
  `;
  expect(m).toTranslate();
  const segment = m.translator.getQuery(0)?.pipeline[0];
  if (segment === undefined || !isQuerySegment(segment)) {
    throw new Error('expected a query segment');
  }
  const marks: Record<string, string[]> = {};
  const visit = (joins: ActiveJoin[] | undefined) => {
    for (const j of joins ?? []) {
      const how: string[] = [];
      if (j.unit) how.push('unit');
      if (j.onReadsItsJoins) how.push('onReadsItsJoins');
      if (j.afterUnit) how.push('afterUnit');
      if (j.readBy) how.push(`readBy ${j.readBy.join('.')}`);
      marks[j.path.join('.')] = how;
      visit(j.joins);
    }
  };
  visit(segment.joinTree);
  return marks;
}

describe('how the join tree is written', () => {
  test('a filtered join whose joins are proved unmatched with it is flat', () => {
    expect(
      written('where: ai > 0; join_one: c is a on c.ai = ai', 'p.c.astr')
    ).toMatchObject({
      'p': [],
      'p.c': [],
    });
  });

  test('an unfiltered join with a join not proved unmatched with it is flat', () => {
    expect(written('join_one: c is a on true', 'p.c.astr')).toMatchObject({
      p: [],
    });
  });

  test('a filtered join with a join not proved unmatched with it is a unit', () => {
    expect(
      written('where: ai > 0; join_one: c is a on true', 'p.c.astr')
    ).toMatchObject({p: ['unit']});
  });

  test('a filtered join with such a join two below is a unit', () => {
    expect(
      written(
        'where: ai > 0; join_one: c is a extend { join_one: d is a on true } on c.ai = ai',
        'p.c.d.astr'
      )
    ).toMatchObject({'p': ['unit'], 'p.c': []});
  });

  test('a join whose on reads one of its joins is a unit, and says so', () => {
    expect(
      written('join_one: c is a on c.ai = ai', 'p.c.astr', 'p.c.ai = ai')
    ).toMatchObject({p: ['unit', 'onReadsItsJoins']});
  });

  test('a join whose where: reads one of its joins is a unit', () => {
    expect(
      written('join_one: c is a on c.ai = ai; where: c.af > 0', 'p.c.astr')
    ).toMatchObject({p: ['unit']});
  });

  test('a computed array a join of it reads does not make it a unit', () => {
    expect(
      written(
        'dimension: l is [ai, ai]; join_one: c is a on c.ai = ai and c.ai = l.each',
        'p.c.astr'
      )
    ).toMatchObject({'p': [], 'p.l': []});
  });

  test('an array a join inside the unit reads is unnested inside it', () => {
    expect(
      written(
        'where: ai > 0; dimension: l is [ai, ai]; join_one: t is a on true; join_one: c is a on c.ai = ai and c.ai = l.each',
        'cs is p.c.astr, ts is p.t.astr'
      )
    ).toMatchObject({'p': ['unit'], 'p.l': ['readBy p.c']});
  });

  test('an array no join reads is unnested after the unit', () => {
    expect(
      written(
        'where: ai > 0; dimension: l is [ai, ai]; join_one: t is a on true',
        'p.t.astr, e is p.l.each'
      )
    ).toMatchObject({'p': ['unit'], 'p.l': ['afterUnit']});
  });

  test('a record is not one of its joins', () => {
    expect(
      written('where: ai > 0; dimension: r is {x is ai}', 'x is p.r.x')
    ).toMatchObject({
      p: [],
    });
  });
});
