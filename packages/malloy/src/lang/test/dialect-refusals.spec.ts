/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {QueryModel} from '../../model';
import './parse-expects';
import {errorMessage, makeModelFunc, model} from './test-translator';

// What a dialect can't run is refused by the translator, at the expression,
// with a message that says what to write instead. The `${…}` marks where the
// error is expected.
const m = makeModelFunc({
  prefix: `##! experimental.dialect.sqlserver
source: m is _mssql_.table('aTable') extend { measure: n is count() }
`,
});

describe('a regular expression match, where the dialect has none', () => {
  const refused = (op: string) =>
    errorMessage(
      `'sqlserver' does not support matching a regular expression; match a string with % wildcards, as in ${op} '%text%'`
    );
  test('~', () => {
    expect(m`run: m -> { where: astr ~ ${"r'a.*'"}; aggregate: n }`).toLog(
      refused('~')
    );
  });
  test('!~', () => {
    expect(m`run: m -> { where: astr !~ ${"r'a.*'"}; aggregate: n }`).toLog(
      refused('!~')
    );
  });
  test('with the pattern on the left', () => {
    expect(m`run: m -> { where: ${"r'a.*'"} ~ astr; aggregate: n }`).toLog(
      refused('~')
    );
  });
  test('each match in one filter is reported', () => {
    expect(
      m`run: m -> { where: astr ~ ${"r'a'"} or astr ~ ${"r'b'"}; aggregate: n }`
    ).toLog(refused('~'), refused('~'));
  });
  test('in a source, where it is written', () => {
    expect(
      m`source: s is m extend { dimension: d is pick 1 when astr ~ ${"r'a'"} else 0 }`
    ).toLog(refused('~'));
  });
  // The refused match is still a boolean, and an aggregate if its string is
  test('in a join on:, with no second error', () => {
    expect(
      m`source: s is m extend { join_one: o is m on o.astr ~ ${"r'a'"} }`
    ).toLog(refused('~'));
  });
  test('in a measure, with no second error', () => {
    expect(
      m`source: s is m extend { measure: x is pick 1 when max(astr) ~ ${"r'a'"} else 0 }`
    ).toLog(refused('~'));
  });
  test('the string match the message suggests is accepted', () => {
    expect(
      m`run: m -> { where: astr ~ '%text%' and astr !~ '%text%'; aggregate: n }`
    ).toTranslate();
  });
  // The value of a parameter or a given has no dialect until it is used
  describe('in a value, when the SQL is generated', () => {
    const inValue = makeModelFunc({
      prefix: '##! experimental { dialect.sqlserver parameters givens }\n',
    });
    const compile = ({translator}: ReturnType<typeof inValue>) => {
      const {modelDef} = translator.translate();
      return new QueryModel(modelDef!).compileQuery(modelDef!.queryList[0]);
    };
    const inParameter = (connection: string) => inValue`
      source: s(p::boolean is 'x' ~ r'y') is ${connection}.table('aTable') extend { where: p }
      run: s -> { select: astr }`;
    const inGiven = (connection: string) => inValue`
      given: g::boolean is 'x' ~ r'y'
      run: ${connection}.table('aTable') -> { where: $g; select: astr }`;

    test.each([
      ['a parameter', inParameter],
      ['a given', inGiven],
    ])('%s', (_name, query) => {
      const refusedQuery = query('_mssql_');
      expect(refusedQuery).toTranslate();
      expect(() => compile(refusedQuery)).toThrow(
        expect.objectContaining({
          message: refused('~').message,
          code: 'compiler-regexp-match-unsupported',
        })
      );
      expect(() => compile(query('_db_'))).not.toThrow();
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
