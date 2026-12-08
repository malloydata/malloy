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
    if (!this.isPartial()) {
      this.checkHavingHasGroupBy(reduceSegment, havingConditions);
    }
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
        let fieldAggregate = false;
        let fieldAnalytic = false;
        let fieldType: string;
        const fieldName = queryFieldName(field);
        if (field.type === 'fieldref') {
          const lookupPath = field.path.map(el => new FieldName(el));
          const refField = this.inputFS.lookup(lookupPath).found;
          if (refField) {
            const typeDesc = refField.typeDesc();
            fieldType = typeDesc.type;
            fieldAggregate = expressionIsAggregate(typeDesc.expressionType);
            fieldAnalytic = expressionIsAnalytic(typeDesc.expressionType);
          } else {
            continue;
          }
        } else {
          fieldType = field.type;
          fieldAggregate =
            hasExpression(field) && expressionIsAggregate(field.expressionType);
          fieldAnalytic =
            hasExpression(field) && expressionIsAnalytic(field.expressionType);
        }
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
    return reduceSegment;
  }

  /** A view with no query type yet, which a refinement completes */
  protected isPartial(): boolean {
    return false;
  }

  /** Is `f` a nest which gets a group set of its own (`nestHasOwnGroupSet`)? */
  private nestHasOwnGroupSet(f: QueryFieldDef): boolean {
    if (f.type === 'turtle') {
      return nestHasOwnGroupSet(f.pipeline[0]);
    }
    if (f.type === 'fieldref') {
      const found = this.inputFS.lookup(f.path.map(n => new FieldName(n)));
      return (
        found.found instanceof ViewField &&
        nestHasOwnGroupSet(found.found.fieldDef().pipeline[0])
      );
    }
    return false;
  }

  /** What an output field of this query is */
  private fieldKind(
    f: QueryFieldDef
  ): 'dimension' | 'aggregate' | 'calculation' | 'nest' {
    let type: string | undefined;
    let expressionType: ExpressionType | undefined;
    if (f.type === 'fieldref') {
      const found = this.inputFS.lookup(f.path.map(n => new FieldName(n)));
      const typeDesc = found.found?.typeDesc();
      type = typeDesc?.type;
      expressionType = typeDesc?.expressionType;
    } else {
      type = f.type;
      expressionType = hasExpression(f) ? f.expressionType : 'scalar';
    }
    if (type === 'turtle') return 'nest';
    if (expressionIsAnalytic(expressionType)) return 'calculation';
    if (expressionIsScalar(expressionType)) return 'dimension';
    return 'aggregate';
  }

  /**
   * A `having:` needs a `group_by:`. A view must be a whole query, so a view
   * which a refinement would give a `group_by:` is refused too.
   */
  private checkHavingHasGroupBy(
    segment: QuerySegment,
    havingConditions: Set<FilterCondition>
  ): void {
    if (havingConditions.size === 0) return;
    if (!segment.queryFields.some(f => this.fieldKind(f) === 'dimension')) {
      (this.havings[0] ?? this.resultFS).logError(
        'having-without-group-by',
        "This query has no `group_by:`, so it can't have a `having:`. Add a `group_by:`, or move the `having:` into the nest it should filter"
      );
      segment.filterList = segment.filterList?.filter(
        f => !havingConditions.has(f)
      );
    }
  }

  /**
   * A `having:` in a result with a nest, or one that reads `all()` or
   * `exclude()`, drops rows after the windows of `calculate:` have run
   * (see `havingReadsUngrouped`), so they would count the dropped rows
   */
  private checkCalculateWithHaving(segment: QuerySegment): void {
    const filters = segment.filterList ?? [];
    if (!filters.some(f => filterKind(f) === 'having')) return;
    const kinds = segment.queryFields.map(f => this.fieldKind(f));
    const calculation = segment.queryFields[kinds.indexOf('calculation')];
    if (calculation === undefined) return;
    const cause = havingReadsUngrouped(filters)
      ? 'a `having:` that reads `all()` or `exclude()`'
      : segment.queryFields.some(f => this.nestHasOwnGroupSet(f))
        ? 'a `having:` beside a nest that groups or aggregates'
        : undefined;
    if (cause !== undefined) {
      const entry = this.resultFS.entry(queryFieldName(calculation));
      const at =
        entry instanceof FieldDefinitionValue ? entry.exprDef : this.resultFS;
      at.logError(
        'calculate-with-having',
        `\`calculate:\` can't be used with ${cause}. Move the \`calculate:\` to the next stage: \`-> { calculate: ... }\``
      );
    }
  }
}
