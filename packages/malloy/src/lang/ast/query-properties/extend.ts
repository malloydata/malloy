/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {QueryBuilder} from '../types/query-builder';
import {ListOf} from '../types/malloy-element';
import {Join} from '../source-properties/join';
import type {QueryExtendProperty} from '../types/query-extend-property';
import type {QueryPropertyInterface} from '../types/query-property-interface';
import {LegalRefinementStage} from '../types/query-property-interface';

export class ExtendBlock
  extends ListOf<QueryExtendProperty>
  implements QueryPropertyInterface
{
  elementType = 'extendBlock';
  forceQueryClass = undefined;
  queryRefinementStage = LegalRefinementStage.Single;

  queryExecute(executeFor: QueryBuilder): void {
    for (const block of this.list) {
      for (const qel of block.list) {
        if (qel instanceof Join && qel.filtersSource) {
          qel.logError(
            'join-one-where-exists-in-query',
            'join_one_where_exists: is only legal in a source'
          );
        }
        executeFor.inputFS.extendSource(qel);
      }
    }
  }
}
