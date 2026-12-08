/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {
  TestTranslator,
  aTableDef,
  answerSQLSchemaRequests,
  markSource,
  model,
  errorMessage,
  warningMessage,
  error,
} from './test-translator';
import './parse-expects';
import type {Query, QueryFieldDef, QuerySegment} from '../../model';
import {
  activeName,
  expressionIsCalculation,
  isJoined,
  isQuerySegment,
  isAtomic,
} from '../../model';

function getFirstQuerySegment(q: Query | undefined): QuerySegment | undefined {
  const qSeg = q?.pipeline[0];
  if (qSeg && isQuerySegment(qSeg)) {
    return qSeg;
  }
}

function getFirstSegmentFields(q: Query | undefined): QueryFieldDef[] {
  const qSeg = getFirstQuerySegment(q);
  return qSeg?.queryFields ?? [];
}

function getIndexFieldPaths(q: Query | undefined): string[] {
  const seg = q?.pipeline[0];
  return seg?.type === 'index'
    ? seg.indexFields.map(f => f.path.join('.'))
    : [];
}

function getFirstSegmentFieldNames(q: Query | undefined): string[] {
  const qf = getFirstSegmentFields(q);
  return qf.map(f =>
    f.type === 'fieldref' && f.path.length === 1
      ? f.path[0]
      : `expected simple ref, got ${JSON.stringify(f)}`
  );
}

describe('query:', () => {
  describe('basic query syntax', () => {
    test('run:anonymous query', () =>
      expect('run: a -> { group_by: astr }').toTranslate());
    test('named query:', () =>
      expect('query: aq is a -> { group_by: astr }').toTranslate());
    test('run query ref', () =>
      expect(`
        query: foo is a -> { group_by: astr }
        run: foo
    `).toTranslate());
    test('query from query', () => {
      expect(
        `
        query: q1 is ab->{ group_by: astr limit: 10 }
        query: q2 is q1
      `
      ).toTranslate();
    });
    test('query with refinements from query', () => {
      expect(
        `
        query: q1 is ab->{ group_by: astr limit: 10 }
        query: q2 is q1 + { aggregate: acount }
      `
      ).toTranslate();
    });
    test('chained query operations', () => {
      expect(`
      run: ab
        -> { group_by: astr; aggregate: acount }
        -> { top: 5; where: astr ~ 'a%' group_by: astr }
    `).toTranslate();
    });
    test('query output refined into another query', () => {
      expect(
        'run: ab -> {group_by: astr} extend { dimension: bigstr is upper(astr) } -> { group_by: bigstr }'
      ).toTranslate();
    });
    test('query with shortcut filtered turtle', () => {
      expect(`
        query: allA is ab -> aturtle + {where: astr ~ 'a%' }`).toTranslate();
    });
    test('query with filtered turtle', () => {
      expect(
        "query: allA is ab -> aturtle + { where: astr ~ 'a%' }"
      ).toTranslate();
    });
    test('nest: in group_by:', () => {
      expect(`
      run: ab -> {
        group_by: astr;
        nest: nested_count is {
          aggregate: acount
        }
      }
    `).toTranslate();
    });
    test('reduce pipe project', () => {
      expect(`
      run: a -> { aggregate: f is count() } -> { select: f2 is f + 1 }
    `).toTranslate();
    });
    test('refine and extend query', () => {
      expect(`
      query: a_by_str is a -> { group_by: astr }
      run: a_by_str + { aggregate: str_count is count() }
    `).toTranslate();
    });
    test('query refinement preserves original', () => {
      const x = new TestTranslator(`
      query: q is a -> { aggregate: acount is count() }
      query: nq is q + { group_by: astr }
    `);
      expect(x).toTranslate();
      const q = getFirstSegmentFields(x.getQuery('q'));
      expect(q).toBeDefined();
      if (q) {
        expect(q.length).toBe(1);
      }
    });
    test('query composition preserves original', () => {
      const x = new TestTranslator(`
      query: q is ab -> { aggregate: acount }
      query: nq is q -> { select: * }
    `);
      expect(x).toTranslate();
      const q = x.getQuery('q');
      expect(q).toBeDefined();
      if (q) {
        expect(q.pipeline.length).toBe(1);
      }
    });
    test('all ungroup with args', () => {
      expect(`
      run: a -> {
        group_by: astr
        nest: by_int is {
          group_by: ai
          aggregate: bi_count is all(count(), ai)
        }
      }
    `).toTranslate();
    });
    test('all ungroup checks args', () => {
      expect(`
        run: a -> {
        group_by: astr
        nest: by_int is {
          group_by: ai
          aggregate: bi_count is all(count(), afloat)
        }
      }`).toLog(errorMessage("all() 'afloat' is missing from query output"));
    });
    test('exclude ungroup with args', () => {
      expect(`
      run: a -> {
        group_by: aa is 'a'
        nest: by_b is {
          group_by: bb is 'b'
          nest: by_c is {
            group_by: cc is 'c'
            aggregate: bb_count is exclude(count(), aa, cc)
          }
        }
      }
    `).toTranslate();
    });
    test('exclude ungroup checks args', () => {
      expect(`
      run: a -> {
        group_by: aa is 'a'
        nest: by_b is {
          group_by: bb is 'b'
          nest: by_c is {
            group_by: cc is 'c'
            aggregate: bb_count is exclude(count(), aaa, cc)
          }
        }
      }
    `).toLog(errorMessage("exclude() 'aaa' is missing from query output"));
    });
    test('exclude problem revealed by production models', () => {
      expect(`
      source: carriers is _db_.table('malloytest.carriers') extend {
        primary_key: code
      }
      source: flights is _db_.table('malloytest.flights') extend {
        primary_key: id2
        join_one: carriers with carrier

        view: carrier_overview is {
          group_by: carrier_name is carriers.nickname
          nest: top_destinations is {
            group_by: destination
            aggregate:
              flights_to_dest is exclude(count(), carrier_name)*100
          }
        }
      }
    `).toTranslate();
    });
    test('exclude output checking survives refinement', () => {
      // This was https://github.com/malloydata/malloy/issues/1474
      const nestExclude = model`
        source: flights is a extend {
          dimension: carrier is astr, destination is astr
          measure: flight_count is count()
          view: by_dest is {
            group_by: destination
            aggregate: flight_count
          }
        }
        run: flights -> {
          group_by: carrier
          nest: broken is by_dest + {
            top: 5
            aggregate: flights_to_dest_all_carriers is exclude(flight_count, carrier)
          }
        }`;
      expect(nestExclude).toTranslate();
    });
  });
  describe('query operation typechecking', () => {
    describe('field declarations', () => {
      test('cannot use aggregate in group_by', () => {
        expect('run: a -> { group_by: s is count()}').toLog(
          errorMessage(
            'Cannot use an aggregate field in a group_by operation, did you mean to use an aggregate operation instead?'
          )
        );
      });
      test('cannot use ungrouped_aggregate in group_by', () => {
        expect('run: a -> { group_by: s is all(count())}').toLog(
          errorMessage(
            'Cannot use an aggregate field in a group_by operation, did you mean to use an aggregate operation instead?'
          )
        );
      });
      test('cannot use analytic in group_by', () => {
        expect('run: a -> { group_by: s is row_number()}').toLog(
          errorMessage(
            'Cannot use an analytic field in a group_by operation, did you mean to use a calculate operation instead?'
          )
        );
      });
      test('cannot use aggregate in dimension', () => {
        expect('source: a1 is a extend { dimension: s is count()}').toLog(
          errorMessage(
            'Cannot use an aggregate field in a dimension declaration, did you mean to use a measure declaration instead?'
          )
        );
      });
      test('cannot use ungrouped_aggregate in dimension', () => {
        expect('source: a1 is a extend { dimension: s is all(count())}').toLog(
          errorMessage(
            'Cannot use an aggregate field in a dimension declaration, did you mean to use a measure declaration instead?'
          )
        );
      });
      test('cannot use analytic in dimension', () => {
        expect('source: a1 is a extend { dimension: s is row_number()}').toLog(
          errorMessage(
            'Cannot use an analytic field in a dimension declaration'
          )
        );
      });
      test('cannot use scalar in measure', () => {
        expect('source: a1 is a extend { measure: s is 1}').toLog(
          errorMessage(
            'Cannot use a scalar field in a measure declaration, did you mean to use a dimension declaration instead?'
          )
        );
      });
      test('cannot use analytic in measure', () => {
        expect('source: a1 is a extend { measure: s is lag(count())}').toLog(
          errorMessage('Cannot use an analytic field in a measure declaration')
        );
      });
      test('cannot use scalar in aggregate', () => {
        expect('run: a -> { aggregate: s is 1}').toLog(
          errorMessage(
            'Cannot use a scalar field in an aggregate operation, did you mean to use a group_by or select operation instead?'
          )
        );
      });
      test('cannot use analytic in aggregate', () => {
        expect('run: a -> { aggregate: s is lag(count())}').toLog(
          errorMessage(
            'Cannot use an analytic field in an aggregate operation, did you mean to use a calculate operation instead?'
          )
        );
      });
      test('cannot use scalar in calculate', () => {
        expect('run: a -> { group_by: a is 1; calculate: s is 1 }').toLog(
          errorMessage(
            'Cannot use a scalar field in a calculate operation, did you mean to use a group_by or select operation instead?'
          )
        );
      });
      test('cannot use aggregate in calculate', () => {
        expect('run: a -> { group_by: a is 1; calculate: s is count() }').toLog(
          errorMessage(
            'Cannot use an aggregate field in a calculate operation, did you mean to use an aggregate operation instead?'
          )
        );
      });
      test('cannot use aggregate in project', () => {
        expect('run: a -> { select: s is count() }').toLog(
          errorMessage(
            'Cannot use an aggregate field in a select operation, did you mean to use an aggregate operation instead?'
          )
        );
      });
      test('cannot use analytic in project', () => {
        expect('run: a -> { select: s is row_number() }').toLog(
          errorMessage(
            'Cannot use an analytic field in a select operation, did you mean to use a calculate operation instead?'
          )
        );
      });
      test('cannot use aggregate in index', () => {
        expect(
          'run: a extend { measure: acount is count() } -> { index: acount }'
        ).toLog(
          errorMessage('Cannot use an aggregate field in an index operation')
        );
      });
      test('can use aggregate in except', () => {
        expect(`
          source: b1 is a extend { measure: acount is count() }
          source: c1 is b1 extend { except: acount }
        `).toTranslate();
      });
    });
    describe('field references', () => {
      test('cannot use aggregate in group_by', () => {
        expect(
          'run: a -> { extend: {measure: acount is count()} group_by: acount }'
        ).toLog(
          errorMessage(
            'Cannot use an aggregate field in a group_by operation, did you mean to use an aggregate operation instead?'
          )
        );
      });
      test('cannot use query in group_by', () => {
        expect(
          'run: a extend { view: q is { group_by: x is 1 } } -> { group_by: q }'
        ).toLog(
          errorMessage(
            'Cannot use a view field in a group_by operation, did you mean to use a nest operation instead?'
          )
        );
      });
      test('cannot use scalar in aggregate', () => {
        expect(
          'run: a -> { extend: {dimension: aconst is 1} aggregate: aconst }'
        ).toLog(
          errorMessage(
            'Cannot use a scalar field in an aggregate operation, did you mean to use a group_by or select operation instead?'
          )
        );
      });
      test('cannot use scalar in calculate', () => {
        expect(
          'run: a -> { extend: {dimension: aconst is 1} group_by: x is 1; calculate: aconst }'
        ).toLog(
          errorMessage(
            'Cannot use a scalar field in a calculate operation, did you mean to use a group_by or select operation instead?'
          )
        );
      });
      test('cannot use aggregate in calculate', () => {
        expect(
          'run: a -> { extend: {measure: acount is count()} group_by: x is 1; calculate: acount }'
        ).toLog(
          errorMessage(
            'Cannot use an aggregate field in a calculate operation, did you mean to use an aggregate operation instead?'
          )
        );
      });
      test('cannot use query in project', () => {
        expect(
          'run: a extend { view: q is { group_by: x is 1 } } -> { select: q }'
        ).toLog(
          errorMessage(
            'Cannot use a view field in a select operation, did you mean to use a nest operation instead?'
          )
        );
      });
      test('cannot use query in index', () => {
        expect(
          'run: a extend { view: q is { group_by: x is 1 } } -> { index: q }'
        ).toLog(errorMessage('Cannot use a view field in an index operation'));
      });
      test('cannot use query in calculate', () => {
        expect(
          'run: a extend { view: q is { group_by: x is 1 } } -> { group_by: x is 1; calculate: q }'
        ).toLog(
          errorMessage(
            'Cannot use a view field in a calculate operation, did you mean to use a nest operation instead?'
          )
        );
      });
      test('cannot use query in aggregate', () => {
        expect(
          'run: a extend { view: q is { group_by: x is 1 } } -> { aggregate: q }'
        ).toLog(
          errorMessage(
            'Cannot use a view field in an aggregate operation, did you mean to use a nest operation instead?'
          )
        );
      });
      test('cannot use aggregate in calculate, preserved over refinement', () => {
        expect(`query: a1 is a -> {
          aggregate: c is count()
        }
        run: a1 + {
          calculate: b is c
        }`).toLog(
          errorMessage(
            'Cannot use an aggregate field in a calculate operation, did you mean to use an aggregate operation instead?'
          )
        );
      });
      test('cannot use scalar in calculate, preserved over refinement', () => {
        expect(`query: a1 is a -> {
          group_by: c is 1
        }
        run: a1 + {
          calculate: b is c
        }`).toLog(
          errorMessage(
            'Cannot use a scalar field in a calculate operation, did you mean to use a group_by or select operation instead?'
          )
        );
      });
      test('cannot use analytic in group_by, preserved over refinement', () => {
        expect(`query: a1 is a -> {
          group_by: c is 1
          calculate: c2 is lag(c)
        }
        run: a1 + {
          group_by: b is c2
        }`).toLog(
          // c2 is not defined because group_by doesn't know to look in the output space
          errorMessage("'c2' is not defined")
        );
      });
      test('cannot use analytic in order_by, preserved over refinement', () => {
        expect(`query: a1 is a -> {
          group_by: c is 1
          calculate: c2 is lag(c)
        }
        run: a1 + {
          order_by: c2
        }`).toLog(errorMessage('Illegal order by of analytic field c2'));
      });
      test('cannot ungroup an ungrouped', () => {
        expect(`query: a1 is a -> {
          group_by: c is 1
          aggregate: c2 is all(all(sum(ai)))
        }`).toLog(
          errorMessage('all() expression must not already be ungrouped')
        );
      });
      test('cannot aggregate an ungrouped', () => {
        expect(`query: a1 is a -> {
          group_by: c is 1
          aggregate: c2 is sum(all(sum(ai)))
        }`).toLog(errorMessage('Aggregate expression cannot be aggregate'));
      });
      test('cannot aggregate an aggregate', () => {
        expect(`query: a1 is a -> {
          group_by: c is 1
          aggregate: c2 is sum(sum(ai))
        }`).toLog(errorMessage('Aggregate expression cannot be aggregate'));
      });
      test('can use field def in group_by, preserved over refinement', () => {
        expect(`query: a1 is a -> {
          group_by: c is 1
        }
        run: a1 + {
          order_by: c
        }`).toTranslate();
      });
      test('can use field ref in group_by, preserved over refinement', () => {
        expect(`query: a1 is a -> {
          group_by: c is astr
        }
        run: a1 + {
          order_by: c
        }`).toTranslate();
      });
      test('can order by a date grouped by timeframe', () => {
        expect(`
          run: a -> {
            group_by: ats.day
            order_by: ats
          }
        `).toTranslate();
      });
      test('use a calculate on a self-named group_by', () => {
        expect(`
        run: a -> {
          group_by: ai is round(ai)
          calculate: lats is lag(ai)
        }
      `).toTranslate();
      });
      // A nest's view is built against the query's input, even when a
      // `having:` reaches the nest through the output space first.
      test('a having: which names a nest does not rebuild the nest', () => {
        expect(`
          run: a -> {
            group_by: ai
            nest: types is { group_by: astr; aggregate: c is count() }
            having: types.c > 3
          }
        `).toLog(errorMessage("'types' is not defined"));
      });
      test('use a having on a self-named aggregate', () => {
        expect(`
        run: a -> {
          group_by: astr
          aggregate: ai is round(ai.sum())
          having: ai > 0
        }
      `).toTranslate();
      });
    });
  });
  describe('function typechecking', () => {
    test('use function correctly', () => {
      expect(`run: a -> {
        group_by: s is concat('a', 'b')
      }`).toTranslate();
    });
    test('function incorrect case', () => {
      expect(`run: a -> {
        group_by: s is CONCAT('a', 'b')
      }`).toLog(
        warningMessage(
          "Case insensitivity for function names is deprecated, use 'concat' instead"
        )
      );
    });
    test('function no matching overload', () => {
      expect(`run: a -> {
        group_by: s is floor('a', 'b')
      }`).toLog(
        errorMessage('No matching overload for function floor(string, string)')
      );
    });
    test('unknown function', () => {
      expect(`run: a -> {
        group_by: s is asdfasdf()
      }`).toLog(
        errorMessage(
          "Unknown function 'asdfasdf'. Use 'asdfasdf!(...)' to call a SQL function directly."
        )
      );
    });
    test('can select different overload', () => {
      expect('run: a -> { group_by: s is concat() }').toTranslate();
    });
    test('can pass different expression types', () => {
      expect(`run: a -> {
        group_by: f1 is sqrt(1)
        aggregate: f2 is sqrt(count())
        aggregate: f3 is sqrt(all(count()))
        calculate: f4 is sqrt(lag(f1))
        calculate: f5 is sqrt(lag(count()))
      }`).toTranslate();
    });
    test('function return type correct', () => {
      expect(`run: a -> {
        group_by: s is floor(1.2) + 1
      }`).toTranslate();
    });
    test('function return type incorrect', () => {
      expect(`run: a -> {
          group_by: s is floor(1.2) + 'a'
      }`).toLog(
        errorMessage("The '+' operator requires a number, not a 'string'")
      );
    });
    test('can use output value in calculate', () => {
      expect(`run: a -> {
        group_by: x is 1
        calculate: s is lag(x)
      }`).toTranslate();
    });
    test('cannot use output value in group_by', () => {
      expect(`run: a -> {
        group_by: x is 1
        group_by: y is x
      }`).toLog(errorMessage("'x' is not defined"));
    });
    test('lag can check that other args are constant', () => {
      expect(`run: a -> {
        group_by: x is 1
        calculate: s is lag(x, 1, x)
      }`).toLog(
        // TODO improve this error message
        errorMessage(
          "Parameter 3 ('default') of lag must be literal or constant, but received output"
        )
      );
    });
    test('lag can check that other args are literal', () => {
      expect(`run: a -> {
        group_by: x is 1
        calculate: s is lag(x, 1 + 1)
      }`).toLog(
        // TODO improve this error message
        errorMessage(
          "Parameter 2 ('offset') of lag must be literal, but received constant"
        )
      );
    });
    test('lag can check that other args are nonnull', () => {
      expect(`run: a -> {
        group_by: x is 1
        calculate: s is lag(x, null)
      }`).toLog(
        errorMessage("Parameter 2 ('offset') of lag must not be a literal null")
      );
    });
    test('lag can use constant values for other args', () => {
      expect(`run: a -> {
        group_by: x is 1
        calculate: s is lag(x, 2)
      }`).toTranslate();
    });
    test('cannot name top level objects same as functions', () => {
      expect(markSource`query: ${'concat is a -> { group_by: x is 1 }'}`).toLog(
        // TODO improve this error message
        errorMessage("'concat' is already defined, cannot redefine")
      );
    });
    test('`now` is considered constant`', () => {
      expect(`run: a -> {
        group_by: n is now
        calculate: l is lag(n, 1, now)
      }`).toTranslate();
    });
    // TODO it might be nice to reference a field which is a constant, and be able to
    // use that as a constant param. Same with a literal.
    test('cannot use a field which is a constant in a constant param', () => {
      expect(
        `run: a -> {
          group_by: ai, pi is pi()
          calculate: l is lag(ai, 1, pi)
        }`
      ).toLog(
        errorMessage(
          "Parameter 3 ('default') of lag must be literal or constant, but received output"
        )
      );
    });
    test('cannot use struct in function arg', () => {
      expect(
        `run: ab -> {
          group_by: b.astr
          calculate: foo is lag(b)
        }`
      ).toLog(errorMessage('No matching overload for function lag(table)'));
    });
    // TODO this doesn't work today, we're not rigorous enough with integer
    // subtypes. But we should probably make this typecheck properly.
    test.skip('cannot use float in round precision', () => {
      expect(`run: a -> {
        group_by: x is round(1.5, 1.6)
      }`).toLog(
        // TODO improve this error message
        errorMessage(
          "Parameter 2 ('precision') for round must be integer, received float"
        )
      );
    });
    test('cannot use stddev with no arguments', () => {
      expect(`run: a -> {
        aggregate: x is stddev()
      }`).toLog(errorMessage('No matching overload for function stddev()'));
    });
    test('can use stddev with postfix syntax', () => {
      expect(`run: a -> {
        extend: { dimension: y is 1 }
        aggregate: x is y.stddev()
      }`).toTranslate();
    });
    test('can use stddev with postfix syntax on join', () => {
      expect(`run: a -> {
        extend: { join_one: b with astr }
        aggregate: x is b.ai.stddev()
      }`).toTranslate();
    });
    test('can use calculate with a measure', () => {
      expect(`run: a extend { measure: c is count() } -> {
        group_by: y is 1
        calculate: x is lag(c)
      }`).toTranslate();
    });
    test('cannot use calculate with input fields', () => {
      expect(`run: a -> {
        group_by: y is 1
        calculate: x is lag(ai)
      }`).toLog(
        // TODO improve this error message:
        // Parameter 1 ('value') of 'lag' must be a constant, an aggregate, or an expression using
        // only fields that appear in the query output. Received an expression which uses a field
        // that is not in the query output.
        errorMessage(
          "Parameter 1 ('value') of lag must be literal, constant or output, but received input"
        )
      );
    });
    test('can use calculate with aggregate field which is not in query', () => {
      expect(`run: a extend { measure: acount is count() } -> {
        group_by: astr
        calculate: pc is lag(acount)
      }`).toTranslate();
    });
    test('cannot use agregate as argument to agg function', () => {
      expect(`run: a -> {
        aggregate: x is stddev(count())
      }`).toLog(
        errorMessage(
          "Parameter 1 ('value') of stddev must be scalar, but received aggregate"
        )
      );
    });
    test('cannot use calculate with no other fields', () => {
      expect(`run: a -> {
        calculate: x is row_number()
      }`).toLog(error('ambiguous-view-type', {}));
    });
    // TODO someday make it so we can order by an analytic function
    test('today: cannot order by analytic function', () => {
      expect(`run: a -> {
        group_by: astr
        calculate: row_num is row_number()
        order_by: row_num desc
      }`).toLog(errorMessage('Illegal order by of analytic field row_num'));
    });
    test('cannot use analytic in calculate -- and preserved over refinement', () => {
      expect(`query: a1 is a -> {
        group_by: astr
        calculate: p is lag(astr)
      }
      run: a1 + {
        calculate: p1 is lag(p)
      }`).toLog(
        errorMessage(
          "Parameter 1 ('value') of lag must be scalar or aggregate, but received scalar_analytic"
        )
      );
    });
    test('cannot use aggregate analytic in project', () => {
      expect(`run: a -> {
        select: astr
        calculate: p is lag(count())
      }`).toLog(errorMessage('Cannot add aggregate analyics to select'));
    });
    test('reference field in join', () => {
      expect(`run: a -> {
        extend: { join_one: b with astr }
        group_by: b.ai
      }`).toTranslate();
    });
    test('reference field in double nested join inside nest', () => {
      expect(`
        source: a_2 is a extend { join_one: b is b extend {
          join_one: c is b on 1 = c.ai
        } with astr }

        run: a_2 -> {
          nest: x is {
            group_by: ai is b.c.ai
          }
        }
      `).toTranslate();
    });
    test.skip('reference join as field', () => {
      expect(`run: a -> {
        extend: { join_one: b with astr }
        group_by: b
      }`).toLog(errorMessage('foo'));
    });
    test('can reference select: inline join.* field in calculate', () => {
      expect(`run: a -> {
        extend: { join_one: b with astr }
        select: b.*
        calculate: s is lag(ai)
      }`).toTranslate();
    });
    test('can reference select: join.* field in calculate', () => {
      expect(`run: a extend { join_one: b with astr } -> {
        select: b.*
        calculate: s is lag(ai)
      }`).toTranslate();
    });
    test('can reference implied output entries in calculate', () => {
      expect(`source: aaa is a extend { dimension: big_i is ai+10 }
      run: a extend { join_one: aaa on astr=aaa.astr } -> {
        group_by: aaa.big_i
        aggregate: s is aaa.big_i.sum()
        calculate: a is lag(big_i)
      }`).toTranslate();
    });
    describe('dialect functions', () => {
      test('can use function enabled in this dialect (standardsql)', () => {
        expect(`run: bq_a -> {
          group_by: d is date_from_unix_date(1000)
        }`).toTranslate();
      });
      test('cannot use function enabled in a different dialect (duckdb)', () => {
        expect(`run: bq_a -> {
          group_by: ts is to_timestamp(1000)
        }`).toLog(errorMessage(/Unknown function/));
      });
    });
  });

  describe('qops', () => {
    test('group by single', () => {
      expect('run: a->{ group_by: astr }').toTranslate();
    });
    test("group_by x is x'", () => {
      expect('run: a->{ group_by: ai is ai/2 }').toTranslate();
    });
    test('group by multiple', () => {
      expect('run: a->{ group_by: astr,ai }').toTranslate();
    });
    test('aggregate single', () => {
      expect('run: a->{ aggregate: num is count() }').toTranslate();
    });
    test('calculate in reduce', () => {
      expect(
        'run: a->{ group_by: astr, ai calculate: num is lag(ai) }'
      ).toTranslate();
    });
    test('calculate in project', () => {
      expect(
        'run: a->{ select: astr, ai calculate: num is lag(ai) }'
      ).toTranslate();
    });
    test('nest illegal in a select segment', () => {
      // A nest needs a grouping grain, so it may appear only in a grouping
      // segment; in a select it forces a grouping/select collision.
      expect(
        markSource`run: a->{ select: astr; ${'nest: b is { group_by: ai }'} }`
      ).toLog(errorMessage('Use of nest: is not allowed in a select query'));
    });
    test('group_by illegal in a select segment', () => {
      expect(markSource`run: a->{ select: astr; ${'group_by: ai'} }`).toLog(
        errorMessage('Use of group_by: is not allowed in a select query')
      );
    });
    test('aggregate illegal in a select segment', () => {
      expect(
        markSource`run: a->{ select: astr; ${'aggregate: c is count()'} }`
      ).toLog(
        errorMessage('Use of aggregate: is not allowed in a select query')
      );
    });
    test('index illegal in a select segment', () => {
      expect(markSource`run: a->{ select: astr; ${'index: *'} }`).toLog(
        errorMessage('Use of index: is not allowed in a select query')
      );
    });
    test('sample illegal in a select segment', () => {
      expect(markSource`run: a->{ select: astr; ${'sample: true'} }`).toLog(
        errorMessage('Use of sample: is not allowed in a select query')
      );
    });
    test('select illegal in a grouping segment', () => {
      expect(markSource`run: a->{ group_by: astr; ${'select: ai'} }`).toLog(
        errorMessage('Use of select: is not allowed in a grouping query')
      );
    });
    test('index illegal in a grouping segment', () => {
      expect(markSource`run: a->{ group_by: astr; ${'index: *'} }`).toLog(
        errorMessage('Use of index: is not allowed in a grouping query')
      );
    });
    test('select illegal in an index segment', () => {
      expect(markSource`run: a->{ index: *; ${'select: astr'} }`).toLog(
        errorMessage('Use of select: is not allowed in an index query')
      );
    });
    test('aggregate reference', () => {
      const doc = model`run: a->{ aggregate: ai.sum() }`;
      expect(doc).toTranslate();
      const q = getFirstSegmentFields(doc.translator.getQuery(0));
      expect(q).toBeDefined();
      expect(q[0]).toMatchObject({
        name: 'ai',
        type: 'number',
        expressionType: 'aggregate',
      });
    });
    test('timeunit reference', () => {
      const doc = model`run: a->{ group_by: ats.day }`;
      expect(doc).toTranslate();
      const q = getFirstSegmentFields(doc.translator.getQuery(0));
      expect(q).toBeDefined();
      expect(q[0]).toMatchObject({name: 'ats', type: 'timestamp'});
    });
    test('aggregate multiple', () => {
      expect(`
        run: a->{
          aggregate: num is count(), total is sum(ai)
        }
      `).toTranslate();
    });
    test('project ref', () => {
      expect('run:ab->{ select: b.astr }').toTranslate();
    });
    const afields = aTableDef.fields
      .filter(f => isAtomic(f))
      .map(f => f.name)
      .sort();
    test('expands star correctly', () => {
      const selstar = model`run: ab->{select: *}`;
      expect(selstar).toTranslate();
      const fields = getFirstSegmentFieldNames(selstar.translator.getQuery(0));
      expect(fields).toEqual(afields);
    });
    test('expands join dot star correctly', () => {
      const selstar = model`run: ab->{select: b.*}`;
      expect(selstar).toTranslate();
      const query = selstar.translator.getQuery(0);
      expect(query).toBeDefined();
      const fields = getFirstSegmentFields(selstar.translator.getQuery(0)).map(
        f => (f.type === 'fieldref' ? f.path : `wrong field type ${f.type}`)
      );
      expect(fields).toEqual(afields.map(f => ['b', f]));
    });
    test('expands star with exclusions', () => {
      const selstar = model`run: ab->{select: * { except: ai, except: aun, aweird }}`;
      const filterdFields = afields.filter(
        f => f !== 'ai' && f !== 'aun' && f !== 'aweird'
      );
      expect(selstar).toTranslate();
      const fields = getFirstSegmentFieldNames(selstar.translator.getQuery(0));
      expect(fields).toEqual(filterdFields);
    });
    test('array in query is passed into fields', () => {
      const selArray = model`run: a -> { select: ais }`;
      expect(selArray).toTranslate();
      const fields = getFirstSegmentFieldNames(selArray.translator.getQuery(0));
      expect(fields).toEqual(['ais']);
    });
    test('star error checking', () => {
      expect(markSource`run: a->{select: ${'zzz'}.*}`).toLog(
        errorMessage("'zzz' is not defined")
      );
      expect(markSource`run: ab->{select: b.${'zzz'}.*}`).toLog(
        errorMessage("'zzz' is not defined")
      );
      expect(markSource`run: a->{select: ${'ai'}.*}`).toLog(
        errorMessage(
          "'ai' does not contain fields and cannot be expanded with '*'"
        )
      );
      expect(markSource`run: a->{select:ai,${'*'}}`).toLog(
        errorMessage(
          "Cannot expand 'ai' in '*' because a field with that name already exists"
        )
      );
      expect(markSource`run: ab->{select:ai,${'b.*'}}`).toLog(
        errorMessage(
          "Cannot expand 'ai' in 'b.*' because a field with that name already exists"
        )
      );
      const m = `
        source: nab is a extend {
          accept: ai
          join_one: b is a extend {accept: ai} on ai=b.ai
        }
        run: nab->{select: b.*,*}
      `;
      expect(m).toLog(
        errorMessage(
          "Cannot expand 'ai' in '*' because a field with that name already exists (conflicts with b.ai)"
        )
      );
    });
    describe('star expansion and access modifiers', () => {
      const visibleFields = (...hidden: string[]) =>
        afields.filter(f => !hidden.includes(f));

      test('star does not expand a private field', () => {
        const m = model`
          ##! experimental.access_modifiers
          source: c is a include { *; private: ai }
          run: c -> { select: * }
        `;
        expect(m).toTranslate();
        const fields = getFirstSegmentFieldNames(m.translator.getQuery(0));
        expect(fields).toEqual(visibleFields('ai'));
      });
      test('star does not expand an internal field', () => {
        const m = model`
          ##! experimental.access_modifiers
          source: c is a include { *; internal: ai }
          run: c -> { select: * }
        `;
        expect(m).toTranslate();
        const fields = getFirstSegmentFieldNames(m.translator.getQuery(0));
        expect(fields).toEqual(visibleFields('ai'));
      });
      test('a name in the statement declaring the modifiers still reaches a private field', () => {
        expect(`
          ##! experimental.access_modifiers
          source: c is a include { *; private: ai } extend {
            dimension: doubled is ai + ai
          }
          run: c -> { group_by: doubled }
        `).toTranslate();
      });
      test('star in the scope declaring the modifiers sees everything', () => {
        const m = model`
          ##! experimental.access_modifiers
          source: c is a include { *; private: ai } extend {
            view: everything is { select: * }
          }
          run: c -> everything
        `;
        expect(m).toTranslate();
        const fields = getFirstSegmentFieldNames(m.translator.getQuery(0));
        expect(fields).toEqual(afields);
      });
      test('star in a later extension is public only', () => {
        const m = model`
          ##! experimental.access_modifiers
          source: c is a include {
            *
            private: ai
            internal: af
          }
          source: d is c extend {
            view: v is { select: * }
          }
          run: d -> v
        `;
        expect(m).toTranslate();
        const fields = getFirstSegmentFieldNames(m.translator.getQuery(0));
        expect(fields).toEqual(visibleFields('ai', 'af'));
      });
      test('join dot star does not expand the joined private field', () => {
        const m = model`
          ##! experimental.access_modifiers
          source: c is a include { *; private: ai }
          source: d is a extend { join_one: c on true }
          run: d -> { select: c.* }
        `;
        expect(m).toTranslate();
        const fields = getFirstSegmentFields(m.translator.getQuery(0)).map(f =>
          f.type === 'fieldref' ? f.path : `wrong field type ${f.type}`
        );
        expect(fields).toEqual(visibleFields('ai').map(f => ['c', f]));
      });
      test('a star cannot walk a join it is legal to name', () => {
        expect(markSource`
          ##! experimental.access_modifiers
          source: c is a
          source: d is a extend { join_one: c on true } include { internal: c }
          source: e is d extend {
            dimension: byName is c.ai
            view: v is { select: ${'c'}.* }
          }
        `).toLog(errorMessage("'c' is internal"));
      });
      test('star through an inaccessible join is an error', () => {
        expect(markSource`
          ##! experimental.access_modifiers
          source: c is a
          source: d is a extend {
            join_one: c on true
          } include {
            internal: c
          }
          run: d -> { select: ${'c'}.* }
        `).toLog(errorMessage("'c' is internal"));
      });
      test('index star does not index a private field', () => {
        const m = model`
          ##! experimental.access_modifiers
          source: c is a include { *; private: ai }
          run: c -> { index: * }
          run: a -> { index: * }
        `;
        expect(m).toTranslate();
        const withPrivate = getIndexFieldPaths(m.translator.getQuery(0));
        const everything = getIndexFieldPaths(m.translator.getQuery(1));
        expect(withPrivate).toEqual(everything.filter(f => f !== 'ai'));
        expect(everything).toContain('ai');
      });
      test('index star through an inaccessible join is an error', () => {
        expect(markSource`
          ##! experimental.access_modifiers
          source: c is a
          source: d is a extend {
            join_one: c on true
          } include {
            internal: c
          }
          run: d -> { index: ${'c'}.* }
        `).toLog(errorMessage("'c' is internal"));
      });
      test('a star which names nothing is an error', () => {
        expect(
          `run: a -> { select: * { except: ${afields.join(', ')} } }`
        ).toLog(error('wildcard-matched-no-fields'));
      });
      test('a star which names nothing because nothing is public is an error', () => {
        expect(`
          ##! experimental.access_modifiers
          source: c is a include { private: * }
          run: c -> { select: * }
        `).toLog(error('wildcard-matched-no-fields'));
      });
      test('an index star which names nothing is an error', () => {
        expect(`
          ##! experimental.access_modifiers
          source: c is a include { private: * }
          run: c -> { index: * }
        `).toLog(error('wildcard-matched-no-fields'));
      });
      test('a star which matches nothing is an error even beside a named field', () => {
        expect(
          `run: a -> { select: ai, * { except: ${afields.join(', ')} } }`
        ).toLog(error('wildcard-matched-no-fields'));
      });
    });
    test('a star can expand a dimension which turned out to be a join', () => {
      const m = model`
        source: x is a extend { dimension: copy is ais }
        run: x -> { select: copy.* }
      `;
      expect(m).toTranslate();
    });
    test('regress check extend: and star', () => {
      const m = model`run: ab->{ extend: {dimension: x is 1} select: * }`;
      expect(m).toTranslate();
      const fields = getFirstSegmentFieldNames(m.translator.getQuery(0));
      expect(fields).toEqual(afields.concat('x'));
    });
    test('project def', () => {
      expect('run: ab->{ select: one is 1 }').toTranslate();
    });
    test('project multiple', () => {
      expect('run: a->{ select: one is 1, astr }').toTranslate();
    });
    test('index single', () => {});
    test('regress check extend: and star', () => {
      const m = model`run: ab->{ extend: {dimension: x is 1} select: * }`;
      expect(m).toTranslate();
      const fields = getFirstSegmentFieldNames(m.translator.getQuery(0));
      expect(fields).toEqual(afields.concat('x'));
    });
    test('project def', () => {
      expect('run:ab->{ select: one is 1 }').toTranslate();
    });
    test('project multiple', () => {
      expect(`
        run: a->{
          select: one is 1, astr
        }
      `).toTranslate();
    });
    test('index single', () => {
      expect('run:a->{index: astr}').toTranslate();
    });
    test('index path', () => {
      expect('run:ab->{index: b.astr}').toTranslate();
    });
    test('index unique on path', () => {
      expect('run:ab->{index: astr, b.astr}').toTranslate();
    });
    test('index join.*', () => {
      expect('run:ab->{index: b.*}').toTranslate();
    });
    test('index multiple', () => {
      const model = new TestTranslator('run:a->{index: af, astr}');
      expect(model).toTranslate();
      const q = model.getQuery(0);
      expect(q).toBeDefined();
      if (q) {
        const index = q.pipeline[0];
        expect(index.type).toBe('index');
        if (index.type === 'index') {
          expect(index.indexFields).toMatchObject([
            {type: 'fieldref', path: ['af']},
            {type: 'fieldref', path: ['astr']},
          ]);
        }
      }
    });
    test('index by', () => {
      expect('run:a->{index: * by ai}').toTranslate();
    });
    test('index sampled', () => {
      expect('run:a->{index: *; sample: true}').toTranslate();
    });
    test('index unsampled', () => {
      expect('run:a->{index: *; sample: false}').toTranslate();
    });
    test('index sample-percent', () => {
      const model = new TestTranslator('run:a->{index: *; sample: 42%}');
      expect(model).toTranslate();
      const q = model.getQuery(0);
      expect(q).toBeDefined();
      if (q) {
        const index = q.pipeline[0];
        expect(index.type).toBe('index');
        if (index.type === 'index') {
          expect(index.sample).toEqual({percent: 42});
        }
      }
    });
    test('index sample-rows', () => {
      expect('run:a->{index: *; sample: 100000}').toTranslate();
    });
    test('top N', () => {
      expect('run: a->{ top: 5; group_by: astr }').toTranslate();
    });
    test('limit N', () => {
      expect('run: a->{ limit: 5; group_by: astr }').toTranslate();
    });
    describe('order by variations', () => {
      test('order by', () => {
        expect('run: a->{ order_by: astr; group_by: astr }').toTranslate();
      });
      test('order by preserved over refinement', () => {
        expect(`
          query: a1 is a -> { group_by: astr }
          run: a1 + { order_by: astr }
        `).toTranslate();
      });
      test('order by must be in the output space', () =>
        expect('run: a -> { order_by: af; group_by: astr }').toLog(
          errorMessage('Unknown field af in output space')
        ));
      test('order by rejects a dotted path with a helpful error', () =>
        expect('run: a -> { group_by: astr; order_by: aninline.column }').toLog(
          errorMessage(
            "order_by takes the name of a field in the query output, not a path ('aninline.column'). To order by 'column', make it an output field and order by its name: column."
          )
        ));
      test('order by dotted path suggests quoting a reserved segment', () =>
        expect('run: a -> { group_by: astr; order_by: aninline.year }').toLog(
          errorMessage(
            "order_by takes the name of a field in the query output, not a path ('aninline.year'). To order by 'year', make it an output field and order by its name, quoting it because 'year' is a reserved word: `year`."
          )
        ));
      test('order by a bare reserved word suggests quoting', () =>
        expect('run: a -> { group_by: astr; order_by: year }').toLog(
          errorMessage(
            "'year' is a reserved word, so to order by it you must quote it: `year`"
          )
        ));
      test('order by asc', () => {
        expect('run: a->{ order_by: astr asc; group_by: astr }').toTranslate();
      });
      test('order by desc', () => {
        expect('run: a->{ order_by: astr desc; group_by: astr }').toTranslate();
      });
      test('order by N', () => {
        expect('run: a->{ order_by: 1 asc; group_by: astr }').toTranslate();
      });
      test('first aggregate used for default ordering', () => {
        const m = model`run: a->{
          group_by: astr
          aggregate: t is ai.sum()
        }`;
        expect(m).toTranslate();
        const runStmt = m.translator.getQuery(0)!;
        expect(runStmt).toBeDefined();
        const reduce = runStmt.pipeline[0];
        expect(reduce.type).toEqual('reduce');
        if (reduce.type === 'reduce') {
          expect(reduce.defaultOrderBy).toBeTruthy();
          expect(reduce.orderBy).toEqual([{field: 't', dir: 'desc'}]);
        }
      });
      test('first temporal used for default ordering', () => {
        const m = model`run: a->{
          group_by: astr, ats
        }`;
        expect(m).toTranslate();
        const runStmt = m.translator.getQuery(0)!;
        expect(runStmt).toBeDefined();
        const reduce = runStmt.pipeline[0];
        expect(reduce.type).toEqual('reduce');
        if (reduce.type === 'reduce') {
          expect(reduce.defaultOrderBy).toBeTruthy();
          expect(reduce.orderBy).toEqual([{field: 'ats', dir: 'desc'}]);
        }
      });
      test('first used for ordering when appropriate', () => {
        const m = model`run: a->{
          group_by: astr, big is upper(astr)
        }`;
        expect(m).toTranslate();
        const runStmt = m.translator.getQuery(0)!;
        expect(runStmt).toBeDefined();
        const reduce = runStmt.pipeline[0];
        expect(reduce.type).toEqual('reduce');
        if (reduce.type === 'reduce') {
          expect(reduce.defaultOrderBy).toBeTruthy();
          expect(reduce.orderBy).toEqual([{field: 'astr', dir: 'asc'}]);
        }
      });
      // `x + y` is computed one of two ways, chosen by how y is written.
      // Inline y (`x + { ... }`) runs through a query builder: y's statements
      // run as if written inside x, and on a conflicting limit or order_by,
      // y wins. Named y (`x + w`) merges two finished segments in refine():
      // a conflicting limit or order_by is an error, so combining named
      // views does not depend on their order. A named view must have fields,
      // so a bare limit or order_by can only be written inline.
      //
      // A segment's orderBy is either written by the author or computed by
      // the translator, marked defaultOrderBy. Both paths must carry a
      // written ordering through, and recompute a computed one for the merged
      // fields.
      test.skip('named refinement recomputes the default ordering', () => {
        const m = model`
          source: aa is a extend {
            view: g is { group_by: astr }
            view: c is { aggregate: c is count() }
          }
          run: aa -> g + c`;
        expect(m).toTranslate();
        const seg = m.translator.getQuery(0)!.pipeline[0];
        expect(seg).toMatchObject({
          orderBy: [{field: 'c', dir: 'desc'}],
          defaultOrderBy: true,
        });
      });
      describe('refinement keeps a written ordering', () => {
        const src = `
          source: aa is a extend {
            view: by_t2 is {
              group_by: astr
              aggregate: t1 is ai.sum(), t2 is af.sum()
              order_by: t2 desc
            }
            view: sel is { select: astr, ai; order_by: ai desc }
            view: unordered is { group_by: astr; aggregate: t1 is ai.sum() }
            view: t2_asc is { aggregate: t2 is af.sum(); order_by: t2 asc }
            view: combo is unordered + t2_asc
          }
        `;
        function firstSegment(query: string) {
          const m = model`${src} ${query}`;
          expect(m).toTranslate();
          return m.translator.getQuery(0)!.pipeline[0];
        }
        const t2Desc = [{field: 't2', dir: 'desc'}];
        const t2Asc = [{field: 't2', dir: 'asc'}];

        test('inline limit', () => {
          const seg = firstSegment('run: aa -> by_t2 + { limit: 5 }');
          expect(seg).toMatchObject({orderBy: t2Desc, limit: 5});
          expect(seg).not.toHaveProperty('defaultOrderBy');
        });
        // select: never computes a default, so losing the ordering here
        // means no ORDER BY at all.
        test('inline limit on a select view', () => {
          const seg = firstSegment('run: aa -> sel + { limit: 5 }');
          expect(seg).toMatchObject({
            orderBy: [{field: 'ai', dir: 'desc'}],
            limit: 5,
          });
        });
        test('named view ordering replacing a default is explicit', () => {
          const seg = firstSegment('run: aa -> combo');
          expect(seg).toMatchObject({orderBy: t2Asc});
          expect(seg).not.toHaveProperty('defaultOrderBy');
        });
        // If combo's written ordering were still marked as computed, this
        // refinement would replace it with a recomputed default.
        test('inline refinement of a named-view refinement', () => {
          const seg = firstSegment('run: aa -> combo + { where: astr = "x" }');
          expect(seg).toMatchObject({orderBy: t2Asc});
          expect(seg).not.toHaveProperty('defaultOrderBy');
        });
      });
    });
    test('order by multiple', () => {
      expect(`
        run: a->{
          order_by: 1 asc, af desc
          group_by: astr, af
        }
      `).toTranslate();
    });
    test('agg cannot be used in where', () => {
      expect(
        'run:ab->{ aggregate: acount; group_by: astr; where: acount > 10 }'
      ).toLog(
        errorMessage(
          'Aggregate expressions are not allowed in `where:`; use `having:`'
        )
      );
    });
    test('analytic cannot be used in where', () => {
      expect(
        'run:ab->{ calculate: prevc is lag(count()); group_by: astr; where: prevc > 10 }'
      ).toLog(errorMessage("'prevc' is not defined"));
    });
    test('analytic cannot be used in having', () => {
      expect(
        'run:ab->{ calculate: prevc is lag(count()); group_by: astr; having: prevc > 10 }'
      ).toLog(
        errorMessage('Analytic expressions are not allowed in `having:`')
      );
    });
    test('where single', () => {
      expect('run:a->{ group_by: astr; where: af > 10 }').toTranslate();
    });
    test('having single', () => {
      expect(
        'run:ab->{ aggregate: acount; group_by: astr; having: acount > 10 }'
      ).toTranslate();
    });
    test('compound having still works', () => {
      expect(
        'run:ab->{ group_by: astr; aggregate: acount; having: acount > 10 and acount < 100 }'
      ).toTranslate();
    });
    describe('names in having:', () => {
      function havingList(src: string) {
        const doc = model`${src}`;
        expect(doc).toTranslate();
        return doc.translator.getQuery(0)?.pipeline[0].filterList ?? [];
      }
      test('a source dimension is refused', () => {
        expect(
          'run: a -> { group_by: astr; aggregate: c is count(); having: ai > 3 }'
        ).toLog(
          errorMessage(
            "'ai' is not in the output. Use `where:` to filter source rows"
          )
        );
      });
      test('a joined dimension is refused', () => {
        expect('run: ab -> { group_by: astr; having: b.ai > 3 }').toLog(
          errorMessage(
            "'b.ai' is not in the output. Use `where:` to filter source rows"
          )
        );
      });
      test('a dimension grouped under another name names it', () => {
        expect("run: a -> { group_by: s is astr; having: astr = 'x' }").toLog(
          errorMessage("'astr' is not in the output. Use 's'")
        );
      });
      test('a source measure is an aggregate', () => {
        expect(
          'run: ab -> { group_by: astr; having: acount > 3 }'
        ).toTranslate();
      });
      test('a timeframe the query groups by', () => {
        expect(
          'run: a -> { group_by: ats.month; having: ats.month = @2003-01 }'
        ).toTranslate();
      });
      test('all() and exclude() keep their ungroupings', () => {
        const [cond] = havingList(
          'run: a -> { group_by: astr, ai; having: count() / exclude(count(), ai) > 0.5 }'
        );
        expect(cond.ungroupings?.length).toBe(1);
      });
      test('an output field inside all() is refused', () => {
        expect(
          'run: a -> { group_by: astr; aggregate: c is count(); having: c / all(c) > 0.1 }'
        ).toLog(
          errorMessage(
            "'c' is an output field; inside an aggregate, repeat the expression that defines it"
          )
        );
      });
      test('a function aggregate reads the source', () => {
        expect(
          "run: a -> { group_by: ai; having: stddev(af) > 1 and string_agg(astr, ',') = 'x' }"
        ).toTranslate();
      });
      test("an aggregate's order_by: reads the source", () => {
        expect(`
          ##! experimental.aggregate_order_by
          run: a -> { group_by: ai; having: string_agg(astr) { order_by: astr } = 'x' }
        `).toTranslate();
      });
      test("in a refinement, reads the view's output", () => {
        expect(`
          source: s is a extend { view: v is { group_by: s is astr; aggregate: c is count() } }
          run: s -> v + { having: s = 'x' and c > 1 }
        `).toTranslate();
      });
      test('a parameter is a constant', () => {
        expect(`
          ##! experimental.parameters
          source: p(threshold::number) is a extend {
            view: v is { group_by: astr; aggregate: c is count(); having: c > threshold }
          }
          run: p(threshold is 3) -> v
        `).toTranslate();
      });
      test('and, or and not take all() and aggregates', () => {
        const [cond] = havingList(
          'run: a -> { group_by: astr; aggregate: c is count(); having: c > 1 and not (count() / all(count()) > 0.5 or c < 0) }'
        );
        expect(cond.expressionType).toBe('ungrouped_aggregate');
      });
      test('and with all() in aggregate:, and not of an aggregate', () => {
        expect(
          'run: a -> { group_by: astr; aggregate: big is count() / all(count()) > 0.5 and count() > 3, small is not (count() > 3) }'
        ).toTranslate();
      });
      test('a path into an output record is refused', () => {
        expect(
          'run: a -> { group_by: aninline; aggregate: c is count(); having: aninline.column > 1 }'
        ).toLog(
          errorMessage(
            "'aninline.column' is inside the output field 'aninline'; group by it under its own name and use that, as in `group_by: column is aninline.column`"
          )
        );
      });
      test('a where: on an output field is refused', () => {
        expect(
          "run: a -> { group_by: ai; aggregate: c is count(); having: c { where: astr = 'x' } > 1 }"
        ).toLog(
          errorMessage(
            "'c' is an output field, which a `where:` can't filter; repeat the expression that defines it"
          )
        );
      });
      test('an output field as the source of an aggregate is refused', () => {
        expect(
          'run: a -> { group_by: astr; aggregate: c is count(); having: c.sum() > 1 }'
        ).toLog(
          errorMessage(
            "'c' is an output field; inside an aggregate, repeat the expression that defines it"
          )
        );
      });
      test('sql_ interpolation reads an output field', () => {
        expect(`
          ##! experimental.sql_functions
          run: a -> { group_by: s is astr; having: sql_boolean("\${s} = 'x'") }
        `).toTranslate();
      });
      test("a measure's required group_by: is checked inside all() and exclude()", () => {
        expect(`
          ##! experimental.grouped_by
          source: s is a extend { measure: m is count() { grouped_by: astr } }
          run: s -> { group_by: ai; having: m / all(m) > 0.5 }
        `).toLog(errorMessage(/astr/));
        expect(`
          ##! experimental.grouped_by
          source: s is a extend { measure: m is count() { grouped_by: astr } }
          run: s -> { group_by: astr, ai; having: m / exclude(m, ai) > 0.5 }
        `).toTranslate();
      });
      test("an aggregate's where: reads the source", () => {
        // The output `astr` is a number; the source `astr` is a string
        expect(
          "run: a -> { group_by: astr is ai; having: count() { where: astr = 'x' } > 0 }"
        ).toTranslate();
      });
    });
    describe('having: needs a group_by:', () => {
      const noGroupBy =
        "This query has no `group_by:`, so it can't have a `having:`. Add a `group_by:`, or move the `having:` into the nest it should filter";
      test('at the top level', () => {
        expect('run: a -> { aggregate: c is count(); having: c > 1 }').toLog(
          errorMessage(noGroupBy)
        );
      });
      test('in a nest', () => {
        expect(`
          run: a -> {
            group_by: astr
            nest: n is { aggregate: c is count(); having: c > 1 }
          }
        `).toLog(errorMessage(noGroupBy));
      });
      test('beside a nest that groups', () => {
        expect(`
          run: a -> {
            aggregate: c is count()
            having: c > 1
            nest: n is { group_by: astr }
          }
        `).toLog(errorMessage(noGroupBy));
      });
      test('in a refinement that adds the group_by:, works', () => {
        expect(
          'run: a -> { aggregate: c is count(); having: c > 1 } + { group_by: astr }'
        ).toTranslate();
      });
      test('in a refinement that adds no group_by:', () => {
        expect(
          'run: a -> { having: count() > 1 } + { aggregate: c is count() }'
        ).toLog(errorMessage(noGroupBy));
      });
      test('in a named view, which must be a whole query', () => {
        expect(`
          source: s is a extend { view: v is { aggregate: c is count(); having: c > 1 } }
        `).toLog(errorMessage(noGroupBy));
      });
      test('in a refinement of a view that groups, works', () => {
        expect(`
          source: s is a extend { view: v is { group_by: astr; aggregate: c is count() } }
          run: s -> v + { having: c > 1 }
        `).toTranslate();
      });
    });
    test('having: in a select query is refused', () => {
      expect('run: a -> { select: astr; having: count() > 1 }').toLog(
        errorMessage('`having:` is not allowed in a select query; use `where:`')
      );
    });
    test('having: in an index query is refused', () => {
      expect('run: a -> { index: astr; having: count() > 1 }').toLog(
        errorMessage('`having:` is not allowed in an index query; use `where:`')
      );
    });
    test('an aggregate in calculate: reads the source too', () => {
      expect(`
        run: a -> {
          group_by: s is astr
          calculate: p is lag(count() { where: s = 'x' })
        }
      `).toLog(
        errorMessage(
          "'s' is an output field; inside an aggregate, repeat the expression that defines it"
        )
      );
    });
    describe('calculate: with having:', () => {
      const moveIt = (cause: string) =>
        `\`calculate:\` can't be used with ${cause}. Move the \`calculate:\` to the next stage: \`-> { calculate: ... }\``;
      test('in a result with a nest, is refused', () => {
        expect(`
          run: a -> {
            group_by: astr
            aggregate: c is count()
            calculate: r is rank()
            having: c > 1
            nest: n is { group_by: ai }
          }
        `).toLog(
          errorMessage(
            moveIt('a `having:` beside a nest that groups or aggregates')
          )
        );
      });
      test('reading all(), is refused', () => {
        expect(`
          run: a -> {
            group_by: astr
            calculate: r is rank()
            having: count() / all(count()) > 0.1
          }
        `).toLog(
          errorMessage(moveIt('a `having:` that reads `all()` or `exclude()`'))
        );
      });
      test('beside a select: nest, works', () => {
        expect(`
          run: a -> {
            group_by: astr
            aggregate: c is count()
            calculate: r is rank()
            having: c > 1
            nest: n is { select: ai }
          }
        `).toTranslate();
      });
      test('with a plain having:, works', () => {
        expect(`
          run: a -> {
            group_by: astr
            aggregate: c is count()
            calculate: r is rank()
            having: c > 1
          }
        `).toTranslate();
      });
    });
    test('compound aggregate still works', () => {
      expect(
        'run:ab->{ aggregate: thing is acount > 10 and acount < 100 }'
      ).toTranslate();
    });
    test('where multiple', () => {
      expect(
        "run:a->{ group_by: astr; where: af > 10,astr~'a%' }"
      ).toTranslate();
    });
    test('filters preserve source formatting in code:', () => {
      const model = new TestTranslator(
        "source: notb is a extend { where: astr  !=  'b' }"
      );
      expect(model).toTranslate();
      const notb = model.getSourceDef('notb');
      expect(notb).toBeDefined();
      if (notb) {
        const f = notb.filterList;
        expect(f).toBeDefined();
        if (f) {
          expect(f[0].code).toBe("astr  !=  'b'");
        }
      }
    });
    test('field expressions preserve source formatting in code:', () => {
      const model = new TestTranslator(
        'source: notb is a extend { dimension: d is 1 +   2 }'
      );
      expect(model).toTranslate();
      const notb = model.getSourceDef('notb');
      expect(notb).toBeDefined();
      if (notb) {
        const d = notb.fields.find(f => activeName(f) === 'd');
        expect(d).toBeDefined();
        expect(d?.type).toBe('number');
        if (d?.type === 'number') {
          expect(d.code).toBe('1 +   2');
        }
      }
    });
    test('nest single', () => {
      expect(`
        run: a->{
          group_by: ai
          nest: nestbystr is { group_by: astr; aggregate: N is count() }
        }
      `).toTranslate();
    });
    test('nest multiple', () =>
      expect(`
        run: a->{
          group_by: ai
          nest:
            nestbystr is { group_by: astr; aggregate: N is count() },
            renest is { group_by: astr; aggregate: N is count() }
        }
      `).toTranslate());
    test('nest ref', () =>
      expect('run: ab->{group_by: ai; nest: aturtle}').toTranslate());
    describe('extend block', () => {
      test('works with dimension', () => {
        expect(
          'run: a -> { extend: { dimension: x is 1 }; group_by: x }'
        ).toTranslate();
      });
      test('works with measure', () => {
        expect(
          'run: a -> { extend: { measure: x is count() }; aggregate: x }'
        ).toTranslate();
      });
      test('works with join_one', () => {
        expect(
          'run: a -> { extend: { join_one: bb is b on bb.astr = astr }; group_by: bb.astr }'
        ).toTranslate();
      });
      test('works with join_many', () => {
        expect(
          'run: a -> { extend: { join_many: b on astr = b.astr }; group_by: b.astr }'
        ).toTranslate();
      });
      test('works with join_cross', () => {
        expect(
          'run: a -> { extend: { join_cross: b on true }; group_by: b.astr }'
        ).toTranslate();
      });
      test('works with multiple in one block', () => {
        expect(
          'run: a -> { extend: { dimension: x is 1, y is 2 }; group_by: x, y }'
        ).toTranslate();
      });
      test('works with multiple blocks', () => {
        expect(
          'run: a -> { extend: { dimension: x is 1; dimension: y is 2; measure: c is count() }; group_by: x, y; aggregate: c }'
        ).toTranslate();
      });
    });
    describe('declare/query join warnings', () => {
      test('joins in query', () => {
        expect(
          markSource`
          run: a -> {
            join_one: b on true
            join_many: c is b on true
            join_cross: d is b on true
            group_by: b.astr
          }`
        ).toTranslate();
      });
    });
    test('refine query with extended source', () => {
      const m = new TestTranslator(`
        run: ab extend {
          view: xturtle is aturtle + {
            extend: { measure: aratio is ai / acount }
          }
        } -> xturtle + { aggregate: aratio }
      `);
      expect(m).toTranslate();
      const t = m.translate();
      if (t.modelDef) {
        const q = t.modelDef.queryList[0].pipeline[0];
        expect(q).toBeDefined();
        if (q.type === 'reduce' && q.extendSource) {
          expect(q.extendSource.length).toBe(1);
          const f = q.extendSource[0];
          expect(f.type).toBe('number');
          if (f.type === 'number') {
            expect(expressionIsCalculation(f.expressionType)).toBeTruthy();
          }
        } else {
          fail('Did not generate extendSource');
        }
      }
    });
    test('refine query source with field', () => {
      const m = new TestTranslator(`
        run: ab -> aturtle + {
          extend: { measure:  aratio is ai / acount }
          aggregate: aratio
        }
      `);
      expect(m).toTranslate();
      const t = m.translate();
      if (t.modelDef) {
        const q = t.modelDef.queryList[0].pipeline[0];
        if (q.type === 'reduce' && q.extendSource) {
          expect(q.extendSource.length).toBe(1);
          const f = q.extendSource[0];
          expect(f.type).toBe('number');
          if (f.type === 'number') {
            expect(expressionIsCalculation(f.expressionType)).toBeTruthy();
          }
        } else {
          fail('Did not generate extendSource');
        }
      }
    });
    test('refine query source with join', () => {
      const m = new TestTranslator(`
        run: ab -> aturtle + {
          extend: { join_one: bb is b on bb.astr = astr }
          group_by: foo is bb.astr
        }
      `);
      expect(m).toTranslate();
      const t = m.translate();
      if (t.modelDef) {
        const q = t.modelDef.queryList[0].pipeline[0];
        if (q.type === 'reduce' && q.extendSource) {
          expect(q.extendSource.length).toBe(1);
          expect(isJoined(q.extendSource[0])).toBeTruthy();
          expect(q.extendSource[0].type).toBe('table');
        } else {
          fail('Did not generate extendSource');
        }
      }
    });
  });

  describe('refinement location rules', () => {
    test('where clauses go into the first segment', () => {
      const doc = model`
          query: refineme is a -> { select: stage is "stage1" } -> { select: stage is "stage2" }
          query: checkme is refineme + { where: astr = 'a' }`;
      expect(doc).toTranslate();
      const checkme = doc.translator.getQuery('checkme');
      expect(checkme).toBeDefined();
      if (checkme) {
        const whereClause = checkme.pipeline[0].filterList;
        expect(whereClause).toBeDefined();
        if (whereClause) {
          expect(whereClause.length).toBe(1);
        }
      }
    });
    test('having clauses go into the last segment', () => {
      const doc = model`
        query: refineme is a -> { group_by: ai,astr  } -> { group_by: ai, aggregate: ac is count() }
        query: checkme is refineme + { having: ac > 0 }`;
      expect(doc).toTranslate();
      const checkme = doc.translator.getQuery('checkme');
      expect(checkme).toBeDefined();
      if (checkme) {
        const havingClause = checkme.pipeline[1].filterList;
        expect(havingClause).toBeDefined();
        if (havingClause) {
          expect(havingClause.length).toBe(1);
        }
      }
    });
    test('limit goes into the last segment', () => {
      const doc = model`
        query: refineme is a -> { group_by: ai,astr  } -> { group_by: ai, aggregate: ac is count() }
        query: checkme is refineme + { limit: 1 }`;
      expect(doc).toTranslate();
      const checkme = doc.translator.getQuery('checkme');
      expect(checkme).toBeDefined();
      if (checkme) {
        expect(checkme.pipeline[1]).toMatchObject({limit: 1});
      }
    });
    test('order_by goes into the last segment', () => {
      const doc = model`
        query: refineme is a -> { group_by: ai,astr  } -> { group_by: ai, aggregate: ac is count() }
        query: checkme is refineme + { order_by: 2 }`;
      expect(doc).toTranslate();
      const checkme = doc.translator.getQuery('checkme');
      expect(checkme).toBeDefined();
      if (checkme) {
        expect(checkme.pipeline[1]).toHaveProperty('orderBy');
      }
    });

    const stageErr =
      'Illegal in refinement of a query with more than one stage';
    test('group_by illegal in long pipes', () => {
      expect(
        markSource`query: refineme is a -> { select: stage is "stage1" } -> { select: stage is "stage2" }
        query: checkme is refineme + { ${'group_by: stage'} }`
      ).toLog(errorMessage(stageErr));
    });
    test('aggregate illegal in long pipes', () => {
      expect(
        markSource`query: refineme is a -> { select: stage is "stage1" } -> { select: stage is "stage2" }
        query: checkme is refineme + { ${'aggregate: c is count()'} }`
      ).toLog(errorMessage(stageErr));
    });
    test('calcluate illegal in long pipes', () => {
      expect(
        markSource`query: refineme is a -> { select: stage is "stage1" } -> { select: stage is "stage2" }
        query: checkme is refineme + { ${'calculate: c is count()'} }`
      ).toLog(errorMessage(stageErr));
    });
    test('extend illegal in long pipes', () => {
      expect(
        markSource`query: refineme is a -> { select: stage is "stage1" } -> { select: stage is "stage2" }
        query: checkme is refineme + { ${'extend: {measure: c is count()}'} }`
      ).toLog(errorMessage(stageErr));
    });
    test('nest illegal in long pipes', () => {
      expect(
        markSource`query: refineme is a -> { select: stage is "stage1" } -> { select: stage is "stage2" }
        query: checkme is refineme + { ${'nest: b is {group_by: stage}'} }`
      ).toLog(errorMessage(stageErr));
    });
    test('all single stage refinements are accepted', () => {
      expect(
        markSource`query: refineme is a -> { group_by: stage is "stage1" }
        query: checkme is refineme + {
          extend: { dimension: red is 'red' }
          nest: nestRed is { group_by: red }
          group_by: ai
          aggregate: counted is count()
          calculate: l is lag(ai)
        }`
      ).toTranslate();
    });
  });
  describe('drill:', () => {
    test('do not need experimental flag', () => {
      expect(`
        source: aext is a extend {
          view: by_ai is {
            group_by: ai
          }
        }
        run: aext -> {
          drill: by_ai.ai = 2
          group_by: astr
        }
      `).toTranslate();
    });
    test('basic drill', () => {
      const m = new TestTranslator(`
        source: aext is a extend {
          view: by_ai is {
            group_by: ai
          }
        }
        run: aext -> {
          drill: by_ai.ai = 2
          group_by: astr
        }
      `);
      expect(m).toTranslate();
      const q = m.modelDef.queryList[0];
      const f = q.pipeline[0].filterList!;
      expect(f.length).toBe(1);
      expect(f[0]).toBeExpr('{filterCondition {ai = 2}}');
    });
    test.each([
      ['is null', 'by_ai.ai is null', []],
      ['= null (deprecated)', 'by_ai.ai = null', ['sql-is-null']],
    ])('drill a null value with %s', (_name, clause, warnings) => {
      const m = new TestTranslator(`
        source: aext is a extend {
          view: by_ai is {
            group_by: ai
          }
        }
        run: aext -> {
          drill: ${clause}
          group_by: astr
        }
      `);
      expect(m.translate().modelDef).toBeDefined();
      expect(m.problems().map(p => p.code)).toEqual(warnings);
      const q = m.modelDef.queryList[0];
      const f = q.pipeline[0].filterList!;
      expect(f.length).toBe(1);
      expect(f[0]).toBeExpr('{filterCondition {is-null ai}}');
      expect(f[0].stableFilter).toEqual({
        kind: 'literal_equality',
        expression: {kind: 'field_reference', name: 'ai', path: ['by_ai']},
        value: {kind: 'null_literal'},
      });
    });
    test('a where: is null filter has a stable form', () => {
      const m = new TestTranslator(
        'run: a -> { where: ai is null; select: * }'
      );
      expect(m).toTranslate();
      const f = m.modelDef.queryList[0].pipeline[0].filterList!;
      expect(f[0].stableFilter).toEqual({
        kind: 'literal_equality',
        expression: {kind: 'field_reference', name: 'ai', path: []},
        value: {kind: 'null_literal'},
      });
    });
    test('do not double-collect view filters for multiple dimensions in the same nest', () => {
      const m = new TestTranslator(`
        source: aext is a extend {
          view: by_ai is {
            where: is_cool
            group_by: ai, abool
          }
          dimension: is_cool is false
        }
        run: aext -> {
          drill:
            by_ai.ai = 2,
            by_ai.abool = true
          group_by: astr
        }
      `);
      expect(m).toTranslate();
      const q = m.modelDef.queryList[0];
      const f = q.pipeline[0].filterList!;
      expect(f.length).toBe(2);
      expect(f[0]).toBeExpr('{filterCondition {is_cool and {ai = 2}}}');
      expect(f[1]).toBeExpr('{filterCondition {abool = true}}');
    });
    test('do not double-collect view filters for multiple dimensions in overlapping nests', () => {
      const m = new TestTranslator(`
        source: aext is a extend {
          view: by_ai is {
            where: is_cool
            group_by: ai
            nest: nested is {
              where: is_awesome
              group_by: abool
            }
          }
          dimension: is_cool is false
          dimension: is_awesome is true
        }
        run: aext -> {
          drill:
            by_ai.ai = 2,
            by_ai.nested.abool = true
          group_by: astr
        }
        run: aext -> {
          drill:
            by_ai.nested.abool = true,
            by_ai.ai = 2
          group_by: astr
        }
      `);
      expect(m).toTranslate();
      const q1 = m.modelDef.queryList[0];
      const f1 = q1.pipeline[0].filterList!;
      expect(f1.length).toBe(2);
      expect(f1[0]).toBeExpr('{filterCondition {is_cool and {ai = 2}}}');
      expect(f1[1]).toBeExpr(
        '{filterCondition {is_awesome and {abool = true}}}'
      );
      const q2 = m.modelDef.queryList[1];
      const f2 = q2.pipeline[0].filterList!;
      expect(f2.length).toBe(2);
      expect(f2[0]).toBeExpr(
        '{filterCondition {{is_cool and is_awesome} and {abool = true}}}'
      );
      expect(f2[1]).toBeExpr('{filterCondition {ai = 2}}');
    });
    test('can include normal filters in drill statement', () => {
      const m = new TestTranslator(`
        source: aext is a extend {
          view: by_ai is {
            group_by: ai
          }
          dimension: is_cool is false
          dimension: is_special is false
        }
        run: aext -> {
          drill:
            astr = 'foo',
            af > 100,
            is_cool and is_special,
            by_ai.ai = 2
          group_by: astr
        }
      `);
      expect(m).toTranslate();
      const q = m.modelDef.queryList[0];
      const f = q.pipeline[0].filterList!;
      expect(f.length).toBe(4);
      expect(f[0]).toBeExpr('{filterCondition {astr = {"foo"}}}');
      expect(f[1]).toBeExpr('{filterCondition {af > 100}}');
      expect(f[2]).toBeExpr('{filterCondition {is_cool and is_special}}');
      expect(f[3]).toBeExpr('{filterCondition {ai = 2}}');
    });
    test('drill view is not defined', () => {
      expect(
        markSource`
          run: a -> {
            drill: ${'by_ai'}.ai = 2
            group_by: astr
          }
        `
      ).toLog(errorMessage('No such view `by_ai`'));
    });
    test('drill field is not defined', () => {
      expect(
        markSource`
          source: aext is a extend {
            view: by_ai is {
              group_by: astr
            }
          }
          run: aext -> {
            drill: by_ai.${'ai'} = 2
            group_by: astr
          }
        `
      ).toLog(errorMessage('No such field `ai` found in `by_ai`'));
    });
    test('drill nest found', () => {
      const m = new TestTranslator(`
        source: aext is a extend {
          view: by_ai is {
            nest: nested is {
              group_by: astr
            }
          }
        }
        run: aext -> {
          drill: by_ai.nested.astr = 'foo'
          group_by: ai
        }
      `);
      expect(m).toTranslate();
      const q = m.modelDef.queryList[0];
      const f = q.pipeline[0].filterList!;
      expect(f.length).toBe(1);
      expect(f[0]).toBeExpr('{filterCondition {astr = {"foo"}}}');
    });
    test('can drill a nest and a field from another view', () => {
      const m = new TestTranslator(`
        source: aext is a extend {
          view: by_ai is {
            nest: nested is {
              group_by: astr
            }
          }
          view: other_view is {
            group_by: ai
          }
        }
        run: aext -> {
          drill:
            by_ai.nested.astr = 'foo',
            other_view.ai = 1
          group_by: ai
        }
      `);
      expect(m).toTranslate();
      const q = m.modelDef.queryList[0];
      const f = q.pipeline[0].filterList!;
      expect(f.length).toBe(2);
      expect(f[0]).toBeExpr('{filterCondition {astr = {"foo"}}}');
      expect(f[1]).toBeExpr('{filterCondition {ai = 1}}');
    });
    test('does not think you need to drill on measures', () => {
      expect(
        markSource`
          source: aext is a extend {
            view: view_one is {
              group_by: astr
              aggregate: c is count()
            }
          }
          run: aext -> {
            drill:
              ${'view_one.astr = "foo"'},
            group_by: ai
          }
        `
      ).toTranslate();
    });
    test('does not collect havings', () => {
      const m = new TestTranslator(`
          source: aext is a extend {
            view: view_one is {
              group_by: astr
              aggregate: c is count()
              having: c > 100
            }
          }
          run: aext -> {
            drill: view_one.astr = "foo",
            group_by: ai
          }
        `);
      expect(m).toTranslate();
      const q = m.modelDef.queryList[0];
      const f = q.pipeline[0].filterList!;
      expect(f.length).toBe(1);
      expect(f[0]).toBeExpr('{filterCondition {astr = {"foo"}}}');
    });
    test('drill missing some fields (sibling)', () => {
      expect(
        markSource`
          source: aext is a extend {
            view: view_one is {
              nest: nest_one is {
                group_by: astr
                group_by: abool
              }
            }
          }
          run: aext -> {
            drill:
              ${'view_one.nest_one.astr = "foo"'},
            group_by: ai
          }
        `
      ).toLog(
        errorMessage(
          'Must provide a value for all dimensions in a view when drilling: missing `view_one.nest_one.abool`'
        )
      );
    });
    test('drill multi-stage view', () => {
      expect(
        markSource`
          source: aext is a extend {
            view: view_one is {
              group_by: astr
            } -> { select: * }
          }
          run: aext -> {
            drill:
              ${'view_one'}.astr = "foo",
            group_by: ai
          }
        `
      ).toLog(
        errorMessage('`drill:` may not be used with multi-segment views')
      );
    });
    test('drill index view', () => {
      expect(
        markSource`
          source: aext is a extend {
            view: view_one is {
              index: *
            }
          }
          run: aext -> {
            drill:
              ${'view_one'}.fieldName = "astr",
            group_by: ai
          }
        `
      ).toLog(errorMessage('Index segments are not compatible with `drill:`'));
    });
    test('drill missing some fields (private sibling)', () => {
      expect(
        markSource`
          ##! experimental {access_modifiers}
          source: aext is a include { public: *; private: abool } extend {
            view: view_one is {
              nest: nest_one is {
                group_by: astr
                group_by: abool
              }
            }
          }
          run: aext -> {
            drill:
              ${'view_one.nest_one.astr = "foo"'},
            group_by: ai
          }
        `
      ).toLog(
        errorMessage(
          'Must provide a value for all dimensions in a view when drilling: missing `view_one.nest_one.abool`'
        )
      );
    });
    test('drill missing some fields (parent)', () => {
      expect(
        markSource`
          source: aext is a extend {
            view: view_one is {
              group_by: abool
              nest: nest_one is {
                group_by: astr
              }
            }
          }
          run: aext -> {
            drill:
              ${'view_one.nest_one.astr = "foo"'},
            group_by: ai
          }
        `
      ).toLog(
        errorMessage(
          'Must provide a value for all dimensions in a view when drilling: missing `view_one.abool`'
        )
      );
    });
    test('drill nest not found', () => {
      expect(
        markSource`
          source: aext is a extend {
            view: by_ai is {
              group_by: astr
            }
          }
          run: aext -> {
            drill: by_ai.nested.astr = 'foo'
            group_by: ai
          }
        `
      ).toLog(errorMessage('No such nest `nested` found in `by_ai`'));
    });
    test.skip('drill wrong type', () => {
      expect(
        markSource`
          source: aext is a extend {
            view: by_ai is {
              group_by: ai
            }
          }
          run: aext -> {
            drill: by_ai.ai = 'foo'
            group_by: astr
          }
        `
      ).toLog(errorMessage('Mismathcing type??'));
    });
    test('drill picks up wheres', () => {
      const m = new TestTranslator(`
        source: aext is a extend {
          view: by_ai is {
            where: ai = 2
            nest: nested is {
              where: abool = true
              group_by: astr
            }
          }
        }
        run: aext -> {
          drill: by_ai.nested.astr = 'foo'
          group_by: ai
        }
      `);
      expect(m).toTranslate();
      const q = m.modelDef.queryList[0];
      const f = q.pipeline[0].filterList!;
      expect(f.length).toBe(1);
      expect(f[0]).toBeExpr(
        '{filterCondition {{{ai = 2} and {abool = true}} and {astr = {"foo"}}}}'
      );
    });
    test('can filter on private field with drill', () => {
      const m = new TestTranslator(`
        source: aext is a extend {
          private dimension: private_ai is ai
          view: by_private_ai is {
            group_by: private_ai
          }
        }
        run: aext -> {
          drill: by_private_ai.private_ai = 2
          group_by: astr
        }
      `);
      expect(m).toTranslate();
      const q = m.modelDef.queryList[0];
      const f = q.pipeline[0].filterList!;
      expect(f.length).toBe(1);
      expect(f[0]).toBeExpr('{filterCondition {private_ai = 2}}');
    });
    test('can filter on private nest field with drill', () => {
      const m = new TestTranslator(`
        source: aext is a extend {
          private view: private_by_ai is {
            group_by: ai
          }
          view: nest_private_by_ai is { nest: private_by_ai }
        }
        run: aext -> {
          drill: nest_private_by_ai.private_by_ai.ai = 2
          group_by: astr
        }
      `);
      expect(m).toTranslate();
      const q = m.modelDef.queryList[0];
      const f = q.pipeline[0].filterList!;
      expect(f.length).toBe(1);
      expect(f[0]).toBeExpr('{filterCondition {ai = 2}}');
    });
    test('can filter on join with drill', () => {
      const m = new TestTranslator(`
        source: aext is a extend {
          join_one: b on true
          view: by_b_ai is {
            group_by: b.ai
          }
        }
        run: aext -> {
          drill: by_b_ai.ai = 2
          group_by: astr
        }
      `);
      expect(m).toTranslate();
      const q = m.modelDef.queryList[0];
      const f = q.pipeline[0].filterList!;
      expect(f.length).toBe(1);
      expect(f[0]).toBeExpr('{filterCondition {b.ai = 2}}');
    });
    test('resolve composite slice correctly when using drill', () => {
      const m = new TestTranslator(`
        ##! experimental { composite_sources }
        source: a_with_x is a extend { dimension: x is 1 }
        source: a_with_y is a extend { dimension: y is 1 }
        source: a_with_x_and_y is a_with_x extend { dimension: y is 1 }
        source: aext is compose(
          a,
          a_with_x,
          a_with_y,
          a_with_x_and_y
        ) extend {
          view: by_y is {
            where: x = 1
            group_by: y
          }
        }
        run: aext -> {
          drill: by_y.y = 2
          group_by: astr
        }
      `);
      expect(m).toTranslate();
      const q = m.modelDef.queryList[0];
      const f = q.pipeline[0].filterList!;
      expect(f.length).toBe(1);
      expect(f[0]).toBeExpr('{filterCondition {{x = 1} and {y = 2}}}');
      expect(q.compositeResolvedSourceDef?.as).toBe('a_with_x_and_y');
    });
    test('can filter on param with drill', () => {
      const m = new TestTranslator(`
        ##! experimental { parameters }
        source: aext(param is 1) is a extend {
          view: by_param is {
            group_by: param
          }
        }
        run: aext -> {
          drill: by_param.param = 2
          group_by: astr
        }
      `);
      expect(m).toTranslate();
      const q = m.modelDef.queryList[0];
      const f = q.pipeline[0].filterList!;
      expect(f.length).toBe(1);
      expect(f[0]).toBeExpr('{filterCondition {{parameter param} = 2}}');
    });
    test.todo('cannot drill on joined view');
    test('can filter on expression with drill', () => {
      const m = new TestTranslator(`
        ##! experimental { parameters }
        source: aext(param is 1) is a extend {
          dimension: private_field is 1
          view: by_param is {
            group_by: x is param + private_field
          }
        }
        run: aext -> {
          drill: by_param.x = 2
          group_by: astr
        }
      `);
      expect(m).toTranslate();
      const q = m.modelDef.queryList[0];
      const f = q.pipeline[0].filterList!;
      expect(f.length).toBe(1);
      expect(f[0]).toBeExpr(
        '{filterCondition {{{parameter param} + private_field} = 2}}'
      );
    });
  });
  describe('grouped_by', () => {
    test('grouped_by requires compiler flag', () => {
      expect(
        markSource`
          source: aext is a extend {
            measure: aisum is ai.sum() { grouped_by: astr }
          }
        `
      ).toLog(
        errorMessage(
          'Experimental flag `grouped_by` is not set, feature not available'
        )
      );
    });
    test('grouped_by basic success', () => {
      expect(
        markSource`
          ##! experimental.grouped_by
          source: aext is a extend {
            measure: aisum is ai.sum() { grouped_by: astr }
          }
          run: aext -> { group_by: astr; aggregate: aisum }
        `
      ).toTranslate();
    });
    test('grouped_by basic failure', () => {
      expect(
        markSource`
          ##! experimental.grouped_by
          source: aext is a extend {
            measure: aisum is ai.sum() { grouped_by: astr }
          }
          run: aext -> { aggregate: ${'aisum'} }
        `
      ).toLog(
        errorMessage(
          'Group by or single value filter of `astr` is required but not present'
        )
      );
    });
    describe('single value filters', () => {
      test('single value filter equal basic success', () => {
        expect(
          markSource`
            ##! experimental.grouped_by
            source: aext is a extend {
              measure: aisum is ai.sum() { grouped_by: astr }
            }
            run: aext -> { where: astr = 'foo'; aggregate: aisum }
          `
        ).toTranslate();
      });
      test('multi value filter equal basic failure', () => {
        expect(
          markSource`
            ##! experimental.grouped_by
            source: aext is a extend {
              measure: aisum is ai.sum() { grouped_by: astr }
            }
            run: aext -> { where: astr = 'foo' | 'bar'; aggregate: aisum }
          `
        ).toLog(
          errorMessage(
            'Group by or single value filter of `astr` is required but not present'
          )
        );
      });
      test('single value filter equal works with boolean, string, number, timestamp, date, null', () => {
        expect(
          markSource`
            ##! experimental.grouped_by
            source: aext is a extend {
              dimension: abool2 is abool
              measure: aisum is ai.sum() {
                grouped_by:
                  astr, abool, abool2, ai, af, ats, ad
              }
            }
            run: aext -> {
              where:
                astr = 'foo',
                abool = true,
                abool2 = false,
                ai = 2,
                ad = @2003-01-01,
                ats = @2003-01-01 10:00:00,
                af is null
              aggregate: aisum
            }
          `
        ).toTranslate();
      });
      test('single value filter ANDED equal works with boolean, string, number, timestamp, date, null', () => {
        expect(
          markSource`
            ##! experimental.grouped_by
            source: aext is a extend {
              dimension: abool2 is abool
              measure: aisum is ai.sum() {
                grouped_by:
                  astr, abool, abool2, ai, af, ats, ad
              }
            }
            run: aext -> {
              where:
                astr = 'foo'
                and abool = true
                and abool2 = false
                and ai = 2
                and ad = @2003-01-01
                and ats = @2003-01-01 10:00:00
                and af is null
              aggregate: aisum
            }
          `
        ).toTranslate();
      });
      test('single value filter ANDED (parenthesized) equal works with boolean, string, number, timestamp, date, null', () => {
        expect(
          markSource`
            ##! experimental.grouped_by
            source: aext is a extend {
              dimension: abool2 is abool
              measure: aisum is ai.sum() {
                grouped_by:
                  astr, abool, abool2, ai, af, ats, ad
              }
            }
            run: aext -> {
              where:
                (astr = 'foo'
                and abool = true)
                and (abool2 = false
                and ai = 2
                and ad = @2003-01-01
                and (ats = @2003-01-01 10:00:00
                and af is null))
              aggregate: aisum
            }
          `
        ).toTranslate();
      });
      test('single value filter expression works with boolean, string, number, date, timestamp, null', () => {
        expect(
          markSource`
            ##! experimental.grouped_by
            source: aext is a extend {
              dimension: abool2 is abool
              dimension: abool3 is abool
              dimension: astr2 is astr
              measure: aisum is ai.sum() {
                grouped_by:
                  astr, abool, abool2, ai, af, abool3, astr2, ats, ad
              }
            }
            run: aext -> {
              where:
                astr ~ f'foo',
                abool ~ f'true',
                abool2 ~ f'=false',
                ai ~ f'2',
                ad ~ f'2003-01-01',
                ats ~ f'2003-01-01 10:00:00',
                af ~ f'null',
                abool3 ~ f'null',
                astr2 ~ f'null'
              aggregate: aisum
            }
          `
        ).toTranslate();
      });
      test('single value filter expression ANDed together works with boolean, string, number, date, timestamp, null', () => {
        expect(
          markSource`
            ##! experimental.grouped_by
            source: aext is a extend {
              dimension: abool2 is abool
              dimension: abool3 is abool
              dimension: astr2 is astr
              measure: aisum is ai.sum() {
                grouped_by:
                  astr, abool, abool2, ai, af, abool3, astr2, ats, ad
              }
            }
            run: aext -> {
              where:
                astr ~ f'foo'
                and abool ~ f'true'
                and abool2 ~ f'=false'
                and ai ~ f'2'
                and ad ~ f'2003-01-01'
                and ats ~ f'2003-01-01 10:00:00'
                and af ~ f'null'
                and abool3 ~ f'null'
                and astr2 ~ f'null'
              aggregate: aisum
            }
          `
        ).toTranslate();
      });
      test('no single value filter expression trickery', () => {
        expect(
          markSource`
            ##! experimental.grouped_by
            source: aext is a extend {
              measure: aisum is ai.sum() {
                grouped_by:
                  astr, abool, ai, ad, ats
              }
            }
            run: aext -> {
              where:
                astr ~ f'foo, bar',
                astr ~ f'-null',
                astr ~ f'-foo',
                abool ~ f'false', // false or null
                abool ~ f'not null',
                ai ~ f'not null',
                ai ~ f'> 3',
                ai ~ f'not 3',
                ad ~ f'2003',
                ad ~ f'not 2003-01-01',
                ats ~ f'2003-01-01 10:00', // not granular enough?
                ats ~ f'not 2003-01-01 10:00:00',
              aggregate: aisum
            }
          `
        ).toLog(
          errorMessage(
            'Group by or single value filter of `astr` is required but not present'
          ),
          errorMessage(
            'Group by or single value filter of `abool` is required but not present'
          ),
          errorMessage(
            'Group by or single value filter of `ai` is required but not present'
          ),
          errorMessage(
            'Group by or single value filter of `ad` is required but not present'
          ),
          errorMessage(
            'Group by or single value filter of `ats` is required but not present'
          )
        );
      });
    });
    test('grouped_by double failure on same path', () => {
      expect(
        markSource`
          ##! experimental.grouped_by
          source: aext is a extend {
            measure: aisum is ai.sum() { grouped_by: astr }
            measure: afsum is af.sum() { grouped_by: astr }
          }
          run: aext -> {
            aggregate: ${'aisum'}, ${'afsum'}
          }
        `
      ).toLog(
        errorMessage(
          'Group by or single value filter of `astr` is required but not present'
        ),
        errorMessage(
          'Group by or single value filter of `astr` is required but not present'
        )
      );
    });
    // TODO would be nice to have an error here, before you use it
    test.skip('failure in multi-stage view in source', () => {
      expect(
        markSource`
          ##! experimental.grouped_by
          source: aext is a extend {
            measure: aisum is ai.sum() { grouped_by: astr }

            view: x is { aggregate: ${'aisum'} } -> { select: * }
          }
        `
      ).toLog(
        errorMessage(
          'Group by or single value filter of `astr` is required but not present'
        )
      );
    });
    test('failure in multi-stage view used later', () => {
      expect(
        markSource`
          ##! experimental.grouped_by
          source: aext is a extend {
            measure: aisum is ai.sum() { grouped_by: astr }

            view: x is { aggregate: aisum } -> { select: * }
          }
          run: aext -> ${'x'}
        `
      ).toLog(
        errorMessage(
          'Group by or single value filter of `astr` is required but not present'
        )
      );
    });
    test('failure in multi-stage view used in nest', () => {
      expect(
        markSource`
          ##! experimental.grouped_by
          source: aext is a extend {
            measure: aisum is ai.sum() { grouped_by: astr }

            view: x is { aggregate: aisum } -> { select: * }
          }
          run: aext -> {
            nest: ${'x'}
          }
        `
      ).toLog(
        errorMessage(
          'Group by or single value filter of `astr` is required but not present'
        )
      );
    });
    test('grouped_by failure direct in query', () => {
      expect(
        markSource`
          ##! experimental.grouped_by
          run: a -> { aggregate: aisum is ${'ai.sum() { grouped_by: astr }'} }
        `
      ).toLog(
        errorMessage(
          'Group by or single value filter of `astr` is required but not present'
        )
      );
    });
    test('view with inherited grouped_by failure', () => {
      expect(
        markSource`
          ##! experimental.grouped_by
          source: aext is a extend {
            measure: aisum is ai.sum() { grouped_by: astr }

            view: requires_astr is {
              aggregate: aisum
            }
          }
          run: aext -> { nest: ${'requires_astr'} }
        `
      ).toLog(
        errorMessage(
          'Group by or single value filter of `astr` is required but not present'
        )
      );
    });
    test('view with inherited grouped_by success', () => {
      expect(
        markSource`
          ##! experimental.grouped_by
          source: aext is a extend {
            measure: aisum is ai.sum() { grouped_by: astr }

            view: requires_astr is {
              aggregate: aisum
            }
          }
          run: aext -> { group_by: astr; nest: requires_astr }
        `
      ).toTranslate();
    });
    test('lens error shows up in the right place', () => {
      expect(
        markSource`
          ##! experimental.grouped_by
          source: aext is a extend {
            measure: aisum is ai.sum() { grouped_by: astr }
            measure: aisum_plus_one is aisum + 1
          }
          run: aext -> { where: true } + ${'aisum_plus_one'}
        `
      ).toLog(
        errorMessage(
          'Group by or single value filter of `astr` is required but not present'
        )
      );
    });
    test('nest satisfies required group by', () => {
      expect(
        markSource`
          ##! experimental.grouped_by
          source: aext is a extend {
            measure: aisum is ai.sum() { grouped_by: astr }
          }
          run: aext -> {
            group_by: ai
            nest: no_require is {
              group_by: astr
              aggregate: aisum
            }
          }
        `
      ).toTranslate();
    });
    test('composed source picked correctly', () => {
      expect(
        markSource`
          ##! experimental { composite_sources grouped_by }
          source: aext is compose(
            a,
            a extend { dimension: x is 1 }
          ) extend {
            measure: aisum is ai.sum() { grouped_by: x }
          }
          run: aext -> {
            group_by: x
            aggregate: aisum
          }
        `
      ).toTranslate();
    });
    test('composed source input skipped when invalid require group by usage but field is present in source', () => {
      const t = new TestTranslator(`
        ##! experimental { composite_sources grouped_by }
        source: s1 is a extend {
          measure: aisum is ai.sum() { grouped_by: astr }
        }
        source: s2 is a extend {
          measure: aisum is ai.sum()
        }
        source: aext is compose(s1, s2)
        run: aext -> {
          aggregate: aisum
        }
      `);
      expect(t).toTranslate();
      const q = t.modelDef.queryList[0];
      expect(q).toBeDefined();
      expect(q.compositeResolvedSourceDef?.as).toBe('s2');
    });
    test('composed source input skipped when invalid require group by usage', () => {
      const t = new TestTranslator(`
        ##! experimental { composite_sources grouped_by }
        source: s1 is a extend {
          dimension: x is 1
          measure: aisum is ai.sum() { grouped_by: x }
        }
        source: s2 is a extend {
          measure: aisum is ai.sum()
        }
        source: aext is compose(s1, s2)
        run: aext -> {
          aggregate: aisum
        }
      `);
      expect(t).toTranslate();
      const q = t.modelDef.queryList[0];
      expect(q).toBeDefined();
      expect(q.compositeResolvedSourceDef?.as).toBe('s2');
    });
    test('required group by causes composed source to fall off end', () => {
      expect(
        markSource`
          ##! experimental { composite_sources grouped_by }
          source: aext is compose(
            a extend {
              dimension: x is 1
              measure: aisum is ai.sum() { grouped_by: x }
            },
            a extend {
              dimension: y is 1
              measure: aisum is ai.sum() { grouped_by: y }
            }
          )
          run: aext -> { aggregate: ${'aisum'} }
        `
      ).toLog(
        errorMessage(
          'This operation uses field `aisum`, resulting in invalid usage of the composite source, as there is a missing required group by or single value filter of `x` and/or `y` (fields required in source: `aisum`)'
        )
      );
    });
    test('required group by fails one slice; other slice fails because of field usage', () => {
      expect(
        markSource`
          ##! experimental { composite_sources grouped_by }
          source: aext is compose(
            a extend {
              dimension: x is 1
              measure: aisum is ai.sum() { grouped_by: x }
              dimension: foo is 1
            },
            a extend {
              measure: aisum is ai.sum()
            }
          )
          run: aext -> {
            aggregate: aisum
            group_by: ${'foo'}
          }
        `
      ).toLog(
        errorMessage(
          'This operation uses field `foo`, resulting in invalid usage of the composite source, as there is no composite input source which defines `foo` without having an unsatisfied required group by or single value filter on `x` (fields required in source: `aisum` and `foo`)'
        )
      );
    });
    test('joined composed source input skipped when invalid require group by usage', () => {
      const t = new TestTranslator(`
        ##! experimental { composite_sources grouped_by }
        source: s1 is a extend {
          dimension: x is 1
          measure: aisum is ai.sum() { grouped_by: x }
        }
        # only_on_s2
        source: s2 is a extend {
          measure: aisum is ai.sum()
        }
        source: aext is compose(s1, s2)
        source: bext is b extend {
          join_one: aext on true
        }
        run: bext -> {
          aggregate: aext.aisum
        }
      `);
      expect(t).toTranslate();
      const q = t.modelDef.queryList[0];
      expect(q).toBeDefined();
      const aext = q.compositeResolvedSourceDef?.fields.find(
        f => f.as === 'aext'
      );
      expect(aext).toBeDefined();
      expect(aext?.annotations?.blockNotes).toMatchObject([
        {text: '# only_on_s2\n'},
      ]);
    });
    test('evil case where cannot resolve join composite because of field in root', () => {
      // Here, `aext_aisum` is defined in `bext`, which means that when we are looking up the
      // aggregate usage of `aext_aisum` (when deciding whether the first slice of the joined
      // composite is valid), we need to know `bext`'s fields.
      const t = new TestTranslator(`
        ##! experimental { composite_sources grouped_by }
        # only_on_s2
        source: s2 is a extend {
          measure: aisum is ai.sum()
        }
        source: aext is compose(
          a extend {
            dimension: x is 1
            measure: aisum is ai.sum() { grouped_by: x }
          },
          s2
        )
        source: bext is b extend {
          join_one: aext on true
          measure: aext_aisum is aext.aisum
        }
        run: bext -> {
          aggregate: aext_aisum
        }
      `);
      expect(t).toTranslate();
      const q = t.modelDef.queryList[0];
      expect(q).toBeDefined();
      const aext = q.compositeResolvedSourceDef?.fields.find(
        f => f.as === 'aext'
      );
      expect(aext).toBeDefined();
      expect(aext?.annotations?.blockNotes).toMatchObject([
        {text: '# only_on_s2\n'},
      ]);
    });
    test('require_group_by expression additive', () => {
      expect(
        markSource`
          ##! experimental.grouped_by
          source: aext is a extend {
            measure: aisum1 is ai.sum() { grouped_by: astr }
            measure: aisum2 is ai.sum() { grouped_by: abool }
          }
          run: aext -> { aggregate: aisum is ${'aisum1'} + ${'aisum2'} }
        `
      ).toLog(
        errorMessage(
          'Group by or single value filter of `astr` is required but not present'
        ),
        errorMessage(
          'Group by or single value filter of `abool` is required but not present'
        )
      );
    });
    test('grouped_by basic joined success', () => {
      expect(
        markSource`
          ##! experimental.grouped_by
          source: aext is a extend {
            measure: aisum is ai.sum() { grouped_by: astr }
          }
          source: bext is b extend {
            join_one: aext on true
          }
          run: bext -> { group_by: aext.astr; aggregate: aext.aisum }
        `
      ).toTranslate();
    });
    test('grouped_by basic joined failure', () => {
      expect(
        markSource`
          ##! experimental.grouped_by
          source: aext is a extend {
            measure: aisum is ai.sum() { grouped_by: astr }
          }
          source: bext is b extend {
            join_one: aext on true
          }
          // Note that the 'group_by: astr' does not fool the checker!
          run: bext -> { group_by: astr; aggregate: aext.aisum }
        `
      ).toLog(
        errorMessage(
          'Group by or single value filter of `aext.astr` is required but not present'
        )
      );
    });
    test('grouped by failure when ungrouped (all, expression)', () => {
      expect(
        markSource`
          ##! experimental.grouped_by
          run: a -> { group_by: astr; aggregate: x is all(ai.sum() { grouped_by: astr }) }
        `
      ).toLog(
        errorMessage(
          'Group by or single value filter of `astr` is required but not present'
        )
      );
    });
    test('grouped by success when ungrouped (exclude okay, expression)', () => {
      expect(
        markSource`
          ##! experimental.grouped_by
          run: a -> { group_by: astr, abool; aggregate: x is exclude(ai.sum() { grouped_by: astr }, abool) }
        `
      ).toTranslate();
    });
    test('grouped by failure when ungrouped (all) direct in query', () => {
      expect(
        markSource`
          ##! experimental.grouped_by
          source: aext is a extend {
            measure: aisum is ai.sum() { grouped_by: astr }
          }
          run: aext -> { group_by: astr; aggregate: x is all(aisum) }
        `
      ).toLog(
        errorMessage(
          'Group by or single value filter of `astr` is required but not present'
        )
      );
    });
    test('grouped by failure when ungrouped (exclude)', () => {
      expect(
        markSource`
          ##! experimental.grouped_by
          source: aext is a extend {
            measure: aisum is ai.sum() { grouped_by: astr }
          }
          run: aext -> { group_by: astr; aggregate: x is exclude(aisum, astr) }
        `
      ).toLog(
        errorMessage(
          'Group by or single value filter of `astr` is required but not present'
        )
      );
    });
    test('grouped by success when ungrouped (exclude, different name)', () => {
      expect(
        markSource`
          ##! experimental.grouped_by
          source: aext is a extend {
            measure: aisum is ai.sum() { grouped_by: astr }
          }
          run: aext -> { group_by: astr, abool; aggregate: x is exclude(aisum, abool) }
        `
      ).toTranslate();
    });
    // Ideally, in cases where the aggregate usage is known when the measure is defined,
    // we should log an error immediately rather than waiting until it is used in a query.
    test.skip('grouped by failure when ungrouped (all) in measure definition not used in query', () => {
      expect(
        markSource`
          ##! experimental.grouped_by
          source: aext is a extend {
            measure: aisum is ai.sum() { grouped_by: astr }
            measure: x is all(${'aisum'})
          }
        `
      ).toLog(
        errorMessage(
          'Ungrouped aggregate results in unsatisfiable required Group by or single value filter of `astr`'
        )
      );
    });
    test('grouped by failure when ungrouped (all) in measure definition then used in query', () => {
      expect(
        markSource`
          ##! experimental.grouped_by
          source: aext is a extend {
            measure: aisum is ai.sum() { grouped_by: astr }
            measure: x is all(aisum)
          }
          run: aext -> { group_by: astr; aggregate: ${'x'} }
        `
      ).toLog(
        // TODO Might not really need both these errors...
        // errorMessage(
        //   'Ungrouped aggregate results in unsatisfiable required Group by or single value filter of `astr`'
        // ),
        errorMessage(
          'Group by or single value filter of `astr` is required but not present'
        )
      );
    });
    test('ungroup fails composite slice', () => {
      const t = new TestTranslator(`
        ##! experimental { grouped_by composite_sources }
        source: s2 is a extend {
          measure: aisum is ai.sum()
        }
        source: aext is compose(
          a extend {
            measure: aisum is ai.sum() { grouped_by: astr }
          },
          s2
        )
        run: aext -> { group_by: astr; aggregate: x is exclude(aisum, astr) }
      `);
      expect(t).toTranslate();
      const q = t.modelDef.queryList[0];
      expect(q).toBeDefined();
      expect(q.compositeResolvedSourceDef?.as).toBe('s2');
    });
    test('ungroup fails composite source', () => {
      expect(
        markSource`
          ##! experimental { grouped_by composite_sources }
          source: slice_1 is a extend {
            measure: aisum is ai.sum() { grouped_by: astr }
          }
          source: aext is compose(
            slice_1,
            a extend {
              measure: aisum is ai.sum() { grouped_by: abool }
            }
          )
          run: aext -> { group_by: astr, abool; aggregate: x is exclude(aisum, astr, abool) }
        `
      ).toLog(
        errorMessage(
          'This operation uses field `aisum`, resulting in invalid usage of the composite source, as there is a missing required group by or single value filter of `astr` and/or `abool` (fields required in source: `astr`, `abool`, and `aisum`)'
        )
      );
    });
    test('grouped_by: is ignored if field does not exist in slice', () => {
      expect(
        markSource`
          ##! experimental { grouped_by composite_sources access_modifiers }
          source: abase is a extend {
            measure: aisum is ai.sum() { grouped_by: astr, abool }
          }
          source: aext is compose(
            abase include {
              except: *
              public: ai, astr, aisum
            } extend {
              dimension: x is 1
            },
            abase include {
              except: *
              public: ai, abool, aisum
            } extend {
              dimension: y is 1
            }
          )
          run: aext -> {
            group_by: astr, x
            aggregate: aisum
          }
          run: aext -> {
            group_by: abool, y
            aggregate: aisum
          }
        `
      ).toTranslate();
    });
    test('ignore grouped_by which has been removed from source (non-composite)', () => {
      expect(
        markSource`
          ##! experimental { grouped_by composite_sources access_modifiers }
          source: abase is a extend {
            measure: aisum is ai.sum() { grouped_by: astr, abool }
          }
          source: aext is abase include {
            except: *
            public: ai, astr, aisum
          } extend {
            dimension: x is 1
          }
          run: aext -> {
            group_by: astr, x
            aggregate: aisum
          }
        `
      ).toTranslate();
    });
    test('ungroup in join expression', () => {
      expect(
        markSource`
          ##! experimental { grouped_by composite_sources }
          source: aext is a extend {
            measure: aisum is ai.sum() { grouped_by: astr }
          }
          source: bext is b extend {
            join_one: aext on true
          }
          run: bext -> { group_by: aext.astr; aggregate: x is exclude(${'aext.aisum'}, astr) }
        `
      ).toLog(
        errorMessage(
          'Group by or single value filter of `aext.astr` is required but not present'
        )
      );
    });
    test('ungroup in join reference', () => {
      expect(
        markSource`
          ##! experimental { grouped_by composite_sources }
          source: aext is a extend {
            measure: aisum is ai.sum() { grouped_by: astr }
            measure: x is all(aisum)
          }
          source: bext is b extend {
            join_one: aext on true
          }
          run: bext -> { group_by: aext.astr; aggregate: ${'aext.x'} }
        `
      ).toLog(
        errorMessage(
          'Group by or single value filter of `aext.astr` is required but not present'
        )
      );
    });
    test('ungroup shadowed by definition', () => {
      expect(
        markSource`
          ##! experimental { grouped_by composite_sources }
          source: aext is a extend {
            measure: aisum is ai.sum() { grouped_by: astr }
          }
          run: aext -> {
            group_by: astr;
            nest: foo is {
              group_by: astr is 'foo'
              aggregate: x is exclude(${'aisum'}, astr)
            }
          }
        `
      ).toTranslate();
    });
    test('ungroup shadowed by reference', () => {
      expect(
        markSource`
          ##! experimental { grouped_by composite_sources }
          source: aext is a extend {
            measure: aisum is ai.sum() { grouped_by: astr }
            join_one: a on true
          }
          run: aext -> {
            group_by: astr;
            nest: foo is {
              group_by: a.astr
              aggregate: x is exclude(${'aisum'}, astr)
            }
          }
        `
      ).toTranslate();
    });
    test('ungroup nested', () => {
      expect(
        markSource`
          ##! experimental { grouped_by composite_sources }
          source: aext is a extend {
            measure: aisum is ai.sum() { grouped_by: astr }
          }
          run: aext -> {
            group_by: astr;
            nest: foo is {
              aggregate: x is exclude(${'aisum'}, astr)
            }
          }
        `
      ).toLog(
        errorMessage(
          'Group by or single value filter of `astr` is required but not present'
        )
      );
    });
    test('malformed query source does not die with "Unknown Dialect"', () => {
      expect('source: nsq is a->no_such_query').toLog(
        errorMessage("'no_such_query' is not defined")
      );
    });
  });
  describe('Object.prototype field name collisions', () => {
    test('constructor as view group_by alias', () => {
      expect(`
        source: x is a extend {
          view: v is {
            group_by: constructor is astr
            aggregate: acount is count()
          }
        }
      `).toTranslate();
    });
    test('constructor as query name', () => {
      expect('query: constructor is a -> { select: * }').toTranslate();
    });
  });
});
/*
 * Malloy has no way to execute a query which spans two connections, so
 * everything a query reaches has to be on the connection the query runs on.
 * These tests cover the places where a second connection can be named and
 * therefore has to be rejected.
 */
describe('cross connection references are errors', () => {
  describe('joins', () => {
    test('join_one from another connection', () => {
      expect(markSource`
        source: xa is _db_.table('aTable')
        source: xb is _db2_.table('aTable')
        run: xa extend { join_one: ${'xb on astr = xb.astr'} } -> { group_by: xb.astr }
      `).toLog(
        errorMessage(
          "Cannot join 'xb', which is on connection '_db2_', " +
            "into a source on connection '_db_'"
        )
      );
    });
    test('join_many from another connection', () => {
      expect(markSource`
        source: xb is _db2_.table('aTable')
        run: a extend { join_many: ${'xb on astr = xb.astr'} } -> { group_by: xb.astr }
      `).toLog(error('join-connection-mismatch'));
    });
    test('join_cross from another connection', () => {
      expect(markSource`
        source: xb is _db2_.table('aTable')
        run: a extend { join_cross: ${'xb'} } -> { group_by: xb.astr }
      `).toLog(error('join-connection-mismatch'));
    });
    test('join in a source extension', () => {
      expect(markSource`
        source: xb is _db2_.table('aTable')
        source: xa is a extend { join_one: ${'xb on astr = xb.astr'} }
      `).toLog(error('join-connection-mismatch'));
    });
    test('join with a primary key', () => {
      expect(markSource`
        source: xb is _db2_.table('aTable') extend { primary_key: astr }
        source: xa is a extend { join_one: ${'xb with astr'} }
      `).toLog(error('join-connection-mismatch'));
    });
    test('join of a query on another connection', () => {
      expect(markSource`
        source: xb is _db2_.table('aTable')
        source: xa is a extend {
          join_one: xq is ${'xb -> { group_by: astr }'} on astr = xq.astr
        }
      `).toLog(error('join-connection-mismatch'));
    });
    test('a base whose schema failed does not also report a connection', () => {
      // The error source stands in for a base whose schema never arrived, and
      // its connection is a sentinel. Reporting it would put `~unknown~` in
      // front of a user who has a real error to read already.
      const translator = model`
        source: xa is _db_.table('noSuchTable') extend {
          join_one: a on astr = a.astr
        }
      `.translator;
      translator.translate();
      translator.update({
        errors: {tables: {'_db_:noSuchTable': 'no such table'}},
      });
      translator.translate();
      const codes = translator.logger.getLog().map(l => l.code);
      expect(codes).toContain('failed-to-fetch-table-schema');
      expect(codes).not.toContain('join-connection-mismatch');
    });
    test('the connection check also catches a cross-dialect join', () => {
      expect(markSource`
        run: a extend { join_one: ${'bq_a on astr = bq_a.astr'} } -> { group_by: bq_a.astr }
      `).toLog(error('join-connection-mismatch'));
    });
    test('joining into the other connection is also an error', () => {
      expect(markSource`
        source: xb is _db2_.table('aTable')
        source: xa is xb extend { join_one: ${'a on astr = a.astr'} }
      `).toLog(error('join-connection-mismatch'));
    });
  });

  describe('sql() interpolation', () => {
    test('query from another connection', () => {
      expect(markSource`
        source: xa is _db_.table('aTable') -> { group_by: astr }
        source: xs is _db2_.sql("""SELECT * FROM %{ ${'xa -> { select: * }'} }""")
      `).toLog(error('sql-source-connection-mismatch'));
    });
    test('source from another connection', () => {
      expect(markSource`
        source: xq is _db2_.table('aTable') -> { select: * }
        source: xs is _db_.sql("""SELECT * FROM %{ ${'xq'} }""")
      `).toLog(error('sql-source-connection-mismatch'));
    });
    test('wrong connection and not persistable both report', () => {
      // `a` is a table, so it can never be interpolated, and it is also on
      // the wrong connection. Both complaints belong to the same element, so
      // both are logged.
      expect(markSource`
        source: xs is _db2_.sql("""SELECT * FROM %{ ${'a'} }""")
      `).toLog(
        error('sql-source-connection-mismatch'),
        error('invalid-sql-source-interpolation')
      );
    });
    test('a rejected interpolation does not ask for a schema', () => {
      const translator = model`
        source: xa is _db_.table('aTable') -> { group_by: astr }
        source: xs is _db2_.sql("""SELECT * FROM %{ xa -> { select: * } }""")
      `.translator;
      const response = translator.translate();
      expect(response).not.toHaveProperty('compileSQL');
      expect(response.final).toBe(true);
    });
  });

  describe('single connection references still translate', () => {
    test('a second connection is usable on its own', () => {
      expect(`
        source: xb is _db2_.table('aTable')
        run: xb -> { group_by: astr }
      `).toTranslate();
    });
    test('join within the second connection', () => {
      expect(`
        source: xb is _db2_.table('aTable')
        run: xb extend { join_one: xb2 is _db2_.table('aTable') on astr = xb2.astr }
          -> { group_by: xb2.astr }
      `).toTranslate();
    });
    test('interpolation within the second connection', () => {
      const translator = model`
        source: xa is _db2_.table('aTable') -> { group_by: astr }
        source: xs is _db2_.sql("""SELECT * FROM %{ xa -> { select: * } }""")
      `.translator;
      answerSQLSchemaRequests(translator);
      expect(translator).toTranslate();
    });
  });
});
