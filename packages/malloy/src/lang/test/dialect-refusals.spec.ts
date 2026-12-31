/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {DocumentLocation} from '../../model';
import {QueryModel} from '../../model';
import './parse-expects';
import {
  errorMessage,
  makeModelFunc,
  model,
  warningMessage,
} from './test-translator';

// What a dialect can't run is refused at the expression, with a message that
// says what to write instead. The `${…}` marks where the
// error is expected.
const m = makeModelFunc({
  prefix: `##! experimental.dialect.sqlserver
source: m is _mssql_.table('aTable') extend { measure: n is count() }
`,
});

describe('a regular expression match, where the dialect has none', () => {
  const text = (op: string) =>
    `'sqlserver' does not support matching a regular expression; match a string with % wildcards, as in ${op} '%text%'`;
  const warned = (op: string) => warningMessage(text(op));
  const compile = ({translator}: ReturnType<typeof m>, query = 0) => {
    const {modelDef} = translator.translate();
    return new QueryModel(modelDef!).compileQuery(modelDef!.queryList[query]);
  };
  // The compiler's error, at the pattern
  const refused = (op: string, at: DocumentLocation) =>
    expect.objectContaining({
      message: text(op),
      code: 'compiler-regexp-match-unsupported',
      at: expect.objectContaining({range: at.range}),
    });

  test('~ is a warning, and an error in the query that uses it', () => {
    const q = m`run: m -> { where: astr ~ ${"r'a.*'"}; aggregate: n }`;
    expect(q).toLog(warned('~'));
    expect(() => compile(q)).toThrow(refused('~', q.locations[0]));
  });
  test('!~ keeps its operator in the suggestion', () => {
    const q = m`run: m -> { where: astr !~ ${"r'a.*'"}; aggregate: n }`;
    expect(q).toLog(warned('!~'));
    expect(() => compile(q)).toThrow(refused('!~', q.locations[0]));
  });
  test('with the pattern on the left', () => {
    const q = m`run: m -> { where: ${"r'a.*'"} ~ astr; aggregate: n }`;
    expect(q).toLog(warned('~'));
    expect(() => compile(q)).toThrow(refused('~', q.locations[0]));
  });
  test('each match in one filter has its warning', () => {
    expect(
      m`run: m -> { where: astr ~ ${"r'a'"} or astr !~ ${"r'b'"}; aggregate: n }`
    ).toLog(warned('~'), warned('!~'));
  });
  test('a field with one stops only the queries that use it', () => {
    const q = m`
      source: s is m extend {
        dimension: d is pick 1 when astr ~ ${"r'a'"} else 0
        measure: x is count() { where: d = 1 }
      }
      run: s -> { group_by: astr; aggregate: n }
      run: m -> { aggregate: n }
      run: s -> { group_by: d }
      run: s -> { aggregate: x }`;
    expect(q).toLog(warned('~'));
    expect(() => compile(q, 0)).not.toThrow();
    expect(() => compile(q, 1)).not.toThrow();
    expect(() => compile(q, 2)).toThrow(refused('~', q.locations[0]));
    expect(() => compile(q, 3)).toThrow(refused('~', q.locations[0]));
  });
  test('a join with one stops only the queries that use the join', () => {
    const q = m`
      source: s is m extend { join_one: o is m on o.astr ~ ${"r'a'"} }
      run: s -> { aggregate: n }
      run: s -> { group_by: o.astr }`;
    expect(q).toLog(warned('~'));
    expect(() => compile(q, 0)).not.toThrow();
    expect(() => compile(q, 1)).toThrow(refused('~', q.locations[0]));
  });
  test('the string match the message suggests is accepted', () => {
    const q = m`run: m -> { where: astr ~ '%text%' and astr !~ '%text%'; aggregate: n }`;
    expect(q).toTranslate();
    expect(() => compile(q)).not.toThrow();
  });
  // The value of a parameter or a given has no dialect until it is used, so
  // there is no warning
  describe('in a value', () => {
    const inValue = makeModelFunc({
      prefix: '##! experimental { dialect.sqlserver parameters givens }\n',
    });
    const inParameter = (connection: string, op: string) => inValue`
      source: s(p::boolean is 'x' ${op} ${"r'y'"}) is ${connection}.table('aTable') extend { where: p }
      run: s -> { select: astr }`;
    const inGiven = (connection: string, op: string) => inValue`
      given: g::boolean is 'x' ${op} ${"r'y'"}
      run: ${connection}.table('aTable') -> { where: $g; select: astr }`;

    test.each([
      ['a parameter', '~', inParameter],
      ['a parameter', '!~', inParameter],
      ['a given', '~', inGiven],
      ['a given', '!~', inGiven],
    ])('%s, with %s', (_name, op, query) => {
      const q = query('_mssql_', op);
      expect(q).toTranslate();
      // The marks are the operator, the pattern and the connection
      expect(() => compile(q)).toThrow(refused(op, q.locations[1]));
      expect(() => compile(query('_db_', op))).not.toThrow();
    });
  });
  test('a dialect with regular expressions is not affected', () => {
    expect(
      model`run: _db_.table('aTable') -> { where: astr ~ r'a.*'; select: ai }`
    ).toTranslate();
  });
});

describe('nest:, where the dialect has none', () => {
  test('the message says to run each nest as its own query', () => {
    expect(
      m`run: m -> { group_by: astr; nest: ${'x is { group_by: ai; aggregate: n }'} }`
    ).toLog(
      errorMessage(
        "'sqlserver' does not support nested queries; run each nest as its own query, with the outer 'group_by:' fields added to it"
      )
    );
  });
  test('the query it suggests is accepted', () => {
    expect(m`run: m -> { group_by: astr, ai; aggregate: n }`).toTranslate();
  });
});

describe('a filter which is not a boolean', () => {
  const notBoolean = (what: string) =>
    errorMessage(`Filter expression must have boolean value, ${what}`);
  test('a number field gets a comparison', () => {
    expect(model`run: a -> { where: ${'ai'}; select: astr }`).toLog(
      notBoolean('not number; compare the field to a value, as in ai = 1')
    );
  });
  test('a string field gets a comparison', () => {
    expect(model`run: a -> { where: ${'astr'}; select: ai }`).toLog(
      notBoolean(
        "not string; compare the field to a value, as in astr = 'value'"
      )
    );
  });
  test('a quoted name stays quoted', () => {
    expect(model`
      source: q is a extend { dimension: \`active flag\` is ai }
      run: q -> { where: ${'`active flag`'}; select: astr }
    `).toLog(
      notBoolean(
        'not number; compare the field to a value, as in `active flag` = 1'
      )
    );
  });
  test('any other field gets its type', () => {
    expect(model`run: a -> { where: ${'ad'}; select: ai }`).toLog(
      notBoolean('not date')
    );
  });
  test('a view or a join is called that', () => {
    expect(model`
      source: q is a extend { view: v is { select: ai }; join_one: b on b.astr = astr }
      run: q -> { where: ${'v'}; select: ai }
      run: q -> { where: ${'b'}; select: ai }
    `).toLog(notBoolean('not view'), notBoolean('not join'));
  });
  test('an expression gets its type', () => {
    expect(model`run: a -> { where: ${'ai + 1'}; select: ai }`).toLog(
      notBoolean('not number')
    );
  });
  test('in a filtered aggregate, by the path of a joined field', () => {
    expect(model`
      source: j is a extend { join_one: b on b.astr = astr; measure: n is count() }
      run: j -> { aggregate: x is n { where: ${'b.ai'} } }
    `).toLog(
      notBoolean('not number; compare the field to a value, as in b.ai = 1')
    );
  });
  test('the comparison is accepted', () => {
    expect(
      model`run: a -> { where: ai = 1, astr = 'value'; select: ai }`
    ).toTranslate();
  });
});
