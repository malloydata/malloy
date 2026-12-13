/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {TestTranslator} from '../../lang/test/test-translator';
import '../../lang/test/parse-expects';
import type {
  ModelDef,
  RelationBinding,
  RelationSnapshot,
} from '../malloy_types';
import {makeQueryModel} from '../query_model';
import {sourceBindingKey} from '../relation_bindings';

const MODEL = `
  source: base_a is _db_.table('aTable')
  source: a_where is base_a extend { where: astr = 'x' }
  source: bq is _bq_.table('aTable')
  source: sf is _snowflake_.table('aTable')
  source: pg is _pg_.table('aTable')
  query: q_a is base_a -> { group_by: astr }
  query: q_where is a_where -> { where: ai > 0; group_by: astr }
  query: q_index is base_a -> { index: * }
  query: q_bq is bq -> { group_by: astr }
  query: q_sf is sf -> { group_by: astr }
  query: q_pg is pg -> { group_by: astr }
`;

describe('relationBindings snapshots', () => {
  let modelDef: ModelDef;
  let translator: TestTranslator;

  beforeAll(() => {
    translator = new TestTranslator(MODEL);
    expect(translator).toTranslate();
    modelDef = translator.translate().modelDef!;
  });

  function sql(
    queryName: string,
    sourceName: string,
    tablePath: string,
    snapshot: unknown
  ): string {
    const sourceID = translator.getSourceDef(sourceName)!.sourceID!;
    const binding = {kind: 'table', tablePath, snapshot} as RelationBinding;
    return makeQueryModel(modelDef).compileQuery(
      translator.getQuery(queryName)!,
      {relationBindings: new Map([[sourceBindingKey(sourceID), binding]])},
      true
    ).sql;
  }

  test('DuckDB reads a version', () => {
    expect(sql('q_a', 'base_a', 'lake.a', {version: 3})).toContain(
      'FROM (SELECT * FROM lake.a AT (VERSION => 3)) as base'
    );
  });

  test('DuckDB reads a timestamp, normalized', () => {
    expect(
      sql('q_a', 'base_a', 'lake.a', {timestamp: '2026-01-31T12:00:00Z'})
    ).toContain(
      "FROM (SELECT * FROM lake.a AT (TIMESTAMP => TIMESTAMPTZ '2026-01-31 12:00:00+00:00')) as base"
    );
  });

  test('source and query filters stay outside the snapshot read', () => {
    const s = sql('q_where', 'base_a', 'lake.a', {version: 1});
    expect(s).toContain(
      'FROM (SELECT * FROM lake.a AT (VERSION => 1)) as base'
    );
    expect(s).toContain('base."ai">0');
    expect(s).toContain('base."astr"=\'x\'');
  });

  test('an index query samples a snapshot read as a subquery', () => {
    expect(sql('q_index', 'base_a', 'lake.a', {version: 2})).toContain(
      '(SELECT * FROM lake.a AT (VERSION => 2))'
    );
  });

  test('BigQuery reads a timestamp and an offset', () => {
    expect(
      sql('q_bq', 'bq', 'ds.t', {timestamp: '2026-01-31 12:00:00.5-0800'})
    ).toContain(
      "FROM (SELECT * FROM ds.t FOR SYSTEM_TIME AS OF TIMESTAMP '2026-01-31 12:00:00.5-08:00')"
    );
    expect(sql('q_bq', 'bq', 'ds.t', {offsetSeconds: 60})).toContain(
      'FROM (SELECT * FROM ds.t FOR SYSTEM_TIME AS OF TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 60 SECOND))'
    );
  });

  test('Snowflake reads a timestamp and an offset', () => {
    expect(
      sql('q_sf', 'sf', 'db.s.t', {timestamp: '2026-01-31T12:00:00+01:00'})
    ).toContain(
      "FROM (SELECT * FROM db.s.t AT(TIMESTAMP => '2026-01-31 12:00:00+01:00'::TIMESTAMP_TZ))"
    );
    expect(sql('q_sf', 'sf', 'db.s.t', {offsetSeconds: 300})).toContain(
      'FROM (SELECT * FROM db.s.t AT(OFFSET => -300))'
    );
  });

  test.each([
    ['a dialect without time travel', 'q_pg', 'pg', {version: 1}],
    ['a kind DuckDB does not read', 'q_a', 'base_a', {offsetSeconds: 60}],
    ['a kind BigQuery does not read', 'q_bq', 'bq', {version: 1}],
    ['a kind Snowflake does not read', 'q_sf', 'sf', {version: 1}],
  ] as [string, string, string, RelationSnapshot][])(
    '%s is refused',
    (_why, q, src, snapshot) => {
      expect(() => sql(q, src, 's.t', snapshot)).toThrow(
        expect.objectContaining({code: 'runtime-relation-snapshot-unsupported'})
      );
    }
  );

  test.each([
    ['a negative version', {version: -1}],
    ['a fractional version', {version: 1.5}],
    ['a version given as text', {version: '1); DROP'}],
    ['a negative offset', {offsetSeconds: -5}],
    ['a timestamp with no zone', {timestamp: '2026-01-31T12:00:00'}],
    ['an impossible date', {timestamp: '2026-02-30T12:00:00Z'}],
    ['an impossible time', {timestamp: '2026-01-31T24:00:00Z'}],
    ['nanoseconds', {timestamp: '2026-01-31T12:00:00.123456789Z'}],
    ['SQL in a timestamp', {timestamp: "2026-01-31 12:00:00Z'; DROP --"}],
    ['two kinds at once', {version: 1, timestamp: '2026-01-31T12:00:00Z'}],
    ['an unknown kind', {generation: 4}],
    ['no kind', {}],
  ])('%s is invalid', (_why, snapshot) => {
    expect(() => sql('q_a', 'base_a', 'lake.a', snapshot)).toThrow(
      expect.objectContaining({code: 'runtime-relation-binding-invalid'})
    );
  });

  test('microseconds are kept', () => {
    expect(
      sql('q_a', 'base_a', 'lake.a', {timestamp: '2026-01-31T12:00:00.123456Z'})
    ).toContain("TIMESTAMPTZ '2026-01-31 12:00:00.123456+00:00'");
  });
});
