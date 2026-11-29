/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {Expr, QuerySegment, SourceDef} from '../malloy_types';
import {keyedExpr, keyedLaterStages} from '../keyed_pipeline';

const output: SourceDef = {
  type: 'query_result',
  name: 'query_result',
  dialect: 'duckdb',
  connection: 'duckdb',
  fields: [
    {type: 'string', name: 'status'},
    {type: 'number', name: 'c'},
  ],
};

const stage: QuerySegment = {
  type: 'reduce',
  queryFields: [
    {type: 'fieldref', path: ['status']},
    {
      type: 'number',
      name: 'c',
      expressionType: 'aggregate',
      e: {node: 'aggregate', function: 'count', e: {node: ''}},
    },
  ],
  orderBy: [{field: 2, dir: 'desc'}],
  outputStruct: output,
  isRepeated: true,
  expandedFieldUsage: [{path: ['status']}],
};

const key = {name: '__k0', type: {type: 'string'} as const};

describe('keyed stages', () => {
  test('each stage is grouped by the key, and counts orders past it', () => {
    const keyed = keyedLaterStages([stage, stage], [key]);
    if ('problem' in keyed) throw new Error(keyed.problem);
    const [first, second] = keyed.pipeline as QuerySegment[];
    expect(first.queryFields[0]).toEqual({type: 'fieldref', path: ['__k0']});
    expect(second.queryFields[0]).toEqual({type: 'fieldref', path: ['__k0']});
    expect(first.orderBy).toEqual([{field: 3, dir: 'desc'}]);
    expect(first.outputStruct.fields.map(f => f.name)).toEqual([
      '__k0',
      'status',
      'c',
    ]);
    // The expanded summary the compiler reads has the key.
    expect(first.expandedFieldUsage).toEqual([
      {path: ['status']},
      {path: ['__k0']},
    ]);
  });

  test('the last stage leaves its limit to the caller', () => {
    const keyed = keyedLaterStages([stage, {...stage, limit: 2}], [key]);
    if ('problem' in keyed) throw new Error(keyed.problem);
    expect((keyed.pipeline[1] as QuerySegment).limit).toBeUndefined();
  });

  test('a limit before the last stage is a problem', () => {
    expect(keyedLaterStages([{...stage, limit: 3}, stage], [key])).toEqual({
      problem: '`limit:` on a stage before the last',
    });
  });

  test('all() keeps the key and a window function is partitioned by it', () => {
    const count: Expr = {node: 'aggregate', function: 'count', e: {node: ''}};
    expect(keyedExpr({node: 'all', e: count}, ['__k0'])).toEqual({
      node: 'all',
      e: count,
      fields: ['__k0'],
    });
    expect(
      keyedExpr({node: 'exclude', e: count, fields: ['d']}, ['__k0'])
    ).toEqual({node: 'exclude', e: count, fields: ['d']});
    const rank = {
      node: 'function_call',
      name: 'rank',
      expressionType: 'scalar_analytic',
      kids: {args: []},
      partitionBy: ['d'],
    } as unknown as Expr;
    expect(keyedExpr(rank, ['__k0'])).toMatchObject({
      partitionBy: ['__k0', 'd'],
    });
  });
});
