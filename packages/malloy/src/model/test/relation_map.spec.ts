/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {
  TestTranslator,
  getSelectOneStruct,
} from '../../lang/test/test-translator';
import '../../lang/test/parse-expects';
import type {
  ModelDef,
  PrepareResultOptions,
  RelationBinding,
  RelationBindingKey,
  SourceDef,
  VirtualMap,
} from '../malloy_types';
import {makeQueryModel} from '../query_model';
import {
  buildIdOptions,
  getSourceSQL,
  type CompileQueryCallback,
} from '../sql_compiled';
import {mkBuildID} from '../source_def_utils';
import {
  buildBindingKey,
  relationMapOf,
  sourceBindingKey,
  tableBindingKey,
  virtualBindingKey,
} from '../relation_bindings';

const MODEL = `
  ##! experimental.persistence
  ##! experimental.virtual_source
  ##! experimental.dialect.sqlserver
  source: base_a is _db_.table('aTable')
  #@ persist
  source: twin_1 is base_a -> { group_by: astr }
  #@ persist
  source: twin_2 is base_a -> { group_by: astr }
  type: row_fields is { astr :: string }
  source: v is _db_.virtual('v_data')::row_fields
  #@ persist
  source: v_roll is v -> { group_by: astr }
  query: q_twin_1 is twin_1 -> { group_by: astr }
  query: q_twin_2 is twin_2 -> { group_by: astr }
  query: q_v is v -> { group_by: astr }
  query: q_v_roll is v_roll -> { group_by: astr }
  #@ persist
  source: ms_roll is _mssql_.table('aTable') -> { group_by: astr }
  query: q_ms_sample is ms_roll -> { index: *; sample: 10% }
  source: ms_v is _mssql_.virtual('ms_data')::row_fields
  query: q_ms_v_sample is ms_v -> { index: *; sample: 10% }
`;

type Entries = [RelationBindingKey, RelationBinding][];

const at = (tablePath: string): RelationBinding => ({
  kind: 'table',
  tablePath,
});

const vm = (): VirtualMap =>
  new Map([['_db_', new Map([['v_data', 'from_map']])]]);

const DIGESTS = {connectionDigests: {_db_: 'digest', _mssql_: 'digest'}};

function translated(t: TestTranslator): ModelDef {
  for (let i = 0; i < 10; i++) {
    const r = t.translate();
    if (!r.compileSQL) break;
    t.update({compileSQL: getSelectOneStruct(r.compileSQL)});
  }
  expect(t).toTranslate();
  return t.translate().modelDef!;
}

describe('one relation map', () => {
  let modelDef: ModelDef;
  let translator: TestTranslator;
  const compileQuery: CompileQueryCallback = (query, options) =>
    makeQueryModel(modelDef).compileQuery(query, options, false).sql;

  beforeAll(() => {
    translator = new TestTranslator(MODEL);
    modelDef = translated(translator);
  });

  function source(name: string): SourceDef {
    const sd = translator.getSourceDef(name);
    if (sd === undefined) throw new Error(`no source ${name}`);
    return sd;
  }

  function id(name: string): string {
    const sourceID = source(name).sourceID;
    if (sourceID === undefined) throw new Error(`${name} has no sourceID`);
    return sourceID;
  }

  /** The BuildID a persisted source is looked up by under `opts`. */
  function buildId(name: string, opts: PrepareResultOptions = {}): string {
    const sd = source(name);
    if (sd.type !== 'query_source') throw new Error(`${name} is not a query`);
    return mkBuildID(
      'digest',
      getSourceSQL(sd, compileQuery, buildIdOptions(opts))
    );
  }

  function sql(
    queryName: string,
    entries: Entries,
    opts: PrepareResultOptions = {}
  ): string {
    const query = translator.getQuery(queryName);
    if (query === undefined) throw new Error(`no query ${queryName}`);
    return makeQueryModel(modelDef).compileQuery(
      query,
      {...DIGESTS, ...opts, relationBindings: new Map(entries)},
      true
    ).sql;
  }

  describe('build: keys', () => {
    test('two sources with the same SQL share one build: key', () => {
      expect(buildId('twin_1')).toBe(buildId('twin_2'));
    });

    test('a build: entry in relationBindings needs no buildManifest', () => {
      const entries: Entries = [
        [buildBindingKey(buildId('twin_1')), at('built.twin')],
      ];
      expect(sql('q_twin_1', entries)).toContain('FROM built.twin as base');
      expect(sql('q_twin_2', entries)).toContain('FROM built.twin as base');
    });

    test('a source: key separates two sources that share a build: key', () => {
      const entries: Entries = [
        [buildBindingKey(buildId('twin_1')), at('built.twin')],
        [sourceBindingKey(id('twin_2')), at('lake.twin_2')],
      ];
      expect(sql('q_twin_1', entries)).toContain('FROM built.twin as base');
      expect(sql('q_twin_2', entries)).toContain('FROM lake.twin_2 as base');
    });
  });

  describe('precedence between kinds', () => {
    test('source: beats build:', () => {
      const shared = buildBindingKey(buildId('twin_1'));
      expect(
        sql('q_twin_1', [
          [shared, at('built.twin')],
          [sourceBindingKey(id('twin_1')), {kind: 'live'}],
        ])
      ).toContain('FROM aTable as base');
    });

    test('source: of an ancestor beats table:', () => {
      expect(
        sql('q_twin_1', [
          [tableBindingKey('_db_', 'aTable'), at('lake.by_table')],
          [sourceBindingKey(id('base_a')), at('lake.by_source')],
        ])
      ).toContain('FROM lake.by_source as base');
    });

    test('source: beats virtual:', () => {
      expect(
        sql('q_v', [
          [virtualBindingKey('_db_', 'v_data'), at('lake.by_virtual')],
          [sourceBindingKey(id('v')), at('lake.by_source')],
        ])
      ).toContain('FROM lake.by_source as base');
    });

    test('a virtual: entry alone binds a virtual source', () => {
      expect(
        sql('q_v', [[virtualBindingKey('_db_', 'v_data'), at('lake.v')]])
      ).toContain('FROM lake.v as base');
    });

    test('a virtual source with no entry is still the virtualMap error', () => {
      expect(() => sql('q_v', [])).toThrow(
        expect.objectContaining({code: 'runtime-virtual-map-missing'})
      );
    });

    test('a refused virtual: entry refuses', () => {
      expect(() =>
        sql('q_v', [
          [
            virtualBindingKey('_db_', 'v_data'),
            {kind: 'refused', message: 'not loaded'},
          ],
        ])
      ).toThrow(
        expect.objectContaining({
          code: 'runtime-relation-refused',
          message: 'not loaded',
        })
      );
    });
  });

  describe('strict is a map-level refusal', () => {
    const strict = {buildManifest: {entries: {}, strict: true}};

    test('a persisted source with no build: entry is refused with the strict code', () => {
      expect(() => sql('q_twin_1', [], strict)).toThrow(
        expect.objectContaining({
          code: 'runtime-manifest-strict-miss',
          message: expect.stringMatching(
            /^Persisted source '.*twin_1.*' not found in manifest \(buildId: [0-9a-f]+\); strict manifest mode forbids fallback/
          ),
        })
      );
    });

    test('the manifest load error is carried', () => {
      expect(() =>
        sql('q_twin_1', [], {
          buildManifest: {entries: {}, strict: true, loadError: 'bad file'},
        })
      ).toThrow(/strict manifest mode[^]*\n {2}bad file/);
    });

    test('a build: entry from relationBindings satisfies strict', () => {
      expect(
        sql(
          'q_twin_1',
          [[buildBindingKey(buildId('twin_1')), at('built.twin')]],
          strict
        )
      ).toContain('FROM built.twin as base');
    });

    test('live on the build: key computes the source under strict', () => {
      expect(
        sql(
          'q_twin_1',
          [[buildBindingKey(buildId('twin_1')), {kind: 'live'}]],
          strict
        )
      ).toContain('FROM aTable as base');
    });

    test('a host refusal on the build: key keeps the host code', () => {
      expect(() =>
        sql(
          'q_twin_1',
          [
            [
              buildBindingKey(buildId('twin_1')),
              {kind: 'refused', message: 'stale'},
            ],
          ],
          strict
        )
      ).toThrow(
        expect.objectContaining({
          code: 'runtime-relation-refused',
          message: 'stale',
        })
      );
    });
  });

  describe('normalizing the legacy options', () => {
    const virtualMap = vm();

    test('virtualMap becomes virtual: entries', () => {
      const map = relationMapOf({virtualMap});
      expect([...map.entries]).toEqual([
        [
          virtualBindingKey('_db_', 'v_data'),
          {binding: at('from_map'), from: 'virtualMap'},
        ],
      ]);
      expect(map.hasBuildEntries).toBe(false);
      expect(map.strict).toBeUndefined();
    });

    test('buildManifest becomes build: entries and the strict rule', () => {
      const map = relationMapOf({
        buildManifest: {
          entries: {abc: {tableName: 'built.t'}},
          strict: true,
          loadError: 'oops',
        },
      });
      expect([...map.entries]).toEqual([
        [
          buildBindingKey('abc'),
          {binding: at('built.t'), from: 'buildManifest'},
        ],
      ]);
      expect(map.hasBuildEntries).toBe(true);
      expect(map.strict).toEqual({
        loadError: 'oops',
        rule: 'strict',
        manifest: true,
      });
    });

    test('both legacy options at once, with relationBindings winning a shared key', () => {
      const map = relationMapOf({
        virtualMap,
        buildManifest: {entries: {abc: {tableName: 'built.t'}}},
        relationBindings: new Map<RelationBindingKey, RelationBinding>([
          [buildBindingKey('abc'), {kind: 'live'}],
          [sourceBindingKey('s@x'), at('lake.s')],
        ]),
      });
      expect(Object.fromEntries(map.entries)).toEqual({
        [virtualBindingKey('_db_', 'v_data')]: {
          binding: at('from_map'),
          from: 'virtualMap',
        },
        [buildBindingKey('abc')]: {
          binding: {kind: 'live'},
          from: 'relationBindings',
        },
        [sourceBindingKey('s@x')]: {
          binding: at('lake.s'),
          from: 'relationBindings',
        },
      });
    });

    test('a virtual: entry wins over the virtualMap for the same relation', () => {
      expect(sql('q_v', [], {virtualMap})).toContain('FROM from_map as base');
      expect(
        sql('q_v', [[virtualBindingKey('_db_', 'v_data'), at('lake.v')]], {
          virtualMap,
        })
      ).toContain('FROM lake.v as base');
    });

    test('virtualMap and buildManifest together: a persisted source over a virtual one', () => {
      const keyed = buildId('v_roll', {virtualMap});
      const opts: PrepareResultOptions = {
        virtualMap,
        buildManifest: {entries: {[keyed]: {tableName: 'built.v_roll'}}},
      };
      expect(sql('q_v_roll', [], opts)).toContain('FROM built.v_roll as base');
      // Live, the virtual source reads the virtualMap's table.
      expect(
        sql(
          'q_v_roll',
          [[sourceBindingKey(id('v_roll')), {kind: 'live'}]],
          opts
        )
      ).toContain('FROM from_map as base');
    });

    test('virtual: entries feed the BuildID exactly as virtualMap entries do', () => {
      const viaMap = buildId('v_roll', {virtualMap});
      const viaKey = buildId('v_roll', {
        relationBindings: new Map([
          [virtualBindingKey('_db_', 'v_data'), at('from_map')],
        ]),
      });
      const elsewhere = buildId('v_roll', {
        relationBindings: new Map([
          [virtualBindingKey('_db_', 'v_data'), at('other_table')],
        ]),
      });
      expect(viaKey).toBe(viaMap);
      expect(elsewhere).not.toBe(viaMap);
      // So a manifest built under the virtualMap is hit by a query that
      // supplies the same table as a virtual: entry.
      expect(
        sql(
          'q_v_roll',
          [[virtualBindingKey('_db_', 'v_data'), at('from_map')]],
          {
            buildManifest: {entries: {[viaMap]: {tableName: 'built.v_roll'}}},
          }
        )
      ).toContain('FROM built.v_roll as base');
    });

    test('other kinds do not feed the BuildID', () => {
      expect(
        buildId('twin_1', {
          relationBindings: new Map<RelationBindingKey, RelationBinding>([
            [tableBindingKey('_db_', 'aTable'), at('lake.a')],
            [sourceBindingKey(id('base_a')), at('lake.a')],
          ]),
        })
      ).toBe(buildId('twin_1'));
    });

    test('a bad virtualMap path keeps the virtualMap error', () => {
      const bad: VirtualMap = new Map([
        ['_db_', new Map([['v_data', 'lake.v copy']])],
      ]);
      expect(() => sql('q_v', [], {virtualMap: bad})).toThrow(
        expect.objectContaining({code: 'runtime-virtual-map-invalid'})
      );
    });

    test('a spread that swaps an option is normalized again', () => {
      const first = relationMapOf({virtualMap});
      const carried = {virtualMap, relationMap: first};
      expect(relationMapOf(carried)).toBe(first);
      const swapped = {
        ...carried,
        buildManifest: {entries: {abc: {tableName: 'built.t'}}},
      };
      expect(relationMapOf(swapped)).not.toBe(first);
      expect(relationMapOf(swapped).entries.has(buildBindingKey('abc'))).toBe(
        true
      );
    });
  });

  describe('onMissingBuild', () => {
    const twinKey = () => buildBindingKey(buildId('twin_1'));

    test("'refuse' with build: keys only and no manifest", () => {
      const refuse = {onMissingBuild: 'refuse' as const};
      // A persisted source with an entry reads it...
      expect(
        sql('q_twin_1', [[twinKey(), at('built.twin')]], refuse)
      ).toContain('FROM built.twin as base');
      // ...one without is refused with the strict-miss code and message.
      expect(() => sql('q_v_roll', [], {...refuse, virtualMap: vm()})).toThrow(
        expect.objectContaining({
          code: 'runtime-manifest-strict-miss',
          message: expect.stringMatching(
            /^Persisted source '.*v_roll.*' has no build: entry \(buildId: [0-9a-f]+\); onMissingBuild: 'refuse' forbids fallback to live compilation\.$/
          ),
        })
      );
    });

    test('the refusal names a manifest only when one was given', () => {
      const message = (opts: PrepareResultOptions) => {
        try {
          sql('q_twin_1', [], opts);
        } catch (e) {
          return (e as Error).message;
        }
        throw new Error('expected a refusal');
      };
      // A strict manifest keeps today's text.
      expect(message({buildManifest: {entries: {}, strict: true}})).toMatch(
        /not found in manifest \(buildId: [0-9a-f]+\); strict manifest mode forbids fallback to live compilation\.$/
      );
      // The option with a manifest names the manifest, not strict mode.
      expect(
        message({buildManifest: {entries: {}}, onMissingBuild: 'refuse'})
      ).toMatch(
        /not found in manifest \(buildId: [0-9a-f]+\); onMissingBuild: 'refuse' forbids/
      );
      // The option alone names neither.
      const alone = message({onMissingBuild: 'refuse'});
      expect(alone).toMatch(/has no build: entry/);
      expect(alone).not.toMatch(/manifest/);
    });

    test("'live' computes a persisted source with no entry", () => {
      expect(sql('q_twin_1', [], {onMissingBuild: 'live'})).toContain(
        'FROM aTable as base'
      );
    });

    test('an explicit onMissingBuild wins over buildManifest.strict', () => {
      const strictManifest = {entries: {}, strict: true};
      expect(() =>
        sql('q_twin_1', [], {buildManifest: strictManifest})
      ).toThrow(
        expect.objectContaining({code: 'runtime-manifest-strict-miss'})
      );
      expect(
        sql('q_twin_1', [], {
          buildManifest: strictManifest,
          onMissingBuild: 'live',
        })
      ).toContain('FROM aTable as base');
      expect(() =>
        sql('q_twin_1', [], {
          buildManifest: {entries: {}, strict: false},
          onMissingBuild: 'refuse',
        })
      ).toThrow(
        expect.objectContaining({code: 'runtime-manifest-strict-miss'})
      );
    });

    test('normalizes: strict manifest is refuse, the option wins', () => {
      const strictManifest = {entries: {}, strict: true, loadError: 'bad'};
      expect(relationMapOf({buildManifest: strictManifest}).strict).toEqual({
        loadError: 'bad',
        rule: 'strict',
        manifest: true,
      });
      expect(
        relationMapOf({buildManifest: strictManifest, onMissingBuild: 'live'})
          .strict
      ).toBeUndefined();
      expect(relationMapOf({onMissingBuild: 'refuse'}).strict).toEqual({
        loadError: undefined,
        rule: 'onMissingBuild',
        manifest: false,
      });
    });

    test('a source: live entry is never refused by the rule', () => {
      expect(
        sql('q_twin_1', [[sourceBindingKey(id('twin_1')), {kind: 'live'}]], {
          onMissingBuild: 'refuse',
        })
      ).toContain('FROM aTable as base');
    });
  });

  describe('key escaping', () => {
    test('connection and name pairs that would collide stay apart', () => {
      expect(virtualBindingKey('a:b', 'c')).not.toBe(
        virtualBindingKey('a', 'b:c')
      );
      expect(tableBindingKey('a:b', 'c')).not.toBe(tableBindingKey('a', 'b:c'));
      // The escape character is escaped too, so it cannot forge a separator.
      expect(virtualBindingKey('a\\', 'b')).not.toBe(
        virtualBindingKey('a', '\\b')
      );
      expect(virtualBindingKey('a\\:b', 'c')).not.toBe(
        virtualBindingKey('a\\', 'b:c')
      );
    });

    test('each part is escaped, the kind prefix is not', () => {
      expect(virtualBindingKey('a:b', 'c\\d')).toBe('virtual:a\\:b:c\\\\d');
      expect(tableBindingKey('db', 'x.y')).toBe('table:db:x.y');
      expect(sourceBindingKey('s@internal://m')).toBe(
        'source:s@internal\\://m'
      );
    });

    test('a virtualMap entry is normalized under the escaped key', () => {
      const map = relationMapOf({
        virtualMap: new Map([['a:b', new Map([['c', 't1']])]]),
      });
      expect(map.entries.has(virtualBindingKey('a:b', 'c'))).toBe(true);
      expect(map.entries.has(virtualBindingKey('a', 'b:c'))).toBe(false);
    });
  });

  describe('a manifest or virtualMap hit is a table everywhere', () => {
    test('an index query sampling a manifest-served source samples the table (SQL Server)', () => {
      const keyed = buildId('ms_roll');
      const s = sql('q_ms_sample', [], {
        buildManifest: {entries: {[keyed]: {tableName: 'built.ms_roll'}}},
      });
      expect(s).toContain('built.ms_roll TABLESAMPLE (10 PERCENT)');
    });

    test('an index query sampling a virtualMap-served source samples the table (SQL Server)', () => {
      const s = sql('q_ms_v_sample', [], {
        virtualMap: new Map([['_mssql_', new Map([['ms_data', 'dbo.t']])]]),
      });
      expect(s).toContain('dbo.t TABLESAMPLE (10 PERCENT)');
    });
  });
});
