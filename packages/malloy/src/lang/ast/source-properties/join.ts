/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {
  AnnotationsDef,
  Expr,
  FilterCondition,
  JoinFieldDef,
  JoinType,
  MatrixOperation,
  SourceDef,
  AccessModifierLabel,
} from '../../../model/malloy_types';
import {
  activeName,
  hasExpression,
  isAtomic,
  isSourceDef,
  isJoinable,
  mkRefSummary,
} from '../../../model/malloy_types';
import type {DynamicSpace} from '../field-space/dynamic-space';
import {JoinSpaceField} from '../field-space/join-space-field';
import {DefinitionList} from '../types/definition-list';
import type {QueryBuilder} from '../types/query-builder';
import type {ExpressionDef} from '../types/expression-def';
import type {FieldSpace} from '../types/field-space';
import type {ModelEntryReference} from '../types/malloy-element';
import {MalloyElement} from '../types/malloy-element';
import type {Noteable} from '../types/noteable';
import type {MakeEntry} from '../types/space-entry';
import type {SourceQueryElement} from '../source-query-elements/source-query-element';
import {ErrorFactory} from '../error-factory';
import type {ParameterSpace} from '../field-space/parameter-space';
import type {QueryPropertyInterface} from '../types/query-property-interface';
import {LegalRefinementStage} from '../types/query-property-interface';
import {mergeRefSummaries} from '../../composite-source-utils';

export abstract class Join
  extends MalloyElement
  implements Noteable, MakeEntry
{
  abstract name: ModelEntryReference;
  abstract getStructDef(parameterSpace: ParameterSpace): JoinFieldDef;
  abstract fixupJoinOn(outer: FieldSpace, inStruct: JoinFieldDef): void;
  readonly isNoteableObj = true;
  abstract sourceExpr: SourceQueryElement;
  ownAnnotation?: AnnotationsDef;
  // Declared with `join_one_where_exists:`: the source keeps only the rows where
  // this join matched.
  filtersSource = false;

  makeEntry(fs: DynamicSpace) {
    fs.newEntry(
      this.name.refString,
      this,
      new JoinSpaceField(
        fs.parameterSpace(),
        this,
        fs.dialectName(),
        fs.connectionName()
      )
    );
  }

  getName(): string {
    return this.name.refString;
  }

  protected getStructDefFromExpr(parameterSpace: ParameterSpace): SourceDef {
    const source = this.sourceExpr.getSource();
    if (!source) {
      this.sourceExpr.sqLog(
        'invalid-join-source',
        'Cannot create a source to join from'
      );
      return ErrorFactory.structDef;
    }
    return source.getSourceDef(parameterSpace);
  }
}

export class KeyJoin extends Join {
  elementType = 'joinOnKey';
  constructor(
    readonly name: ModelEntryReference,
    readonly sourceExpr: SourceQueryElement,
    readonly keyExpr: ExpressionDef
  ) {
    super({name, sourceExpr, keyExpr});
  }

  getStructDef(parameterSpace: ParameterSpace): JoinFieldDef {
    const sourceDef = this.getStructDefFromExpr(parameterSpace);
    if (!isJoinable(sourceDef)) {
      throw this.internalError(`Cannot join struct type '${sourceDef.type}'`);
    }
    const joinStruct: JoinFieldDef = {
      ...sourceDef,
      as: this.name.refString,
      join: 'one',
      matrixOperation: 'left',
      onExpression: {node: 'error', message: "('join fixup'='not done yet')"},
      location: this.location,
    };

    if (this.ownAnnotation) {
      joinStruct.annotations = {...this.ownAnnotation};
    }
    return joinStruct;
  }

  fixupJoinOn(outer: FieldSpace, inStruct: JoinFieldDef): void {
    const exprX = this.keyExpr.getExpression(outer);
    if (isSourceDef(inStruct) && inStruct.primaryKey) {
      const pkey = inStruct.fields.find(
        f => activeName(f) === inStruct.primaryKey
      );
      if (pkey) {
        if (pkey.type === exprX.type) {
          const keyPath = [this.name.refString, inStruct.primaryKey];
          inStruct.join = 'one';
          inStruct.onExpression = {
            node: '=',
            kids: {
              left: {
                node: 'field',
                path: keyPath,
                at: this.keyExpr.location,
              },
              right: exprX.value,
            },
          };
          inStruct.refSummary = mergeRefSummaries(exprX.refSummary, {
            fieldUsage: [{path: keyPath}],
          });
          return;
        } else {
          this.logError(
            'join-on-primary-key-type-mismatch',
            `join_one: with type mismatch with primary key: ${exprX.type}/${pkey.type}`
          );
        }
      } else {
        this.logError(
          'join-primary-key-not-found',
          `join_one: Primary key '${pkey}' not found in source`
        );
      }
    } else {
      this.logError(
        'join-with-without-primary-key',
        'join_one: Cannot use with unless source has a primary key'
      );
    }
  }
}

export class ExpressionJoin extends Join {
  elementType = 'joinOnExpr';
  joinType: JoinType = 'one';
  matrixOperation: MatrixOperation = 'left';
  private expr?: ExpressionDef;
  constructor(
    readonly name: ModelEntryReference,
    readonly sourceExpr: SourceQueryElement
  ) {
    super({name, sourceExpr});
  }

  set joinOn(joinExpr: ExpressionDef | undefined) {
    this.expr = joinExpr;
    this.has({on: joinExpr});
  }

  get joinOn(): ExpressionDef | undefined {
    return this.expr;
  }

  fixupJoinOn(outer: FieldSpace, inStruct: JoinFieldDef) {
    if (this.expr === undefined) {
      return;
    }
    const exprX = this.expr.getExpression(outer);
    if (exprX.type !== 'boolean') {
      this.logError(
        'non-boolean-join-on',
        'join conditions must be boolean expressions'
      );
      return;
    }
    inStruct.onExpression = exprX.value;
    inStruct.refSummary = exprX.refSummary;
  }

  getStructDef(parameterSpace: ParameterSpace): JoinFieldDef {
    const source = this.sourceExpr.getSource();
    if (!source) {
      this.sourceExpr.sqLog(
        'invalid-join-source',
        'Cannot create a source to join from'
      );
      return ErrorFactory.joinDef;
    }
    const sourceDef = source.getSourceDef(parameterSpace);
    let matrixOperation: MatrixOperation = 'left';
    if (this.inExperiment('join_types', true)) {
      matrixOperation = this.matrixOperation;
    }

    if (!isJoinable(sourceDef)) {
      throw this.internalError(`Can't join struct type ${sourceDef.type}`);
    }
    const joinStruct: JoinFieldDef = {
      ...sourceDef,
      as: this.name.refString,
      join: this.joinType,
      matrixOperation,
      location: this.location,
    };
    if (this.ownAnnotation) {
      joinStruct.annotations = {...this.ownAnnotation};
    }
    return joinStruct;
  }
}

export class JoinStatement
  extends DefinitionList<Join>
  implements QueryPropertyInterface
{
  elementType = 'joinStatement';
  forceQueryClass = undefined;
  queryRefinementStage = LegalRefinementStage.Single;

  constructor(
    joins: Join[],
    readonly accessModifier: AccessModifierLabel | undefined
  ) {
    super(joins);
  }

  queryExecute(executeFor: QueryBuilder) {
    for (const qel of this.list) {
      if (qel.filtersSource) {
        qel.logError(
          'join-one-where-exists-in-query',
          'join_one_where_exists: is only legal in a source'
        );
      }
      executeFor.inputFS.extendSource(qel);
      executeFor.alwaysJoins.push(qel.name.refString);
    }
  }

  get delarationNames(): string[] {
    return this.list.map(el => el.name.refString);
  }
}

/**
 * The `where:` a `join_one_where_exists:` gives its source: the join matched.
 * That is tested on a column of the joined side of one of the `on`
 * equalities (for a `with` join, the joined source's primary key), since
 * that column equals something, and so is not NULL, wherever the join
 * matched. It has to be a stored column: a computed one, such as
 * `x ?? 0`, need not be NULL where the join did not match. Returns undefined
 * if the `on` has no such equality.
 */
export function joinMatchedFilter(
  join: JoinFieldDef
): FilterCondition | undefined {
  const matched = matchedColumn(join.onExpression, join);
  if (matched === undefined) {
    return undefined;
  }
  return {
    node: 'filterCondition',
    code: `${matched.join('.')} is not null`,
    e: {node: 'is-not-null', e: {node: 'field', path: matched}},
    expressionType: 'scalar',
    refSummary: mkRefSummary({fieldUsage: [{path: matched}]}),
    isSourceFilter: true,
  };
}

function matchedColumn(
  e: Expr | undefined,
  join: JoinFieldDef
): string[] | undefined {
  if (e === undefined) return undefined;
  switch (e.node) {
    case '()':
      return matchedColumn(e.e, join);
    // Only a conjunct of the `on` must be true where the join matched.
    case 'and':
      return (
        matchedColumn(e.kids.left, join) ?? matchedColumn(e.kids.right, join)
      );
    case '=':
      return (
        storedColumn(e.kids.left, join) ?? storedColumn(e.kids.right, join)
      );
    default:
      return undefined;
  }
}

function storedColumn(e: Expr, join: JoinFieldDef): string[] | undefined {
  if (
    e.node !== 'field' ||
    e.path.length !== 2 ||
    e.path[0] !== activeName(join) ||
    !isSourceDef(join)
  ) {
    return undefined;
  }
  const column = join.fields.find(f => activeName(f) === e.path[1]);
  return column !== undefined &&
    isAtomic(column) &&
    !hasExpression(column) &&
    column.type !== 'array'
    ? e.path
    : undefined;
}
