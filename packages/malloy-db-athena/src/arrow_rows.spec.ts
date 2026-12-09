/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {readFileSync} from 'fs';
import {join} from 'path';
import {tableFromIPC} from 'apache-arrow';
import {tableToRows} from './arrow_rows';
// Registers the ZSTD codec Athena compresses record batches with.
import './athena_runner';

// Streams recorded from GetQueryResultStream on a DuckDB-engine workgroup.
// values.arrow is this query, a row of values and a row of nulls:
//
//   SELECT * FROM (VALUES
//     (1, TRUE, 9007199254740993::BIGINT, 12.300::DECIMAL(10,3),
//      (-0.05)::DECIMAL(5,2), 123456789012345678901234567.89::DECIMAL(38,2),
//      'NaN'::DOUBLE, '-inf'::FLOAT, 1.5::FLOAT, DATE '2024-01-02',
//      DATE '0044-03-15', TIMESTAMP '2024-01-02 03:04:05.1',
//      TIMESTAMP '1960-01-01 00:00:00.5', TIMESTAMP '2024-01-02 03:04:05',
//      TIMESTAMPTZ '2024-01-02 03:04:05.123456+00',
//      TIMESTAMP_NS '2024-01-02 03:04:05.123456789', 'ab\x00'::BLOB,
//      '{"a":1}'::JSON, UUID 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
//      TIME '01:02:03.5', 170141183460469231731687303715884105727::HUGEINT,
//      3::TINYINT, 4::UBIGINT, INTERVAL 3 DAY,
//      {'x': [1, NULL], 'y': {'z': DATE '2024-01-02'}}, [[{'k': 1}]],
//      MAP {'k': [1]}, [1, 2]::INTEGER[2]),
//     (2, NULL, ...)
//   ) t(id, b, big, dec, neg, wide, nan, ninf, f, dt, old, ts1, ts_neg, ts0,
//       tstz, tsns, blob, j, u, tm, huge, ti, ub, iv, rec, nested, m, fixed)
//   ORDER BY id
function rows(fixture: string) {
  return tableToRows(
    tableFromIPC(readFileSync(join(__dirname, 'fixtures', fixture)))
  );
}

describe('an Athena Arrow result as rows', () => {
  // What DuckDB's own Node client returns for the same query, apart from
  // TIMESTAMP WITH TIME ZONE, which it writes in the process's zone.
  it('gives each value the shape DuckDB gives it', () => {
    expect(rows('values.arrow')[0]).toEqual({
      id: 1,
      b: true,
      big: '9007199254740993',
      dec: '12.300',
      neg: '-0.05',
      wide: '123456789012345678901234567.89',
      nan: 'NaN',
      ninf: '-Infinity',
      f: 1.5,
      dt: '2024-01-02',
      old: '0044-03-15',
      ts1: '2024-01-02 03:04:05.1',
      ts_neg: '1960-01-01 00:00:00.5',
      ts0: '2024-01-02 03:04:05',
      tstz: '2024-01-02 03:04:05.123456+00',
      tsns: '2024-01-02 03:04:05.123456789',
      blob: 'ab\\x00',
      j: '{"a":1}',
      u: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
      tm: '01:02:03.5',
      huge: '170141183460469231731687303715884105727',
      ti: 3,
      ub: '4',
      iv: {months: 0, days: 3, micros: '0'},
      rec: {x: [1, null], y: {z: '2024-01-02'}},
      nested: [[{k: 1}]],
      m: [{key: 'k', value: [1]}],
      fixed: [1, 2],
    });
  });

  it('gives a null for every null', () => {
    const [, nulls] = rows('values.arrow');
    expect(nulls['id']).toBe(2);
    for (const [column, value] of Object.entries(nulls)) {
      if (column !== 'id') {
        expect([column, value]).toEqual([column, null]);
      }
    }
  });

  // Each field below the top carries its own DuckDB type in its metadata.
  it('reads a nested value by its own type', () => {
    expect(rows('nested.arrow')).toEqual([
      {
        rec: {
          flag: true,
          u: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
          h: '5',
          ts: '2024-01-02 03:04:05+00',
          d: '1.25',
        },
        bools: [true, false],
      },
    ]);
  });

  // batches.arrow: SELECT i, TIMESTAMP '2024-01-01 00:00:00' + i microseconds
  // AS ts, (i / 100)::DECIMAL(10,2) AS d, [i, i+1] AS l FROM range(5000),
  // which Athena sends as three compressed record batches.
  it('reads every record batch of a result', () => {
    const all = rows('batches.arrow');
    expect(all.length).toBe(5000);
    expect(all[4001]).toEqual({
      i: '4001',
      ts: '2024-01-01 00:00:00.004001',
      d: '40.01',
      l: ['4001', '4002'],
    });
  });
});
