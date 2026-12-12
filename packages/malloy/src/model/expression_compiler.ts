/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {
  expressionIsAnalytic,
  isLiteral,
  exprHasKids,
  exprHasE,
  expressionIsAggregate,
  hasExpression,
  safeRecordGet,
} from './malloy_types';
import type {
  ArrayQueryExpr,
  JoinQueryExpr,
  Expr,
  FilterMatchExpr,
  FunctionCallNode,
  FunctionOverloadDef,
  FunctionParameterDef,
  FunctionOrderBy,
  GivenRefNode,
  QuerySegment,
  FieldnameNode,
  OutputFieldNode,
  GenericSQLExpr,
  FilteredExpr,
  UngroupNode,
  ParameterNode,
  AggregateExpr,
  SourceReferenceNode,
  CaseExpr,
} from './malloy_types';
import type {
  FilterParserResponse,
  FilterExpression,
} from '@malloydata/malloy-filter';
import {
  StringFilterExpression,
  NumberFilterExpression,
  BooleanFilterExpression,
  TemporalFilterExpression,
} from '@malloydata/malloy-filter';
import {
  sqlFullChildReference,
  type FieldInstanceResult,
  type FieldInstanceField,
  type UngroupSet,
} from './field_instance';
import {FilterCompilers} from './filter_compilers';
import type {SQLExprElement} from './utils';
import {
  exprMap,
  composeSQLExpr,
  range,
  AndChain,
  FIELDLESS_ALL_KEY,
  groupingKey,
  GenerateState,
  caseGroup,
} from './utils';
import {QueryFieldStruct, isBasicScalar} from './query_node';
import type {QueryStruct, QueryField} from './query_node';
import type {JoinInstance} from './join_instance';
import type {QueryInfo} from '../dialect';
import {MalloyCompileError} from './malloy_compile_error';
import {lookupGivenValue} from './given_binding';

/**
 * Deep copies an expression tree, preserving structure and types.
 */
function deepCopyExpr<T extends Expr>(expr: T): T {
  if (exprHasE(expr)) {
    return {...expr, e: deepCopyExpr(expr.e)};
  } else if (exprHasKids(expr)) {
    const copiedKids = {};
    for (const [name, kidExpr] of Object.entries(expr.kids)) {
      if (kidExpr === null) {
        copiedKids[name] = null;
      } else if (Array.isArray(kidExpr)) {
        copiedKids[name] = kidExpr.map(e => deepCopyExpr(e));
      } else {
        copiedKids[name] = deepCopyExpr(kidExpr);
      }
    }
    return {...expr, kids: copiedKids};
  }
  return {...expr};
}

/**
 * The tree decides how an expression groups, never SQL precedence: the SQL
 * for a node is parenthesized where it becomes an operand, unless that SQL is
 * a single term wherever it is written. A node with kids is always
 * parenthesized. Of the others, these are not a single term: `a--b` is a
 * comment, `a=b IS NULL` is `(a=b) IS NULL`, and `a=b IN (c)` is
 * `(a=b) IN (c)` to some databases.
 */
function operandNeedsParens(expr: Expr): boolean {
  if (exprHasKids(expr)) {
    return true;
  }
  switch (expr.node) {
    case 'unary-':
    case 'is-null':
    case 'is-not-null':
    case 'inGiven':
      return true;
    case 'numberLiteral':
      return expr.literal.startsWith('-');
  }
  return false;
}

/**
 * Compiles an expression tree by mutating it in-place to set all .sql fields.
 * Assumes the expression tree is already a copy that can be mutated.
 */
function compileExpr<T extends Expr>(
  resultSet: FieldInstanceResult,
  context: QueryStruct,
  expr: T,
  state: GenerateState = new GenerateState(),
  wrap = true
): T {
  /*
   * Translate the children first, and stash the translation
   * in the nodes themselves, so that if we call into the dialect
   * it will have access to the translated children.
   */
  if (exprHasE(expr)) {
    // A '()' node is the parentheses for what it holds
    compileExpr(resultSet, context, expr.e, state, expr.node !== '()');
  } else if (exprHasKids(expr)) {
    for (const kidExpr of Object.values(expr.kids)) {
      if (kidExpr === null) continue;
      if (Array.isArray(kidExpr)) {
        for (const e of kidExpr) {
          compileExpr(resultSet, context, e, state);
        }
      } else {
        compileExpr(resultSet, context, kidExpr, state);
      }
    }
  }

  /*
   * Give the dialect a chance to translate this node
   */
  const qi = resultSet.getQueryInfo();
  const dialectSQL = context.dialect.exprToSQL(qi, expr);
  if (dialectSQL) {
    expr.sql =
      wrap && operandNeedsParens(expr) ? `(${dialectSQL})` : dialectSQL;
    return expr;
  }

  const sql = (() => {
    switch (expr.node) {
      case 'field':
        return generateFieldFragment(resultSet, context, expr, state);
      case 'parameter':
        return generateParameterFragment(resultSet, context, expr, state);
      case 'given':
        return generateGivenFragment(resultSet, context, expr, state);
      case 'filteredExpr':
        return generateFilterFragment(resultSet, context, expr, state);
      case 'all':
      case 'exclude':
        return generateUngroupedFragment(resultSet, context, expr, state);
      case 'genericSQLExpr':
        return Array.from(
          stringsFromSQLExpression(resultSet, context, expr, state)
        ).join('');
      case 'arrayQuery':
        return generateArrayQueryFragment(resultSet, context, expr);
      case 'joinQuery':
        return generateJoinQueryFragment(resultSet, context, expr);
      case 'aggregate': {
        let agg = '';
        if (expr.function === 'sum') {
          agg = generateSumFragment(resultSet, context, expr, state);
        } else if (expr.function === 'avg') {
          agg = generateAvgFragment(resultSet, context, expr, state);
        } else if (expr.function === 'count') {
          agg = generateCountFragment(resultSet, context, expr, state);
        } else if (
          expr.function === 'min' ||
          expr.function === 'max' ||
          expr.function === 'distinct'
        ) {
          agg = generateSymmetricFragment(resultSet, context, expr, state);
        } else {
          throw new Error(
            `Internal Error: Unknown aggregate function ${expr.function}`
          );
        }
        if (resultSet.root().isComplexQuery && resultSet.root().emitsGroupSet) {
          let groupSet = resultSet.groupSet;
          if (state.totalGroupSet !== -1) {
            groupSet = state.totalGroupSet;
          }
          return caseGroup([groupSet], agg);
        }
        return agg;
      }
      case 'function_parameter':
        throw new Error(
          'Internal Error: Function parameter fragment remaining during SQL generation'
        );
      case 'outputField':
        return generateOutputFieldFragment(resultSet, context, expr, state);
      case 'function_call':
        return generateFunctionCallExpression(resultSet, context, expr, state);
      case 'spread':
        throw new Error(
          "Internal Error: expandFunctionCall() failed to process node: 'spread'"
        );
      case 'source-reference':
        return generateSourceReference(resultSet, context, expr);
      case '+':
      case '-':
      case '*':
      case '%':
      case '/':
      case '>':
      case '<':
      case '>=':
      case '<=':
      case '=':
        return `${expr.kids.left.sql}${expr.node}${expr.kids.right.sql}`;
      // Malloy inequality comparisons always return a boolean
      case '!=': {
        const notEqual = `${expr.kids.left.sql}!=${expr.kids.right.sql}`;
        return context.dialect.sqlNullIsTrue(notEqual);
      }
      case 'and':
      case 'or':
        return `${expr.kids.left.sql} ${expr.node} ${expr.kids.right.sql}`;
      case 'coalesce':
        return `COALESCE(${expr.kids.left.sql},${expr.kids.right.sql})`;
      case 'in': {
        const oneOf = expr.kids.oneOf.map(o => o.sql).join(',');
        return `${expr.kids.e.sql} ${expr.not ? 'NOT IN' : 'IN'} (${oneOf})`;
      }
      case 'inGiven': {
        const bound = resolveGivenBoundExpr(context, expr.givenRef);
        // null binding collapses to empty-set semantics — not the SQL
        // `IN (NULL)` shape, which has confusing NULL-membership rules.
        if (bound.node === 'null') {
          return context.dialect.sqlBoolean(expr.not);
        }
        if (bound.node !== 'arrayLiteral') {
          throw new Error(
            `Internal compiler error: 'inGiven' bound to '${bound.node}', expected 'arrayLiteral'. The translator should have rejected a non-array given here.`
          );
        }
        if (bound.kids.values.length === 0) {
          return context.dialect.sqlBoolean(expr.not);
        }
        const elemSqls = bound.kids.values.map(v =>
          exprToSQL(resultSet, context, v, state)
        );
        const verb = expr.not ? 'NOT IN' : 'IN';
        return `${expr.e.sql} ${verb} (${elemSqls.join(',')})`;
      }
      case 'like':
      case '!like': {
        const likeIt = expr.node === 'like' ? 'LIKE' : 'NOT LIKE';
        const compare =
          expr.kids.right.node === 'stringLiteral'
            ? context.dialect.sqlLike(
                likeIt,
                expr.kids.left.sql ?? '',
                expr.kids.right.literal
              )
            : `${expr.kids.left.sql} ${likeIt} ${expr.kids.right.sql}`;
        return expr.node === 'like'
          ? compare
          : context.dialect.sqlNullIsTrue(compare);
      }
      case '()':
        return `(${expr.e.sql})`;
      case 'not':
        return context.dialect.sqlNot(expr.e.sql ?? '');
      case 'unary-':
        return `-${expr.e.sql}`;
      case 'is-null':
        return `${expr.e.sql} IS NULL`;
      case 'is-not-null':
        return `${expr.e.sql} IS NOT NULL`;
      case 'true':
      case 'false':
        return context.dialect.sqlBoolean(expr.node === 'true');
      case 'null':
        return 'NULL';
      case 'case':
        return generateCaseSQL(expr);
      case '':
        return '';
      case 'filterCondition':
        // our child will be translated at the top of this function
        if (expr.e.sql) {
          expr.sql = expr.e.sql;
          return expr.sql;
        }
        return '';
      case 'functionDefaultOrderBy':
      case 'functionOrderBy':
        return '';
      // TODO: throw an error here; not simple because we call into this
      // code currently before the composite source is resolved in some cases
      case 'compositeField':
        return '{COMPOSITE_FIELD}';
      case 'filterMatch':
        return generateAppliedFilter(context, expr, qi);
      case 'filterLiteral':
        return 'INTERNAL ERROR FILTER EXPRESSION VALUE SHOULD NOT BE USED';
      default:
        throw new Error(
          `Internal Error: Unknown expression node '${
            expr.node
          }' ${JSON.stringify(expr, undefined, 2)}`
        );
    }
  })();

  expr.sql = wrap && operandNeedsParens(expr) ? `(${sql})` : sql;
  return expr;
}

/**
 * Converts an expression to SQL.
 * This function was extracted from QueryField.exprToSQL to break circular dependencies.
 */
export function exprToSQL(
  resultSet: FieldInstanceResult,
  context: QueryStruct,
  exprToTranslate: Expr,
  state: GenerateState = new GenerateState()
): string {
  // Make a deep copy that we can mutate during compilation
  const exprCopy = deepCopyExpr(exprToTranslate);

  // Compile the copy, setting .sql on all nodes
  const compiled = compileExpr(resultSet, context, exprCopy, state, false);

  return compiled.sql!;
}

/**
 * The SQL for an expression which will be written beside other SQL text, as
 * an operand of whatever that text does.
 */
function operandToSQL(
  resultSet: FieldInstanceResult,
  context: QueryStruct,
  operand: Expr,
  state: GenerateState
): string {
  return compileExpr(resultSet, context, deepCopyExpr(operand), state, true)
    .sql!;
}

function generateAppliedFilter(
  context: QueryStruct,
  filterMatchExpr: FilterMatchExpr,
  qi: QueryInfo
): string {
  let filterExpr = filterMatchExpr.kids.filterExpr;
  while (filterExpr.node === '()') {
    filterExpr = filterExpr.e;
  }
  if (filterExpr.node === 'parameter') {
    const name = filterExpr.path[0];
    context.eventStream?.emit('source-argument-compiled', {name});
    const argument = safeRecordGet(context.arguments(), name);
    if (argument?.value) {
      filterExpr = argument.value;
    } else {
      throw new MalloyCompileError(
        `Parameter '${name}' has no value, but a filter expression is required here.`,
        'compiler-filter-parameter-no-value',
        filterExpr.at
      );
    }
  }
  if (filterExpr.node === 'given') {
    const supplied = context.prepareResultOptions?.resolvedGivens?.get(
      filterExpr.id
    );
    if (supplied !== undefined) {
      filterExpr = supplied;
    } else {
      const decl = context.getModel().givens[filterExpr.id];
      if (decl?.default !== undefined) {
        filterExpr = decl.default;
      } else {
        throw new MalloyCompileError(
          unsatisfiedGivenMessage(filterExpr.refName),
          'compiler-given-no-value',
          filterExpr.at
        );
      }
    }
  }
  if (filterExpr.node !== 'filterLiteral') {
    throw new MalloyCompileError(
      "Filter context requires a filter-expression literal (e.g., `f'...'`) " +
        `or a parameter that resolves to one; got node '${filterExpr.node}'.`,
      'compiler-filter-not-literal',
      undefined
    );
  }
  const filterSrc = filterExpr.filterSrc;
  let fParse: FilterParserResponse<FilterExpression>;
  switch (filterMatchExpr.dataType) {
    case 'string':
      fParse = StringFilterExpression.parse(filterSrc);
      break;
    case 'number':
      fParse = NumberFilterExpression.parse(filterSrc);
      break;
    case 'boolean':
      fParse = BooleanFilterExpression.parse(filterSrc);
      break;
    case 'date':
    case 'timestamp':
    case 'timestamptz':
      fParse = TemporalFilterExpression.parse(filterSrc);
      break;
    default:
      throw new MalloyCompileError(
        `Filter type '${filterMatchExpr.dataType}' is not supported. ` +
          'Supported filter types: string, number, boolean, date, timestamp, timestamptz.',
        'compiler-filter-type-unsupported',
        undefined
      );
  }
  if (fParse.log.length > 0) {
    throw new MalloyCompileError(
      `Filter expression parse error: ${fParse.log[0]}.`,
      'compiler-filter-parse-error',
      undefined
    );
  }

  return FilterCompilers.compile(
    filterMatchExpr.dataType,
    fParse.parsed,
    filterMatchExpr.kids.expr.sql || '',
    context.dialect,
    qi
  );
}

// Helper functions for generateFunctionCallExpression
function getParameterMap(
  overload: FunctionOverloadDef,
  numArgs: number
): Map<string, {argIndexes: number[]; param: FunctionParameterDef}> {
  return new Map(
    overload.params.map((param, paramIndex) => {
      const argIndexes = param.isVariadic
        ? range(paramIndex, numArgs)
        : [paramIndex];
      return [param.name, {param, argIndexes}];
    })
  );
}

function expandFunctionCall(
  dialect: string,
  overload: FunctionOverloadDef,
  args: Expr[],
  orderBy: string | undefined,
  limit: string | undefined
) {
  function withCommas(es: Expr[]): SQLExprElement[] {
    const ret: SQLExprElement[] = [];
    for (let i = 0; i < es.length;) {
      ret.push(es[i]);
      i += 1;
      if (i < es.length) {
        ret.push(',');
      }
    }
    return ret;
  }
  const paramMap = getParameterMap(overload, args.length);
  if (overload.dialect[dialect] === undefined) {
    throw new Error(`Function is not defined for '${dialect}' dialect`);
  }
  const expanded = exprMap(overload.dialect[dialect].e, fragment => {
    if (fragment.node === 'spread') {
      const param = fragment.e;
      if (param.node !== 'function_parameter') {
        throw new Error(
          'Invalid function definition. Argument to spread must be a function parameter.'
        );
      }
      const entry = paramMap.get(param.name);
      if (entry === undefined) {
        return fragment;
      }
      const spread = entry.argIndexes.map(argIndex => args[argIndex]);
      return composeSQLExpr(withCommas(spread));
    } else if (fragment.node === 'function_parameter') {
      const entry = paramMap.get(fragment.name);
      if (entry === undefined) {
        return fragment;
      } else if (entry.param.isVariadic) {
        const spread = entry.argIndexes.map(argIndex => args[argIndex]);
        return composeSQLExpr(withCommas(spread));
      } else {
        // The template writes other SQL beside its argument
        const arg = args[entry.argIndexes[0]];
        return operandNeedsParens(arg) ? {node: '()', e: arg} : arg;
      }
    } else if (fragment.node === 'aggregate_order_by') {
      return orderBy
        ? composeSQLExpr([
            ` ${fragment.prefix ?? ''}${orderBy}${fragment.suffix ?? ''}`,
          ])
        : {node: ''};
    } else if (fragment.node === 'aggregate_limit') {
      return limit ? composeSQLExpr([` ${limit}`]) : {node: ''};
    }
    return fragment;
  });
  return expanded;
}

function getParamForArgIndex(params: FunctionParameterDef[], argIndex: number) {
  const prevVariadic = params.slice(0, argIndex).find(p => p.isVariadic);
  return prevVariadic ?? params[argIndex];
}

function generateAsymmetricStringAggExpression(
  resultSet: FieldInstanceResult,
  context: QueryStruct,
  value: Expr,
  separator: Expr | undefined,
  distinctKey: string,
  orderBy: FunctionOrderBy[] | undefined,
  dialectName: string,
  state: GenerateState,
  operandState: GenerateState
): string {
  if (orderBy) {
    throw new Error(
      `Function \`string_agg\` does not support fanning out with an order by in ${dialectName}`
    );
  }
  const valueSQL = generateDimFragment(resultSet, context, value, operandState);
  const separatorSQL = separator
    ? generateDimFragment(resultSet, context, separator, state)
    : '';

  return context.dialect.sqlStringAggDistinct(
    distinctKey,
    valueSQL,
    separatorSQL
  );
}

function generateAnalyticFragment(
  dialect: string,
  resultStruct: FieldInstanceResult,
  context: QueryStruct,
  expr: Expr,
  overload: FunctionOverloadDef,
  state: GenerateState,
  args: Expr[],
  partitionByFields?: string[],
  funcOrdering?: string
): string {
  const isComplex =
    resultStruct.root().isComplexQuery && resultStruct.root().emitsGroupSet;
  const partitionFields = getAnalyticPartitions(
    resultStruct,
    partitionByFields
  );
  const allPartitions = [
    ...(isComplex ? ['group_set'] : []),
    ...partitionFields,
  ];
  const partitionBy =
    allPartitions.length > 0 ? `PARTITION BY ${allPartitions.join(', ')}` : '';

  let orderBy = funcOrdering ?? '';
  const dialectOverload = overload.dialect[dialect];
  if (!funcOrdering && dialectOverload.needsWindowOrderBy) {
    // calculate the ordering.
    const obSQL: string[] = [];
    let orderingField: {name: string; fif: FieldInstanceField} | undefined;
    const orderByDef =
      (resultStruct.firstSegment as QuerySegment).orderBy ||
      resultStruct.calculateDefaultOrderBy();
    for (const ordering of orderByDef) {
      if (typeof ordering.field === 'string') {
        orderingField = {
          name: ordering.field,
          fif: resultStruct.getField(ordering.field),
        };
      } else {
        orderingField = resultStruct.getFieldByNumber(ordering.field);
      }
      if ('expressionType' in orderingField.fif.f.fieldDef) {
        const exprType = orderingField.fif.f.fieldDef['expressionType'];
        // TODO today we do not support ordering by analytic functions at all, so this works
        // but eventually we will, and this check will just want to ensure that the order field
        // isn't the same as the field we're currently compiling (otherwise we will loop infintely)
        if (expressionIsAnalytic(exprType)) {
          continue;
        }
      }
      if (resultStruct.firstSegment.type === 'reduce') {
        const orderSQL = orderingField.fif.getAnalyticalSQL(false);
        // const orderSQL = this.generateDimFragment(resultSet, context, arg, state)
        obSQL.push(` ${orderSQL} ${ordering.dir || 'ASC'}`);
      } else if (resultStruct.firstSegment.type === 'project') {
        // Verify that the field's parent result structure matches what we expect
        if (orderingField.fif.parent !== resultStruct) {
          throw new Error(
            `Field instance parent mismatch: field '${orderingField.name}' has parent from different result structure. ` +
              'This likely means the field is from a previous pipeline stage and needs special handling.'
          );
        }
        const orderSQL = orderingField.fif.generateExpression();
        obSQL.push(` ${orderSQL} ${ordering.dir || 'ASC'}`);
      }
    }

    if (obSQL.length > 0) {
      orderBy = ' ' + context.dialect.sqlOrderBy(obSQL, 'analytical');
    }
  }

  let between = '';
  if (dialectOverload.between) {
    const [preceding, following] = [
      dialectOverload.between.preceding,
      dialectOverload.between.following,
    ].map(value => {
      if (value === -1) {
        return 'UNBOUNDED';
      }
      if (typeof value === 'number') {
        return value;
      }
      const argIndex = overload.params.findIndex(param => param.name === value);
      const arg = args[argIndex];
      if (arg.node !== 'numberLiteral') {
        throw new Error('Invalid number of rows for window spec');
      }
      // TODO this does not handle float literals correctly
      return arg.literal;
    });
    between = `ROWS BETWEEN ${preceding} PRECEDING AND ${following} FOLLOWING`;
  }

  const funcSQL = exprToSQL(resultStruct, context, expr, state);

  let retExpr = `${funcSQL} OVER(${partitionBy} ${orderBy} ${between})`;
  if (isComplex) {
    retExpr = `CASE WHEN group_set=${resultStruct.groupSet} THEN ${retExpr} END`;
  }
  return retExpr;
}

export function generateFunctionCallExpression(
  resultSet: FieldInstanceResult,
  context: QueryStruct,
  frag: FunctionCallNode,
  state: GenerateState
): string {
  const overload = frag.overload;
  const args = frag.kids.args;
  const isSymmetric = frag.overload.isSymmetric ?? false;
  const isAsymmetricAggregate =
    expressionIsAggregate(overload.returnType.expressionType) && !isSymmetric;
  const distinctKey =
    isAsymmetricAggregate &&
    generateDistinctKeyIfNecessary(resultSet, context, frag.structPath);
  const operandState = isAsymmetricAggregate
    ? withSourceRowFilter(resultSet, context, frag.structPath, state)
    : state;
  const aggregateLimit = frag.limit ? `LIMIT ${frag.limit}` : undefined;
  if (
    frag.name === 'string_agg' &&
    distinctKey &&
    !context.dialect.supportsAggDistinct &&
    context.dialect.name !== 'snowflake'
  ) {
    return generateAsymmetricStringAggExpression(
      resultSet,
      context,
      args[0],
      args[1],
      distinctKey,
      frag.kids.orderBy,
      context.dialect.name,
      state,
      operandState
    );
  }
  if (distinctKey) {
    if (!context.dialect.supportsAggDistinct) {
      throw new Error(
        `Function \`${frag.name}\` does not support fanning out in ${context.dialect.name}`
      );
    }
    const argsExpressions = args.map(arg => {
      return generateDimFragment(resultSet, context, arg, operandState);
    });
    const orderBys = frag.kids.orderBy ?? [];
    const orderByExpressions = orderBys.map(ob => {
      const defaultOrderByArgIndex =
        overload.dialect[context.dialect.name].defaultOrderByArgIndex ?? 0;
      const expr =
        ob.node === 'functionOrderBy' ? ob.e : args[defaultOrderByArgIndex];
      return generateDimFragment(resultSet, context, expr, operandState);
    });
    return context.dialect.sqlAggDistinct(
      distinctKey,
      [...argsExpressions, ...orderByExpressions],
      valNames => {
        const vals: Expr[] = valNames.map((v, i) => {
          // Special case: the argument is required to be literal, so we use the actual argument
          // rather than the packed value
          // TODO don't even pack the value in the first place
          if (i < args.length) {
            const param = getParamForArgIndex(overload.params, i);
            if (param.allowedTypes.every(t => isLiteral(t.evalSpace))) {
              return args[i];
            }
          }
          return composeSQLExpr([v]);
        });
        const newArgs = vals.slice(0, argsExpressions.length);
        const orderBy: FunctionOrderBy[] = vals
          .slice(argsExpressions.length)
          .map((e, i) => {
            return {node: 'functionOrderBy', e, dir: orderBys[i].dir};
          });
        const orderBySQL = getFunctionOrderBy(
          resultSet,
          context,
          state,
          orderBy,
          newArgs,
          overload
        );
        const funcCall = expandFunctionCall(
          context.dialect.name,
          overload,
          newArgs,
          orderBySQL,
          aggregateLimit
        );
        return exprToSQL(resultSet, context, funcCall, state);
      }
    );
  } else {
    const mappedArgs = expressionIsAggregate(overload.returnType.expressionType)
      ? args.map((arg, index) => {
          // TODO We assume that all arguments to this aggregate-returning function need to
          // have filters applied to them. This is not necessarily true in the general case,
          // e.g. in a function `avg_plus(a, b) = avg(a) + b` -- here, `b` should not be
          // be filtered. But since there aren't any aggregate functions like this in the
          // standard library we have planned, we ignore this for now.
          // Update: Now we apply this only to arguments whose parameter is not constant-requiring.
          // So in `string_agg(val, sep)`, `sep` does not get filters applied to it because
          // it must be constant
          const param = getParamForArgIndex(overload.params, index);
          // TODO technically this should probably look at _which_ allowed param type was matched
          // for this argument and see if that type is at most constant... but we lose type information
          // by this point in the compilation, so that info would have to be passed into the func call
          // fragment.
          return param.allowedTypes.every(t => isLiteral(t.evalSpace))
            ? arg
            : composeSQLExpr([
                generateDimFragment(resultSet, context, arg, operandState),
              ]);
        })
      : args;
    const orderBySql = frag.kids.orderBy
      ? getFunctionOrderBy(
          resultSet,
          context,
          operandState,
          frag.kids.orderBy,
          args,
          overload
        )
      : '';
    const funcCall: Expr = expandFunctionCall(
      context.dialect.name,
      overload,
      mappedArgs,
      orderBySql,
      aggregateLimit
    );

    if (expressionIsAnalytic(overload.returnType.expressionType)) {
      const extraPartitions = (frag.partitionBy ?? []).map(outputName => {
        return `(${resultSet.getField(outputName).getAnalyticalSQL(false)})`;
      });
      return generateAnalyticFragment(
        context.dialect.name,
        resultSet,
        context,
        funcCall,
        overload,
        state,
        args,
        extraPartitions,
        orderBySql
      );
    }
    return exprToSQL(resultSet, context, funcCall, state);
  }
}

export function generateFieldFragment(
  resultSet: FieldInstanceResult,
  context: QueryStruct,
  expr: FieldnameNode,
  state: GenerateState
): string {
  // find the structDef and return the path to the field...
  const fieldRef = context.getFieldByName(expr.path, expr.at);
  if (hasExpression(fieldRef.fieldDef)) {
    const ret = exprToSQL(
      resultSet,
      fieldRef.parent,
      fieldRef.fieldDef.e,
      state
    );
    return `(${ret})`;
  } else {
    // Instead of calling FieldInstanceFeild.generateExpression, which will just call back here
    // copy what that would do ..

    // Check for distinct key by its characteristic properties
    if (
      fieldRef.fieldDef.type === 'string' &&
      fieldRef.fieldDef.name === '__distinct_key'
    ) {
      return generateDistinctKeySQL(fieldRef, resultSet);
    }

    // The normal case - just generate the SQL reference
    return sqlFullChildReference(
      fieldRef.parent,
      fieldRef.fieldDef.name,
      fieldRef.parent.structDef.type === 'record'
        ? {
            result: resultSet,
            field: fieldRef,
          }
        : undefined
    );
  }
}

export function generateOutputFieldFragment(
  resultSet: FieldInstanceResult,
  _context: QueryStruct,
  frag: OutputFieldNode,
  _state: GenerateState
): string {
  return `(${resultSet.getField(frag.name).getAnalyticalSQL(false)})`;
}

export function generateParameterFragment(
  resultSet: FieldInstanceResult,
  context: QueryStruct,
  expr: ParameterNode,
  state: GenerateState
): string {
  const name = expr.path[0];
  context.eventStream?.emit('source-argument-compiled', {name});
  const argument = safeRecordGet(context.arguments(), name);
  if (argument?.value) {
    return operandToSQL(resultSet, context, argument.value, state);
  }
  throw new MalloyCompileError(
    `Parameter '${expr.path.join('.')}' has no value supplied.`,
    'compiler-parameter-no-value',
    expr.at
  );
}

/**
 * Resolve a given to the Expr that should stand in for it at SQL emit:
 * supplied value if the caller bound one, otherwise the declaration's
 * default. Throws when neither is available — that case is a query the
 * compiler can't satisfy.
 *
 * Shared by `generateGivenFragment` ($NAME directly in an expression)
 * and the `'inGiven'` SQL-emit case ($ARR in `expr in $ARR`).
 */
function resolveGivenBoundExpr(context: QueryStruct, ref: GivenRefNode): Expr {
  const value = lookupGivenValue(
    context.prepareResultOptions?.resolvedGivens,
    context.getModel().givens,
    ref.id
  );
  if (value !== undefined) return value;
  throw new MalloyCompileError(
    unsatisfiedGivenMessage(ref.refName),
    'compiler-given-no-value',
    ref.at
  );
}

export function generateGivenFragment(
  resultSet: FieldInstanceResult,
  context: QueryStruct,
  expr: GivenRefNode,
  state: GenerateState
): string {
  // The bound expr may itself be a `$OTHER`-bearing expression; recursive
  // compile handles default chains.
  const bound = resolveGivenBoundExpr(context, expr);
  return operandToSQL(resultSet, context, bound, state);
}

function unsatisfiedGivenMessage(refName: string): string {
  return (
    `Given '${refName}' has no value and no default. ` +
    `To fix: supply it via \`.run({givens: {${refName}: ...}})\` if it's in scope, ` +
    'or add a default at its declaration, ' +
    `or import the given by name so a value can be supplied (e.g. \`import { ${refName} } from "..."\`).`
  );
}

export function generateFilterFragment(
  resultSet: FieldInstanceResult,
  context: QueryStruct,
  expr: FilteredExpr,
  state: GenerateState
): string {
  const allWhere = new AndChain(state.whereSQL);
  for (const cond of expr.kids.filterList) {
    allWhere.add(exprToSQL(resultSet, context, cond.e, state.withWhere()));
  }
  return exprToSQL(
    resultSet,
    context,
    expr.kids.e,
    state.withWhere(allWhere.sql())
  );
}

export function generateDimFragment(
  resultSet: FieldInstanceResult,
  context: QueryStruct,
  expr: Expr,
  state: GenerateState
): string {
  let dim = exprToSQL(resultSet, context, expr, state);
  if (state.whereSQL) {
    dim = `CASE WHEN ${state.whereSQL} THEN ${dim} END`;
  }
  return dim;
}

export function generateUngroupedFragment(
  resultSet: FieldInstanceResult,
  context: QueryStruct,
  expr: UngroupNode,
  state: GenerateState
): string {
  if (state.totalGroupSet !== -1) {
    throw new MalloyCompileError(
      "Cannot nest 'all()' or 'exclude()' inside another 'all()' calculation.",
      'compiler-nested-ungroup',
      undefined
    );
  }

  let totalGroupSet;
  let ungroupSet: UngroupSet | undefined;

  if (expr.fields && expr.fields.length > 0) {
    const key = groupingKey(expr.node, expr.fields);
    ungroupSet = resultSet.ungroupedSets.get(key);
    if (ungroupSet === undefined) {
      throw new Error(`Internal Error, cannot find groupset with key ${key}`);
    }
    totalGroupSet = ungroupSet.groupSet;
  } else {
    // A field-less all() in a nest with a `where:` has a group set of its
    // own; otherwise it reads the parent's.
    ungroupSet = resultSet.ungroupedSets.get(FIELDLESS_ALL_KEY);
    totalGroupSet =
      ungroupSet?.groupSet ??
      (resultSet.parent ? resultSet.parent.groupSet : 0);
  }

  const s = exprToSQL(
    resultSet,
    context,
    expr.e,
    state.withTotal(totalGroupSet)
  );

  const fields = resultSet.getUngroupPartitions(ungroupSet);

  let partitionBy = '';
  const fieldsString = fields.map(f => f.getAnalyticalSQL(true)).join(', ');
  if (fieldsString.length > 0) {
    partitionBy = `PARTITION BY ${fieldsString}`;
  }
  return `MAX(${s}) OVER (${partitionBy})`;
}

function getDistinctKeySQL(
  struct: QueryStruct,
  resultSet: FieldInstanceResult
): string {
  const distinctKeyField = struct.getDistinctKey();
  return generateDistinctKeySQL(distinctKeyField, resultSet);
}

export function generateDistinctKeyIfNecessary(
  resultSet: FieldInstanceResult,
  context: QueryStruct,
  structPath: string[] | undefined
): string | undefined {
  let struct = context;
  if (structPath) {
    struct = context.getStructByName(structPath);
  }
  if (needsSymetricCalculation(struct, resultSet)) {
    return getDistinctKeySQL(struct, resultSet);
  } else {
    return undefined;
  }
}

export function generateSumFragment(
  resultSet: FieldInstanceResult,
  context: QueryStruct,
  expr: AggregateExpr,
  state: GenerateState
): string {
  const dimSQL = generateDimFragment(
    resultSet,
    context,
    expr.e,
    withSourceRowFilter(resultSet, context, expr.structPath, state)
  );
  const distinctKeySQL = generateDistinctKeyIfNecessary(
    resultSet,
    context,
    expr.structPath
  );
  let ret;
  if (distinctKeySQL) {
    ret = context.dialect.sqlSumDistinct(distinctKeySQL, dimSQL, 'SUM');
  } else {
    ret = `SUM(${dimSQL})`;
  }
  return `COALESCE(${ret},0)`;
}

export function generateSymmetricFragment(
  resultSet: FieldInstanceResult,
  context: QueryStruct,
  expr: AggregateExpr,
  state: GenerateState
): string {
  const dimSQL = generateDimFragment(resultSet, context, expr.e, state);
  const f =
    expr.function === 'distinct' ? 'count(distinct ' : expr.function + '(';
  return `${f}${dimSQL})`;
}

export function generateAvgFragment(
  resultSet: FieldInstanceResult,
  context: QueryStruct,
  expr: AggregateExpr,
  state: GenerateState
): string {
  const dimSQL = generateDimFragment(
    resultSet,
    context,
    expr.e,
    withSourceRowFilter(resultSet, context, expr.structPath, state)
  );
  const distinctKeySQL = generateDistinctKeyIfNecessary(
    resultSet,
    context,
    expr.structPath
  );
  if (distinctKeySQL) {
    // A quotient, which is not a single term
    return `(${context.dialect.sqlSumDistinct(distinctKeySQL, dimSQL, 'AVG')})`;
  } else {
    return `AVG(${dimSQL})`;
  }
}

export function generateCountFragment(
  resultSet: FieldInstanceResult,
  context: QueryStruct,
  expr: AggregateExpr,
  state: GenerateState
): string {
  const struct = expr.structPath
    ? context.getStructByName(expr.structPath)
    : context;
  const join = joinOf(struct, resultSet);
  const func = join.leafiest ? 'COUNT(' : 'COUNT(DISTINCT ';
  // Counting the key counts only this source's own rows: the key is NULL on
  // a row where the source is unmatched.
  const thing =
    !join.leafiest || join.canBeUnmatched
      ? getDistinctKeySQL(struct, resultSet)
      : '1';

  if (state.whereSQL) {
    return `${func}CASE WHEN ${state.whereSQL} THEN ${thing} END)`;
  } else {
    return `${func}${thing})`;
  }
}

export function generateSourceReference(
  resultSet: FieldInstanceResult,
  context: QueryStruct,
  expr: SourceReferenceNode
): string {
  if (expr.path === undefined) {
    return context.getSQLIdentifier();
  } else {
    return context.getFieldByName(expr.path).getIdentifier();
  }
}

export function generateCaseSQL(pf: CaseExpr): string {
  const caseStmt = ['CASE'];
  if (pf.kids.caseValue !== undefined) {
    caseStmt.push(`${pf.kids.caseValue.sql}`);
  }
  for (let i = 0; i < pf.kids.caseWhen.length; i += 1) {
    caseStmt.push(
      `WHEN ${pf.kids.caseWhen[i].sql} THEN ${pf.kids.caseThen[i].sql}`
    );
  }
  if (pf.kids.caseElse !== undefined) {
    caseStmt.push(`ELSE ${pf.kids.caseElse.sql}`);
  }
  caseStmt.push('END');
  return caseStmt.join(' ');
}

export function getFunctionOrderBy(
  resultSet: FieldInstanceResult,
  context: QueryStruct,
  state: GenerateState,
  orderBy: FunctionOrderBy[],
  args: Expr[],
  overload: FunctionOverloadDef
): string | undefined {
  if (orderBy.length === 0) return undefined;
  return (
    'ORDER BY ' +
    orderBy
      .map(ob => {
        const defaultOrderByArgIndex =
          overload.dialect[context.dialect.name].defaultOrderByArgIndex ?? 0;
        const expr =
          ob.node === 'functionOrderBy' ? ob.e : args[defaultOrderByArgIndex];
        const osql = generateDimFragment(resultSet, context, expr, state);
        const dirsql =
          ob.dir === 'asc' ? ' ASC' : ob.dir === 'desc' ? ' DESC' : '';
        return `${osql}${dirsql}`;
      })
      .join(', ')
  );
}

export function getAnalyticPartitions(
  resultStruct: FieldInstanceResult,
  extraPartitionFields?: string[]
): string[] {
  const ret: string[] = [];
  let p = resultStruct.parent;
  while (p !== undefined) {
    const scalars = p.fields(
      fi => isBasicScalar(fi.f) && fi.fieldUsage.type === 'result'
    );
    const partitionSQLs = scalars.map(fi => fi.getAnalyticalSQL(true));
    ret.push(...partitionSQLs);
    p = p.parent;
  }
  if (extraPartitionFields) {
    ret.push(...extraPartitionFields);
  }
  return ret;
}

export function* stringsFromSQLExpression(
  resultSet: FieldInstanceResult,
  context: QueryStruct,
  e: GenericSQLExpr,
  state: GenerateState
): Generator<string, void, unknown> {
  /*
   * Like template strings, the array of strings is paired with template insertions,
   * each string is followed by at most one expression to be inserted
   */
  const subExprList = [...e.kids.args];
  for (const str of e.src) {
    yield str;
    const expr = subExprList.shift();
    if (expr) {
      yield exprToSQL(resultSet, context, expr, state);
    }
  }
}

// `array -> { ... }`, which the query compiler writes: in place with the
// dialect's array functions, or as a correlated subquery over the row's
// array.
function generateArrayQueryFragment(
  resultSet: FieldInstanceResult,
  context: QueryStruct,
  expr: ArrayQueryExpr
): string {
  const array = expr.kids.array;
  const arrayField =
    array.node === 'field' ? context.getFieldByName(array.path) : undefined;
  const compile = resultSet.root().compileArrayQuery;
  if (
    !(arrayField instanceof QueryFieldStruct) ||
    array.sql === undefined ||
    compile === undefined
  ) {
    throw new Error('Internal Error: an array query needs a named array');
  }
  return compile(
    arrayField.queryStruct,
    array.sql,
    expr.pipeline,
    array.node === 'field' ? array.at : undefined
  );
}

// `join -> { ... }` on a join_many, which the query compiler writes: a
// query on the joined source grouped by the join's keys, joined back to the
// row on them.
function generateJoinQueryFragment(
  resultSet: FieldInstanceResult,
  context: QueryStruct,
  expr: JoinQueryExpr
): string {
  const name = expr.path.join('.');
  const join = context.getFieldByName(expr.path);
  if (!(join instanceof QueryFieldStruct)) {
    throw new Error(
      `Internal Error: '${name}', queried with ->, is not a join`
    );
  }
  const compile = resultSet.root().compileJoinQuery;
  if (compile === undefined) {
    throw new Error(
      `Internal Error: the query on '${name}' is compiled outside a query`
    );
  }
  const rowKeys = expr.kids.rowKeys.map(k => k.sql);
  if (!rowKeys.every((k): k is string => k !== undefined)) {
    throw new Error(
      `Internal Error: a key of the query on '${name}' was not compiled`
    );
  }
  return compile({
    join: join.queryStruct,
    context,
    rowKeys,
    expr,
    resultSet,
  });
}

function generateDistinctKeySQL(
  fieldRef: QueryField,
  resultSet: FieldInstanceResult
): string {
  const parent = fieldRef.parent;

  if (parent.primaryKey()) {
    const pk = parent.getPrimaryKeyField(fieldRef.fieldDef);
    // Recursively generate the primary key SQL
    return generateFieldFragment(
      resultSet,
      parent,
      {node: 'field', path: [pk.getIdentifier()]},
      new GenerateState()
    );
  } else if (parent.structDef.type === 'array') {
    const parentKeySQL = parent.parent
      ? getDistinctKeySQL(parent.parent, resultSet)
      : '';
    return parent.dialect.sqlMakeUnnestKey(
      parentKeySQL,
      parent.dialect.sqlFieldReference(
        parent.getIdentifier(),
        'table',
        '__row_id',
        'string'
      )
    );
  } else {
    return parent.dialect.sqlFieldReference(
      parent.getIdentifier(),
      'table',
      '__distinct_key',
      'string'
    );
  }
}

function joinOf(qs: QueryStruct, resultSet: FieldInstanceResult): JoinInstance {
  const joinName = qs.getJoinableParent().getIdentifier();
  const join = resultSet.root().joins.get(joinName);
  if (join) {
    return join;
  }
  throw new Error(`Join ${joinName} not found in result set`);
}

function needsSymetricCalculation(
  qs: QueryStruct,
  resultSet: FieldInstanceResult
): boolean {
  return !joinOf(qs, resultSet).leafiest;
}

// An aggregate computed at a source aggregates that source's rows. Where the
// source is unmatched there is no such row, but an expression can still have
// a value there (a constant, a `??`, a column of another source), so the
// aggregate's operand is made NULL on those rows.
function withSourceRowFilter(
  resultSet: FieldInstanceResult,
  context: QueryStruct,
  structPath: string[] | undefined,
  state: GenerateState
): GenerateState {
  const struct = structPath ? context.getStructByName(structPath) : context;
  if (!joinOf(struct, resultSet).canBeUnmatched) {
    return state;
  }
  const sourceRowExists = `${getDistinctKeySQL(struct, resultSet)} IS NOT NULL`;
  return state.withWhere(
    new AndChain(state.whereSQL).add(sourceRowExists).sql()
  );
}
