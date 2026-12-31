/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {coalesceCountReadback, generateHash} from './utils';
import type {Expr} from './malloy_types';

const countExpr: Expr = {
  node: 'aggregate',
  function: 'count',
  e: {node: ''},
};
const allCountExpr: Expr = {node: 'all', e: countExpr};
const excludeCountExpr: Expr = {node: 'exclude', e: countExpr, fields: []};
const sumExpr: Expr = {
  node: 'aggregate',
  function: 'sum',
  e: {node: 'field', path: ['x']},
};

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

  describe('coalesceCountReadback', () => {
    it('coalesces any count when there are no grouping dimensions', () => {
      expect(coalesceCountReadback(countExpr, false)).toBe(true);
      expect(coalesceCountReadback(allCountExpr, false)).toBe(true);
      expect(coalesceCountReadback(excludeCountExpr, false)).toBe(true);
    });

    it('coalesces only bare counts when the query has grouping dimensions', () => {
      expect(coalesceCountReadback(countExpr, true)).toBe(true);
      expect(coalesceCountReadback(allCountExpr, true)).toBe(false);
      expect(coalesceCountReadback(excludeCountExpr, true)).toBe(false);
    });

    it('does not coalesce non-count aggregates', () => {
      expect(coalesceCountReadback(sumExpr, false)).toBe(false);
      expect(coalesceCountReadback(sumExpr, true)).toBe(false);
    });
  });
});
