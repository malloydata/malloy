/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {QueryModel} from '../../model';
import {indent} from '../../model/utils';
import {answerSQLSchemaRequests, makeModelFunc} from './test-translator';

const model = makeModelFunc({});

describe('indenting stages keeps newlines inside string literals (#3399)', () => {
  function sqlOf(src: string): string {
    const m0 = model`${src}`;
    answerSQLSchemaRequests(m0.translator);
    const tr = m0.translator.translate();
    expect(tr.problems ?? []).toEqual([]);
    return new QueryModel(tr.modelDef!).compileQuery(tr.modelDef!.queryList[0])
      .sql;
  }

  test('a sql() source literal with a newline is not indented in a later stage', () => {
    const sql = sqlOf(`
source: t is _db_.sql("""SELECT 'a
b' AS astr""")
run: t -> { select: astr } -> { select: astr }
`);
    expect(sql).toContain("SELECT 'a\nb' AS astr");
  });

  test('indent leaves quoted text, quoted identifiers and comments alone', () => {
    expect(indent('a\n\'x\ny\'\n"p\nq"\n-- c\nd\n/* e\nf */\nb')).toBe(
      '  a\n  \'x\ny\'\n  "p\nq"\n  -- c\n  d\n  /* e\nf */\n  b'
    );
  });

  test('indent still indents ordinary lines and not a trailing newline', () => {
    expect(indent('a\nb\n')).toBe('  a\n  b\n');
    expect(indent('')).toBe('');
    expect(indent("'it''s\nx'")).toBe("  'it''s\nx'");
  });
});
