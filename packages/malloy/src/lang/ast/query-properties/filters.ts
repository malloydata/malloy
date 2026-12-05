/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type * as Malloy from '@malloydata/malloy-interfaces';
import type {
  EvalSpace,
  FilterClause,
  FilterCondition,
} from '../../../model/malloy_types';
import {
  expressionInvolvesAggregate,
  expressionIsAggregate,
  expressionIsAnalytic,
} from '../../../model/malloy_types';
import {isNotUndefined} from '../../utils';
import {ExprCompare, ExprEquality} from '../expressions/expr-compare';
import {ExprIdReference} from '../expressions/expr-id-reference';
import {ExprIsNull, ExprNULL} from '../expressions/expr-null';
import type {FieldReference} from '../query-items/field-references';

import type {ExpressionDef} from '../types/expression-def';
import type {FieldSpace} from '../types/field-space';
import {isLiteral, type Literal} from '../types/literal';
import {ListOf, MalloyElement} from '../types/malloy-element';
import type {QueryBuilder} from '../types/query-builder';
import type {QueryPropertyInterface} from '../types/query-property-interface';
import {LegalRefinementStage} from '../types/query-property-interface';
import {ExprFilterExpression} from '../expressions/expr-filter-expr';

export class FilterElement extends MalloyElement {
  elementType = 'filterElement';
  constructor(
    readonly expr: ExpressionDef,
    readonly exprSrc: string
  ) {
    super({expr: expr});
  }

  private getStableFilter(): Malloy.Filter | undefined {
    if (
      this.expr instanceof ExprEquality &&
      this.expr.op === '=' &&
      isLiteral(this.expr.right)
    ) {
      const lhs = this.expr.left.drillExpression();
      if (lhs === undefined) return undefined;
      return {
        kind: 'literal_equality',
        expression: lhs,
        value: this.expr.right.getStableLiteral(),
      };
    } else if (this.expr instanceof ExprIsNull && this.expr.op === '=') {
      const lhs = this.expr.expr.drillExpression();
      if (lhs === undefined) return undefined;
      return {
        kind: 'literal_equality',
        expression: lhs,
        value: {kind: 'null_literal'},
      };
    } else if (
      this.expr instanceof ExprCompare &&
      this.expr.op === '~' &&
      this.expr.right instanceof ExprFilterExpression
    ) {
      const lhs = this.expr.left.drillExpression();
      if (lhs === undefined) return undefined;
      return {
        kind: 'filter_string',
        expression: lhs,
        filter: this.expr.right.filterText,
      };
    }
    return undefined;
  }

  /** The condition as a `where:`, such as a source's own filter */
  filterCondition(fs: FieldSpace): FilterCondition {
    return this.conditionOf(fs, 'where').condition;
  }

  /**
   * The condition, and its `evalSpace`: whether it reads the query's input,
   * or only its output and constants
   */
  conditionOf(
    fs: FieldSpace,
    clause: FilterClause
  ): {
    condition: FilterCondition;
    evalSpace: EvalSpace;
  } {
    const exprVal = this.expr.getExpression(fs);
    const evalSpace = exprVal.evalSpace;
    if (exprVal.type !== 'boolean') {
      if (exprVal.type !== 'error') {
        this.expr.logError(
          'non-boolean-filter',
          'Filter expression must have boolean value'
        );
      }
      return {
        condition: {
          node: 'filterCondition',
          clause,
          code: this.exprSrc,
          e: {node: 'false'},
          expressionType: 'scalar',
          refSummary: exprVal.refSummary,
          isSourceFilter: false,
        },
        evalSpace,
      };
    }
    const stableFilter = this.getStableFilter();
    const exprCond: FilterCondition = {
      node: 'filterCondition',
      clause,
      code: this.exprSrc,
      e: exprVal.value,
      expressionType: exprVal.expressionType,
      refSummary: exprVal.refSummary,
      stableFilter,
      isSourceFilter: false,
    };
    if (exprVal.ungroupings !== undefined) {
      exprCond.ungroupings = exprVal.ungroupings;
    }
    return {condition: exprCond, evalSpace};
  }

  filterExpressionFilter():
    | {
        reference: FieldReference;
        filterExpression: string;
      }
    | undefined {
    if (
      this.expr instanceof ExprCompare &&
      this.expr.op === '~' &&
      this.expr.left instanceof ExprIdReference &&
      this.expr.right instanceof ExprFilterExpression
    ) {
      return {
        reference: this.expr.left.fieldReference,
        filterExpression: this.expr.right.filterText,
      };
    }
    return undefined;
  }

  drillFilter():
    | {
        reference: FieldReference;
        value: Literal;
      }
    | undefined {
    if (
      this.expr instanceof ExprEquality &&
      this.expr.op === '=' &&
      this.expr.left instanceof ExprIdReference &&
      isLiteral(this.expr.right)
    ) {
      return {
        reference: this.expr.left.fieldReference,
        value: this.expr.right as Literal,
      };
    }
    // `drill: view.field is null` names the same cell as `= null`
    if (
      this.expr instanceof ExprIsNull &&
      this.expr.op === '=' &&
      this.expr.expr instanceof ExprIdReference
    ) {
      const value = new ExprNULL();
      this.has({value});
      return {reference: this.expr.expr.fieldReference, value};
    }
    return undefined;
  }
}

/**
 * `where:` filters rows before they are grouped, `having:` filters grouped
 * rows before window functions run, and `qualify:` filters after them.
 */
export type {FilterClause};

export class Filter
  extends ListOf<FilterElement>
  implements QueryPropertyInterface
{
  elementType = 'filter';
  clause?: FilterClause;
  forceQueryClass = undefined;
  queryRefinementStage = LegalRefinementStage.Head;

  setClause(clause: FilterClause) {
    this.clause = clause;
    this.elementType = clause;
    this.queryRefinementStage =
      clause === 'where'
        ? LegalRefinementStage.Head
        : LegalRefinementStage.Tail;
  }

  protected checkedFilterCondition(
    fs: FieldSpace,
    filter: FilterElement,
    queryType?: QueryBuilder['type']
  ): FilterCondition | undefined {
    const {condition: fExpr, evalSpace} = filter.conditionOf(
      fs,
      this.clause ?? 'where'
    );

    // Aggregates are ALSO checked at SQL generation time, but checking
    // here allows better reflection of errors back to user.
    const isAggregate = expressionIsAggregate(fExpr.expressionType);
    const isAnalytic = expressionIsAnalytic(fExpr.expressionType);
    if (this.clause === 'having') {
      if (isAnalytic) {
        filter.logError(
          'analytic-in-having',
          'Analytic expressions are not allowed in `having:`; use `qualify:`'
        );
        return;
      }
    } else if (this.clause === 'where') {
      if (isAnalytic) {
        filter.logError(
          'analytic-in-where',
          'Analytic expressions are not allowed in `where:`'
        );
        return;
      } else if (isAggregate) {
        filter.logError(
          'aggregate-in-where',
          'Aggregate expressions are not allowed in `where:`; use `having:`'
        );
      }
    } else if (this.clause === 'qualify') {
      if (
        queryType === 'project' &&
        expressionInvolvesAggregate(fExpr.expressionType)
      ) {
        filter.logError(
          'aggregate-in-select-qualify',
          'Aggregate expressions are not allowed in `qualify:` in a `select:`'
        );
        return;
      }
      if (queryType === 'grouping' && evalSpace === 'input') {
        filter.logError(
          'input-in-grouped-qualify',
          '`qualify:` in a query with `group_by:` or `aggregate:` can read only output fields, aggregates and calculations; add the field to `group_by:`'
        );
        return;
      }
    }
    return fExpr;
  }

  getFilterList(fs: FieldSpace): FilterCondition[] {
    return this.list
      .map(filter => this.checkedFilterCondition(fs, filter))
      .filter(isNotUndefined);
  }

  queryExecute(executeFor: QueryBuilder) {
    const filterFS =
      this.clause === 'having' || this.clause === 'qualify'
        ? executeFor.resultFS
        : executeFor.inputFS;
    for (const filter of this.list) {
      const fExpr = this.checkedFilterCondition(
        filterFS,
        filter,
        executeFor.type
      );
      if (fExpr !== undefined) {
        executeFor.filters.push(fExpr);
        executeFor.resultFS.addFieldUserFromFilter(fExpr);
      }
    }
  }
}
