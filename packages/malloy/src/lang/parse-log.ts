/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {
  DocumentLocation,
  ExpressionValueType,
} from '../model/malloy_types';
import type {EventStream} from '../runtime_types';
import type {Tag} from '@malloydata/malloy-tag';

export type LogSeverity = 'error' | 'warn' | 'debug';

/**
 * Default severity is "error"
 */
export interface LogMessage {
  message: string;
  at?: DocumentLocation;
  severity: LogSeverity;
  code: string;
  replacement?: string;
  errorTag?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data?: any;
}

export interface MessageLogger {
  log(logMsg: LogMessage): void;
  reset(): void;
  getLog(): LogMessage[];
  hasErrors(): boolean;
  noErrors(): boolean;
  empty(): boolean;
}

/**
 * Whether `log` is a warning that a `suppress` in `flags` names, written as
 * logged or with every `-` as `_`. `flags` is asked for only for a warning.
 * See `src/doc/compiler-flags.md`.
 */
export function suppresses(
  log: LogMessage,
  flags: () => Tag | undefined
): boolean {
  if (log.severity !== 'warn') {
    return false;
  }
  const tag = flags();
  return (
    tag !== undefined &&
    (tag.has('suppress', log.code) ||
      tag.has('suppress', log.code.replace(/-/g, '_')))
  );
}

export class BaseMessageLogger implements MessageLogger {
  private rawLog: LogMessage[] = [];
  private readonly fileFlags = new Map<string, Tag>();

  constructor(private readonly eventStream: EventStream | null) {}

  getLog(): LogMessage[] {
    return this.rawLog;
  }

  /**
   * The compiler flags of the file at `url`. From now on a warning located
   * in that file is dropped when they `suppress` its code.
   */
  setFileFlags(url: string, flags: Tag): void {
    this.fileFlags.set(url, flags);
  }

  /**
   * Add a message to the log.
   */
  log(logMsg: LogMessage): void {
    const at = logMsg.at;
    if (suppresses(logMsg, () => at && this.fileFlags.get(at.url))) {
      return;
    }
    this.rawLog.push(logMsg);
    this.eventStream?.emit(`translation-${logMsg.severity}`, {
      code: logMsg.code,
      data: logMsg.data,
      message: logMsg.message,
    });
  }

  reset(): void {
    this.rawLog.length = 0;
  }

  noErrors(): boolean {
    return !this.hasErrors();
  }

  hasErrors(): boolean {
    const firstError = this.rawLog.find(l => l.severity !== 'warn');
    return firstError !== undefined;
  }

  empty(): boolean {
    return this.rawLog.length === 0;
  }
}

type MessageParameterTypes = {
  'pick-type-does-not-match': {
    pickType: ExpressionValueType;
    returnType: ExpressionValueType;
  };
  'pick-else-type-does-not-match': {
    elseType: ExpressionValueType;
    returnType: ExpressionValueType;
  };
  'pick-default-type-does-not-match': {
    defaultType: ExpressionValueType;
    returnType: ExpressionValueType;
  };
  'pick-missing-else': {};
  'pick-missing-value': {};
  'pick-illegal-partial': {};
  'applied-is-not-a-test': {resultType: ExpressionValueType};
  'pick-when-must-be-boolean': {whenType: ExpressionValueType};
  'pick-non-atomic-type': string;
  'experiment-not-enabled': {experimentId: string};
  'array-query-not-array': string;
  'array-query-not-scalar': string;
  'array-query-not-supported': string;
  'array-query-not-in-place': string;
  'join-query-not-many': string;
  'join-query-key': string;
  'join-query-unsupported': string;
  'join-query-shape': string;
  'join-query-cost': string;
  'exists-not-filter': string;
  'exists-having-not-aggregate': string;
  'experimental-dialect-not-enabled': {dialect: string};
  // `nest` names what is nested, when it is not a nested query: the rows of
  // a query on a join.
  'nesting-unsupported': {dialect: string; nest?: string};
  'boolean-value-unsupported': {dialect: string; where: string; hint: string};
  'wildcard-omits-boolean': {
    dialect: string;
    wildcard: string;
    name: string;
    hint: string;
  };
  'nested-multi-stage-unsupported': {dialect: string; nest?: string};
  'nested-first-stage-unsupported': {
    dialect: string;
    stage: string;
    nest?: string;
  };
  'nested-projection-limit-unsupported': {dialect: string; nest?: string};
  'nested-projection-calculate-unsupported': {dialect: string; nest?: string};
  'nested-index-stage-unsupported': {dialect: string; nest?: string};
  'sql-native-not-allowed-in-expression': {
    rawType: string | undefined;
  };
  'ambiguous-view-type': {};
  'failed-to-compute-absolute-import-url': string;
  'import-error': {message: string; url: string};
  'circular-import': {loop: string[]};
  'parsed-non-malloy-document': {url: string};
  'parse-exception': {message: string};
  'syntax-error': {message: string};
  'internal-translator-error': {message: string};
  'invalid-timezone': {timezone: string};
  // Old Style
  'aggregate-source-not-found': string;
  'name-conflict-with-global': string;
  'too-many-arguments-for-time-extraction': string;
  'invalid-type-for-time-extraction': string;
  'invalid-types-for-time-measurement': string;
  'invalid-timeframe-for-time-measurement': string;
  'invalid-time-extraction-unit': string;
  'untranslated-parse-node': string;
  'invalid-aggregate-source': string;
  'missing-aggregate-expression': string;
  'aggregate-of-aggregate': string;
  'bad-join-usage': string;
  'aggregate-traverses-join-cross': string;
  'aggregate-traverses-join-many': string;
  'aggregate-traverses-repeated-relationship': string;
  'alternation-as-value': string;
  'invalid-sql-native-type': string;
  'mismatched-coalesce-types': string;
  'function-not-found': string;
  'case-insensitive-function': string;
  'call-of-non-function': string;
  'no-matching-function-overload': string;
  'invalid-function-argument-expression-type': string;
  'invalid-function-argument-evaluation-space': string;
  'literal-null-function-argument': string;
  'non-aggregate-function-with-source': string;
  'aggregate-order-by-experiment-not-enabled': string;
  'function-does-not-support-order-by': string;
  'function-does-not-support-limit': string;
  'partition-by-not-found': string;
  'non-scalar-or-aggregate-partition-by': string;
  'sql-functions-experiment-not-enabled': string;
  'invalid-sql-function-argument': string;
  'unsupported-sql-function-interpolation': string;
  'sql-function-interpolation-not-found': string;
  'function-returns-any': string;
  'unsupported-type-for-time-truncation': string;
  'filter-of-non-aggregate': string;
  'aggregate-filter-expression-not-scalar': string;
  'partition-by-of-non-window-function': string;
  'expression-limit-already-specified': string;
  'limit-of-non-aggregate-function': string;
  'order-by-of-non-aggregate-function': string;
  'unsupported-type-for-time-extraction': string;
  'ungroup-of-non-aggregate': string;
  'ungroup-of-ungrouped-aggregate': string;
  'ungroup-field-not-in-output': string;
  'ungroup-with-non-scalar': string;
  'invalid-duration-quantity': string;
  'range-as-value': string;
  'analytic-order-by-missing-field': string;
  'analytic-order-by-not-output': string;
  'analytic-order-by-not-aggregate-or-output': string;
  'aggregate-order-by-not-scalar': string;
  'aggregate-order-by-expression-not-allowed': string;
  'aggregate-order-by-without-field-or-direction': string;
  'partial-as-value': string;
  'top-by-non-aggregate': string;
  'definition-name-conflict': string;
  'invalid-field-in-index-query': string;
  'name-conflict-in-wildcard-expansion': string;
  'invalid-parameter-reference': string;
  'parameter-not-found': string;
  'wildcard-matched-no-fields': string;
  'unexpected-index-segment': string;
  'accept-parameter': string;
  'except-parameter': string;
  'field-list-edit-not-found': string;
  'unexpected-element-type': string;
  'field-not-found': string;
  'composite-field-type-mismatch': string;
  'invalid-composite-source-input': string;
  'could-not-resolve-composite-source': string;
  'empty-composite-source': string;
  'unnecessary-composite-source': string;
  'composite-source-atomic-fields-only': string;
  'composite-source-connection-mismatch': string;
  'invalid-property-access-in-field-reference': string;
  'parameter-default-does-not-match-declared-type': string;
  'parameter-null-default-without-declared-type': string;
  'parameter-illegal-default-type': string;
  'parameter-missing-default-or-type': string;
  'index-limit-already-specified': string;
  'index-by-already-specified': string;
  'illegal-operation-for-index': string;
  'refinement-of-index-segment': string;
  'incompatible-segment-for-select-refinement': string;
  'illegal-operation-in-select-segment': string;
  'limit-already-specified': string;
  'ordering-already-specified': string;
  'incompatible-segment-for-reduce-refinement': string;
  'query-reference-not-found': string;
  'non-query-used-as-query': string;
  'failed-field-definition': string;
  'null-typed-field-definition': string;
  'invalid-type-for-field-definition': string;
  'circular-reference-in-field-definition': string;
  'output-name-conflict': string;
  'output-field-auto-renamed': string;
  'select-of-view': string;
  'select-of-analytic': string;
  'select-of-aggregate': string;
  'aggregate-in-dimension': string;
  'index-of-view': string;
  'index-of-analytic': string;
  'index-of-aggregate': string;
  'analytic-in-dimension': string;
  'scalar-in-measure': string;
  'analytic-in-measure': string;
  'view-in-declare': string;
  'analytic-in-declare': string;
  'calculate-of-view': string;
  'calculate-of-aggregate': string;
  'calculate-of-scalar': string;
  'aggregate-of-view': string;
  'aggregate-of-analytic': string;
  'aggregate-of-scalar': string;
  'group-by-view': string;
  'group-by-analytic': string;
  'group-by-aggregate': string;
  'non-boolean-filter': string;
  'analytic-in-having': string;
  'source-field-in-having': string;
  'output-field-in-aggregate': string;
  'calculate-with-having': string;
  'having-without-group-by': string;
  'illegal-operation-in-index-segment': string;
  'analytic-in-where': string;
  'aggregate-in-where': string;
  'order-by-not-found-in-output': string;
  'order-by-analytic': string;
  'order-by-bad-reference': string;
  'now-is-not-a-function': string;
  'illegal-index-operation': string;
  'illegal-project-operation': string;
  'illegal-grouping-operation': string;
  'top-by-not-found-in-output': string;
  'top-by-analytic': string;
  'top-by-aggregate': string;
  'top-by-not-in-output': string;
  'source-not-found': string;
  'invalid-source-from-query': string;
  'invalid-source-from-function': string;
  'invalid-source-from-connection': string;
  'invalid-source-from-user-type': string;
  'user-type-not-found': string;
  'not-a-user-type': string;
  'invalid-source-source': string;
  'unnamed-source-argument': string;
  'duplicate-source-argument': string;
  'source-parameter-not-found': string;
  'missing-source-argument': string;
  'multiple-field-list-edits': string;
  'multiple-primary-keys': string;
  'unexpected-source-property': string;
  'aggregate-in-source-filter': string;
  'invalid-connection-for-sql-source': string;
  'sql-source-connection-mismatch': string;
  'failed-to-fetch-sql-source-schema': string;
  'invalid-sql-source': string;
  'non-top-level-sql-source': string;
  'failed-to-fetch-table-schema': string;
  'invalid-connection-for-table-source': string;
  'join-connection-mismatch': string;
  'join-on-primary-key-type-mismatch': string;
  'join-primary-key-not-found': string;
  'join-with-without-primary-key': string;
  'non-boolean-join-on': string;
  'invalid-rename-with-same-name': string;
  'failed-rename': string;
  'rename-field-not-found': string;
  'invalid-join-source': string;
  'failed-to-compute-arrow-source': string;
  'failed-to-compute-source-from-query': string;
  'failed-to-compute-source-to-extend': string;
  'failed-to-compute-source-to-type': string;
  'cannot-use-as-query': string;
  'source-or-query-not-found': string;
  'illegal-query-argument': string;
  'cannot-use-user-type-as-source': string;
  'illegal-refinement-of-source': string;
  'invalid-source-as-query': string;
  'invalid-sql-source-interpolation': string;
  'failed-to-expand-sql-source': string;
  'query-definition-name-conflict': string;
  'query-definition-from-non-query': string;
  'source-definition-name-conflict': string;
  'user-type-definition-name-conflict': string;
  'given-definition-name-conflict': string;
  'virtual-source-not-yet-implemented': string;
  'virtual-source-missing-user-type-refs': string;
  'virtual-source-unknown-dialect': string;
  'user-type-field-missing': string;
  'user-type-type-mismatch': string;
  'user-type-field-conflict': string;
  'parameter-name-conflict': string;
  'parameter-shadowing-field': string;
  'invalid-import-url': string;
  'invalid-table-path': string;
  'no-translator-for-import': string;
  'name-conflict-on-selective-import': string;
  'selective-import-not-found': string;
  'name-conflict-on-indiscriminate-import': string;
  'failed-import': string;
  'export-name-not-defined': string;
  'export-name-not-exportable': string;
  'duplicate-export-name': string;
  'unsatisfied-given-in-query': string;
  'unsatisfied-given-in-persist-source': string;
  'given-alias-collision': string;
  'failed-to-compute-output-schema': string;
  'invalid-timeframe-for-time-offset': string;
  'time-comparison-type-mismatch': string;
  'comparison-type-mismatch': string;
  'match-operator-type-mismatch': string;
  'arithmetic-operation-type-mismatch': string;
  'time-offset-type-mismatch': string;
  'unexpected-binary-operator': string;
  'illegal-reference-in-parameter-default': string;
  'given-reference-not-implemented': string;
  'given-not-found': string;
  'given-no-tags-after-is': string;
  'in-given-rhs-not-array': {givenName: string; actualType: string};
  'in-given-rhs-not-basic-array': {givenName: string; elementType: string};
  'in-given-type-mismatch': {lhsType: string; elementType: string};
  'inline-no-default': {name: string};
  'inline-bad-operator': {name: string; operators: string};
  'inline-bad-operator-in-ref': {
    name: string;
    refName: string;
    operators: string;
  };
  'invalid-given-modifier': {modifier: string};
  'illegal-filter-type': string;
  'invalid-source-from-given': string;
  'aggregate-analytic-in-select': string;
  'refinement-of-raw-query': string;
  'illegal-multistage-refinement-operation': string;
  'illegal-refinement-operation': string;
  'view-not-found': string;
  'refinement-with-joined-view': string;
  'nest-of-joined-view': string;
  'refinement-with-source': string;
  'nest-of-source': string;
  'mismatched-view-types-for-refinement': string;
  'ordering-overridden-in-refinement': string;
  'limit-overridden-in-refinement': string;
  'name-conflict-in-refinement': string;
  'refinement-with-multistage-view': string;
  'foreign-key-in-join-cross': string;
  'expression-type-error': string;
  'unexpected-statement-in-translation': string;
  'illegal-query-interpolation-outside-sql-block': string;
  'percent-terminated-query-interpolation': string;
  'failed-to-parse-time-literal': string;
  'table-function': string;
  'missing-on-in-join-many': string;
  'foreign-key-in-join-many': string;
  'join-statement-in-view': string;
  'unknown-matrix-operation': string;
  'declare': string;
  'query-in-source': string;
  'invalid-reference-only-aggregation': string;
  'project': string;
  'top-by': string;
  'anonymous-query': string;
  'anonymous-nest': string;
  'count-expression-with-locality': string;
  'invalid-symmetric-aggregate': string;
  'invalid-asymmetric-aggregate': string;
  'aggregate-parse-error': string;
  'wildcard-in-aggregate': string;
  'unexpected-malloy-type': string;
  'failed-to-parse-function-name': string;
  'orphaned-object-annotation': string;
  'unclosed-block-annotation': string;
  'malformed-route': {prefix: string};
  'reserved-route': {prefix: string};
  'misplaced-model-annotation': string;
  'unexpected-non-source-query-expression-node': string;
  'sql-not-like': string;
  'sql-like': string;
  'sql-is-not-null': string;
  'sql-is-null': string;
  'illegal-record-property-type': string;
  'record-literal-needs-keys': string;
  'not-yet-implemented': string;
  'cannot-rename-join-field': string;
  'sql-case': string;
  'case-then-type-does-not-match': {
    thenType: ExpressionValueType;
    returnType: ExpressionValueType;
  };
  'case-else-type-does-not-match': {
    elseType: ExpressionValueType;
    returnType: ExpressionValueType;
  };
  'case-when-must-be-boolean': {whenType: ExpressionValueType};
  'case-when-type-does-not-match': {
    whenType: ExpressionValueType;
    valueType: ExpressionValueType;
  };
  'or-choices-only': string;
  'sql-in': string;
  'except-star-and-list': string;
  'dialect-cast-unsafe-only': string;
  'field-not-accessible': string;
  'cannot-expand-access': string;
  'conflicting-access-modifier': string;
  'accept-except-not-compatible-with-include': string;
  'already-renamed': string;
  'wildcard-except-redundant': string;
  'already-used-star-in-include': string;
  'include-after-exclude': string;
  'duplicate-include': string;
  'exclude-after-include': string;
  'exclude-after-exclude': string;
  'cannot-rename-non-field': string;
  'array-values-incompatible': string;
  'invalid-resolved-type-for-array': string;
  'generic-not-resolved': string;
  'cannot-tag-include-except': string;
  'unsupported-path-in-include': string;
  'wildcard-include-rename': string;
  'literal-string-newline': string;
  'filter-expression-type': string;
  'filter-expression-error': string;
  'invalid-malloy-query-document': string;
  'analytic-in-drill': string;
  'aggregate-in-drill': string;
  'illegal-drill': string;
  'drill-not-equality': string;
  'drill-lhs-not-id': string;
  'drill-rhs-not-literal': string;
  'invalid-drill-reference': string;
  'drill-view-reference-not-found': string;
  'drill-view-reference-not-field': string;
  'drill-view-reference-not-view': string;
  'drill-incompatible-segment': string;
  'drill-nest-not-found': string;
  'drill-field-not-found': string;
  'drill-field-reference-not-field': string;
  'grouped-by-not-found': string;
  'non-scalar-grouped-by': string;
  'missing-required-group-by': string;
  'invalid-partition-composite': string;
  'integer-literal-out-of-range': string;
  'restricted-construct-forbidden': string;
};

export const MESSAGE_FORMATTERS: PartialErrorCodeMessageMap = {
  'pick-type-does-not-match': e => ({
    message: `pick type \`${e.pickType}\` does not match return type \`${e.returnType}\``,
    tag: 'pick-values-must-match',
  }),
  'pick-else-type-does-not-match': e => ({
    message: `else type \`${e.elseType}\` does not match return type \`${e.returnType}\``,
    tag: 'pick-values-must-match',
  }),
  'pick-default-type-does-not-match': e => ({
    message: `default type \`${e.defaultType}\` does not match return type \`${e.returnType}\``,
    tag: 'pick-values-must-match',
  }),
  'experimental-dialect-not-enabled': e =>
    `Requires compiler flag '##! experimental.dialect.${e.dialect}'`,
  'nesting-unsupported': e =>
    e.nest
      ? `'${e.dialect}' does not support nested queries, so it cannot return ${e.nest}; a query of one \`aggregate:\` gives a value`
      : `'${e.dialect}' does not support nested queries`,
  'boolean-value-unsupported': e =>
    `'${e.dialect}' does not support a boolean ${e.where}; ${e.hint}`,
  'wildcard-omits-boolean': e =>
    `'${e.name}' is left out of '${e.wildcard}': '${e.dialect}' does not support a boolean as a result column; ${e.hint}`,
  'nested-multi-stage-unsupported': e =>
    `'${e.dialect}' does not support a multi-stage pipeline ('->') in ${e.nest ?? 'a nested query'}`,
  'nested-first-stage-unsupported': e =>
    e.stage === 'index'
      ? `'${e.dialect}' can't run ${e.nest ?? 'a nested query'} whose first stage is an 'index:' with another stage after it`
      : `'${e.dialect}' can't run ${e.nest ?? 'a nested query'} whose first stage is a 'select:' with another stage after it; make the first stage a 'group_by:'`,
  'nested-projection-calculate-unsupported': e =>
    `'${e.dialect}' does not support 'calculate:' in a 'select:' stage after ${e.nest ? `the first stage of ${e.nest}` : "a nested query's first stage"}; put the 'calculate:' in a 'group_by:' stage`,
  'nested-index-stage-unsupported': e =>
    `'${e.dialect}' does not support 'index:' as a later stage of ${e.nest ?? 'a nested query'}`,
  'nested-projection-limit-unsupported': e =>
    e.nest
      ? `'${e.dialect}' does not support 'limit:' on a 'select:' in ${e.nest}; use 'group_by:' with 'limit:'`
      : `'${e.dialect}' does not support 'limit:' on a nested 'select:'`,
  'pick-missing-else':
    "pick incomplete, missing 'else'; only a pick applied to a value with '?' can leave it out",
  'applied-is-not-a-test': e =>
    `This is applied to a value, so it must be a test which results in a boolean, and it results in '${e.resultType}'`,
  'pick-missing-value':
    "A 'pick' with nothing before its 'when' picks the value it is applied to, so the pick must be applied to a value with '?'",
  'pick-illegal-partial':
    "This 'when' is not a condition, so the pick must be applied to a value with '?'",
  'pick-when-must-be-boolean': e =>
    `when expression must be boolean, not ${e.whenType}; to test a value against each 'when', apply the pick to the value with '?'`,
  'sql-native-not-allowed-in-expression': e => ({
    message: `Unsupported SQL native type '${e.rawType}' not allowed in expression`,
    tag: 'unsupported-sql-native-type-not-allowed-in-expression',
  }),
  'experiment-not-enabled': e =>
    `Experimental flag \`${e.experimentId}\` is not set, feature not available`,
  'ambiguous-view-type':
    "Can't determine view type (`group_by` / `aggregate` / `nest`, `project`, `index`)",
  'import-error': e =>
    e.message.includes(e.url)
      ? `import error: ${e.message}`
      : `import '${e.url}' error: ${e.message}`,
  'circular-import': e => `Circular import: ${e.loop.join(' -> ')}`,
  'parsed-non-malloy-document': e =>
    `'${e.url}' did not parse to malloy document`,
  'parse-exception': e => `Malloy internal parser exception [${e.message}]`,
  'syntax-error': e => e.message,
  'internal-translator-error': e => `Internal Translator Error: ${e.message}`,
  'invalid-timezone': e => `Invalid timezone: ${e.timezone}`,
  'case-then-type-does-not-match': e =>
    `Case then type ${e.thenType} does not match return type ${e.returnType}`,
  'case-else-type-does-not-match': e =>
    `Case else type ${e.elseType} does not match return type ${e.returnType}`,
  'case-when-must-be-boolean': e =>
    `Case when expression must be boolean, not ${e.whenType}`,
  'case-when-type-does-not-match': e =>
    `Case when type ${e.whenType} does not match value type ${e.valueType}`,
  'in-given-rhs-not-array': e =>
    `\`in $${e.givenName}\` requires \`${e.givenName}\` to be an array , but it is \`${e.actualType}\``,
  'in-given-rhs-not-basic-array': e =>
    `\`in $${e.givenName}\` requires \`${e.givenName}\` to be an array of a basic type (string, number, etc.), but its element type is \`${e.elementType}\``,
  'in-given-type-mismatch': e =>
    `\`in\` left-hand side type \`${e.lhsType}\` does not match the array element type \`${e.elementType}\``,
  'inline-no-default': e =>
    `inline given \`${e.name}\` must have a value — there is nothing to inline without one`,
  'inline-bad-operator': e =>
    `inline given \`${e.name}\` uses operator(s) not allowed in inline expressions: ${e.operators}`,
  'inline-bad-operator-in-ref': e =>
    `inline given \`${e.name}\` references \`${e.refName}\`, whose default uses operator(s) not allowed in inline expressions: ${e.operators}`,
  'invalid-given-modifier': e =>
    `Unknown modifier \`${e.modifier}\` on \`given:\` declaration; the only modifier allowed here is \`inline\``,
  'restricted-construct-forbidden': e => ({
    message: e,
    tag: 'restricted-mode',
  }),
  'malformed-route': e => ({
    message: `Annotation prefix \`${e.prefix}\` is not a well-formed route — write \`# ...\` for a tag (note the space) or \`#(name)\` for an app route`,
    severity: 'warn',
  }),
  'reserved-route': e => ({
    message: `Annotation prefix \`${e.prefix}\` uses an unclaimed sigil; punct-only prefixes are reserved for Malloy's own use`,
    severity: 'warn',
  }),
};

export type MessageCode = keyof MessageParameterTypes;

export type MessageParameterType<T extends MessageCode> =
  MessageParameterTypes[T];

type MessageCodeAndParameters<T extends MessageCode> = {
  code: T;
  parameters: MessageParameterType<T>;
};

export type AnyMessageCodeAndParameters = MessageCodeAndParameters<MessageCode>;

type MessageFormatter<T extends MessageCode> =
  MessageInfo | ((parameters: MessageParameterType<T>) => MessageInfo);

type ErrorCodeMessageMap = {
  [key in keyof MessageParameterTypes]: MessageFormatter<key>;
};

type PartialErrorCodeMessageMap = Partial<ErrorCodeMessageMap>;

type MessageInfo =
  | string
  | {
      message: string;
      severity?: LogSeverity;
      replacement?: string;
      tag?: string;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      data?: any;
    };

export interface ALogMessage<T extends MessageCode> {
  code: T;
  message: string;
  at?: DocumentLocation;
  data: MessageParameterType<T>;
  severity: LogSeverity;
  errorTag?: string;
  replacement?: string;
}

export type AnyLogMessage = ALogMessage<MessageCode>;

export interface LogMessageOptions {
  replacement?: string;
  at?: DocumentLocation;
  severity?: LogSeverity;
  tag?: string;
}

export function makeLogMessage<T extends MessageCode>(
  code: T,
  parameters: MessageParameterType<T>,
  options?: LogMessageOptions
): LogMessage {
  const format: MessageFormatter<T> | undefined = MESSAGE_FORMATTERS[code];
  const info = format
    ? format instanceof Function
      ? format(parameters)
      : format
    : typeof parameters === 'string'
      ? parameters
      : undefined;
  if (info === undefined) {
    throw new Error(`No message formatter for error code \`${code}\`.`);
  }
  const template = typeof info === 'string' ? {message: info} : info;
  const data =
    (template.data ?? typeof parameters === 'string') ? null : parameters;
  return {
    code,
    data,
    message: template.message,
    severity: options?.severity ?? template.severity ?? 'error',
    errorTag: options?.tag ?? template.tag,
    replacement: options?.replacement ?? template.replacement,
    at: options?.at,
  };
}
