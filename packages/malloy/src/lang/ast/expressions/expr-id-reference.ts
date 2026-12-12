/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {FieldUsage} from '../../../model/malloy_types';
import {expressionIsAggregate, mkRefSummary} from '../../../model/malloy_types';
import type {ExprValue} from '../types/expr-value';
import type {FieldReference} from '../query-items/field-references';
import type {FieldSpace} from '../types/field-space';
import {ExpressionDef} from '../types/expression-def';
import type * as Malloy from '@malloydata/malloy-interfaces';

export class ExprIdReference extends ExpressionDef {
  elementType = 'ExpressionIdReference';
  constructor(readonly fieldReference: FieldReference) {
    super();
    this.has({fieldPath: fieldReference});
  }

  get refString(): string {
    return this.fieldReference.refString;
  }

  drillExpression(): Malloy.Expression | undefined {
    return {
      kind: 'field_reference',
      name: this.fieldReference.nameString,
      path: this.fieldReference.path.slice(0, -1),
    };
  }

  protected computeExpression(fs: FieldSpace): ExprValue {
    const def = this.fieldReference.getField(fs);
    if (def.found) {
      // TODO Currently the join usage is always equivalent to the reference path here;
      // if/when we add namespaces, this will not be the case, and we will need to get the
      // join path from `getField` / `lookup`
      const fieldUsage: FieldUsage =
        def.found.refType === 'field'
          ? [
              {
                path: this.fieldReference.list.map(n => n.name),
                at: this.fieldReference.location,
              },
            ]
          : [];
      const td = def.found.typeDesc();
      const refSummary = mkRefSummary({fieldUsage: fieldUsage});
      if (def.isOutputField) {
        return {
          ...td,
          // TODO what about literal??
          evalSpace: td.evalSpace === 'constant' ? 'constant' : 'output',
          value: {node: 'outputField', name: this.refString},
          refSummary,
        };
      }
      if (fs.isQueryFieldSpace()) {
        fs.outputSpace().checkMeasureUngroupings(
          this.refString,
          td.ungroupings,
          this.fieldReference
        );
      }
      const value = {
        node: def.found.refType,
        path: this.fieldReference.path,
        at: this.fieldReference.location,
      };
      // We think that aggregates are more 'output' like, but maybe we will reconsider that...
      const evalSpace = expressionIsAggregate(td.expressionType)
        ? 'output'
        : td.evalSpace;
      return {
        ...td,
        value,
        evalSpace,
        refSummary,
        requiresGroupBy: undefined,
      };
    }
    return this.loggedErrorExpr(def.error.code, def.error.message);
  }
}
