/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {checkForFieldUsage, flatActiveJoins, model} from './test-translator';
import './parse-expects';
import {isIndexSegment, isQuerySegment} from '../../model';

function activeJoinsOf(src: string) {
  const m = model`${src}`;
  expect(m).toTranslate();
  const segment = m.translator.getQuery(0)?.pipeline[0];
  if (segment === undefined || !isQuerySegment(segment)) {
    throw new Error('expected a query segment');
  }
  return flatActiveJoins(segment.activeJoins);
}

describe('reference summary expansion', () => {
  test('filters on source are reflected in usage', () => {
    const mTest = model`
      run: a extend { where: ai = 1} -> { select: astr }
    `;
    expect(mTest).toTranslate();
    const mq = mTest.translator.getQuery(0);
    const [found, message] = checkForFieldUsage(mq, {path: ['ai']});
    expect(found, message).toBeTruthy();
  });
  test('filters on segment are reflected in usage', () => {
    const mTest = model`
      run: a -> { where: ai = 1; select: astr }
    `;
    expect(mTest).toTranslate();
    const mq = mTest.translator.getQuery(0);
    const [found, message] = checkForFieldUsage(mq, {path: ['ai']});
    expect(found, message).toBeTruthy();
  });
  test('on expressions in joins reflected in field usage', () => {
    const mTest = model`
      source: bintoa is a extend { join_one: b on ai = b.ai }
      query: uses_b is bintoa -> { select: b.astr }
      query: ignore_b is bintoa -> { select: astr }
    `;
    expect(mTest).toTranslate();
    let mq = mTest.translator.getQuery('uses_b');
    let [found, message] = checkForFieldUsage(mq, {path: ['ai']});
    expect(found, message).toBeTruthy();
    mq = mTest.translator.getQuery('ignore_b');
    [found, message] = checkForFieldUsage(mq, {path: ['b', 'ai']});
    expect(found, message).toBeFalsy();
  });
  test('filters on joins reflected in field usage', () => {
    const mTest = model`
      source: bone is b extend { where: ai = 1 }
      source: bintoa is a extend { join_one: b is bone on b.astr = astr }
      query: uses_b is bintoa -> { select: b.af }
      query: ignore_b is bintoa -> { select: af }
    `;
    expect(mTest).toTranslate();
    let mq = mTest.translator.getQuery('uses_b');
    let [found, message] = checkForFieldUsage(mq, {path: ['b', 'ai']});
    expect(found, message).toBeTruthy();
    mq = mTest.translator.getQuery('ignore_b');
    [found, message] = checkForFieldUsage(mq, {path: ['ai']});
    expect(found, message).toBeFalsy();
  });
  test('count with no path reflected in field usage', () => {
    const mTest = model`
      run: a -> { group_by: astr; aggregate: acnt is count() }
    `;
    expect(mTest).toTranslate();
    const mq = mTest.translator.getQuery(0);
    const [found, message] = checkForFieldUsage(mq, {
      path: [],
      uniqueKeyRequirement: true,
    });
    expect(found, message).toBeTruthy();
  });
  test('source count reflected in field usage', () => {
    const mTest = model`
      run: a -> { group_by: astr; aggregate: acnt is source.count() }
    `;
    expect(mTest).toTranslate();
    const mq = mTest.translator.getQuery(0);
    const [found, message] = checkForFieldUsage(mq, {
      path: [],
      uniqueKeyRequirement: true,
    });
    expect(found, message).toBeTruthy();
  });
  test('count with path reflected in field usage', () => {
    const mTest = model`
      run: ab -> { group_by: astr; aggregate: bcnt is b.count() }
    `;
    expect(mTest).toTranslate();
    const mq = mTest.translator.getQuery(0);
    const [found, message] = checkForFieldUsage(mq, {
      path: ['b'],
      uniqueKeyRequirement: true,
    });
    expect(found, message).toBeTruthy();
  });
  test('asymmetric internal with no path reflected in field usage', () => {
    const mTest = model`
      run: a -> { group_by: astr; aggregate: avf_f is avg(af) }
    `;
    expect(mTest).toTranslate();
    const mq = mTest.translator.getQuery(0);
    const [found, message] = checkForFieldUsage(mq, {
      path: [],
      uniqueKeyRequirement: true,
    });
    expect(found, message).toBeTruthy();
  });
  test('asymmetric internal with dotted value reflected in field usage', () => {
    const mTest = model`
      run: a -> { group_by: astr; aggregate: i_info is ai.avg() };
    `;
    expect(mTest).toTranslate();
    const [found, message] = checkForFieldUsage(
      mTest.translator.getQuery(0),
      {path: [], uniqueKeyRequirement: true},
      {path: ['ai']}
    );
    expect(found, message).toBeTruthy();
  });
  test('asymmetric internal with join path to value reflected in field usage', () => {
    const mTest = model`
      run: ab -> { group_by: astr; aggregate: i_info is b.ai.avg() };
    `;
    expect(mTest).toTranslate();
    const [found, message] = checkForFieldUsage(
      mTest.translator.getQuery(0),
      {path: ['b'], uniqueKeyRequirement: true},
      {path: ['b', 'ai']}
    );
    expect(found, message).toBeTruthy();
  });
  test('asymmetric custom function reflected in field usage', () => {
    // non-distinct string_add is asymmetric
    const mTest = model`
      run: a -> { group_by: ai; aggregate: custom_a is string_agg(astr, ',') }
    `;
    expect(mTest).toTranslate();
    const mq = mTest.translator.getQuery(0);
    const [found, message] = checkForFieldUsage(mq, {
      path: [],
      uniqueKeyRequirement: true,
    });
    expect(found, message).toBeTruthy();
  });
  test('pathed dialect asymmetric on value generates value usage and unique usage', () => {
    const mTest = model`
      run: ab -> { group_by: astr; aggregate: i_info is b.ai.stddev() };
    `;
    expect(mTest).toTranslate();
    const [found, message] = checkForFieldUsage(
      mTest.translator.getQuery(0),
      {path: ['b'], uniqueKeyRequirement: true},
      {path: ['b', 'ai']}
    );
    expect(found, message).toBeTruthy();
  });
  test('analytic function call reflected in field usage', () => {
    const mTest = model`
      run: a -> { group_by: ai; calculate: lag_i is lag(ai) }
    `;
    expect(mTest).toTranslate();
    const mq = mTest.translator.getQuery(0);
    const [found, message] = checkForFieldUsage(mq, {
      path: [],
      analyticFunctionUse: true,
    });
    expect(found, message).toBeTruthy();
  });
  test('inline count and calculate preserve uniqueKeyRequirement', () => {
    // When count() and rank() are both inline in the same query, their
    // fieldUsage entries both have path []. The expandRefUsage init loop
    // must not overwrite one with the other.
    const mTest = model`
      run: ab -> {
        group_by: astr
        aggregate: c is count()
        calculate: r is rank()
      }
    `;
    expect(mTest).toTranslate();
    const mq = mTest.translator.getQuery(0);
    let [found, message] = checkForFieldUsage(mq, {
      path: [],
      uniqueKeyRequirement: true,
    });
    expect(found, message).toBeTruthy();
    [found, message] = checkForFieldUsage(mq, {
      path: [],
      analyticFunctionUse: true,
    });
    expect(found, message).toBeTruthy();
  });
  test('predefined count in view with calculate preserves uniqueKeyRequirement', () => {
    // When a predefined measure (count()) is used in a view alongside
    // calculate (rank()), the uniqueKeyRequirement from the measure's
    // field def must survive expansion even though analyticFunctionUse
    // is on the same path.
    const mTest = model`
      source: f is ab extend {
        measure: c is count()
        view: ranking is {
          group_by: astr
          aggregate: c
          calculate: r is rank()
        }
      }
      run: f -> ranking
    `;
    expect(mTest).toTranslate();
    const mq = mTest.translator.getQuery(0);
    let [found, message] = checkForFieldUsage(mq, {
      path: [],
      uniqueKeyRequirement: true,
    });
    expect(found, message).toBeTruthy();
    [found, message] = checkForFieldUsage(mq, {
      path: [],
      analyticFunctionUse: true,
    });
    expect(found, message).toBeTruthy();
  });
  it('transitive joins activated, in order', () => {
    expect(
      activeJoinsOf(`
        source: root is a extend { dimension: id is 1 }
        source: branch is a extend { dimension: id is 1, root_id is 1}
        source: leaf is a extend { dimension: id is 1, branch_id is 1, color is astr}
        source: things is a extend {
          join_many: root on root.id = ai
          join_many: branch on branch.root_id = root.id
          join_many: leaf on leaf.branch_id = branch.id
        }
        run: things -> { group_by: leaf.color }
      `)
    ).toEqual([{path: ['root']}, {path: ['branch']}, {path: ['leaf']}]);
  });
  describe('join order follows what computed fields read', () => {
    it('a join whose on reads a dimension of another join comes after that join', () => {
      expect(
        activeJoinsOf(`
          source: s is a extend {
            join_one: j1 is a on j1.astr = astr
            dimension: j1_str is j1.astr
            join_one: j2 is a on j2.astr = j1_str
          }
          run: s -> { group_by: j2.ai }
        `)
      ).toEqual([{path: ['j1']}, {path: ['j2']}]);
    });
    it('a join whose on reads another join through two dimensions comes after it', () => {
      expect(
        activeJoinsOf(`
          source: s is a extend {
            join_one: j1 is a on j1.astr = astr
            dimension: j1_str is j1.astr
            dimension: j1_str_too is concat(j1_str, '')
            join_one: j2 is a on j2.astr = j1_str_too
          }
          run: s -> { group_by: j2.ai }
        `)
      ).toEqual([{path: ['j1']}, {path: ['j2']}]);
    });
    it('an array a dimension computes from a join is unnested after that join', () => {
      expect(
        activeJoinsOf(`
          source: s is a extend {
            join_one: j1 is a on j1.astr = astr
            dimension: j1_array is j1.astruct
          }
          run: s -> { group_by: j1_array.column }
        `)
      ).toEqual([{path: ['j1']}, {path: ['j1_array']}]);
    });
    it('an array computed through two dimensions from a join is unnested after that join', () => {
      expect(
        activeJoinsOf(`
          source: s is a extend {
            join_one: j1 is a on j1.astr = astr
            dimension: j1_array is j1.astruct
            dimension: j1_array_too is j1_array
          }
          run: s -> { group_by: j1_array_too.column }
        `)
      ).toEqual([{path: ['j1']}, {path: ['j1_array_too']}]);
    });
    it('a join inside another join comes after what its parent reads', () => {
      expect(
        activeJoinsOf(`
          source: with_detail is a extend { join_one: detail is a on true }
          source: s is a extend {
            join_one: prior is a on prior.astr = astr
            join_one: middle is with_detail on middle.astr = prior.astr
            dimension: detail_str is middle.detail.astr
            join_one: last is a on last.astr = detail_str
          }
          run: s -> { select: last.ai }
        `)
      ).toEqual([
        {path: ['prior']},
        {path: ['middle']},
        {path: ['middle', 'detail']},
        {path: ['last']},
      ]);
    });
    it('arrays of the base row are unnested before a right join', () => {
      expect(
        activeJoinsOf(`
          ##! experimental.join_types
          source: s is a extend {
            dimension: computed is [1, 2]
            join_one: r is a right on r.ai = ai
            dimension: from_r is r.astruct
          }
          run: s -> {
            select: r.ai, e is computed.each, c is astruct.column, f is from_r.column
          }
        `)
      ).toEqual([
        {path: ['computed']},
        {path: ['astruct']},
        {path: ['r']},
        {path: ['from_r']},
      ]);
    });
    it('arrays of the base row are unnested before a join holding a right join', () => {
      expect(
        activeJoinsOf(`
          ##! experimental.join_types
          source: s is a extend {
            dimension: computed is [1, 2]
            join_one: j is a extend {
              join_one: r is a right on r.ai = ai
            } on j.ai = ai
          }
          run: s -> { select: j.r.ai, e is computed.each }
        `)
      ).toEqual([{path: ['computed']}, {path: ['j']}, {path: ['j', 'r']}]);
    });
    it("a join reading another join's record column", () => {
      expect(
        activeJoinsOf(`
          source: s is a extend {
            join_one: j1 is a on j1.ai = ai
            join_one: j2 is a on j2.ai = j1.aninline.column
          }
          run: s -> { select: j2.astr }
        `)
      ).toEqual([{path: ['j1']}, {path: ['j1', 'aninline']}, {path: ['j2']}]);
    });
    it("a join reading a record in an array's elements", () => {
      expect(
        activeJoinsOf(`
          source: s is a extend {
            dimension: recs is [{r is {k is ai}}]
            join_one: j is a on j.ai = recs.r.k
          }
          run: s -> { select: j.astr }
        `)
      ).toEqual([{path: ['recs']}, {path: ['recs', 'r']}, {path: ['j']}]);
    });
    describe('a join reading beneath itself', () => {
      it('its own record, and an array', () => {
        expect(
          activeJoinsOf(`
            source: s is a extend {
              join_one: t is a on t.aninline.column = astruct.column
            }
            run: s -> { select: t.astr, e is astruct.column }
          `)
        ).toEqual([
          {path: ['astruct']},
          {path: ['t']},
          {path: ['t', 'aninline']},
        ]);
      });
      it('its own record, and an array through a dimension', () => {
        expect(
          activeJoinsOf(`
            source: s is a extend {
              dimension: e is astruct.column
              join_one: t is a on t.aninline.column = e
            }
            run: s -> { select: t.astr, e }
          `)
        ).toEqual([
          {path: ['astruct']},
          {path: ['t']},
          {path: ['t', 'aninline']},
        ]);
      });
      it('a filtered source reading its own join, and an array', () => {
        expect(
          activeJoinsOf(`
            source: filtered is a extend {
              join_one: c is a on c.ai = ai
              where: c.astr != 'x'
            }
            source: s is a extend {
              join_one: t is filtered on t.ai = astruct.column
            }
            run: s -> { select: t.astr, e is astruct.column }
          `)
        ).toEqual([
          {path: ['astruct']},
          {path: ['t']},
          {path: ['t', 'c'], unmatchedWithParent: true},
        ]);
      });
      it('its own record, and another join through a dimension', () => {
        expect(
          activeJoinsOf(`
            source: s is a extend {
              join_one: u is a on u.ai = ai
              dimension: k is u.ai + 10
              join_one: p is a on p.aninline.column = k
            }
            run: s -> { select: p.astr }
          `)
        ).toEqual([{path: ['u']}, {path: ['p']}, {path: ['p', 'aninline']}]);
      });
      it('a right join reading its own record, beside a computed array', () => {
        expect(
          activeJoinsOf(`
            ##! experimental.join_types
            source: s is a extend {
              dimension: computed is [100, 200]
              join_one: r is a right on r.aninline.column = ai
            }
            run: s -> { select: r.astr, e is computed.each }
          `)
        ).toEqual([
          {path: ['computed']},
          {path: ['r']},
          {path: ['r', 'aninline']},
        ]);
      });
      it('a full join reading its own record, beside a computed array', () => {
        expect(
          activeJoinsOf(`
            ##! experimental.join_types
            source: s is a extend {
              dimension: computed is [100, 200]
              join_one: r is a full on r.aninline.column = ai
            }
            run: s -> { select: r.astr, e is computed.each }
          `)
        ).toEqual([
          {path: ['computed']},
          {path: ['r']},
          {path: ['r', 'aninline']},
        ]);
      });
    });
    it('a composite source joined on another join', () => {
      expect(
        activeJoinsOf(`
          ##! experimental.composite_sources
          source: comp is compose(a, a extend { dimension: extra is 1 })
          source: s is a extend {
            join_one: j1 is a on j1.ai = ai
            join_one: b is comp on b.ai = j1.ai
          }
          run: s -> { select: b.extra }
        `)
      ).toEqual([{path: ['j1']}, {path: ['b']}]);
    });
  });
  it('drill on a view grouped by a joined field activates the join', () => {
    expect(
      activeJoinsOf(`
        source: root is a extend { dimension: id is 1 }
        source: branch is a extend { dimension: id is 1, root_id is 1}
        source: leaf is a extend { dimension: id is 1, branch_id is 1, color is astr}
        source: things is a extend {
          join_many: root on root.id = ai
          join_many: branch on branch.root_id = root.id
          join_many: leaf on leaf.branch_id = branch.id
          view: by_color is { group_by: leaf.color }
        }
        run: things -> { drill: by_color.color = 'red'; select: ai }
      `)
    ).toEqual([
      {path: ['root']},
      {path: ['branch']},
      {path: ['leaf'], inner: true},
    ]);
  });
  it('aggregate over a join activates that join', () => {
    // count() names the join and no field in it, so the reference is the join
    // path itself.  The join still has to be activated, or its `on` clause --
    // and whatever that clause reaches -- is never seen.
    const joinModel = model`
        source: root is a extend { dimension: id is 1 }
        source: branch is a extend { dimension: id is 1, root_id is 1 }
        source: things is a extend {
          join_many: root on root.id = ai
          join_many: branch on branch.root_id = root.id
        }
        run: things -> { aggregate: branch_count is branch.count() }
    `;
    expect(joinModel).toTranslate();
    const mq = joinModel.translator.getQuery(0);
    const segment = mq?.pipeline[0];
    if (segment === undefined || !isQuerySegment(segment)) {
      throw new Error('expected a query segment');
    }
    expect(segment.activeJoins).toEqual([{path: ['root']}, {path: ['branch']}]);
    const [found, message] = checkForFieldUsage(
      mq,
      {path: ['branch', 'root_id']},
      {path: ['root', 'id']}
    );
    expect(found, message).toBeTruthy();
  });
  it('generateds activation for nested join', () => {
    expect(
      activeJoinsOf(`
        source: person0 is a extend {
          dimension: brother_id is 1, parent_id is 1, id is 1, name is astr
        }
        source: person1 is person0 extend {
          join_many: brothers is person0 on brothers.id = brother_id
        }
        source: person is person1 extend {
          join_many: parents is person1 on parents.id = parent_id
          dimension: uncle_name is parents.brothers.name
        }
        run: person -> { group_by: uncle_name }
      `)
    ).toEqual([{path: ['parents']}, {path: ['parents', 'brothers']}]);
  });
  it('with joins generate both references', () => {
    const joinModel = model`
      source: hasKey is a extend { primary_key: ai }
      source: withJoin is a extend { join_one: b is hasKey with ai }
      run: withJoin -> { select: b.astr }
    `;
    expect(joinModel).toTranslate();
    const mq = joinModel.translator.getQuery(0);
    const [found, message] = checkForFieldUsage(
      mq,
      {path: ['ai']},
      {path: ['b', 'ai']}
    );
    expect(found, message).toBeTruthy();
  });
  it('nested query unique key requirements propagate to parent', () => {
    const nestedModel = model`
      run: a -> {
        group_by: ai
        nest: by_ASTR is {
          group_by: astr_upper is upper(astr)
          nest: by_astr is {
            group_by: astr
            aggregate: str_count is astr.count()
          }
        }
      }
    `;
    expect(nestedModel).toTranslate();
    const mq = nestedModel.translator.getQuery(0);
    expect(mq).toBeDefined();
    const [found, message] = checkForFieldUsage(mq, {
      path: ['astr'],
      uniqueKeyRequirement: true,
    });
    expect(found, message).toBeTruthy();
  });
  it('unique key requirement preserved when path referenced before usage', () => {
    const m = model`
    source: data is a extend {
      dimension: items is [
        {name is 'A', value is 1},
        {name is 'B', value is 2}
      ]
      measure: item_count is items.count()
    }

    run: data -> {
      group_by: items.name
      aggregate: item_count
    }
  `;

    expect(m).toTranslate();
    const query = m.translator.getQuery(0);
    const [found, message] = checkForFieldUsage(query, {
      path: ['items'],
      uniqueKeyRequirement: true,
    });
    expect(found, message).toBeTruthy();
  });
  it('index with array wildcard generates correct field usage', () => {
    const m = model`
    source: ga_data is a extend {
      dimension: hits is [
        {page is {pageTitle is 'Home'}, dataSource is 'web'},
        {page is {pageTitle is 'About'}, dataSource is 'app'}
      ]
      dimension: totals is {revenue is 100}
    }

    run: ga_data -> {
      index: hits.*, totals.*
    }
  `;

    expect(m).toTranslate();
    const query = m.translator.getQuery(0);
    expect(query).toBeDefined();

    const segment = query!.pipeline[0];
    if (isIndexSegment(segment)) {
      const hasHitsInActiveJoins = segment.activeJoins?.some(
        usage => usage.path.length === 1 && usage.path[0] === 'hits'
      );
      expect(hasHitsInActiveJoins).toBeTruthy();
    }
  });

  test('nested turtle with multi-stage pipeline expands all stage dependencies', () => {
    const mTest = model`
    run: a -> {
      group_by: ai
      nest: by_elevation is {
        aggregate: bin_size is (max(af) - min(af)) / 30
        nest: data is {
          group_by: af
          aggregate: row_count is count()
        }
      } -> {
        group_by: elevation is floor(data.af / bin_size) * bin_size + bin_size / 2
        aggregate: total_count is data.row_count.sum()
      }
    }
  `;

    expect(mTest).toTranslate();
    const mq = mTest.translator.getQuery(0);

    const firstSegment = mq!.pipeline[0];
    if (isQuerySegment(firstSegment)) {
      const byElevationField = firstSegment.queryFields.find(
        f =>
          f.type === 'turtle' &&
          (f.as === 'by_elevation' || f.name === 'by_elevation')
      );

      expect(byElevationField).toBeDefined();

      if (
        byElevationField?.type === 'turtle' &&
        byElevationField.pipeline.length > 1
      ) {
        const secondStage = byElevationField.pipeline[1];

        if (secondStage.type !== 'raw') {
          expect(secondStage.expandedFieldUsage).toBeDefined();

          const hasDataInActiveJoins = secondStage.activeJoins?.some(
            usage => usage.path.length === 1 && usage.path[0] === 'data'
          );

          expect(hasDataInActiveJoins).toBeTruthy();
        }
      }
    }
  });

  test('coalesce across joined sources', () => {
    const query = model`
      source: c is a
      source: abc is a extend {
        join_one: c with astr
        join_one: b with astr
      }
      run: abc -> {
        select:
          result1 is null ?? af ?? b.af ?? c.af
      }
    `;
    expect(query).toTranslate();
    const mq = query.translator.getQuery(0);
    expect(mq).toBeDefined();
    let [found, message] = checkForFieldUsage(mq, {path: ['af']});
    expect(found, message).toBeTruthy();
    [found, message] = checkForFieldUsage(mq, {path: ['b', 'af']});
    expect(found, message).toBeTruthy();
    [found, message] = checkForFieldUsage(mq, {path: ['c', 'af']});
    expect(found, message).toBeTruthy();
  });

  test('composite with renamed field resolves correctly', () => {
    // When a composite input renames a field (airport_code is code),
    // querying the renamed field should resolve to that input without
    // also requiring the original field name.
    const m = model`
      ##! experimental.composite_sources
      source: ap is _db_.table('malloytest.airports')
      source: state_facts is ap extend {
        dimension: state_pop is 1
      }
      source: my_airports is ap extend {
        rename: airport_code is code
      }
      source: comp is compose(state_facts, my_airports)
      run: comp -> { select: airport_code, state }
    `;
    expect(m).toTranslate();
  });
});
