/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {
  AccessModifierLabel,
  ArrayDef,
  ExistsTest,
  Expr,
  FieldDef,
  FilterCondition,
  SourceDef,
} from '../../../model/malloy_types';
import {
  expressionIsAggregate,
  givenUsageFrom,
  hasExpression,
  isJoined,
  isSourceDef,
  mkRefSummary,
} from '../../../model/malloy_types';
import {exprKids, exprWalk} from '../../../model/utils';
import {mergeRefSummaries} from '../../composite-source-utils';
import {
  EXISTS_KEY,
  existsJoinName,
  fieldAt,
  sourceOfJoin,
  whyExistsRefuses,
} from '../../exists-join';
import {errorFor} from '../ast-utils';
import {ErrorFactory} from '../error-factory';
import {JoinSpaceField} from '../field-space/join-space-field';
import {StructSpaceFieldBase} from '../field-space/struct-space-field-base';
import {Filter} from '../query-properties/filters';
import type {QOpDesc} from '../query-properties/qop-desc';
import {SourceQueryElement} from '../source-query-elements/source-query-element';
import {DefineSource} from '../statements/define-source';
import type {ExprValue} from '../types/expr-value';
import {computedExprValue} from '../types/expr-value';
import {ExpressionDef} from '../types/expression-def';
import type {FieldSpace} from '../types/field-space';
import {FieldName} from '../types/field-space';
import {resolveNamespace} from '../field-space/static-space';
import {SourceDesc} from '../types/source-desc';
import type {SpaceEntry} from '../types/space-entry';
import {RowQuerySpace, arrayQueryOn, elementSource} from './expr-array-query';
import type {ExprIdReference} from './expr-id-reference';

/**
 * `exists orders -> { where: ...; having: ... }`: whether, among the rows a
 * `join_many` matches for the current row or the elements of an array of it,
 * some pass the `where:` and together they pass the `having:`. Where there
 * are none it is false, whatever the `having:` says.
 */
export class ExprExists extends ExpressionDef {
  elementType = 'exists';

  constructor(
    readonly rows: ExprIdReference,
    readonly test: QOpDesc
  ) {
    super({rows, test});
  }

  protected computeExpression(fs: FieldSpace): ExprValue {
    const lookup = this.rows.fieldReference.getField(fs);
    if (lookup.found === undefined) {
      // Reports that the name is not defined, once.
      return this.rows.getExpression(fs);
    }
    const entry = lookup.found;
    const def =
      entry instanceof StructSpaceFieldBase && !lookup.isOutputField
        ? entry.fieldDef()
        : undefined;
    if (def?.type === 'array') {
      return this.inArray(fs, def);
    }
    if (def === undefined || !isSourceDef(def)) {
      return this.loggedErrorExpr(
        'exists-not-rows',
        `'${this.rows.refString}' is not an array or a join_many; exists takes an array or a join_many`
      );
    }
    return this.inJoin(fs, entry);
  }

  /**
   * On a join: `is not null` of a key of an exists join (`existsJoin`). The
   * test travels with the use of that key, and a query which reaches it makes
   * the join.
   */
  private inJoin(fs: FieldSpace, entry: SpaceEntry): ExprValue {
    const {path} = this.rows.fieldReference;
    const name = this.rows.refString;
    const join =
      entry instanceof JoinSpaceField
        ? entry.fieldDefWithOn()
        : entry instanceof StructSpaceFieldBase
          ? entry.fieldDef()
          : undefined;
    if (join === undefined) {
      return this.loggedErrorExpr(
        'exists-on',
        `'${name}' cannot be tested with exists in its own on:`
      );
    }
    if (!isJoined(join) || !isSourceDef(join)) {
      throw this.internalError(`'${name}' is not a joined source`);
    }
    if (ErrorFactory.didCreate(join)) {
      return errorFor(`the source of '${name}'`);
    }
    // A join_many without an `on`, or with an error in it, has reported it.
    const on = join.onExpression;
    if (
      join.join === 'many' &&
      (on === undefined || [...exprWalk(on)].some(e => e.node === 'error'))
    ) {
      return errorFor(`the on: of '${name}'`);
    }
    const refused = whyExistsRefuses(join);
    if (refused !== undefined) {
      return this.loggedErrorExpr(
        'exists-not-rows',
        `'${name}' cannot be tested with exists, because ${refused}`
      );
    }

    const source = sourceOfJoin(join);
    const {where, having} = this.conditions(
      new RowQuerySpace(
        source,
        fs,
        name,
        `the fields of '${name}'`,
        this.levelThroughJoin(fs)
      ),
      source
    );
    this.warnInSource(name);
    const existsTest: ExistsTest = {
      join: path[path.length - 1],
      filterList: [...where, ...having],
      at: this.location,
    };
    const key = [...path.slice(0, -1), existsJoinName(existsTest), EXISTS_KEY];
    return {
      type: 'boolean',
      expressionType: 'scalar',
      evalSpace: 'input',
      value: {
        node: 'is-not-null',
        e: {node: 'field', path: key, ofExistsJoin: true},
      },
      refSummary: mkRefSummary({
        fieldUsage: [{path: key, at: this.location, existsTest}],
        givenUsage: [
          ...givenUsageFrom(join.refSummary),
          ...existsTest.filterList.flatMap(c => givenUsageFrom(c.refSummary)),
        ],
      }),
    };
  }

  /** The access level `fs` has in the join: what the test may name there. */
  private levelThroughJoin(fs: FieldSpace): AccessModifierLabel {
    const join = resolveNamespace(
      fs,
      this.rows.fieldReference.path.map(hop => new FieldName(hop)),
      fs.accessProtectionLevel(),
      '*'
    );
    if (join.error) {
      throw this.internalError(join.error.message);
    }
    return join.accessLevel;
  }

  /**
   * On an array: a query of one value on its elements. With a `where:` alone
   * that is `count() { where: ... } > 0`, one aggregate, which every dialect
   * that queries an array can compute. With a `having:`, it is
   * `count() > 0 and <having>` of the elements which pass the `where:`.
   */
  private inArray(fs: FieldSpace, arrayDef: ArrayDef): ExprValue {
    const name = this.rows.refString;
    const dialect = fs.dialectObj();
    if (dialect !== undefined && dialect.arrayQueries === undefined) {
      return this.loggedErrorExpr(
        'array-query-not-supported',
        `The ${dialect.name} dialect cannot test an array with exists`
      );
    }
    const elements = elementSource(arrayDef, fs);
    const {where, having} = this.conditions(
      new RowQuerySpace(elements, fs, name, 'the fields of its elements'),
      elements
    );
    const hasHaving = having.length > 0;
    if (hasHaving && dialect && !dialect.arrayQueryHasSubquery()) {
      return this.loggedErrorExpr(
        'array-query-not-in-place',
        `The ${dialect.name} dialect cannot test an array with a \`having:\` after \`exists\`; test a value of the array, such as \`${name} -> { aggregate: n is count() } > 2\``
      );
    }
    const count: Expr = {node: 'aggregate', function: 'count', e: {node: ''}};
    const isPositive = (left: Expr): Expr => ({
      node: '>',
      kids: {left, right: {node: 'numberLiteral', literal: '0'}},
    });
    const field: FieldDef = hasHaving
      ? {
          type: 'boolean',
          name: 'passes',
          expressionType: 'aggregate',
          // A having: which is null, a max() of nothing, is false.
          e: having.reduce<Expr>(
            (left, {e}) => ({
              node: 'and',
              kids: {
                left,
                right: {
                  node: 'coalesce',
                  kids: {left: e, right: {node: 'false'}},
                },
              },
            }),
            isPositive(count)
          ),
        }
      : {
          type: 'number',
          numberType: 'integer',
          name: 'passing',
          expressionType: 'aggregate',
          e: where.length
            ? {node: 'filteredExpr', kids: {e: count, filterList: where}}
            : count,
        };
    const {value, from} = arrayQueryOn(this.rows, fs, elements, [
      {
        type: 'reduce',
        queryFields: [field],
        filterList: hasHaving ? where : [],
        outputStruct: {...elements, fields: [field]},
        isRepeated: false,
        refSummary: mergeRefSummaries(
          // The count() of the elements
          mkRefSummary({fieldUsage: [{path: [], uniqueKeyRequirement: true}]}),
          ...[...where, ...having].map(c => c.refSummary)
        ),
      },
    ]);
    return computedExprValue({
      value: hasHaving ? value : isPositive(value),
      dataType: {type: 'boolean'},
      from,
    });
  }

  /**
   * The conditions of the test, translated in `space`, the fields of `rows`.
   * What is not a `where:` or a `having:` on the rows together is reported
   * and left out.
   */
  private conditions(
    space: FieldSpace,
    rows: SourceDef
  ): {where: FilterCondition[]; having: FilterCondition[]} {
    const where: FilterCondition[] = [];
    const having: FilterCondition[] = [];
    for (const statement of this.test.list) {
      if (!(statement instanceof Filter)) {
        statement.logError(
          'exists-test',
          'The query after `exists` takes only `where:` and `having:`'
        );
        continue;
      }
      for (const condition of statement.getFilterList(space)) {
        if (!statement.havingClause) {
          where.push(condition);
          continue;
        }
        const problem = this.havingProblem(condition, rows);
        if (problem === undefined) {
          having.push(condition);
        } else {
          statement.logError('exists-test', problem);
        }
      }
    }
    return {where, having};
  }

  private havingProblem(
    condition: FilterCondition,
    rows: SourceDef
  ): string | undefined {
    const name = this.rows.refString;
    const outside = fieldOutsideAggregate(condition.e, rows);
    if (outside !== undefined) {
      return `'${outside}' is read outside an aggregate in the \`having:\` after \`exists ${name} ->\`; put it inside an aggregate, or test each row with \`where:\``;
    }
    if (!expressionIsAggregate(condition.expressionType)) {
      return `A \`having:\` after \`exists ${name} ->\` tests an aggregate of the rows`;
    }
    if ((condition.ungroupings ?? []).length > 0) {
      return `all() and exclude() have nothing to ungroup after \`exists ${name} ->\`; use the aggregate itself`;
    }
    return undefined;
  }

  /**
   * Each query which reads a test on a join reads the joined source again.
   * That suits a question asked once. Facts kept in a model are cheaper as a
   * source with one row for each, read once, so a test written in a source's
   * own `extend { ... }` is warned. A source defined by a query is itself
   * such a source, so a test in that query is not.
   */
  private warnInSource(name: string) {
    let inExtend: boolean | undefined;
    for (let el = this.parent; el; el = el.parent) {
      if (el instanceof SourceDesc) inExtend ??= true;
      if (el instanceof SourceQueryElement) inExtend ??= false;
      if (el instanceof DefineSource) {
        if (inExtend) {
          this.logWarning(
            'join-query-cost',
            `\`exists ${name} -> { ... }\` in a source reads all of '${name}' again in every query that uses it; to read it once, join a source of per-row facts with join_one, or add \`#! suppress { join_query_cost }\``
          );
        }
        return;
      }
    }
  }
}

/**
 * A field of `rows`, not a measure, which `e` reads outside an aggregate.
 * The rows are grouped only by the join's keys, or not at all, so it has no
 * one value.
 */
function fieldOutsideAggregate(e: Expr, rows: SourceDef): string | undefined {
  if (
    e.node === 'aggregate' ||
    e.node === 'filteredExpr' ||
    (e.node === 'function_call' &&
      expressionIsAggregate(e.overload.returnType.expressionType))
  ) {
    return undefined;
  }
  if (e.node === 'field') {
    if (e.ofExistsJoin) return 'exists';
    const f = fieldAt(rows, e.path);
    const isMeasure =
      f !== undefined &&
      hasExpression(f) &&
      expressionIsAggregate(f.expressionType);
    return isMeasure ? undefined : e.path.join('.');
  }
  for (const kid of exprKids(e)) {
    const found = fieldOutsideAggregate(kid, rows);
    if (found !== undefined) return found;
  }
  return undefined;
}
