/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type * as Malloy from '@malloydata/malloy-interfaces';
import {API} from '..';
import type {QueryValue} from '../model';
import {mkModelDef} from '../model';
import {Result} from './foundation/result';

const {mapData, wrapResult} = API.util;

describe('result value conversion', () => {
  const dateType: Malloy.AtomicType = {kind: 'date_type'};

  test('wrapResult reports an invalid date and its cause', () => {
    const result = new Result(
      {
        structs: [
          {
            type: 'query_result',
            name: 'result',
            dialect: 'duckdb',
            connection: 'db',
            fields: [{name: 'd', type: 'date'}],
          },
        ],
        sql: '',
        malloy: '',
        lastStageName: 'result',
        sourceExplore: '',
        connectionName: 'db',
        result: [{d: 'not a date'}],
        totalRows: 1,
      },
      mkModelDef('result')
    );

    const wrap = () => wrapResult(result);
    expect(wrap).toThrow(
      expect.objectContaining({
        name: 'ResultValueConversionError',
        code: 'result-value-conversion',
        fieldPath: ['d'],
        declaredType: expect.objectContaining(dateType),
        message: expect.stringContaining('at d to date'),
        cause: expect.any(RangeError),
      })
    );
    expect(wrap).toThrow(API.util.ResultValueConversionError);
  });

  test('reports the failing field inside an array of records', () => {
    const schema: Malloy.Schema = {
      fields: [
        {
          kind: 'dimension',
          name: 'items',
          type: {
            kind: 'array_type',
            element_type: {
              kind: 'record_type',
              fields: [{name: 'd', type: dateType}],
            },
          },
        },
      ],
    };

    expect(() =>
      mapData([{items: [{d: '2024-01-01'}, {d: 'not a date'}]}], schema)
    ).toThrow(
      expect.objectContaining({
        code: 'result-value-conversion',
        fieldPath: ['items', 1, 'd'],
        declaredType: dateType,
        message: expect.stringContaining('at items[1].d to date'),
        cause: expect.any(RangeError),
      })
    );
  });

  test('preserves a literal dot in a field name and a plain conversion error', () => {
    const declaredType: Malloy.AtomicType = {
      kind: 'number_type',
      subtype: 'integer',
    };
    const schema: Malloy.Schema = {
      fields: [{kind: 'dimension', name: 'net.amount', type: declaredType}],
    };

    expect(() => mapData([{'net.amount': true}], schema)).toThrow(
      expect.objectContaining({
        code: 'result-value-conversion',
        fieldPath: ['net.amount'],
        declaredType,
        message: expect.stringContaining('at ["net.amount"] to number'),
        cause: expect.objectContaining({
          name: 'Error',
          message: 'Cannot convert boolean to number: true',
        }),
      })
    );
  });

  test.each<{
    type: Malloy.AtomicType;
    value: QueryValue;
    cause: ErrorConstructor;
  }>([
    {type: {kind: 'boolean_type'}, value: {}, cause: Error},
    {type: {kind: 'string_type'}, value: 1, cause: Error},
    {
      type: {kind: 'array_type', element_type: dateType},
      value: '2024-01-01',
      cause: Error,
    },
    {
      type: {kind: 'record_type', fields: [{name: 'd', type: dateType}]},
      value: 1,
      cause: Error,
    },
    {type: {kind: 'json_type'}, value: BigInt(1), cause: TypeError},
    {type: {kind: 'sql_native_type'}, value: BigInt(1), cause: TypeError},
  ])('reports a bad $type.kind value', ({type, value, cause}) => {
    expect(() =>
      mapData([{value}], {fields: [{kind: 'dimension', name: 'value', type}]})
    ).toThrow(
      expect.objectContaining({
        code: 'result-value-conversion',
        fieldPath: ['value'],
        declaredType: type,
        cause: expect.any(cause),
      })
    );
  });

  test('converts numeric strings, date wrappers, and nulls', () => {
    const schema: Malloy.Schema = {
      fields: [
        {kind: 'dimension', name: 'n', type: {kind: 'number_type'}},
        {kind: 'dimension', name: 'd', type: dateType},
        {kind: 'dimension', name: 'empty', type: dateType},
      ],
    };

    expect(
      mapData([{n: '12.5', d: {value: '2024-01-01'}, empty: null}], schema)
    ).toEqual({
      kind: 'array_cell',
      array_value: [
        {
          kind: 'record_cell',
          record_value: [
            {kind: 'number_cell', number_value: 12.5},
            {kind: 'date_cell', date_value: '2024-01-01T00:00:00.000Z'},
            {kind: 'null_cell'},
          ],
        },
      ],
    });
  });

  test('reports a non-dimension result field as a schema error', () => {
    const schema: Malloy.Schema = {
      fields: [
        {
          kind: 'join',
          name: 'joined',
          relationship: 'one',
          schema: {fields: []},
        },
      ],
    };

    expect(() => mapData([{joined: {}}], schema)).toThrow(
      expect.objectContaining({
        name: 'Error',
        message: 'Invalid result -- expected all fields to be dimensions',
      })
    );
  });
});
