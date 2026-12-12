/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {errorMessage, model} from './test-translator';
import './parse-expects';

/*
 * A nest of more than one stage whose first stage is grouped runs its later
 * stages as a query of its first stage's rows (`runsAsTailQuery`) where the
 * dialect cannot run them in place but `supportsTailQueries` (Snowflake), and
 * is refused where it does neither (Presto).
 */
describe('nest tail queries', () => {
  test('a grouped first stage runs as a tail query', () => {
    expect(model`
      source: p is _snowflake_.table('aTable')
      run: p -> {
        group_by: astr
        nest: n is {
          group_by: ai
          nest: d is { group_by: ad }
          nest: e is { group_by: astr }
        } -> { group_by: d.ad; aggregate: c is count(e.astr) } -> { select: ad }
      }
    `).toTranslate();
  });

  test('a select: stage with a stage after it runs in a tail query, but not first', () => {
    expect(model`
      source: p is _snowflake_.table('aTable')
      run: p -> {
        group_by: astr
        nest: n is { group_by: ai } -> { select: ai; limit: 2 } -> { select: ai }
      }
    `).toTranslate();
    expect(model`
      source: p is _snowflake_.table('aTable')
      run: p -> { group_by: astr; nest: n is { select: ai } -> { select: ai } }
    `).toLog(
      errorMessage(
        /can't run a nested query whose first stage is a 'select:' with another stage after it; make the first stage a 'group_by:'/
      )
    );
    expect(model`
      source: p is _snowflake_.table('aTable')
      run: p -> { group_by: astr; nest: n is { index: astr } -> { select: fieldName } }
    `).toLog(
      errorMessage(
        /can't run a nested query whose first stage is an 'index:' with another stage after it$/
      )
    );
  });

  test('an index: stage after the first is refused in a tail query', () => {
    expect(model`
      source: p is _snowflake_.table('aTable')
      run: p -> { group_by: astr; nest: n is { group_by: ai } -> { index: ai } }
    `).toLog(
      errorMessage(
        /does not support 'index:' as a later stage of a nested query/
      )
    );
  });

  test('calculate: in a nested select: is refused in a tail query', () => {
    expect(model`
      source: p is _snowflake_.table('aTable')
      run: p -> {
        group_by: astr
        nest: n is { group_by: ai } -> { select: ai; calculate: r is row_number() }
      }
    `).toLog(
      errorMessage(
        /does not support 'calculate:' in a 'select:' stage after a nested query's first stage; put the 'calculate:' in a 'group_by:' stage/
      )
    );
  });

  test('a multi-stage nest is refused where the dialect runs no tail queries', () => {
    expect(model`
      source: p is _presto_.table('aTable')
      run: p -> { group_by: astr; nest: n is { group_by: ai } -> { select: ai } }
    `).toLog(
      errorMessage(
        /does not support a multi-stage pipeline \('->'\) in a nested query/
      )
    );
  });

  test('a one-stage nest is not held to tail query rules where none run', () => {
    expect(model`
      source: p is _presto_.table('aTable')
      run: p -> {
        group_by: astr
        nest: n is { select: ai; calculate: r is row_number() }
      }
    `).toTranslate();
  });

  test('a one-stage nested select: with calculate: is not in a tail query', () => {
    expect(model`
      source: p is _snowflake_.table('aTable')
      run: p -> {
        group_by: astr
        nest: n is { select: ai; calculate: r is row_number() }
      }
    `).toTranslate();
  });
});
