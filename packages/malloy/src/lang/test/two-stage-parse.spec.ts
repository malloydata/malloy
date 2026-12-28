/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

/*
 * runMalloyParser parses in two stages (parseInTwoStages). Each test compares
 * it with one LL parse, as runMalloyParser ran before, and counts the stages.
 */

import {ParserRuleContext} from 'antlr4ts';
import type {ParseTree} from 'antlr4ts/tree';
import {MalloyParser} from '../lib/Malloy/MalloyParser';
import {BaseMessageLogger} from '../parse-log';
import {makeMalloyParser, runMalloyParser} from '../run-malloy-parser';
import {MalloyParserErrorListener} from '../syntax-errors/malloy-parser-error-listener';
import {getSourceInfo} from '../utils';

const url = 'internal://two-stage-parse.malloy';

// Node classes, so labelled alternatives over the same tokens differ.
function treeText(t: ParseTree): string {
  if (!(t instanceof ParserRuleContext)) return t.text;
  const kids = Array.from({length: t.childCount}, (_, i) =>
    treeText(t.getChild(i))
  );
  return `(${t.constructor.name}${t.exception ? '!' : ''} ${kids.join(' ')})`;
}

// One LL parse with Malloy's error handling, over a fully lexed stream.
function oneStage(code: string) {
  const logger = new BaseMessageLogger(null);
  const {parser, tokenStream} = makeMalloyParser(code, {
    parserErrorListener: new MalloyParserErrorListener(
      logger,
      url,
      getSourceInfo(code)
    ),
  });
  tokenStream.fill();
  return {tree: treeText(parser.malloyDocument()), problems: logger.getLog()};
}

const startRule = jest.spyOn(MalloyParser.prototype, 'malloyDocument');
afterAll(() => jest.restoreAllMocks());

function twoStages(code: string) {
  const logger = new BaseMessageLogger(null);
  startRule.mockClear();
  const {root} = runMalloyParser(code, url, getSourceInfo(code), logger);
  return {
    tree: treeText(root),
    problems: logger.getLog(),
    stages: startRule.mock.calls.length,
  };
}

describe('two-stage parse', () => {
  test.each([
    [
      'SLL predicts',
      "run: a -> { where: astr ? 'a' | ~ 'c%'; group_by: x is pick 'p' when ai > 0 else 'z' }",
      1,
    ],
    [
      'SLL cannot predict',
      'run: a -> { where: ats ? @2026-11-01 for 7 days }',
      2,
    ],
  ])('valid Malloy %s: same tree as one LL parse', (_, code, stages) => {
    const expected = oneStage(code);
    expect(expected.problems).toEqual([]);
    expect(twoStages(code)).toEqual({...expected, stages});
  });

  test.each([
    'run: a -> { grup_by: astr }',
    'run: a -> { group_by: }',
    'source: s is a extend { dimension: d is }',
    'run: a -> { where: ai > }',
    "run: a -> { where: astr ? 'a' | }",
  ])('a syntax error is reported as one LL parse reports it: %s', code => {
    const expected = oneStage(code);
    expect(expected.problems).not.toEqual([]);
    expect(twoStages(code)).toEqual({...expected, stages: 2});
  });

  // One LL parse of this takes over 20 seconds; two stages, milliseconds.
  test('a 200-value alternation parses in one stage, quickly', () => {
    const values = Array.from({length: 200}, (_, i) => `'v${i}'`).join(' | ');
    const started = performance.now();
    const {problems, stages} = twoStages(
      `run: a -> { where: astr = ${values} }`
    );
    expect(performance.now() - started).toBeLessThan(5000);
    expect({problems, stages}).toEqual({problems: [], stages: 1});
  });

  test('an exception which is not a syntax error is not parsed again', () => {
    startRule.mockImplementationOnce(() => {
      throw new Error('not a syntax error');
    });
    expect(() => twoStages('run: a -> { select: * }')).toThrow(
      'not a syntax error'
    );
    expect(startRule).toHaveBeenCalledTimes(1);
  });
});
