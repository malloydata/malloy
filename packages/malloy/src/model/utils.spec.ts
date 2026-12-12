/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {BinaryExpr, Expr} from './malloy_types';
import {exprWalk, generateHash} from './utils';

describe('model/utils', () => {
  it('should generate deterministic hashes', () => {
    const hash1 = generateHash('test-content');
    expect(hash1).toEqual('ab17568f-0362-503d-a9c6-76fb0b203636');
  });
  it('should generate unique hashes', () => {
    const hash1 = generateHash('test-content');
    const hash2 = generateHash('test-content-different');
    expect(hash1).not.toEqual(hash2);
  });
});

describe('exprWalk', () => {
  const num = (n: number): Expr => ({node: 'numberLiteral', literal: `${n}`});
  const label = (e: Expr) => (e.node === 'numberLiteral' ? e.literal : e.node);

  // (1 + 2) * -3
  const times: Expr = {
    node: '*',
    kids: {
      left: {node: '+', kids: {left: num(1), right: num(2)}},
      right: {node: 'unary-', e: num(3)},
    },
  };

  test('post order puts each node after its kids', () => {
    const order = ['1', '2', '+', '3', 'unary-', '*'];
    expect([...exprWalk(times)].map(label)).toEqual(order);
  });

  test('pre order puts each node before its kids', () => {
    const order = ['*', '+', '1', '2', 'unary-', '3'];
    expect([...exprWalk(times, 'pre')].map(label)).toEqual(order);
  });

  test('a consumer which stops early stops the walk', () => {
    // Ten levels of `and`, which count the reads of their kids
    let reads = 0;
    const tree = (depth: number): Expr => {
      if (depth === 0) return num(0);
      const kids = {left: tree(depth - 1), right: tree(depth - 1)};
      const and: BinaryExpr = {
        node: 'and',
        get kids() {
          reads += 1;
          return kids;
        },
      };
      return and;
    };
    const root = tree(10);
    for (const order of ['pre', 'post'] as const) {
      reads = 0;
      for (const e of exprWalk(root, order)) {
        if (e.node === 'numberLiteral') break;
      }
      // The 10 `and`s above the first leaf, of 1,023
      expect(reads).toEqual(10);
    }
  });

  test('walks an `or` chain 10,000 deep', () => {
    let chain = num(0);
    for (let i = 1; i < 10_000; i++) {
      chain = {node: 'or', kids: {left: chain, right: num(i)}};
    }
    const post = [...exprWalk(chain)];
    expect(post.length).toEqual(19_999);
    expect(label(post[0])).toEqual('0');
    expect(post[19_998]).toBe(chain);
    const pre = [...exprWalk(chain, 'pre')];
    expect(pre[0]).toBe(chain);
    expect(label(pre[19_998])).toEqual('9999');
  });
});
