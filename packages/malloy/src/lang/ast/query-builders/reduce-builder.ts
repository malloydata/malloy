/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {
  FilterCondition,
  PartialSegment,
  PipeSegment,
  QueryFieldDef,
  ExpressionType,
  QuerySegment,
  ReduceSegment,
  RefSummary,
} from '../../../model/malloy_types';
import {
  canOrderBy,
  expressionIsAggregate,
  expressionIsAnalytic,
  expressionIsScalar,
  hasExpression,
  isPartialSegment,
  isQuerySegment,
  isReduceSegment,
  isTemporalType,
} from '../../../model/malloy_types';

import {
  filterKind,
  havingReadsUngrouped,
  nestHasOwnGroupSet,
} from '../../../model/utils';
import {ViewField} from '../field-space/view-field';
import {ErrorFactory} from '../error-factory';
import {FieldDefinitionValue} from '../query-items/field-declaration';
import type {SourceFieldSpace} from '../types/field-space';
import {FieldName} from '../types/field-space';
import {Filter} from '../query-properties/filters';
import {Limit} from '../query-properties/limit';
import {Ordering} from '../query-properties/ordering';
import type {QueryProperty} from '../types/query-property';
import type {QueryBuilder} from '../types/query-builder';
import type {QueryOperationSpace} from '../field-space/query-spaces';
import {ReduceFieldSpace} from '../field-space/query-spaces';
import {DefinitionList} from '../types/definition-list';
import type {QueryInputSpace} from '../field-space/query-input-space';
import type {MalloyElement} from '../types/malloy-element';
import {mergeRefSummaries} from '../../composite-source-utils';

function queryFieldName(qf: QueryFieldDef): string {
  if (qf.type === 'fieldref') {
    return qf.path[qf.path.length - 1];
  }
  return qf.name;
}

export abstract class QuerySegmentBuilder implements QueryBuilder {
  order?: Ordering;
  limit?: number;
  alwaysJoins: string[] = [];
  requiredGroupBys: string[] = [];
  abstract inputFS: QueryInputSpace;
  abstract resultFS: QueryOperationSpace;
  abstract readonly type: 'grouping' | 'project';
  filters: FilterCondition[] = [];
  // `having:` reads the output, so it runs in `finalize`, once every output
  // field is defined, wherever it is written
  protected havings: Filter[] = [];

  execute(qp: QueryProperty): void {
    if (qp instanceof Filter && qp.havingClause) {
      this.havings.push(qp);
      return;
    }
    if (qp.queryExecute) {
      qp.queryExecute(this);
      return;
    }
    if (qp instanceof DefinitionList) {
      this.resultFS.pushFields(...qp.list);
    } else if (qp instanceof Limit) {
      if (this.limit) {
        qp.logError(
          'limit-already-specified',
          'Query operation already limited'
        );
      } else {
        this.limit = qp.limit;
      }
    } else if (qp instanceof Ordering) {
      if (this.order) {
        qp.logError(
          'ordering-already-specified',
          'Query operation already sorted'
        );
      } else {
        this.order = qp;
      }
    }
  }

  abstract finalize(fromSeg: PipeSegment | undefined): PipeSegment;

  /** Runs the `having:`s, and returns the conditions they added */
  protected executeHavings(): Set<FilterCondition> {
    const before = this.filters.length;
    for (const having of this.havings) {
      having.queryExecute(this);
    }
    return new Set(this.filters.slice(before));
  }

  get refSummary(): RefSummary | undefined {
    return this.resultFS.refSummary;
  }

  refineFrom(from: PipeSegment | undefined, to: QuerySegment): void {
    if (from && from.type !== 'index' && from.type !== 'raw') {
      if (!this.order && from.orderBy && !from.defaultOrderBy) {
        to.orderBy = from.orderBy;
      }
      if (!this.limit && from.limit) {
        to.limit = from.limit;
      }
      to.isRepeated ||= from.isRepeated;
    }

    if (this.order) {
      to.orderBy = this.order.getOrderBy(this.inputFS);
      delete to.defaultOrderBy;
    }

    if (this.limit) {
      to.limit = this.limit;
    }

    const oldFilters = from?.filterList || [];
    if (this.filters.length > 0 && !oldFilters) {
      to.filterList = this.filters;
    } else if (oldFilters) {
      to.filterList = [...oldFilters, ...this.filters];
    }

    if (this.alwaysJoins.length > 0) {
      to.alwaysJoins = [...this.alwaysJoins];
    }

    const fromRefSummary =
      from && isQuerySegment(from) ? from.refSummary : undefined;
    to.refSummary = mergeRefSummaries(fromRefSummary, this.refSummary);
  }
}

export class ReduceBuilder extends QuerySegmentBuilder implements QueryBuilder {
  inputFS: QueryInputSpace;
  resultFS: ReduceFieldSpace;
  readonly type = 'grouping';

  constructor(
    baseFS: SourceFieldSpace,
    refineThis: PipeSegment | undefined,
    isNestIn: QueryOperationSpace | undefined,
    astEl: MalloyElement
  ) {
    super();
    this.resultFS = new ReduceFieldSpace(baseFS, refineThis, isNestIn, astEl);
    this.inputFS = this.resultFS.inputSpace();
  }

  finalize(fromSeg: PipeSegment | undefined): PipeSegment {
    const havingConditions = this.executeHavings();
    let from: ReduceSegment | PartialSegment | undefined;
    if (fromSeg) {
      if (isReduceSegment(fromSeg) || isPartialSegment(fromSeg)) {
        from = fromSeg;
      } else {
        this.resultFS.logError(
          'incompatible-segment-for-reduce-refinement',
          `Can't refine reduce with ${fromSeg.type}`
        );
        return ErrorFactory.reduceSegment;
      }
    }
    const reduceSegment = this.resultFS.getQuerySegment(from);
    this.refineFrom(from, reduceSegment);
    this.checkCalculateWithHaving(reduceSegment);

    if (reduceSegment.orderBy) {
      // In the modern world, we will ONLY allow names and not numbers in order by lists
      for (const by of reduceSegment.orderBy) {
        if (typeof by.field === 'number') {
          const by_field = reduceSegment.queryFields[by.field - 1];
          if (by_field !== undefined) {
            by.field = queryFieldName(by_field);
          }
        }
      }
    }
    if (reduceSegment.orderBy === undefined || reduceSegment.defaultOrderBy) {
      // In the modern world, we will order all reduce segments with the default ordering
      let usableDefaultOrderField: string | undefined;
      for (const field of reduceSegment.queryFields) {
        const described = this.describeField(field);
        if (described === undefined) {
          continue;
        }
        const fieldType = described.type;
        const fieldAggregate = expressionIsAggregate(described.expressionType);
        const fieldAnalytic = expressionIsAnalytic(described.expressionType);
        const fieldName = queryFieldName(field);
        if (isTemporalType(fieldType) || fieldAggregate) {
          reduceSegment.defaultOrderBy = true;
          reduceSegment.orderBy = [{field: fieldName, dir: 'desc'}];
          usableDefaultOrderField = undefined;
          break;
        }
        if (
          canOrderBy(fieldType) &&
          !fieldAnalytic &&
          !usableDefaultOrderField
        ) {
          usableDefaultOrderField = fieldName;
        }
      }
      if (usableDefaultOrderField) {
        reduceSegment.defaultOrderBy = true;
        reduceSegment.orderBy = [{field: usableDefaultOrderField, dir: 'asc'}];
      }
    }
    // A `having:` needs a `group_by:`. Until one is given, by a refinement,
    // this is not a whole query yet, and a query finished like this is an
    // error (`detectAndRemovePartialStages`)
    if (this.waitsForGroupBy(reduceSegment, havingConditions)) {
      return {...reduceSegment, type: 'partial'};
    }
    return reduceSegment;
  }

  /** The type of an output field of this query, if it can be found */
  private describeField(
    f: QueryFieldDef
  ): {type: string; expressionType: ExpressionType} | undefined {
    if (f.type === 'fieldref') {
      const found = this.inputFS.lookup(f.path.map(n => new FieldName(n)));
      const typeDesc = found.found?.typeDesc();
      return typeDesc
        ? {
            type: typeDesc.type,
            expressionType: typeDesc.expressionType ?? 'scalar',
          }
        : undefined;
    }
    return {
      type: f.type,
      expressionType: (hasExpression(f) && f.expressionType) || 'scalar',
    };
  }

  /** The first stage of a nest in this query's output, if `f` is one */
  private nestFirstStage(f: QueryFieldDef): PipeSegment | undefined {
    if (f.type === 'turtle') {
      return f.pipeline[0];
    }
    if (f.type === 'fieldref') {
      const found = this.inputFS.lookup(f.path.map(n => new FieldName(n)));
      if (found.found instanceof ViewField) {
        return found.found.fieldDef().pipeline[0];
      }
    }
    return undefined;
  }

  private waitsForGroupBy(
    segment: QuerySegment,
    havingConditions: Set<FilterCondition>
  ): boolean {
    const hasHaving =
      havingConditions.size > 0 ||
      (segment.filterList ?? []).some(f => filterKind(f) === 'having');
    return (
      hasHaving &&
      !segment.queryFields.some(f => {
        const described = this.describeField(f);
        return (
          described !== undefined &&
          described.type !== 'turtle' &&
          expressionIsScalar(described.expressionType)
        );
      })
    );
  }

  /**
   * A `having:` that drops rows after the windows of `calculate:` have run
   * (see `havingReadsUngrouped` and `nestHasOwnGroupSet`) can't share a
   * query with a `calculate:`, whose windows would count the dropped rows
   */
  private checkCalculateWithHaving(segment: QuerySegment): void {
    const filters = segment.filterList ?? [];
    if (!filters.some(f => filterKind(f) === 'having')) return;
    const calculation = segment.queryFields.find(f => {
      const described = this.describeField(f);
      return (
        described !== undefined &&
        expressionIsAnalytic(described.expressionType)
      );
    });
    if (calculation === undefined) return;
    const cause = havingReadsUngrouped(filters)
      ? 'a `having:` that reads `all()` or `exclude()`'
      : segment.queryFields.some(f => {
            const first = this.nestFirstStage(f);
            return first !== undefined && nestHasOwnGroupSet(first);
          })
        ? 'a `having:` beside a nest that groups or aggregates'
        : undefined;
    if (cause === undefined) return;
    const entry = this.resultFS.entry(queryFieldName(calculation));
    const at =
      entry instanceof FieldDefinitionValue ? entry.exprDef : this.resultFS;
    at.logError(
      'calculate-with-having',
      `\`calculate:\` can't be used with ${cause}. Move the \`calculate:\` to the next stage: \`-> { calculate: ... }\``
    );
  }
}
