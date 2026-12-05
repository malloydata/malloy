/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type * as Malloy from '@malloydata/malloy-interfaces';
import type {
  Expr,
  FilterClause,
  FilterCondition,
} from '../../../model/malloy_types';
import {
  isAggregateNode,
  exprKids,
  exprMapKids,
  exprWalk,
} from '../../../model/utils';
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
import type {QueryOperationSpace} from '../field-space/query-spaces';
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

  /** The condition, as written in `clause`; a source's own filter is a `where:` */
  filterCondition(
    fs: FieldSpace,
    clause: FilterClause = 'where'
  ): FilterCondition {
    const exprVal = this.expr.getExpression(fs);
    if (exprVal.type !== 'boolean') {
      if (exprVal.type !== 'error') {
        this.expr.logError(
          'non-boolean-filter',
          'Filter expression must have boolean value'
        );
      }
      return {
        node: 'filterCondition',
        clause,
        code: this.exprSrc,
        e: {node: 'false'},
        expressionType: 'scalar',
        refSummary: exprVal.refSummary,
        isSourceFilter: false,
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
    return exprCond;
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
 * The expression with each input field it reads outside an aggregate, which
 * the query groups by, replaced by that output field. In a grouped query,
 * such a field has one value in each row.
 */
function readGroupedFields(e: Expr, grouped: Map<string, string>): Expr {
  if (isAggregateNode(e)) return e;
  if (e.node === 'field') {
    const name = grouped.get(e.path.join('.'));
    return name === undefined ? e : {node: 'outputField', name};
  }
  return exprMapKids(e, kid => readGroupedFields(kid, grouped));
}

/** An input dimension the expression reads outside an aggregate */
function ungroupedDimension(
  e: Expr,
  output: QueryOperationSpace
): string | undefined {
  if (isAggregateNode(e)) return undefined;
  if (e.node === 'field' && output.inputFieldIsDimension(e.path)) {
    return e.path.join('.');
  }
  for (const kid of exprKids(e)) {
    const found = ungroupedDimension(kid, output);
    if (found !== undefined) return found;
  }
  return undefined;
}

export class Filter
  extends ListOf<FilterElement>
  implements QueryPropertyInterface
{
  elementType = 'filter';
  clause: FilterClause = 'where';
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
    const fExpr = filter.filterCondition(fs, this.clause);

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
    }
    return fExpr;
  }

  getFilterList(fs: FieldSpace): FilterCondition[] {
    return this.list
      .map(filter => this.checkedFilterCondition(fs, filter))
      .filter(isNotUndefined);
  }

  queryExecute(executeFor: QueryBuilder) {
    const output = executeFor.resultFS;
    const filterFS =
      this.clause === 'where' ? executeFor.inputFS : executeFor.resultFS;
    for (const filter of this.list) {
      let fExpr = this.checkedFilterCondition(
        filterFS,
        filter,
        executeFor.type
      );
      if (fExpr === undefined) continue;
      if (executeFor.type === 'grouping' && this.clause !== 'where') {
        // As in SQL, a condition on the grouped rows reads an input dimension
        // only inside an aggregate, or where the query groups by it
        const grouped = output.groupedExpressions();
        const e = readGroupedFields(
          fExpr.e,
          new Map(
            grouped.flatMap(g =>
              g.e.node === 'field' ? [[g.e.path.join('.'), g.name]] : []
            )
          )
        );
        const field = ungroupedDimension(e, output);
        if (field !== undefined) {
          const reads =
            this.clause === 'having'
              ? 'output fields and aggregates'
              : 'output fields, aggregates and calculations';
          // An output field computed from it is likely what was meant
          const from = grouped.find(g =>
            [...exprWalk(g.e)].some(
              n => n.node === 'field' && n.path.join('.') === field
            )
          );
          const fix = from
            ? `Use '${from.name}', or \`where:\` to filter source rows`
            : 'Use `where:` to filter source rows, or add the field to `group_by:`';
          filter.logError(
            'source-field-in-grouped-filter',
            `\`${this.clause}:\` can read only ${reads}; '${field}' is not in the output. ${fix}`
          );
          continue;
        }
        fExpr = {...fExpr, e};
      }
      executeFor.filters.push(fExpr);
      executeFor.resultFS.addFieldUserFromFilter(fExpr);
    }
  }
}
