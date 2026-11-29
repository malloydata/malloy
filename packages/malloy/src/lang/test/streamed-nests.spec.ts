/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {errorMessage, model} from './test-translator';
import './parse-expects';
import type {TurtleDef} from '../../model';
import {isQuerySegment} from '../../model';

/*
 * A nest of more than one stage can run its later stages on its first
 * stage's rows (`TurtleDef.streamedNest`): where the dialect cannot run them
 * in place, or under `##! experimental.streamed_nests`.
 */
function nests(m: ReturnType<typeof model>): TurtleDef[] {
  const segment = m.translator.getQuery(0)?.pipeline[0];
  if (segment === undefined || !isQuerySegment(segment)) {
    throw new Error('expected a query segment');
  }
  return segment.queryFields.filter((f): f is TurtleDef => f.type === 'turtle');
}

describe('streamed nests', () => {
  test('under the experiment', () => {
    const m = model`
      ##! experimental.streamed_nests
      run: a -> {
        group_by: astr
        nest: n is { group_by: ai } -> { select: ai }
        nest: one is { group_by: ai }
        nest: s is { select: ai } -> { select: ai }
      }
    `;
    expect(m).toTranslate();
    const [n, one, s] = nests(m);
    expect(n.streamedNest).toBe(true);
    expect(one.streamedNest).toBeUndefined();
    // A first stage of select: rides its parent's rows; it runs in place.
    expect(s.streamedNest).toBeUndefined();
  });

  test('inside another nest', () => {
    const m = model`
      ##! experimental.streamed_nests
      run: a -> {
        group_by: astr
        nest: outer_nest is {
          group_by: ai
          nest: inner_nest is { group_by: ad } -> { select: ad }
        }
      }
    `;
    expect(m).toTranslate();
    const [outer] = nests(m);
    expect(outer.streamedNest).toBeUndefined();
    const [stage] = outer.pipeline;
    if (!isQuerySegment(stage)) throw new Error('expected a query segment');
    const inner = stage.queryFields.find(f => f.type === 'turtle');
    expect(inner).toMatchObject({streamedNest: true});
  });

  test('not with a limit between its first and last stages', () => {
    const m = model`
      ##! experimental.streamed_nests
      run: a -> {
        group_by: astr
        nest: n is { group_by: ai } -> { select: ai; limit: 2 } -> { select: ai }
      }
    `;
    expect(m).toTranslate();
    const [n] = nests(m);
    expect(n.streamedNest).toBeUndefined();
  });

  describe('with a nest in its first stage', () => {
    function streamsWith(second: string): boolean | undefined {
      const m = model`
        ##! experimental.streamed_nests
        run: a -> {
          group_by: astr
          nest: n is {
            aggregate: top is max(ai)
            nest: d is { group_by: ai; aggregate: c is count() }
          } -> { ${second} }
        }
      `;
      expect(m).toTranslate();
      return nests(m)[0].streamedNest;
    }

    test('read through the nest', () => {
      expect(
        streamsWith('group_by: b is d.ai / top; aggregate: t is d.c.sum()')
      ).toBe(true);
    });

    test('an aggregate of the first stage which repeats is idempotent', () => {
      expect(streamsWith('aggregate: m is top.max(), t is d.c.sum()')).toBe(
        true
      );
    });

    test('not a count of the first stage rows', () => {
      expect(
        streamsWith('aggregate: rows is count(), t is d.c.sum()')
      ).toBeUndefined();
    });

    test('not a sum of a value of the first stage', () => {
      expect(streamsWith('aggregate: s is top.sum()')).toBeUndefined();
    });

    test('not the nest itself', () => {
      expect(streamsWith('select: d')).toBeUndefined();
    });

    test('not two nests', () => {
      const m = model`
        ##! experimental.streamed_nests
        run: a -> {
          group_by: astr
          nest: n is {
            nest: d is { group_by: ai }
            nest: e is { group_by: ad }
          } -> { aggregate: t is count(d.ai) }
        }
      `;
      expect(m).toTranslate();
      expect(nests(m)[0].streamedNest).toBeUndefined();
    });
  });

  test('not without the experiment, on a dialect which can nest pipelines', () => {
    const m = model`
      run: a -> {
        group_by: astr
        nest: n is { group_by: ai } -> { select: ai }
      }
    `;
    expect(m).toTranslate();
    const [n] = nests(m);
    expect(n.streamedNest).toBeUndefined();
  });

  test('on a dialect which cannot nest pipelines', () => {
    const m = model`
      source: p is _presto_.table('aTable')
      run: p -> { group_by: astr; nest: n is { group_by: ai } -> { select: ai } }
    `;
    expect(m).toTranslate();
    const [n] = nests(m);
    expect(n.streamedNest).toBe(true);
  });

  test('one which cannot stream is refused there', () => {
    expect(model`
      source: p is _presto_.table('aTable')
      run: p -> { group_by: astr; nest: n is { select: ai } -> { select: ai } }
    `).toLog(errorMessage(/does not support a multi-stage pipeline/));
  });
});
