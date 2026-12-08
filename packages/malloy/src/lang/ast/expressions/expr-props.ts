/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {FilterCondition} from '../../../model/malloy_types';
import {
  expressionIsAggregate,
  expressionIsAnalytic,
  expressionIsCalculation,
} from '../../../model/malloy_types';
import {mergeRefSummaries} from '../../composite-source-utils';
import {errorFor} from '../ast-utils';
import * as TDU from '../typedesc-utils';
import {FunctionOrdering} from './function-ordering';
import type {Filter} from '../query-properties/filters';
import {Limit} from '../query-properties/limit';
import {PartitionBy} from './partition_by';
import {mergeGroupedBys, type ExprValue} from '../types/expr-value';
import {ExpressionDef} from '../types/expression-def';
import type {FieldPropStatement} from '../types/field-prop-statement';
import type {FieldSpace} from '../types/field-space';
import {aggregateOperandSpace} from '../types/field-space';
import {ExprFunc} from './expr-func';
import {GroupedBy} from './grouped_by';

export class ExprProps extends ExpressionDef {
  elementType = 'expression with props';
  legalChildTypes = TDU.anyAtomicT;
  constructor(
    readonly expr: ExpressionDef,
    readonly statements: FieldPropStatement[]
  ) {
    super({expr, statements});
  }

  private getFilteredExpression(
    fs: FieldSpace,
    expr: ExprValue,
    wheres: Filter[]
  ): ExprValue {
    if (wheres.length > 0) {
      if (expr.type !== 'error' && expr.value.node === 'outputField') {
        this.expr.logError(
          'output-field-in-aggregate',
          `'${expr.value.name}' is an output field, which a \`where:\` can't filter; repeat the expression that defines it`
        );
        return expr;
      }
      if (!this.expr.supportsWhere(expr)) {
        this.expr.logError(
          'filter-of-non-aggregate',
          'Filtered expression requires an aggregate computation'
        );
        return expr;
      }
      const filterFS = aggregateOperandSpace(fs);
      const filterList: FilterCondition[] = [];
      for (const where of wheres) {
        const testList = where.getFilterList(filterFS);
        if (
          testList.find(cond => expressionIsCalculation(cond.expressionType))
        ) {
          where.logError(
            'aggregate-filter-expression-not-scalar',
            'Cannot filter an expression with an aggregate or analytical computation'
          );
          return expr;
        }
        filterList.push(...testList);
      }
      if (this.typeCheck(this.expr, {...expr, expressionType: 'scalar'})) {
        return {
          ...expr,
          refSummary: mergeRefSummaries(
            expr.refSummary,
            ...filterList.map(f => f.refSummary)
          ),
          value: {
            node: 'filteredExpr',
            kids: {e: expr.value, filterList},
          },
        };
      }
      this.expr.logError(
        'filter-of-non-aggregate',
        `Cannot filter '${expr.expressionType}' data`
      );
      return errorFor('cannot filter type');
    }
    return expr;
  }

  protected computeExpression(fs: FieldSpace): ExprValue {
    const partitionBys: PartitionBy[] = [];
    let limit: Limit | undefined;
    const orderBys: FunctionOrdering[] = [];
    const wheres: Filter[] = [];
    const groupedBys: GroupedBy[] = [];
    for (const statement of this.statements) {
      if (statement instanceof PartitionBy) {
        if (!this.expr.canSupportPartitionBy()) {
          statement.logError(
            'partition-by-of-non-window-function',
            '`partition_by` is not supported for this kind of expression'
          );
        } else {
          partitionBys.push(statement);
        }
      } else if (statement instanceof Limit) {
        if (limit) {
          statement.logError(
            'expression-limit-already-specified',
            'limit already specified'
          );
        } else if (!this.expr.canSupportLimit()) {
          statement.logError(
            'limit-of-non-aggregate-function',
            '`limit` is not supported for this kind of expression'
          );
        } else {
          limit = statement;
        }
      } else if (statement instanceof FunctionOrdering) {
        if (!this.expr.canSupportOrderBy()) {
          statement.logError(
            'order-by-of-non-aggregate-function',
            '`order_by` is not supported for this kind of expression'
          );
        } else {
          orderBys.push(statement);
        }
      } else if (statement instanceof GroupedBy) {
        groupedBys.push(statement);
      } else {
        wheres.push(statement);
      }
    }
    const resultExpr =
      this.expr instanceof ExprFunc
        ? this.expr.getPropsExpression(fs, {
            partitionBys,
            limit,
            orderBys,
          })
        : this.expr.getExpression(fs);
    const filteredExpr = this.getFilteredExpression(fs, resultExpr, wheres);
    return this.getGroupedBys(fs, filteredExpr, groupedBys);
  }

  getGroupedBys(fs: FieldSpace, expr: ExprValue, groupedBys: GroupedBy[]) {
    const groupedByFields: string[] = [];
    for (const requiredGroupBy of groupedBys) {
      for (const field of requiredGroupBy.groupedByFields) {
        const e = field.getField(fs);
        if (e.found === undefined) {
          field.logError(
            'grouped-by-not-found',
            `${field.refString} is not defined`
          );
        } else if (
          expressionIsAnalytic(e.found.typeDesc().expressionType) ||
          expressionIsAggregate(e.found.typeDesc().expressionType)
        ) {
          field.logError(
            'non-scalar-grouped-by',
            '`grouped_by:` field must be a dimension'
          );
        } else {
          groupedByFields.push(field.nameString);
        }
      }
    }
    const allRequiredGroupBys = mergeGroupedBys(
      expr.requiresGroupBy,
      groupedByFields.map(name => ({
        path: [name],
        at: this.location,
      }))
    );

    return {
      ...expr,
      requiresGroupBy: allRequiredGroupBys,
    };
  }
}
