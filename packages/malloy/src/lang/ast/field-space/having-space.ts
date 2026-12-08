/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {SourceDef} from '../../../model/malloy_types';
import {expressionIsScalar, hasExpression} from '../../../model/malloy_types';
import type {QueryFieldSpace} from '../types/field-space';
import {FieldName} from '../types/field-space';
import type {LookupResult} from '../types/lookup-result';
import {PassthroughSpace} from './passthrough-space';
import type {QueryOperationSpace} from './query-spaces';
import {SpaceField} from '../types/space-field';
import type {SpaceEntry} from '../types/space-entry';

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
    // A path into an output record the query groups from a source field
    // reads that source field (`group_by: rec; having: rec.a = 2`)
    const head = this.output.entry(path[0].refString);
    const headPath = head && this.groupedSourcePath(head);
    if (path.length > 1 && headPath) {
      const inRecord = this.output
        .inputSpace()
        .lookup([...headPath.map(n => new FieldName(n)), ...path.slice(1)]);
      if (inRecord.found) {
        return inRecord;
      }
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
    const groupedAs = this.output
      .entries()
      .find(([, entry]) => this.groupedSourcePath(entry)?.join('.') === name);
    const fix = groupedAs
      ? `Use '${groupedAs[0]}'`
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

  /** The source field an output dimension is, if it is one */
  private groupedSourcePath(entry: SpaceEntry): string[] | undefined {
    if (
      !(entry instanceof SpaceField) ||
      !expressionIsScalar(entry.typeDesc().expressionType)
    ) {
      return undefined;
    }
    const def = entry.getQueryFieldDef(this.output.inputSpace());
    if (def?.type === 'fieldref') {
      return def.path;
    }
    return def && hasExpression(def) && def.e.node === 'field'
      ? def.e.path
      : undefined;
  }

  isQueryOutputSpace(): boolean {
    return true;
  }

  outputSpace(): QueryOperationSpace {
    return this.output;
  }
}
