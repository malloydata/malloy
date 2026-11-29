/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

/**
 * Unlike a source, which is a refinement of a namespace, a query
 * is creating a new unrelated namespace. The query starts with a
 * source, which it might modify. This set of fields used to resolve
 * expressions in the query is called the "input space". There is a
 * specialized QuerySpace for each type of query operation.
 */

import type {AccessModifierLabel, SourceDef} from '../../../model';
import type {LookupResult} from '../types/lookup-result';
import type {AtomicFieldDeclaration} from '../query-items/field-declaration';
import {Join} from '../source-properties/join';
import type {
  FieldName,
  QueryFieldSpace,
  SourceFieldSpace,
} from '../types/field-space';
import type {QueryOperationSpace} from './query-spaces';
import {RefinedSpace} from './refined-space';
import type {HiddenJoin} from './join-query-join';

export class QueryInputSpace extends RefinedSpace implements QueryFieldSpace {
  extendList: string[] = [];

  /**
   * Because of circularity concerns this constructor is not typed
   * properly ...
   * @param input The source which might be extended
   * @param queryOutput MUST BE A QuerySpace
   */
  constructor(
    input: SourceDef,
    private queryOutput: QueryOperationSpace,
    public readonly _accessProtectionLevel: AccessModifierLabel,
    private readonly origin?: SourceFieldSpace
  ) {
    super(input);
  }

  lookup(path: FieldName[], accessLevel?: AccessModifierLabel): LookupResult {
    const result = super.lookup(path, accessLevel);
    if (result.error?.code === 'field-not-found') {
      return this.origin?.explainMissing?.(path) ?? result;
    }
    return result;
  }

  extendSource(extendField: Join | AtomicFieldDeclaration): void {
    this.pushFields(extendField);
    if (extendField instanceof Join) {
      this.extendList.push(extendField.name.refString);
    } else {
      this.extendList.push(extendField.defineName);
    }
  }

  /**
   * A query on a join written in the query itself makes its hidden joins in
   * the query's input, as an `extend:` would, so the query's source has them.
   */
  hiddenJoin<T extends HiddenJoin>(
    key: unknown,
    make: (freshName: (base: string) => string) => T
  ): T | undefined {
    const made = super.hiddenJoin(key, make);
    for (const name of made?.names() ?? []) {
      if (!this.extendList.includes(name)) {
        this.extendList.push(name);
      }
    }
    return made;
  }

  isQueryFieldSpace(): this is QueryFieldSpace {
    return true;
  }

  outputSpace() {
    return this.queryOutput;
  }

  inputSpace() {
    return this;
  }

  accessProtectionLevel(): AccessModifierLabel {
    return this._accessProtectionLevel;
  }

  isQueryOutputSpace() {
    return false;
  }
}
