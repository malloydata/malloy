/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {QueryStruct} from './query_node';
import {QueryFieldBoolean} from './query_node';
import {getDialectFieldList} from './utils';
import type {JoinRelationship} from './malloy_types';

import {isSourceDef, isJoined} from './malloy_types';
import type {DialectFieldList} from '../dialect';

export class JoinInstance {
  uniqueKeyRequirement = false;
  makeUniqueKey = false;
  leafiest = false;
  // The segment's filters keep no row in which this join is unmatched
  // (`ActiveJoin.inner`), so it is written INNER.
  inner = false;
  // Written inside parentheses with its children (`ActiveJoin.unit`).
  unit = false;
  // Its `on` reads one of its children, or something beneath one
  // (`ActiveJoin.onReadsItsJoins`).
  onReadsItsJoins = false;
  // The joined result can have rows with no row from this source, as an
  // outer join writes where nothing matched. A join declared inner is not
  // told apart, which costs it a key test that is always true.
  canBeUnmatched = false;
  joinFilterConditions?: QueryFieldBoolean[];
  children: JoinInstance[] = [];
  constructor(
    public queryStruct: QueryStruct,
    public alias: string,
    public parent: JoinInstance | undefined
  ) {
    if (parent) {
      parent.children.push(this);
    }

    // convert the filter list into a list of boolean fields so we can
    //  generate dependancies and code for them.
    const sd = this.queryStruct.structDef;
    if (isSourceDef(sd) && sd.filterList) {
      this.joinFilterConditions = sd.filterList.map(
        filter =>
          new QueryFieldBoolean(
            {
              type: 'boolean',
              name: 'ignoreme',
              e: filter.e,
            },
            this.queryStruct
          )
      );
    }
  }

  /** The innermost unit this join is inside, not counting itself. */
  enclosingUnit(): JoinInstance | undefined {
    let above = this.parent;
    while (above !== undefined && !above.unit) above = above.parent;
    return above;
  }

  parentRelationship(): 'root' | JoinRelationship {
    if (this.queryStruct.parent === undefined) {
      return 'root';
    }
    const thisStruct = this.queryStruct.structDef;
    if (isJoined(thisStruct)) {
      switch (thisStruct.join) {
        case 'one':
          return 'many_to_one';
        case 'cross':
          return 'many_to_many';
        case 'many':
          return 'one_to_many';
      }
    }
    throw new Error(
      `Internal error unknown relationship type to parent for ${this.queryStruct.structDef.name}`
    );
  }

  // A right or full join can leave the sources before it unmatched. Every
  // aggregate then takes the fanned-out form, which is correct but more than
  // the unmatched rows alone require.
  forceAllSymmetricCalculations(): boolean {
    if (this.queryStruct.parent === undefined) {
      return false;
    }
    const thisStruct = this.queryStruct.structDef;
    if (isJoined(thisStruct)) {
      return (
        thisStruct.matrixOperation === 'right' ||
        thisStruct.matrixOperation === 'full'
      );
    }
    return false;
  }

  // postgres unnest needs to know the names of the physical fields.
  getDialectFieldList(): DialectFieldList {
    return getDialectFieldList(
      this.queryStruct.structDef,
      this.queryStruct.dialect
    );
  }
}
