/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {UngroupNode} from '../../../model/malloy_types';
import {
  expressionIsAggregate,
  expressionIsUngroupedAggregate,
  fieldUsageFrom,
} from '../../../model/malloy_types';

import {ReferenceField} from '../field-space/reference-field';
import * as TDU from '../typedesc-utils';
import type {ExprValue} from '../types/expr-value';
import {ExpressionDef} from '../types/expression-def';
import type {FieldName, FieldSpace} from '../types/field-space';
import {aggregateOperandSpace} from '../types/field-space';

export class ExprUngroup extends ExpressionDef {
  legalChildTypes = TDU.anyAtomicT;
  elementType = 'ungroup';
  constructor(
    readonly control: 'all' | 'exclude',
    readonly expr: ExpressionDef,
    readonly fields: FieldName[]
  ) {
    super({expr: expr, fields: fields});
  }

  protected computeExpression(fs: FieldSpace): ExprValue {
    const exprVal = this.expr.getExpression(aggregateOperandSpace(fs));
    if (exprVal.type === 'error') {
      return exprVal;
    }
    if (!expressionIsAggregate(exprVal.expressionType)) {
      return this.expr.loggedErrorExpr(
        'ungroup-of-non-aggregate',
        `${this.control}() expression must be an aggregate`
      );
    }
    if (expressionIsUngroupedAggregate(exprVal.expressionType)) {
      return this.expr.loggedErrorExpr(
        'ungroup-of-ungrouped-aggregate',
        `${this.control}() expression must not already be ungrouped`
      );
    }
    const ungroup: UngroupNode = {
      node: this.control,
      e: exprVal.value,
    };
    const ungroupFields: string[][] = [];
    if (this.typeCheck(this.expr, {...exprVal, expressionType: 'scalar'})) {
      const isExclude = this.control === 'exclude';
      // Every named field must be an output field of this query, or for
      // exclude() of a query it is nested in. In a source, the names are
      // checked where a query names the measure (checkMeasureUngroupings)
      // and again at SQL generation.
      if (fs.isQueryFieldSpace() && this.fields.length > 0) {
        const dstFields: string[] = [];
        for (const mentionedField of this.fields) {
          const found = fs
            .outputSpace()
            .findUngroupedField(mentionedField, isExclude);
          if (found) {
            dstFields.push(mentionedField.refString);
            if (found instanceof ReferenceField) {
              ungroupFields.push(found.fieldRef.list.map(n => n.refString));
            }
          } else {
            const uName = isExclude ? 'exclude()' : 'all()';
            mentionedField.logError(
              'ungroup-field-not-in-output',
              `${uName} '${mentionedField.refString}' is missing from query output`
            );
          }
        }
        ungroup.fields = dstFields;
      } else if (this.fields.length > 0) {
        // Not added to ungroupFields: these are output names, and the
        // required group_by check compares source paths.
        ungroup.fields = this.fields.map(f => f.refString);
      }
      const fieldUsage = fieldUsageFrom(exprVal.refSummary);
      return {
        ...TDU.atomicDef(exprVal),
        expressionType: 'ungrouped_aggregate',
        value: ungroup,
        evalSpace: 'output',
        refSummary: exprVal.refSummary,
        ungroupings: [
          {
            requiresGroupBy: exprVal.requiresGroupBy ?? [],
            fieldUsage,
            ungroupedFields: isExclude ? (ungroupFields ?? []) : '*',
            path: [],
            exclude: isExclude,
            refFields: ungroup.fields,
          },
        ],
      };
    }
    return this.loggedErrorExpr(
      'ungroup-with-non-scalar',
      `${this.control}() incompatible type`
    );
  }
}
