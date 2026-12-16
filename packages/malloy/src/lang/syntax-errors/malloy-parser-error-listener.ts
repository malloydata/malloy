/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {Lexer} from 'antlr4ts';
import type {ANTLRErrorListener, Token} from 'antlr4ts';
import {MalloyLexer} from '../lib/Malloy/MalloyLexer';
import {MalloyParser} from '../lib/Malloy/MalloyParser';
import type {ErrorCase} from './custom-error-messages';
import {checkCustomErrorMessage} from './custom-error-messages';
import type {
  MessageLogger,
  MessageCode,
  MessageParameterType,
  LogMessageOptions,
} from '../parse-log';
import {makeLogMessage} from '../parse-log';
import type {SourceInfo} from '../utils';
import {rangeFromToken} from '../utils';

// A set of custom error messages and their triggering cases,
// used for syntax error message re-writing when ANTLR would
// otherwise print a standard (and not very useful) error message.
//
// Most Malloy errors are detected and generated in language elements
// inside `src/lang/ast`. These custom error messages are used to
// cover a variety of cases that are not as straightforward to
// catch in the AST.
export const malloyCustomErrorCases: ErrorCase[] = [
  {
    errorMessage: "'view:' must be followed by '<identifier> is {'",
    ruleContextOptions: ['exploreQueryDef', 'exploreQueryNameDef', 'id'],
    offendingSymbol: MalloyParser.OCURLY,
    precedingTokenOptions: [[MalloyParser.VIEW], [MalloyParser.COLON]],
  },
  {
    errorMessage: "Missing '}' at '${offendingSymbol}'",
    ruleContextOptions: ['vExpr'],
    offendingSymbol: MalloyParser.VIEW,
    currentToken: MalloyParser.OCURLY,
  },
  {
    errorMessage: "Missing '}' at '${currentToken}'",
    ruleContextOptions: [
      'exploreProperties',
      'queryProperties',
      'exploreStatement',
    ],
    offendingSymbolTextOptions: ['<eof>', 'run:', 'source:'],
  },
  {
    errorMessage:
      "'aggregate:' entries must include a name (ex: `some_name is count()`)",
    precedingTokenOptions: [[MalloyParser.AGGREGATE]],
    lookAheadOptions: [[-MalloyParser.IS]],
  },
  // The first entry of `group_by:`, `select:` or `calculate:` is a name
  // followed by an operator, a call or `->`: an expression without a name.
  // `*` is not among the operators: after a name it reads as a wildcard,
  // and the error comes later. `aggregate:` has cases of its own.
  ...(
    [
      [MalloyParser.GROUP_BY, 'group_by:'],
      [MalloyParser.SELECT, 'select:'],
      [MalloyParser.CALCULATE, 'calculate:'],
    ] as const
  ).flatMap(([token, statement]) => [
    {
      errorMessage: `'${statement}' entries must include a name (ex: \`some_name is ...\`)`,
      precedingTokenOptions: [[MalloyParser.IDENTIFIER, token]],
      offendingSymbolTextOptions: ['(', '+', '-', '/', '%', '??'],
    },
    // An unnamed arrow reads the same as a stage missing its '}'.
    {
      errorMessage: `Missing '}' before '->', or a '${statement}' entry without a name (ex: \`some_name is ...\`)`,
      precedingTokenOptions: [[MalloyParser.IDENTIFIER, token]],
      offendingSymbol: MalloyParser.ARROW,
    },
  ]),
  // After `(...).`, the parser expects a timeframe.
  {
    errorMessage:
      'A function of an expression is written `${offendingSymbol}(expression)`; a method can follow only a field name',
    ruleContextOptions: ['timeframe'],
    precedingTokenOptions: [[MalloyParser.DOT, MalloyParser.CPAREN]],
    lookAheadOptions: [[MalloyParser.OPAREN]],
  },
  {
    errorMessage:
      "Expected a timeframe after '.', such as `.month`; a field cannot be read from an expression",
    ruleContextOptions: ['timeframe'],
    precedingTokenOptions: [[MalloyParser.DOT, MalloyParser.CPAREN]],
  },
  {
    errorMessage:
      "Missing '}' before '->', or '->' on an expression: define the expression as a dimension and query that",
    offendingSymbol: MalloyParser.ARROW,
    ruleContextOptions: ['queryProperties', 'exploreProperties'],
    precedingTokenOptions: [[MalloyParser.CBRACK], [MalloyParser.CPAREN]],
  },
  {
    errorMessage: "Expected ':' following 'source'",
    offendingSymbol: MalloyParser.SOURCE_KW,
    ruleContextOptions: ['malloyDocument'],
  },
  {
    errorMessage: "Expected ':' following '${offendingSymbol}'",
    offendingSymbolTextOptions: [
      'dimension',
      'measure',
      'where',
      'declare',
      'join_one',
      'join_many',
      'join_cross',
      'primary_key',
    ],
    ruleContextOptions: ['exploreStatement'],
  },
  {
    errorMessage:
      "Expected 'is' or '(' following identifier '${previousToken}'",
    ruleContextOptions: ['sourceDefinition'],
    lookbackSiblingRuleOptions: [
      MalloyParser.RULE_sourceNameDef,
      MalloyParser.RULE_sourceParameters,
    ],
  },
  {
    errorMessage:
      "Unexpected '{' following source expression. Expected: 'extend', 'include', '+' or '->'",
    offendingSymbol: MalloyParser.OCURLY,
    ruleContextOptions: ['malloyDocument'],
    predecessorHasAncestorRule: MalloyParser.RULE_sqExplore,
  },
  {
    errorMessage:
      "Unexpected 'join:'. Did you mean 'join_one:', 'join_many:' or 'join_cross:'?",
    ruleContextOptions: ['exploreStatement'],
    offendingSymbolTextOptions: ['join'],
    lookAheadOptions: [[MalloyParser.COLON]],
  },
  {
    errorMessage:
      "Unexpected '${offendingSymbol}'. Did you mean 'primary_key:'?",
    ruleContextOptions: ['exploreStatement'],
    offendingSymbolTextOptions: ['primarykey', 'primary'],
    lookAheadOptions: [
      [MalloyParser.COLON],
      ['key', MalloyParser.COLON],
      ['key', MalloyParser.IDENTIFIER],
    ],
  },
  {
    errorMessage: "Unexpected '${offendingSymbol}'. Did you mean 'group_by:'?",
    ruleContextOptions: ['queryStatement'],
    offendingSymbolTextOptions: ['groupby', 'group'],
    lookAheadOptions: [
      [MalloyParser.COLON],
      ['by', MalloyParser.COLON],
      ['by', MalloyParser.IDENTIFIER],
    ],
  },
  {
    errorMessage: "Unexpected '${offendingSymbol}'. Did you mean 'order_by:'?",
    ruleContextOptions: ['queryStatement'],
    offendingSymbolTextOptions: ['orderby', 'order'],
    lookAheadOptions: [
      [MalloyParser.COLON],
      ['by', MalloyParser.COLON],
      ['by', MalloyParser.IDENTIFIER],
    ],
  },
  {
    errorMessage: "Expected ':' following '${offendingSymbol}'",
    offendingSymbolTextOptions: [
      'group_by',
      'declare',
      'join_one',
      'join_many',
      'join_cross',
      'extend',
      'select',
      'project',
      'index',
      'aggregate',
      'calculate',
      'top',
      'limit',
      'order_by',
      'where',
      'having',
      'nest',
      'sample',
      'timezone',
    ],
    ruleContextOptions: ['queryStatement'],
  },
  {
    errorMessage:
      "Expected a query statement, '${offendingSymbol}:' is not a keyword.",
    ruleContextOptions: ['queryStatement'],
    offendingSymbol: MalloyParser.IDENTIFIER,
    lookAheadOptions: [[MalloyParser.COLON, MalloyParser.IDENTIFIER]],
    alternatives: {
      replace: '${offendingSymbol}:',
      with: ['group_by:', 'select:', 'aggregate:', 'calculate:', 'nest:'],
    },
  },
  {
    errorMessage:
      "Expected a source statement, '${offendingSymbol}:' is not a keyword.",
    ruleContextOptions: ['exploreStatement'],
    offendingSymbol: MalloyParser.IDENTIFIER,
    lookAheadOptions: [[MalloyParser.COLON, MalloyParser.IDENTIFIER]],
    alternatives: {
      replace: '${offendingSymbol}:',
      with: ['dimension:', 'measure:', 'primary_key:', 'view:', 'join:'],
    },
  },
  {
    errorMessage:
      "Expected a statement, '${offendingSymbol}:' is not a keyword.",
    ruleContextOptions: ['malloyDocument'],
    offendingSymbol: MalloyParser.IDENTIFIER,
    lookAheadOptions: [[MalloyParser.COLON, MalloyParser.IDENTIFIER]],
    alternatives: {
      replace: '${offendingSymbol}:',
      with: ['run:', 'query:', 'source:'],
    },
  },
  {
    errorMessage:
      '`count(distinct expression)` deprecated, use `count(expression)` instead.',
    offendingSymbol: MalloyParser.DISTINCT,
    ruleContextOptions: ['fieldExpr'],
    precedingTokenOptions: [[MalloyParser.COUNT], [MalloyParser.OPAREN]],
  },
  {
    errorMessage:
      "Unexpected type '${offendingSymbol}' in dimension definition. Expected an expression or field reference.",
    offendingSymbolTextOptions: [
      'string',
      'number',
      'int',
      'integer',
      'bool',
      'boolean',
      'date',
      'time',
      'timestamp',
      'array',
    ],
    ruleContextOptions: ['fieldExpr'],
    precedingTokenOptions: [[MalloyParser.IDENTIFIER], [MalloyParser.IS]],
  },
  // Identify a case where a user is using an open parenthesis following an
  // identifier that does not represent a valid function.
  {
    errorMessage:
      "Unknown function '${previousSymbol}'. You can find available functions here: https://docs.malloydata.dev/documentation/language/functions",
    offendingSymbol: MalloyParser.OPAREN,
    ruleContextOptions: ['vExpr'],
    precedingTokenOptions: [[MalloyParser.IDENTIFIER]],
  },
  {
    errorMessage:
      "Unsupported keyword 'as'. Use 'is' to name something (ex: `dimension: name is expression`)",
    offendingSymbolTextOptions: ['as'],
    ruleContextOptions: ['isDefine'],
  },
  {
    // Broader catch-all case for the 'as' keyword, including an alternative example.
    errorMessage:
      "Unsupported keyword 'as'. Use 'is' to name something (ex: `select: new_name is column_name`)",
    offendingSymbolTextOptions: ['as'],
  },
];

export class MalloyParserErrorListener implements ANTLRErrorListener<Token> {
  constructor(
    // readonly translator: MalloyTranslation,
    readonly messages: MessageLogger,
    readonly sourceURL: string,
    readonly sourceInfo: SourceInfo
  ) {}

  logError<T extends MessageCode>(
    code: T,
    parameters: MessageParameterType<T>,
    options?: Omit<LogMessageOptions, 'severity'>
  ): T {
    this.messages.log(
      makeLogMessage(code, parameters, {severity: 'error', ...options})
    );
    return code;
  }

  syntaxError(
    recognizer: unknown,
    offendingSymbol: Token | undefined,
    line: number,
    charPositionInLine: number,
    message: string,
    _e: unknown
  ): void {
    const errAt = {line: line - 1, character: charPositionInLine};
    const range = offendingSymbol
      ? rangeFromToken(this.sourceInfo, offendingSymbol)
      : {start: errAt, end: errAt};

    const overrideMessage = checkCustomErrorMessage(
      recognizer as MalloyParser,
      offendingSymbol,
      malloyCustomErrorCases
    );
    if (overrideMessage) {
      message = overrideMessage;
    }

    this.logError(
      'syntax-error',
      {message},
      {
        at: {url: this.sourceURL, range},
      }
    );
  }
}

/**
 * Reports lexer errors to the problem log instead of the console.
 *
 * antlr4ts' default lexer listener prints its message with console.error,
 * and that message quotes all the text it could not read. In Malloy only a
 * `"""` block with no closing `"""` makes the lexer fail, and then the text
 * quoted runs from the opening `"""` to the end of the source. The message
 * logged here says what is wrong and where, and quotes none of the text.
 */
export class MalloyLexerErrorListener implements ANTLRErrorListener<number> {
  constructor(
    readonly messages: MessageLogger,
    readonly sourceURL: string
  ) {}

  syntaxError(
    recognizer: unknown,
    _offendingSymbol: number | undefined,
    line: number,
    charPositionInLine: number,
    _message: string,
    _e: unknown
  ): void {
    const errAt = {line: line - 1, character: charPositionInLine};
    const message =
      recognizer instanceof Lexer && recognizer._mode === MalloyLexer.SQL_MODE
        ? 'Missing closing \'"""\''
        : 'Unrecognized text';
    this.messages.log(
      makeLogMessage(
        'syntax-error',
        {message},
        {
          severity: 'error',
          at: {url: this.sourceURL, range: {start: errAt, end: errAt}},
        }
      )
    );
  }
}
