/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {errorMessage, model} from './test-translator';
import './parse-expects';
import type {TurtleDef} from '../../model';
import {isQuerySegment} from '../../model';

/*
 * A nest of more than one stage whose first stage is grouped can run its
 * later stages as a query of its first stage's rows (`runsAsTailQuery`):
 * where the dialect cannot run them in place, or, marked
 * `TurtleDef.forceTailQuery`, under `##! experimental.nest_tail_queries`.
 */
function nests(m: ReturnType<typeof model>): TurtleDef[] {
  const segment = m.translator.getQuery(0)?.pipeline[0];
  if (segment === undefined || !isQuerySegment(segment)) {
    throw new Error('expected a query segment');
  }
  return segment.queryFields.filter((f): f is TurtleDef => f.type === 'turtle');
}

describe('nest tail queries', () => {
  test('the experiment marks a grouped first stage, at any depth', () => {
    const m = model`
      ##! experimental.nest_tail_queries
      run: a -> {
        group_by: astr
        nest: n is { group_by: ai } -> { select: ai }
        nest: one is { group_by: ai }
        nest: s is { select: ai } -> { select: ai }
        nest: outer_nest is {
          group_by: ai
          nest: inner_nest is { group_by: ad } -> { select: ad }
        }
      }
    `;
    expect(m).toTranslate();
    const [n, one, s, outer] = nests(m);
    expect(n.forceTailQuery).toBe(true);
    expect(one.forceTailQuery).toBeUndefined();
    expect(s.forceTailQuery).toBeUndefined();
    expect(outer.forceTailQuery).toBeUndefined();
    const [stage] = outer.pipeline;
    if (!isQuerySegment(stage)) throw new Error('expected a query segment');
    expect(stage.queryFields.find(f => f.type === 'turtle')).toMatchObject({
      forceTailQuery: true,
    });
  });

  test('no mark without the experiment', () => {
    const m = model`
      run: a -> { group_by: astr; nest: n is { group_by: ai } -> { select: ai } }
    `;
    expect(m).toTranslate();
    expect(nests(m)[0].forceTailQuery).toBeUndefined();
  });

  test('a grouped first stage runs on a dialect which cannot nest pipelines', () => {
    expect(model`
      source: p is _presto_.table('aTable')
      run: p -> {
        group_by: astr
        nest: n is {
          group_by: ai
          nest: d is { group_by: ad }
          nest: e is { group_by: astr }
        } -> { group_by: d.ad; aggregate: c is count(e.astr) } -> { select: ad }
      }
    `).toTranslate();
  });

  test('a select: stage with a stage after it runs there, but not first', () => {
    expect(model`
      source: p is _presto_.table('aTable')
      run: p -> {
        group_by: astr
        nest: n is { group_by: ai } -> { select: ai; limit: 2 } -> { select: ai }
      }
    `).toTranslate();
    expect(model`
      source: p is _presto_.table('aTable')
      run: p -> { group_by: astr; nest: n is { select: ai } -> { select: ai } }
    `).toLog(
      errorMessage(
        /can't run a nested query whose first stage is a 'select:' with another stage after it/
      )
    );
  });

  test('calculate: in a nested select: is refused there', () => {
    expect(model`
      source: p is _presto_.table('aTable')
      run: p -> {
        group_by: astr
        nest: n is { group_by: ai } -> { select: ai; calculate: r is row_number() }
      }
    `).toLog(
      errorMessage(/does not support 'calculate:' in a nested 'select:'/)
    );
  });
});
