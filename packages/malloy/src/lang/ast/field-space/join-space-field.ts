/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {JoinFieldDef} from '../../../model/malloy_types';
import type {Join} from '../source-properties/join';
import type {FieldSpace} from '../types/field-space';
import type {ParameterSpace} from './parameter-space';
import {StructSpaceField} from './static-space';

export class JoinSpaceField extends StructSpaceField {
  private withOn?: JoinFieldDef;

  constructor(
    readonly parameterSpace: ParameterSpace,
    readonly join: Join,
    forDialect: string,
    forConnection: string,
    private readonly outer: FieldSpace
  ) {
    super(join.getStructDef(parameterSpace), forDialect, forConnection);
  }

  /**
   * The join's definition with its `on:`, which the source's own definition
   * gets only once its fields are translated (`DynamicSpace.structDef`): a
   * field of the same source which reads the `on:`, such as a query on the
   * join, asks for it here. The `on:` is translated in the same space, so
   * once. Asked for inside the `on:` itself, there is none.
   */
  fieldDefWithOn(): JoinFieldDef | undefined {
    if (this.join.translatingOn) return undefined;
    if (this.withOn === undefined) {
      const def = {...this.fieldDef()};
      this.join.translateOn(this.outer, def);
      this.withOn = def;
    }
    return this.withOn;
  }
}
