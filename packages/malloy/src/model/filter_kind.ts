/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {FilterCondition} from './malloy_types';
import {expressionIsCalculation, expressionIsScalar} from './malloy_types';
import {exprWalk} from './utils';

/**
 * What a condition in a query's `filterList` filters. A `where:` reads the
 * source and filters the rows every aggregate reads, ungrouped ones included.
 * A `having:` on a dimension is a scalar too, but reads output fields: it keeps
 * or drops result rows and changes no aggregate. Any other `having:` reads an
 * aggregate. A `qualify:` keeps or drops result rows after window functions
 * have read them.
 */
export type FilterKind = 'where' | 'dimensionHaving' | 'having' | 'qualify';

export function filterKind(cond: FilterCondition): FilterKind | undefined {
  if (cond.isQualify) return 'qualify';
  if (expressionIsCalculation(cond.expressionType)) return 'having';
  if (!expressionIsScalar(cond.expressionType)) return undefined;
  for (const e of exprWalk(cond.e)) {
    if (e.node === 'outputField') return 'dimensionHaving';
  }
  return 'where';
}

/** The translator's error, and the compiler's backstop, for a qualify: in a nested select: */
export const QUALIFY_IN_NESTED_SELECT =
  '`qualify:` is not supported in a nested `select:`; use `where:`, or `group_by:` in the nest';
