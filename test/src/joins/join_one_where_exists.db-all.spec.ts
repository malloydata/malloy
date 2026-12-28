/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {testDatabase} from '../test_database';
import '@malloydata/malloy/test/matchers';
import {extendTestModel, mkTestModel} from '@malloydata/malloy/test';
import '../util/db-jest-matchers';

afterAll(() => testDatabase.shutdown());

// Products 1 and 2 are stocked; product 3 is not. Items 3 and 4 are for
// product 3, and item 5 is for product 9, which does not exist. Orders 2
// and 3 are for those unstocked items.
const tables = mkTestModel(testDatabase, {
  product_rows: [
    {id: 1, name: 'one'},
    {id: 2, name: 'two'},
    {id: 3, name: 'three'},
  ],
  stock: [
    {product_id: 1, on_hand: 10},
    {product_id: 2, on_hand: 5},
  ],
  item_rows: [
    {id: 1, product_id: 1},
    {id: 2, product_id: 2},
    {id: 3, product_id: 3},
    {id: 4, product_id: 3},
    {id: 5, product_id: 9},
  ],
  order_rows: [
    {id: 1, item_id: 1},
    {id: 2, item_id: 3},
    {id: 3, item_id: 5},
  ],
});
const data = `
  source: products is product_rows extend { primary_key: id }
  source: order_items is item_rows extend { primary_key: id }
`;

// The same model written two ways: the pattern which works today, and the
// declaration which is the same thing in one line.
const models = {
  'join_one and where': `${data}
    source: in_stock is products extend {
      join_one: s is stock on s.product_id = id
      where: s.product_id is not null
    }
    source: items is order_items extend {
      join_one: ip is in_stock on ip.id = product_id
    }
  `,
  'join_one_where_exists': `${data}
    source: in_stock is products extend {
      join_one_where_exists: s is stock on s.product_id = id
    }
    source: items is order_items extend {
      join_one: ip is in_stock on ip.id = product_id
    }
  `,
  'join_one_where_exists with a key': `${data}
    source: keyed_stock is stock extend { primary_key: product_id }
    source: in_stock is products extend {
      join_one_where_exists: s is keyed_stock with id
    }
    source: items is order_items extend {
      join_one: ip is in_stock on ip.id = product_id
    }
  `,
};

describe.each(Object.entries(models))('%s', (_name, modelText) => {
  const model = extendTestModel(tables, modelText);

  test('the filtered source has only the stocked products', async () => {
    await expect('run: in_stock -> { aggregate: n is count() }').toMatchResult(
      model,
      {n: 2}
    );
  });

  test('a query which does not read the join still filters', async () => {
    await expect(
      'run: in_stock -> { group_by: name; order_by: name }'
    ).toEqualResult(model, [{name: 'one'}, {name: 'two'}]);
  });

  test('joining the filtered source keeps every row of the outer source', async () => {
    await expect(
      'run: items -> { aggregate: n is count(), stocked is ip.count() }'
    ).toMatchResult(model, {n: 5, stocked: 2});
  });

  test('reading the filtered join below the outer source keeps its rows', async () => {
    await expect(
      `run: items -> {
          group_by: ip.name
          aggregate: n is count(), on_hand is ip.s.on_hand.sum()
          order_by: n desc, name
        }`
    ).toEqualResult(model, [
      {name: null, n: 3, on_hand: 0},
      {name: 'one', n: 1, on_hand: 10},
      {name: 'two', n: 1, on_hand: 5},
    ]);
  });

  test('a where on the outer query through the filtered join', async () => {
    await expect(
      `run: items -> {
          where: ip.s.on_hand > 6
          aggregate: n is count()
        }`
    ).toMatchResult(model, {n: 1});
  });

  // One more source above: the filter is two joins down from the query's
  // source, and still keeps none of its rows from it.
  test('two levels above the filtered source', async () => {
    await expect(
      `source: orders is order_rows extend {
          join_one: it is items on it.id = item_id
        }
        run: orders -> {
          aggregate: n is count(), stocked is it.ip.count()
        }`
    ).toMatchResult(model, {n: 3, stocked: 1});
  });
});
