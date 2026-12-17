/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {
  AnnotationsDef,
  JoinFieldDef,
  JoinType,
  MatrixOperation,
  SourceDef,
  AccessModifierLabel,
} from '../../../model/malloy_types';
import {activeName, isSourceDef, isJoinable} from '../../../model/malloy_types';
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

  // Set while the join's `on:` is translated, so that a query on the join
  // inside its own `on:` is refused rather than translating the `on:` again.
  translatingOn = false;
  // Translating the `on:` logged an error, so a query on the join need
  // not report its keys too.
  onFailed = false;

  translateOn(outer: FieldSpace, inStruct: JoinFieldDef): void {
    const errors = () =>
      this.logger.getLog().filter(m => m.severity === 'error').length;
    const before = errors();
    this.translatingOn = true;
    try {
      this.fixupJoinOn(outer, inStruct);
    } finally {
      this.translatingOn = false;
      this.onFailed ||= errors() > before;
    }
  }
  readonly isNoteableObj = true;
  abstract sourceExpr: SourceQueryElement;
  ownAnnotation?: AnnotationsDef;

  makeEntry(fs: DynamicSpace) {
    fs.newEntry(
      this.name.refString,
      this,
      new JoinSpaceField(
        fs.parameterSpace(),
        this,
        fs.dialectName(),
        fs.connectionName(),
        fs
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
      executeFor.inputFS.extendSource(qel);
      executeFor.alwaysJoins.push(qel.name.refString);
    }
  }

  get delarationNames(): string[] {
    return this.list.map(el => el.name.refString);
  }
}
