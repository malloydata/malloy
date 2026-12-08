/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {
  AtomicTypeDef,
  EvalSpace,
  Expr,
  ExpressionType,
  FunctionCallNode,
  FunctionDef,
  ExpressionValueType,
  ExpressionValueTypeDef,
  FunctionGenericTypeDef,
  FunctionOverloadDef,
  FunctionParameterDef,
  FunctionParameterFieldDef,
  FunctionParameterTypeDef,
  FunctionReturnTypeDef,
  FunctionReturnTypeDesc,
  RecordFunctionParameterTypeDef,
  RecordFunctionReturnTypeDef,
  RecordTypeDef,
  FieldUsage,
  FieldUsageEntry,
  FunctionOrderBy as ModelFunctionOrderBy,
  AggregateUngrouping,
  TimestampUnit,
} from '../../../model/malloy_types';
import {
  activeName,
  expressionIsAggregate,
  expressionIsAnalytic,
  expressionIsScalar,
  expressionIsUngroupedAggregate,
  isAtomic,
  isAtomicFieldType,
  isExpressionTypeLEQ,
  isRepeatedRecordFunctionParam,
  isBasicArray,
  maxOfExpressionTypes,
  mergeEvalSpaces,
  mkRefSummary,
  TD,
} from '../../../model/malloy_types';
import {errorFor} from '../ast-utils';
import {typeDefToString} from '../../../model/utils';
import {StructSpaceFieldBase} from '../field-space/struct-space-field-base';

import type {FieldReference} from '../query-items/field-references';
import type {FunctionOrdering} from './function-ordering';
import type {Limit} from '../query-properties/limit';
import type {PartitionBy} from './partition_by';
import type {ExprValue} from '../types/expr-value';
import {computedExprValue} from '../types/expr-value';
import {ExpressionDef} from '../types/expression-def';
import type {FieldSpace} from '../types/field-space';
import type {Forms, Reading} from '../types/forms';
import {
  defaultMoment,
  formsOf,
  sharedGranularity,
  typeWithoutGranularity,
  valueAs,
  withGranularity,
} from '../types/forms';
import {FieldName, aggregateOperandSpace} from '../types/field-space';
import type {SQLExprElement} from '../../../model/utils';
import {composeSQLExpr} from '../../../model/utils';
import * as TDU from '../typedesc-utils';
import {mergeRefSummaries} from '../../composite-source-utils';
import type {AnyMessageCodeAndParameters} from '../../parse-log';
import {booleanValueError, NUMBER_HINT} from './boolean-value';

// Built-in functions that take a string literal of user-supplied SQL
// and emit it directly. Gated by experimental.sql_functions in plain
// Malloy; rejected unconditionally in restricted queries because they
// are a raw-SQL escape hatch by definition.
const SQL_FUNCTION_NAMES = [
  'sql_number',
  'sql_string',
  'sql_date',
  'sql_timestamp',
  'sql_boolean',
];

export class ExprFunc extends ExpressionDef {
  elementType = 'function call()';
  constructor(
    readonly name: string,
    readonly args: ExpressionDef[],
    readonly isRaw: boolean,
    readonly explicitType: AtomicTypeDef | undefined,
    readonly source?: FieldReference
  ) {
    super({args: args});
    this.has({source: source});
  }

  canSupportPartitionBy() {
    return true;
  }

  canSupportOrderBy() {
    return true;
  }

  canSupportLimit() {
    return true;
  }

  protected computeExpression(fs: FieldSpace): ExprValue {
    return defaultMoment(this.computeForms(fs));
  }

  protected computeForms(fs: FieldSpace): Forms {
    if (this.isRaw && this.isRestricted()) {
      const typeStr = this.explicitType
        ? typeDefToString(this.explicitType)
        : '';
      return formsOf(
        this.loggedErrorExpr(
          'restricted-construct-forbidden',
          `\`${this.name}!${typeStr}(...)\` cannot be used in a restricted query — direct SQL function calls (\`!type(...)\`) are not permitted.`
        )
      );
    }
    return this.getPropsForms(fs);
  }

  private findFunctionDef(
    dialect: string | undefined
  ):
    {found: FunctionDef; error: undefined} | {found: undefined; error: string} {
    // TODO this makes functions case-insensitive. This is weird that this is the only place
    // where case insensitivity is thing.
    const normalizedName = this.name.toLowerCase();
    const dialectFunc = dialect
      ? this.getDialectNamespace(dialect)?.getEntry(normalizedName)?.entry
      : undefined;
    const func = dialectFunc ?? this.modelEntry(normalizedName)?.entry;
    if (func === undefined) {
      this.logError(
        'function-not-found',
        `Unknown function '${this.name}'. Use '${this.name}!(...)' to call a SQL function directly.`
      );
      return {found: undefined, error: 'unknown function'};
    } else if (func.type !== 'function') {
      this.logError(
        'call-of-non-function',
        `'${this.name}' (with type ${func.type}) is not a function`
      );
      return {found: undefined, error: 'called non function'};
    }
    if (func.name !== this.name) {
      this.logWarning(
        'case-insensitive-function',
        `Case insensitivity for function names is deprecated, use '${func.name}' instead`
      );
    }
    return {found: func, error: undefined};
  }

  getPropsExpression(
    fs: FieldSpace,
    props?: {
      partitionBys?: PartitionBy[];
      orderBys?: FunctionOrdering[];
      limit?: Limit;
    }
  ): ExprValue {
    return defaultMoment(this.getPropsForms(fs, props));
  }

  /**
   * The call, in each type its result can be read as. A generic argument
   * which can be read as more than one type (a date literal) is read as the
   * type which matches an overload, and when more than one does, the result
   * has a reading for each. Only a selector's result has a granularity:
   * the one shared by the values it can be.
   */
  private getPropsForms(
    fs: FieldSpace,
    props?: {
      partitionBys?: PartitionBy[];
      orderBys?: FunctionOrdering[];
      limit?: Limit;
    }
  ): Forms {
    const dialect = fs.dialectObj()?.name;
    const funcLookup = this.isRaw ? undefined : this.findFunctionDef(dialect);
    // An aggregate function's arguments read the source, as in SQL. This is
    // decided by name, before an overload is chosen, so it holds only for a
    // function whose every overload is an aggregate.
    const argFS =
      funcLookup?.found !== undefined &&
      funcLookup.found.overloads.every(o =>
        expressionIsAggregate(o.returnType.expressionType)
      )
        ? aggregateOperandSpace(fs)
        : fs;
    const argForms = this.args.map(arg => arg.getForms(argFS));
    const argExprsWithoutImplicit = argForms.map(defaultMoment);
    if (this.isRaw) {
      for (const [i, argExpr] of argExprsWithoutImplicit.entries()) {
        const noArg = booleanValueError(
          fs,
          argExpr,
          `as an argument of ${this.name}`,
          this.args[i],
          NUMBER_HINT
        );
        if (noArg) return formsOf(noArg);
      }
      const funcCall: SQLExprElement[] = [`${this.name}(`];
      argExprsWithoutImplicit.forEach((expr, i) => {
        if (i !== 0) {
          funcCall.push(',');
        }
        funcCall.push(expr.value);
      });
      funcCall.push(')');

      const inferredType: ExpressionValueTypeDef = argExprsWithoutImplicit[0]
        ? typeWithoutGranularity(argExprsWithoutImplicit[0])
        : {type: 'number'};
      const dataType: ExpressionValueTypeDef =
        this.explicitType ?? inferredType;
      return formsOf(
        computedExprValue({
          dataType,
          value: composeSQLExpr(funcCall),
          from: argExprsWithoutImplicit,
        })
      );
    }
    // A raw call returned above, so the function was looked up
    const {found: func, error} = funcLookup!;
    if (func === undefined) {
      return formsOf(errorFor(error));
    }
    // Find the 'implicit argument' for aggregate functions called like `some_join.some_field.agg(...args)`
    // where the full arg list is `(some_field, ...args)`.
    let implicitExpr: ExprValue | undefined = undefined;
    let structPath = this.source?.path;
    if (this.source) {
      const lookup = this.source.getField(argFS);
      const sourceFoot = lookup.found;
      if (sourceFoot) {
        const footType = sourceFoot.typeDesc();
        if (isAtomicFieldType(footType.type)) {
          implicitExpr = {
            ...TDU.atomicDef(footType),
            expressionType: footType.expressionType,
            value: {
              node: 'field',
              path: this.source.path,
              at: this.source.location,
            },
            evalSpace: footType.evalSpace,
            refSummary: {
              fieldUsage: [{path: this.source.path, at: this.source.location}],
            },
          };
          structPath = this.source.path.slice(0, -1);
        } else {
          if (!(sourceFoot instanceof StructSpaceFieldBase)) {
            return formsOf(
              this.loggedErrorExpr(
                'invalid-aggregate-source',
                `Aggregate source cannot be a ${footType.type}`
              )
            );
          }
        }
      } else if (lookup.error.code === 'output-field-in-aggregate') {
        return formsOf(
          this.loggedErrorExpr(lookup.error.code, lookup.error.message)
        );
      } else {
        this.loggedErrorExpr(
          'aggregate-source-not-found',
          `Reference to undefined value ${this.source.refString}`
        );
      }
    }
    // Construct the full args list including the implicit arg.
    const implicitArgs = implicitExpr ? [implicitExpr] : [];
    const matches = readingsOfArguments(argForms).flatMap(args => {
      const found = findOverload(func, [...implicitArgs, ...args]);
      return found ? [{args: [...implicitArgs, ...args], found}] : [];
    });
    const argExprs = matches[0]?.args ?? [
      ...implicitArgs,
      ...argExprsWithoutImplicit,
    ];
    const result = matches[0]?.found;
    if (result === undefined) {
      return formsOf(
        this.loggedErrorExpr(
          'no-matching-function-overload',
          `No matching overload for function ${this.name}(${argExprs
            .map(e => e.type)
            .join(', ')})`
        )
      );
    }
    const {
      overload,
      expressionTypeErrors,
      evalSpaceErrors,
      nullabilityErrors,
      returnType,
    } = result;
    for (const [i, argExpr] of argExprs.entries()) {
      const noArg = booleanValueError(
        fs,
        argExpr,
        `as an argument of ${this.name}`,
        this.args[i - (implicitExpr ? 1 : 0)] ?? this,
        NUMBER_HINT
      );
      if (noArg) return formsOf(noArg);
    }
    // Report errors for expression type mismatch
    for (const error of expressionTypeErrors) {
      const adjustedIndex = error.argIndex - (implicitExpr ? 1 : 0);
      const allowed = expressionIsScalar(error.maxExpressionType)
        ? 'scalar'
        : 'scalar or aggregate';
      const arg = this.args[adjustedIndex];
      arg.logError(
        'invalid-function-argument-expression-type',
        `Parameter ${error.argIndex + 1} ('${error.param.name}') of ${
          this.name
        } must be ${allowed}, but received ${error.actualExpressionType}`
      );
    }
    // Report errors for eval space mismatch
    for (const error of evalSpaceErrors) {
      const adjustedIndex = error.argIndex - (implicitExpr ? 1 : 0);
      const allowed =
        error.maxEvalSpace === 'literal'
          ? 'literal'
          : error.maxEvalSpace === 'constant'
            ? 'literal or constant'
            : 'literal, constant or output';
      const arg = this.args[adjustedIndex];
      arg.logError(
        'invalid-function-argument-evaluation-space',
        `Parameter ${error.argIndex + 1} ('${error.param.name}') of ${
          this.name
        } must be ${allowed}, but received ${error.actualEvalSpace}`
      );
    }
    // Report nullability errors
    for (const error of nullabilityErrors) {
      const adjustedIndex = error.argIndex - (implicitExpr ? 1 : 0);
      const arg = this.args[adjustedIndex];
      arg.logError(
        'literal-null-function-argument',
        `Parameter ${error.argIndex + 1} ('${error.param.name}') of ${
          this.name
        } must not be a literal null`
      );
    }
    // Report return type error
    if (result.returnTypeError) {
      this.logError(
        result.returnTypeError.code,
        result.returnTypeError.parameters
      );
    }
    const type = overload.returnType;
    const expressionType = maxOfExpressionTypes([
      type.expressionType ?? 'scalar',
      ...argExprs.map(e => e.expressionType),
    ]);
    if (
      !expressionIsAggregate(overload.returnType.expressionType) &&
      this.source !== undefined
    ) {
      return formsOf(
        this.loggedErrorExpr(
          'non-aggregate-function-with-source',
          `Cannot call function ${this.name}(${argExprs
            .map(e => e.type)
            .join(', ')}) with source`
        )
      );
    }
    const frag: FunctionCallNode = {
      node: 'function_call',
      overload,
      name: this.name,
      kids: {args: argExprs.map(x => x.value)},
      expressionType,
      structPath,
    };
    let funcCall: Expr = frag;
    const isAnalytic = expressionIsAnalytic(overload.returnType.expressionType);
    const isAsymmetric = !overload.isSymmetric;
    const orderByUsage: FieldUsage = [];
    // TODO add in an error if you use an asymmetric function in BQ
    // and the function uses joins
    // TODO add in an error if you use an illegal join pattern
    if (props?.orderBys && props.orderBys.length > 0) {
      if (!isAnalytic) {
        if (!this.inExperiment('aggregate_order_by', true)) {
          props.orderBys[0].logError(
            'aggregate-order-by-experiment-not-enabled',
            'Enable experiment `aggregate_order_by` to use `order_by` with an aggregate function'
          );
        }
      }
      if (overload.supportsOrderBy || isAnalytic) {
        const allowExpression = overload.supportsOrderBy !== 'only_default';
        const allOrderBy: ModelFunctionOrderBy[] = [];
        for (const ordering of props.orderBys) {
          const {orderBy, fieldUsage} = isAnalytic
            ? ordering.getAnalyticOrderBy(fs)
            : ordering.getAggregateOrderBy(argFS, allowExpression);
          if (fieldUsage) {
            orderByUsage.push(...fieldUsage);
          }
          allOrderBy.push(...orderBy);
        }
        frag.kids.orderBy = allOrderBy;
      } else {
        props.orderBys[0].logError(
          'function-does-not-support-order-by',
          `Function \`${this.name}\` does not support \`order_by\``
        );
      }
    }
    if (props?.limit !== undefined) {
      if (overload.supportsLimit) {
        frag.limit = props.limit.limit;
      } else {
        this.logError(
          'function-does-not-support-limit',
          `Function ${this.name} does not support limit`
        );
      }
    }
    if (props?.partitionBys && props.partitionBys.length > 0) {
      const partitionByFields: string[] = [];
      for (const partitionBy of props.partitionBys) {
        for (const partitionField of partitionBy.partitionFields) {
          const e = partitionField.getField(fs);
          if (e.found === undefined) {
            partitionField.logError(
              'partition-by-not-found',
              `${partitionField.refString} is not defined`
            );
          } else if (
            expressionIsAnalytic(e.found.typeDesc().expressionType) ||
            expressionIsUngroupedAggregate(e.found.typeDesc().expressionType)
          ) {
            partitionField.logError(
              'non-scalar-or-aggregate-partition-by',
              'Partition expression must be scalar or aggregate'
            );
          } else {
            partitionByFields.push(partitionField.nameString);
          }
        }
      }
      frag.partitionBy = partitionByFields;
    }
    const sqlFunctionFieldUsage: FieldUsage = [];
    if (SQL_FUNCTION_NAMES.includes(func.name)) {
      if (this.isRestricted()) {
        return formsOf(
          this.loggedErrorExpr(
            'restricted-construct-forbidden',
            `\`${this.name}(...)\` cannot be used in a restricted query — the \`sql_*\` function family emits user-supplied SQL directly, which is not permitted.`
          )
        );
      }
      if (!this.inExperiment('sql_functions', true)) {
        return formsOf(
          this.loggedErrorExpr(
            'sql-functions-experiment-not-enabled',
            `Cannot use sql_function \`${func.name}\`; use \`sql_functions\` experiment to enable this behavior`
          )
        );
      }

      const str = argExprs[0].value;
      if (str.node !== 'stringLiteral') {
        this.logError(
          'invalid-sql-function-argument',
          `Invalid string literal for \`${func.name}\``
        );
      } else {
        const literal = str.literal;
        const parts = parseSQLInterpolation(literal);

        const expr: SQLExprElement[] = [];
        for (const part of parts) {
          if (part.type === 'string') {
            expr.push(part.value);
          } else if (part.path.length === 1 && part.path[0] === 'TABLE') {
            expr.push({node: 'source-reference'});
          } else {
            const names = part.path.map(p => new FieldName(p));
            this.has({names});
            const result = fs.lookup(names);
            if (result.found === undefined) {
              return formsOf(
                this.loggedErrorExpr(
                  'sql-function-interpolation-not-found',
                  `Invalid interpolation: ${result.error.message}`
                )
              );
            }
            const typeDesc = result.found.typeDesc();
            if (typeDesc.type === 'filter expression') {
              return formsOf(
                this.loggedErrorExpr(
                  'filter-expression-error',
                  'Filter expressions cannot be used in sql_ functions'
                )
              );
            }
            if (result.found.refType === 'parameter') {
              expr.push({
                node: 'parameter',
                path: part.path,
                at: this.args[0].location,
              });
            } else if (result.isOutputField) {
              expr.push({node: 'outputField', name: part.path.join('.')});
            } else {
              sqlFunctionFieldUsage.push({
                path: part.path,
                at: this.args[0].location,
              });
              expr.push({
                node: 'field',
                // TODO when we have namespaces, this will need to be replaced with the resolved path
                path: part.path,
                at: this.args[0].location,
              });
            }
          }
        }

        funcCall = composeSQLExpr(expr);
      }
    }
    const maxEvalSpace = mergeEvalSpaces(...argExprs.map(e => e.evalSpace));
    // If the merged eval space of all args is constant, the result is constant.
    // If the expression is scalar, then the eval space is that merged eval space.
    // If the expression is aggregate, then then eval space is always 'output'.
    // If the expression is analytic, the eval space doesn't really matter.. It's really
    // 'super_output' but that's not useful to us, so it's just 'output'.
    const evalSpace =
      maxEvalSpace === 'constant'
        ? 'constant'
        : expressionIsScalar(expressionType)
          ? maxEvalSpace
          : 'output';
    const aggregateFunctionUsage: FieldUsage = [];
    if (isAsymmetric || isAnalytic) {
      const funcUsage: FieldUsageEntry = {
        path: structPath || [],
        at: this.location,
      };
      if (isAsymmetric) funcUsage.uniqueKeyRequirement = true;
      if (isAnalytic) funcUsage.analyticFunctionUse = true;
      aggregateFunctionUsage.push(funcUsage);
    }
    const refSummary = mergeRefSummaries(
      ...argExprs.map(ae => ae.refSummary),
      mkRefSummary({fieldUsage: orderByUsage}),
      mkRefSummary({fieldUsage: sqlFunctionFieldUsage}),
      mkRefSummary({fieldUsage: aggregateFunctionUsage})
    );
    const ungroupings = argExprs.reduce(
      (ug: AggregateUngrouping[], a) => a.ungroupings ?? ug,
      []
    );

    // TODO consider if I can use `computedExprValue` here...
    // seems like the rules for the evalSpace is a bit different from normal though
    const resultOf = (
      type: ExpressionValueTypeDef,
      value: Expr,
      args: ExprValue[]
    ): Reading =>
      formsOf({
        ...withGranularity(
          typeWithoutGranularity(type),
          selectedGranularity(overload, args)
        ),
        expressionType,
        value,
        evalSpace,
        refSummary,
        ungroupings,
      }).readings[0];
    const readings: Reading[] = [resultOf(returnType, funcCall, argExprs)];
    // Each other reading of the arguments which matches an overload gives
    // the result as another type
    if (funcCall === frag) {
      for (const other of matches.slice(1)) {
        const otherType = other.found.returnType;
        if (readings.some(r => r.moment.type === otherType.type)) {
          continue;
        }
        readings.push(
          resultOf(
            otherType,
            {
              ...frag,
              overload: other.found.overload,
              kids: {...frag.kids, args: other.args.map(a => a.value)},
            },
            other.args
          )
        );
      }
    }
    return {readings};
  }
}

/**
 * The granularity a selector's result keeps: the one shared by its arguments
 * bound to the generic it returns.
 */
function selectedGranularity(
  overload: FunctionOverloadDef,
  args: ExprValue[]
): TimestampUnit | undefined {
  const returned = overload.returnType;
  if (!overload.selector || returned.type !== 'generic') {
    return undefined;
  }
  const bound: ExpressionValueTypeDef[] = [];
  for (const [i, arg] of args.entries()) {
    // Arguments past the last parameter are more of a variadic last one
    const param = overload.params[Math.min(i, overload.params.length - 1)];
    for (const t of param.allowedTypes) {
      if (t.type === 'generic' && t.generic === returned.generic) {
        bound.push(arg);
      }
    }
  }
  return sharedGranularity(bound);
}

/**
 * The ways the arguments can be read: as their plain values, and when some
 * can be read as more than one type, as each such type in turn, the others
 * as their plain values.
 */
function readingsOfArguments(argForms: Forms[]): ExprValue[][] {
  const types: ExpressionValueType[] = [];
  for (const f of argForms) {
    if (f.readings.length > 1) {
      for (const r of f.readings) {
        if (!types.includes(r.moment.type)) {
          types.push(r.moment.type);
        }
      }
    }
  }
  if (types.length === 0) {
    return [argForms.map(defaultMoment)];
  }
  return types.map(t => argForms.map(f => valueAs(f, t)));
}

type ExpressionTypeError = {
  argIndex: number;
  actualExpressionType: ExpressionType;
  maxExpressionType: ExpressionType;
  param: FunctionParameterDef;
};

type EvalSpaceError = {
  argIndex: number;
  param: FunctionParameterDef;
  actualEvalSpace: EvalSpace;
  maxEvalSpace: EvalSpace;
};

type NullabilityError = {
  argIndex: number;
  param: FunctionParameterDef;
};

function findOverload(
  func: FunctionDef,
  args: ExprValue[]
):
  | {
      overload: FunctionOverloadDef;
      expressionTypeErrors: ExpressionTypeError[];
      evalSpaceErrors: EvalSpaceError[];
      nullabilityErrors: NullabilityError[];
      returnType: ExpressionValueTypeDef;
      returnTypeError?: AnyMessageCodeAndParameters;
    }
  | undefined {
  for (const overload of func.overloads) {
    // Map from generic name to selected type
    const genericsSelected = new Map<string, ExpressionValueTypeDef>();
    let paramIndex = 0;
    let ok = true;
    let matchedVariadic = false;
    const expressionTypeErrors: ExpressionTypeError[] = [];
    const evalSpaceErrors: EvalSpaceError[] = [];
    const nullabilityErrors: NullabilityError[] = [];
    for (let argIndex = 0; argIndex < args.length; argIndex++) {
      const arg = args[argIndex];
      const param = overload.params[paramIndex];
      if (param === undefined) {
        ok = false;
        break;
      }
      const argOk = param.allowedTypes.some(paramT => {
        // Check whether types match (allowing for nullability errors, expression type errors,
        // eval space errors, and unknown types due to prior errors in args)
        const {dataTypeMatch, genericsSet} = isDataTypeMatch(
          genericsSelected,
          overload.genericTypes ?? [],
          arg,
          paramT
        );
        for (const genericSet of genericsSet) {
          genericsSelected.set(genericSet.name, genericSet.type);
        }
        // Check expression type errors
        if (paramT.expressionType) {
          const expressionTypeMatch = isExpressionTypeLEQ(
            arg.expressionType,
            paramT.expressionType
          );
          if (!expressionTypeMatch) {
            expressionTypeErrors.push({
              argIndex,
              maxExpressionType: paramT.expressionType,
              actualExpressionType: arg.expressionType,
              param,
            });
          }
        }
        // Check eval space errors
        if (
          // Error if literal is required but arg is not literal
          (paramT.evalSpace === 'literal' && arg.evalSpace !== 'literal') ||
          // Error if constant is required but arg is input/output
          (paramT.evalSpace === 'constant' &&
            (arg.evalSpace === 'input' || arg.evalSpace === 'output')) ||
          // Error if output is required but arg is input
          // TODO: Assumption that calculations cannot take input things
          (expressionIsAnalytic(overload.returnType.expressionType) &&
            arg.evalSpace === 'input')
        ) {
          evalSpaceErrors.push({
            argIndex,
            param,
            maxEvalSpace: paramT.evalSpace,
            actualEvalSpace: arg.evalSpace,
          });
        }
        // Check nullability errors. For now we only require that literal arguments must be
        // non-null, but in the future we may allow parameters to say whether they can accept literal
        // nulls.
        if (paramT.evalSpace === 'literal' && arg.type === 'null') {
          nullabilityErrors.push({
            argIndex,
            param,
          });
        }
        return dataTypeMatch;
      });
      if (!argOk) {
        ok = false;
        break;
      }
      if (param.isVariadic) {
        if (argIndex === args.length - 1) {
          matchedVariadic = true;
        }
      } else {
        paramIndex++;
      }
    }
    if (
      !matchedVariadic &&
      (paramIndex !== args.length || paramIndex !== overload.params.length)
    ) {
      continue;
    }
    const resolveReturnType = resolveGenerics(
      overload.returnType,
      genericsSelected
    );
    const returnType = resolveReturnType.returnType ?? {type: 'number'};
    if (ok) {
      return {
        overload,
        expressionTypeErrors,
        evalSpaceErrors,
        nullabilityErrors,
        returnTypeError: resolveReturnType.error,
        returnType,
      };
    }
  }
}

type InterpolationPart =
  {type: 'string'; value: string} | {type: 'interpolation'; path: string[]};

function parseSQLInterpolation(template: string): InterpolationPart[] {
  const parts: InterpolationPart[] = [];
  let remaining = template;
  while (remaining.length) {
    const nextInterp = remaining.indexOf('${');
    if (nextInterp === -1) {
      parts.push({type: 'string', value: remaining});
      break;
    } else {
      const interpEnd = remaining.slice(nextInterp).indexOf('}');
      if (interpEnd === -1) {
        parts.push({type: 'string', value: remaining});
        break;
      }
      if (nextInterp > 0) {
        parts.push({type: 'string', value: remaining.slice(0, nextInterp)});
      }
      parts.push({
        type: 'interpolation',
        path: remaining
          .slice(nextInterp + 2, interpEnd + nextInterp)
          .split('.'),
      });
      remaining = remaining.slice(interpEnd + nextInterp + 1);
    }
  }
  return parts;
}

type GenericAssignment = {name: string; type: ExpressionValueTypeDef};

function isDataTypeMatch(
  genericsAlreadySelected: Map<string, ExpressionValueTypeDef>,
  genericTypes: {name: string; acceptibleTypes: FunctionGenericTypeDef[]}[],
  arg: ExpressionValueTypeDef,
  paramT: FunctionGenericTypeDef | FunctionParameterTypeDef
): {
  dataTypeMatch: boolean;
  genericsSet: GenericAssignment[];
} {
  if (
    TD.eq(paramT, arg) ||
    paramT.type === 'any' ||
    // TODO We should consider whether `nulls` should always be allowed. It probably
    // does not make sense to limit function calls to not allow nulls, since have
    // so little control over nullability.
    (paramT.type !== 'generic' && (arg.type === 'null' || arg.type === 'error'))
  ) {
    return {dataTypeMatch: true, genericsSet: []};
  }
  if (paramT.type === 'array' && arg.type === 'array') {
    if (isBasicArray(arg)) {
      if (!isRepeatedRecordFunctionParam(paramT)) {
        return isDataTypeMatch(
          genericsAlreadySelected,
          genericTypes,
          arg.elementTypeDef,
          paramT.elementTypeDef
        );
      } else {
        return {dataTypeMatch: false, genericsSet: []};
      }
    } else if (isRepeatedRecordFunctionParam(paramT)) {
      const fakeParamRecord: RecordFunctionParameterTypeDef = {
        type: 'record',
        fields: paramT.fields,
      };
      const fakeArgRecord: RecordTypeDef = {
        type: 'record',
        fields: arg.fields,
      };
      return isDataTypeMatch(
        genericsAlreadySelected,
        genericTypes,
        fakeArgRecord,
        fakeParamRecord
      );
    } else {
      return {dataTypeMatch: false, genericsSet: []};
    }
  } else if (paramT.type === 'record' && arg.type === 'record') {
    const genericsSet: GenericAssignment[] = [];
    const paramFieldsByName = new Map<string, FunctionParameterFieldDef>();
    for (const field of paramT.fields) {
      paramFieldsByName.set(activeName(field), field);
    }
    for (const field of arg.fields) {
      const match = paramFieldsByName.get(activeName(field));
      if (match === undefined) {
        return {dataTypeMatch: false, genericsSet: []};
      }
      const result = isDataTypeMatch(
        new Map([
          ...genericsAlreadySelected.entries(),
          ...genericsSet.map(
            x => [x.name, x.type] as [string, ExpressionValueTypeDef]
          ),
        ]),
        genericTypes,
        field,
        match
      );
      genericsSet.push(...result.genericsSet);
    }
    return {dataTypeMatch: true, genericsSet};
  } else if (paramT.type === 'generic') {
    const alreadySelected = genericsAlreadySelected.get(paramT.generic);
    if (
      alreadySelected !== undefined &&
      alreadySelected.type !== 'null' &&
      alreadySelected.type !== 'error'
    ) {
      return isDataTypeMatch(
        genericsAlreadySelected,
        genericTypes,
        arg,
        alreadySelected
      );
    }
    const allowedTypes =
      genericTypes.find(t => t.name === paramT.generic)?.acceptibleTypes ?? [];
    for (const type of allowedTypes) {
      const result = isDataTypeMatch(
        genericsAlreadySelected,
        genericTypes,
        arg,
        type
      );
      if (result.dataTypeMatch) {
        if (!isAtomic(arg) && arg.type !== 'null') {
          continue;
        }
        const newGenericSet: GenericAssignment = {
          name: paramT.generic,
          type: arg,
        };
        return {
          dataTypeMatch: true,
          genericsSet: [...result.genericsSet, newGenericSet],
        };
      }
    }
  }
  return {dataTypeMatch: false, genericsSet: []};
}

function resolveGenerics(
  returnType:
    | FunctionReturnTypeDesc
    | Exclude<FunctionReturnTypeDef, RecordFunctionReturnTypeDef>,
  genericsSelected: Map<string, ExpressionValueTypeDef>
):
  | {error: undefined; returnType: ExpressionValueTypeDef}
  | {error: AnyMessageCodeAndParameters; returnType: undefined} {
  switch (returnType.type) {
    case 'array': {
      if ('fields' in returnType) {
        const fields = returnType.fields.map(f => {
          const type = resolveGenerics(f, genericsSelected);
          return {
            ...f,
            ...type,
          };
        });
        return {
          error: undefined,
          returnType: {
            type: 'array',
            elementTypeDef: returnType.elementTypeDef,
            fields,
          },
        };
      }
      const resolve = resolveGenerics(
        returnType.elementTypeDef,
        genericsSelected
      );
      if (resolve.error) {
        return resolve;
      }
      const elementTypeDef = resolve.returnType;
      if (elementTypeDef.type === 'record') {
        return {
          error: undefined,
          returnType: {
            type: 'array',
            elementTypeDef: {type: 'record_element'},
            fields: elementTypeDef.fields,
          },
        };
      }
      if (!isAtomic(elementTypeDef)) {
        return {
          error: {
            code: 'invalid-resolved-type-for-array',
            parameters: 'Invalid resolved type for array; cannot be non-atomic',
          },
          returnType: undefined,
        };
      }
      return {
        error: undefined,
        returnType: {type: 'array', elementTypeDef},
      };
    }
    case 'record': {
      const fields = returnType.fields.map(f => {
        const type = resolveGenerics(f, genericsSelected);
        return {
          ...f,
          ...type,
        };
      });
      return {error: undefined, returnType: {type: 'record', fields}};
    }
    case 'generic': {
      const resolved = genericsSelected.get(returnType.generic);
      if (resolved === undefined) {
        return {
          error: {
            code: 'generic-not-resolved',
            parameters: `Generic ${returnType.generic} in return type could not be resolved`,
          },
          returnType: undefined,
        };
      }
      return {
        error: undefined,
        returnType: resolved,
      };
    }
    default:
      return {error: undefined, returnType};
  }
}
