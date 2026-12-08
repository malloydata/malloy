/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {SourceDef} from '../../../model/malloy_types';
import type {FieldName, SourceFieldSpace} from '../types/field-space';
import type {LookupResult} from '../types/lookup-result';
import {PassthroughSpace} from './passthrough-space';
import type {QueryOperationSpace} from './query-spaces';

/**
 * What an aggregate's operands read in a query: the query's input, as in
 * SQL, with an error that says so when a name is one of the query's output
 * fields. See `aggregateOperandSpace`.
 */
export class AggregateOperandSpace extends PassthroughSpace {
  constructor(readonly output: QueryOperationSpace) {
    super(output.inputSpace());
  }

  structDef(): SourceDef {
    return this.output.inputSpace().structDef();
  }

  emptyStructDef(): SourceDef {
    return this.output.inputSpace().emptyStructDef();
  }

  lookup(path: FieldName[]): LookupResult {
    const result = this.output.inputSpace().lookup(path);
    if (result.found === undefined && this.output.lookupOutput(path).found) {
      const name = path.map(n => n.refString).join('.');
      return {
        error: {
          code: 'output-field-in-aggregate',
          message: `'${name}' is an output field; inside an aggregate, use the source field it is built from`,
          at: path[0],
        },
        found: undefined,
      };
    }
    return result;
  }

  isQueryOutputSpace(): boolean {
    return false;
  }

  outputSpace(): QueryOperationSpace {
    return this.output;
  }

  inputSpace(): SourceFieldSpace {
    return this;
  }
}
