/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {MalloyCompileError, QueryModel} from '../../model';
import {makeModelFunc} from './test-translator';

const model = makeModelFunc({compilerFlags: ['experimental.join_types']});

describe('full join on a dialect without FULL JOIN (#3400)', () => {
  function compile(src: string, dialect: string) {
    const tr = model`${src}`.translator.translate();
    expect(tr.problems ?? []).toEqual([]);
    const m = JSON.parse(
      JSON.stringify(tr.modelDef).split('"duckdb"').join(`"${dialect}"`)
    );
    return new QueryModel(m).compileQuery(m.queryList[0]).sql;
  }

  const fullJoin = `
source: b2 is a
run: a extend { join_one: b2 full on b2.ai = ai } -> { select: ai, bai is b2.ai }
`;

  test('is a compiler error with a code and a location, not an internal error', () => {
    let caught: unknown;
    try {
      compile(fullJoin, 'mysql');
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(MalloyCompileError);
    const err = caught as MalloyCompileError;
    expect(err.code).toBe('compiler-full-join-not-supported');
    expect(err.message).toContain('mysql cannot join');
    expect(err.at).toBeDefined();
  });

  test('a full join still compiles on a dialect that supports it', () => {
    expect(compile(fullJoin, 'duckdb')).toContain('FULL');
  });

  test('a right join still compiles on MySQL', () => {
    const sql = compile(
      `
source: b2 is a
run: a extend { join_one: b2 right on b2.ai = ai } -> { select: ai, bai is b2.ai }
`,
      'mysql'
    );
    expect(sql).toContain('RIGHT');
  });
});
