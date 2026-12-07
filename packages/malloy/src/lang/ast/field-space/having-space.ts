/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {SourceDef} from '../../../model/malloy_types';
import {expressionIsScalar, hasExpression} from '../../../model/malloy_types';
import type {FieldName, QueryFieldSpace} from '../types/field-space';
import type {LookupResult} from '../types/lookup-result';
import {PassthroughSpace} from './passthrough-space';
import type {QueryOperationSpace} from './query-spaces';
import {SpaceField} from '../types/space-field';

/**
 * The names a `having:` reads, as in SQL: outside an aggregate, the query's
 * output fields and the source's measures; inside one, the source's fields,
 * which every aggregate reads through `aggregateOperandSpace`.
 */
export class HavingSpace extends PassthroughSpace implements QueryFieldSpace {
  constructor(readonly output: QueryOperationSpace) {
    super(output);
  }

  structDef(): SourceDef {
    return this.output.structDef();
  }

  emptyStructDef(): SourceDef {
    return this.output.emptyStructDef();
  }

  lookup(path: FieldName[]): LookupResult {
    const inOutput = this.output.lookupOutput(path);
    if (inOutput.found) {
      return inOutput;
    }
    const inInput = this.output.inputSpace().lookup(path);
    if (inInput.found === undefined) {
      return inInput;
    }
    // A parameter is a constant, and a measure an aggregate; a dimension
    // has no single value in a result row
    const found = inInput.found;
    if (
      found.refType === 'parameter' ||
      !(found instanceof SpaceField) ||
      !expressionIsScalar(found.typeDesc().expressionType)
    ) {
      return inInput;
    }
    const name = path.map(n => n.refString).join('.');
    // The query may group by this field under another name
    const groupedAs = this.output.entries().find(([, entry]) => {
      if (
        !(entry instanceof SpaceField) ||
        !expressionIsScalar(entry.typeDesc().expressionType)
      ) {
        return false;
      }
      const def = entry.getQueryFieldDef(this.output.inputSpace());
      const e =
        def?.type === 'fieldref'
          ? {node: 'field', path: def.path}
          : def && hasExpression(def)
            ? def.e
            : undefined;
      return e?.node === 'field' && e.path.join('.') === name;
    })?.[0];
    const fix = groupedAs
      ? `Use '${groupedAs}'`
      : 'Use `where:` to filter source rows';
    return {
      error: {
        code: 'source-field-in-having',
        message: `'${name}' is not in the output. ${fix}`,
        at: path[0],
      },
      found: undefined,
    };
  }

  isQueryOutputSpace(): boolean {
    return true;
  }

  outputSpace(): QueryOperationSpace {
    return this.output;
  }
}
