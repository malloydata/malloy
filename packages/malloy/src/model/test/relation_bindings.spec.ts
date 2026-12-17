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
  SQLSourceDef,
} from '../malloy_types';
import {makeQueryModel} from '../query_model';
import {
  getCompiledSQL,
  getSourceSQL,
  type CompileQueryCallback,
} from '../sql_compiled';
import {mkBuildID} from '../source_def_utils';
import {
  relationBindingKeys,
  sourceBindingKey,
  tableBindingKey,
} from '../relation_bindings';

const MODEL = `
  ##! experimental.persistence
  ##! experimental.virtual_source
  ##! experimental.composite_sources
  source: base_a is _db_.table('aTable')
  source: a_ext is base_a extend { dimension: one is 1 }
  source: a_ext2 is a_ext extend { dimension: two is 2 }
  source: alias_a is base_a
  source: alias_ext is a_ext
  source: base_b is _db_.table('aTable') extend { dimension: bee is 'b' }
  source: carriers is _db_.table('malloytest.carriers')
  source: with_join is _db_.table('malloytest.flights') extend {
    join_one: carriers on carrier = carriers.code
  }
  source: with_ext_join is _db_.table('malloytest.flights') extend {
    join_one: c is carriers extend { dimension: z is 1 } on carrier = c.code
  }
  #@ persist
  source: rollup is base_a -> { group_by: astr }
  source: rollup_ext is rollup extend { dimension: k is 1 }
  source: embeds is _db_.sql("""SELECT * FROM %{ rollup_ext }""")
  type: row_fields is { astr :: string }
  source: v is _db_.virtual('v_data')::row_fields
  query: q_a is base_a -> { group_by: astr }
  query: q_ext2 is a_ext2 -> { group_by: astr }
  query: q_b is base_b -> { group_by: astr }
  query: q_alias is alias_a -> { group_by: astr }
  query: q_alias_ext is alias_ext -> { group_by: astr }
  query: q_join is with_join -> { group_by: carriers.nickname }
  query: q_ext_join is with_ext_join -> { group_by: c.nickname }
  query: q_rollup is rollup -> { group_by: astr }
  query: q_rollup_ext is rollup_ext -> { group_by: astr }
  query: q_pipe is q_a -> { group_by: astr }
  query: q_embeds is embeds -> { group_by: one }
  query: q_v is v -> { group_by: astr }
  query: q_plain is base_a -> { group_by: astr }
  source: comp is compose(base_a, a_ext)
  query: q_comp is comp -> { group_by: astr }
`;

type Bindings = [RelationBindingKey, RelationBinding][];

/** Translate, answering every SQL-schema request with a one-column table. */
function translated(t: TestTranslator): ModelDef {
  for (let i = 0; i < 10; i++) {
    const r = t.translate();
    if (!r.compileSQL) break;
    t.update({compileSQL: getSelectOneStruct(r.compileSQL)});
  }
  expect(t).toTranslate();
  return t.translate().modelDef!;
}

const at = (tablePath: string): RelationBinding => ({
  kind: 'table',
  tablePath,
});

describe('relationBindings', () => {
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

  function sql(
    queryName: string,
    bindings: Bindings,
    opts: PrepareResultOptions = {}
  ): string {
    const query = translator.getQuery(queryName);
    if (query === undefined) throw new Error(`no query ${queryName}`);
    return makeQueryModel(modelDef).compileQuery(
      query,
      {...opts, relationBindings: new Map(bindings)},
      true
    ).sql;
  }

  describe('keys', () => {
    test('are own source, then every ancestor, then the table', () => {
      expect(relationBindingKeys(source('a_ext2'))).toEqual([
        sourceBindingKey(id('a_ext2')),
        sourceBindingKey(id('a_ext')),
        sourceBindingKey(id('base_a')),
        tableBindingKey('_db_', 'aTable'),
      ]);
    });

    test('reach through an unmodified rename', () => {
      expect(relationBindingKeys(source('alias_ext'))).toEqual([
        sourceBindingKey(id('alias_ext')),
        sourceBindingKey(id('a_ext')),
        sourceBindingKey(id('base_a')),
        tableBindingKey('_db_', 'aTable'),
      ]);
    });
  });

  describe('table', () => {
    test('no entry reads the relation as declared', () => {
      expect(sql('q_a', [])).toContain('FROM aTable as base');
    });

    test('a source: entry replaces the table', () => {
      const s = sql('q_a', [[sourceBindingKey(id('base_a')), at('lake.a')]]);
      expect(s).toContain('FROM lake.a as base');
      expect(s).not.toContain('aTable');
    });

    test('a source: entry reaches an extension of an extension', () => {
      expect(
        sql('q_ext2', [[sourceBindingKey(id('base_a')), at('lake.a')]])
      ).toContain('FROM lake.a as base');
    });

    test('the nearest source wins over an ancestor', () => {
      expect(
        sql('q_ext2', [
          [sourceBindingKey(id('base_a')), at('lake.a')],
          [sourceBindingKey(id('a_ext')), at('lake.ext')],
        ])
      ).toContain('FROM lake.ext as base');
    });

    test.each(['q_alias', 'q_alias_ext'])(
      'a source: entry reaches the rename in %s',
      q => {
        expect(
          sql(q, [[sourceBindingKey(id('base_a')), at('lake.a')]])
        ).toContain('FROM lake.a as base');
      }
    );

    test('a table: entry reaches every source that reads the table', () => {
      const bindings: Bindings = [
        [tableBindingKey('_db_', 'aTable'), at('lake.a')],
      ];
      for (const q of ['q_a', 'q_b', 'q_ext2', 'q_alias']) {
        expect(sql(q, bindings)).toContain('FROM lake.a as base');
      }
    });

    test('a source: entry beats a table: entry, so shared tables stay apart', () => {
      const bindings: Bindings = [
        [tableBindingKey('_db_', 'aTable'), at('lake.shared')],
        [sourceBindingKey(id('base_a')), at('lake.for_a')],
        [sourceBindingKey(id('base_b')), at('lake.for_b')],
      ];
      expect(sql('q_a', bindings)).toContain('FROM lake.for_a as base');
      expect(sql('q_b', bindings)).toContain('FROM lake.for_b as base');
    });

    test('a join to a named source is bound by its source: key', () => {
      const s = sql('q_join', [
        [sourceBindingKey(id('carriers')), at('lake.carriers')],
      ]);
      expect(s).toContain('LEFT JOIN lake.carriers AS carriers_0');
      expect(s).toContain('FROM malloytest.flights as base');
    });

    test('an extended join is bound by its base source: key', () => {
      expect(
        sql('q_ext_join', [
          [sourceBindingKey(id('carriers')), at('lake.carriers')],
        ])
      ).toContain('LEFT JOIN lake.carriers AS c_0');
    });

    test('a join is bound by its table: key', () => {
      expect(
        sql('q_join', [
          [tableBindingKey('_db_', 'malloytest.carriers'), at('lake.carriers')],
        ])
      ).toContain('LEFT JOIN lake.carriers AS carriers_0');
    });

    test('a query over a query reads its bound head', () => {
      expect(
        sql('q_pipe', [[sourceBindingKey(id('base_a')), at('lake.a')]])
      ).toContain('FROM lake.a as base');
    });

    test('a composite is answered by its inputs, not its own key', () => {
      // A composite is not a relation: its own key binds nothing...
      expect(
        sql('q_comp', [[sourceBindingKey(id('comp')), at('lake.comp')]])
      ).not.toContain('lake.comp');
      // ...and binding the input it resolves to does.
      expect(
        sql('q_comp', [[sourceBindingKey(id('base_a')), at('lake.a')]])
      ).toContain('FROM lake.a as base');
    });

    test('a non-canonical table path is refused', () => {
      expect(() =>
        sql('q_a', [[sourceBindingKey(id('base_a')), at('lake.a copy')]])
      ).toThrow(
        expect.objectContaining({code: 'runtime-relation-binding-invalid'})
      );
    });

    test('a virtual source is bound without a virtualMap', () => {
      expect(
        sql('q_v', [[sourceBindingKey(id('v')), at('lake.v_data')]])
      ).toContain('FROM lake.v_data as base');
    });

    test('an entry takes precedence over the virtualMap', () => {
      const virtualMap = new Map([['_db_', new Map([['v_data', 'from_map']])]]);
      expect(sql('q_v', [], {virtualMap})).toContain('FROM from_map as base');
      expect(
        sql('q_v', [[sourceBindingKey(id('v')), at('lake.v_data')]], {
          virtualMap,
        })
      ).toContain('FROM lake.v_data as base');
    });
  });

  describe('imports', () => {
    test('every ancestor reaches an imported extension', () => {
      const t = new TestTranslator(`
        import {a_ext2} from 'child'
        query: q is a_ext2 -> { group_by: astr }
      `);
      t.update({
        urls: {
          'internal://test/langtests/child': `
            source: base_a is _db_.table('aTable')
            source: a_ext is base_a extend { dimension: one is 1 }
            source: a_ext2 is a_ext extend { dimension: two is 2 }
          `,
        },
      });
      const md = translated(t);
      const child = 'internal://test/langtests/child';
      const run = (name: string) =>
        makeQueryModel(md).compileQuery(
          t.getQuery('q')!,
          {
            relationBindings: new Map([
              [sourceBindingKey(`${name}@${child}`), at('lake.a')],
            ]),
          },
          true
        ).sql;
      expect(run('a_ext')).toContain('FROM lake.a as base');
      expect(run('base_a')).toContain('FROM lake.a as base');
    });
  });

  describe('embeds', () => {
    test('an embedded extension is bound by its base, as a FROM is', () => {
      const bindings: Bindings = [
        [sourceBindingKey(id('rollup')), at('lake.rollup')],
      ];
      expect(sql('q_rollup_ext', bindings)).toContain(
        'FROM lake.rollup as base'
      );
      expect(sql('q_embeds', bindings)).toContain(
        'SELECT * FROM (SELECT * FROM lake.rollup)'
      );
    });

    test('a persisted source embedded with %{ } is bound by its key', () => {
      const persisted = source('rollup');
      const embeds: SQLSourceDef = {
        type: 'sql_select',
        name: 'embeds',
        connection: '_db_',
        dialect: 'duckdb',
        fields: [],
        selectStr: '',
        selectSegments: [{sql: 'SELECT * FROM '}, persisted as SQLSourceDef],
      };
      const opts: PrepareResultOptions = {
        relationBindings: new Map([
          [sourceBindingKey(id('rollup')), at('lake.rollup')],
        ]),
      };
      expect(getCompiledSQL(embeds, {}, compileQuery)).not.toContain(
        'lake.rollup'
      );
      expect(getCompiledSQL(embeds, opts, compileQuery)).toBe(
        'SELECT * FROM (SELECT * FROM lake.rollup)'
      );
    });
  });

  describe('live and refused', () => {
    function manifestFor(): PrepareResultOptions {
      const persisted = source('rollup');
      if (persisted.type !== 'query_source') throw new Error('not a query');
      const buildId = mkBuildID(
        'digest',
        getSourceSQL(persisted, compileQuery, {})
      );
      return {
        connectionDigests: {_db_: 'digest'},
        buildManifest: {entries: {[buildId]: {tableName: 'built.rollup'}}},
      };
    }

    test('with no entry, the build manifest supplies a persisted source', () => {
      expect(sql('q_rollup', [], manifestFor())).toContain(
        'FROM built.rollup as base'
      );
    });

    test('live computes a persisted source and skips the manifest', () => {
      const s = sql(
        'q_rollup',
        [[sourceBindingKey(id('rollup')), {kind: 'live'}]],
        manifestFor()
      );
      expect(s).not.toContain('built.rollup');
      expect(s).toContain('FROM aTable as base');
    });

    test('a table entry wins over the manifest', () => {
      expect(
        sql(
          'q_rollup',
          [[sourceBindingKey(id('rollup')), at('lake.rollup_v2')]],
          manifestFor()
        )
      ).toContain('FROM lake.rollup_v2 as base');
    });

    test('a strict manifest is not consulted for a bound source', () => {
      const strict = {
        ...manifestFor(),
        buildManifest: {entries: {}, strict: true},
      };
      expect(() => sql('q_rollup', [], strict)).toThrow(/strict manifest mode/);
      expect(
        sql(
          'q_rollup',
          [[sourceBindingKey(id('rollup')), {kind: 'live'}]],
          strict
        )
      ).toContain('FROM aTable as base');
    });

    test('bindings do not enter a BuildID', () => {
      const bindings: Bindings = [
        [tableBindingKey('_db_', 'aTable'), at('lake.a')],
      ];
      // Positive control: without a manifest entry the binding reaches the
      // relation the persisted source reads.
      expect(sql('q_rollup', bindings)).toContain('FROM lake.a as base');
      // With one, keyed by the unbound SQL, the entry is still found.
      expect(sql('q_rollup', bindings, manifestFor())).toContain(
        'FROM built.rollup as base'
      );
    });

    test('refusing a dependency leaves a dependent manifest hit alone', () => {
      // rollup is a query over base_a, not derived from it: the refusal
      // reaches base_a's SQL only where that SQL is generated.
      const refuseBase: Bindings = [
        [sourceBindingKey(id('base_a')), {kind: 'refused', message: 'no'}],
      ];
      expect(() => sql('q_rollup', refuseBase)).toThrow(
        expect.objectContaining({code: 'runtime-relation-refused'})
      );
      expect(sql('q_rollup', refuseBase, manifestFor())).toContain(
        'FROM built.rollup as base'
      );
    });

    test('live on a source stops an ancestor binding', () => {
      const ancestorOnly: Bindings = [
        [sourceBindingKey(id('base_a')), at('lake.a')],
      ];
      // Positive control: the ancestor binding alone reaches a_ext2.
      expect(sql('q_ext2', ancestorOnly)).toContain('FROM lake.a as base');
      expect(
        sql('q_ext2', [
          [sourceBindingKey(id('a_ext')), {kind: 'live'}],
          ...ancestorOnly,
        ])
      ).toContain('FROM aTable as base');
    });

    test('live on a virtual source is an error', () => {
      expect(() =>
        sql('q_v', [[sourceBindingKey(id('v')), {kind: 'live'}]])
      ).toThrow(
        expect.objectContaining({code: 'runtime-relation-binding-invalid'})
      );
    });

    test('refused throws the host message', () => {
      expect(() =>
        sql('q_join', [
          [
            tableBindingKey('_db_', 'malloytest.carriers'),
            {kind: 'refused', message: 'carriers is not available'},
          ],
        ])
      ).toThrow(
        expect.objectContaining({
          code: 'runtime-relation-refused',
          message: 'carriers is not available',
        })
      );
    });
  });

  describe('malformed entries are refused, never read as live', () => {
    test.each([
      ['an unknown kind', {kind: 'bogus'}],
      ['no kind', {tablePath: 'lake.a'}],
      ['a table with no tablePath', {kind: 'table'}],
      ['a table with a non-string tablePath', {kind: 'table', tablePath: 7}],
      ['a refusal with no message', {kind: 'refused'}],
      ['a refusal with an empty message', {kind: 'refused', message: ''}],
      [
        'a table with a snapshot',
        {kind: 'table', tablePath: 'lake.a', snapshot: {version: 1}},
      ],
      ['null', null],
      ['a string', 'lake.a'],
      ['live with a tablePath', {kind: 'live', tablePath: 'lake.a'}],
      [
        'refused with a tablePath',
        {kind: 'refused', message: 'no', tablePath: 'x'},
      ],
      [
        'a table with a message',
        {kind: 'table', tablePath: 'lake.a', message: 'x'},
      ],
      ['a kind from the prototype', {kind: 'constructor'}],
    ])('%s', (_why, binding) => {
      expect(() =>
        sql('q_a', [
          [
            sourceBindingKey(id('base_a')),
            binding as unknown as RelationBinding,
          ],
        ])
      ).toThrow(
        expect.objectContaining({code: 'runtime-relation-binding-invalid'})
      );
    });
  });
});
